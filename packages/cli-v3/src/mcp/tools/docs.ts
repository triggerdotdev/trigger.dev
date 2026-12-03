import { z } from "zod";
import { toolsMetadata } from "../config.js";
import { escapeUntrusted, fenceUntrusted } from "../untrusted.js";
import { toolHandler } from "../utils.js";
import { performSearch } from "../mintlifyClient.js";

const MAX_RESULT_CHARS = 20_000;
const FENCE_CHARS = fenceUntrusted("", "docs").length;

type Part = { type: string; text?: string };

const isText = (part: Part): part is Part & { text: string } =>
  part.type === "text" && typeof part.text === "string";

function fitEscaped(text: string, room: number): string {
  if (room <= 0) return "";
  const last = text.charCodeAt(room - 1);
  const prefix = text.slice(0, last >= 0xd800 && last <= 0xdbff ? room - 1 : room);
  const over = escapeUntrusted(prefix).length - room;
  return over > 0 ? fitEscaped(prefix, room - over) : prefix;
}

function fenceDocsContent(parts: Part[], budget: number): Part[] {
  const total = parts.reduce((sum, part) => sum + (isText(part) ? part.text.length : 0), 0);
  const notice = `\u2026 (truncated, ${total} characters in total)`;

  const step = (rest: Part[], remaining: number): Part[] => {
    const [part, ...tail] = rest;
    if (!part) return [];
    if (!isText(part)) return [part, ...step(tail, remaining)];
    const fenced = fenceUntrusted(part.text, "docs");
    if (fenced.length <= remaining - (tail.some(isText) ? notice.length : 0)) {
      return [{ ...part, text: fenced }, ...step(tail, remaining - fenced.length)];
    }
    const cut = fitEscaped(part.text, remaining - FENCE_CHARS - notice.length);
    return [
      ...(cut ? [{ ...part, text: fenceUntrusted(cut, "docs") }] : []),
      { type: "text", text: notice },
    ];
  };

  return step(parts, budget);
}

export const searchDocsTool = {
  name: toolsMetadata.search_docs.name,
  title: toolsMetadata.search_docs.title,
  description: toolsMetadata.search_docs.description,
  inputSchema: {
    query: z.string(),
  },
  handler: toolHandler({ query: z.string() }, async (input, { ctx, signal }) => {
    ctx.logger?.log("calling search_docs", { input });

    const results = await performSearch(input.query, signal);

    if (!Array.isArray(results.result?.content)) return results.result;

    return {
      ...results.result,
      content: fenceDocsContent(results.result.content, MAX_RESULT_CHARS),
    };
  }),
};
