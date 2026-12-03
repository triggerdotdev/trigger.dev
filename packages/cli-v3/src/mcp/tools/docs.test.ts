import { afterEach, expect, it, vi } from "vitest";
import { fenceUntrusted } from "../untrusted.js";
import { searchDocsTool } from "./docs.js";

afterEach(() => vi.unstubAllGlobals());

const FULL = 20_000 - fenceUntrusted("", "docs").length;

const FENCE =
  /^<untrusted-data source="docs" boundary="([0-9a-f]+)">([\s\S]*)<\/untrusted-data boundary="\1">$/;

async function searchTexts(sizes: number[]): Promise<string[]> {
  const content = sizes.map((size) => ({ type: "text", text: "y".repeat(size) }));
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ result: { content } })));
  const res: any = await (searchDocsTool.handler as any)(
    { query: "q" },
    { ctx: {}, signal: new AbortController().signal }
  );
  return res.content.map((p: { text: string }) => p.text);
}

it.each([
  { sizes: [30_000], bodies: "cut", notice: "\u2026 (truncated, 30000 characters in total)" },
  {
    sizes: [8_000, 8_000, 8_000, 8_000],
    bodies: [8_000, 8_000, "cut"],
    notice: "\u2026 (truncated, 32000 characters in total)",
  },
  { sizes: [100, 200], bodies: [100, 200], notice: undefined },
  {
    sizes: [FULL, 100],
    bodies: "cut",
    notice: `\u2026 (truncated, ${FULL + 100} characters in total)`,
  },
  {
    sizes: [FULL - 10, 100],
    bodies: "cut",
    notice: `\u2026 (truncated, ${FULL + 90} characters in total)`,
  },
])("fits $sizes into the budget", async ({ sizes, bodies, notice }) => {
  const texts = await searchTexts(sizes);
  const fences = notice ? texts.slice(0, -1) : texts;
  const lengths = fences.map((text) => text.match(FENCE)?.[2]?.length);
  const expected = bodies === "cut" ? ["cut"] : bodies;

  expect(lengths).toHaveLength(expected.length);
  lengths.forEach((length, i) => {
    if (expected[i] === "cut") {
      expect(length).toBeGreaterThan(0);
      expect(length).toBeLessThan(sizes[i]!);
    } else {
      expect(length).toBe(expected[i]);
    }
  });
  expect(notice ? texts.at(-1) : undefined).toBe(notice);
  expect(texts.join("").length).toBeLessThanOrEqual(20_000);
});

it("returns a response without a result as it came", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: -1 } })));

  const res = await (searchDocsTool.handler as any)(
    { query: "q" },
    { ctx: {}, signal: new AbortController().signal }
  );

  expect(res).toBeUndefined();
});
