import type { Element, Root, RootContent } from "hast";
import type { VFile } from "vfile";
import { toHtml } from "hast-util-to-html";
import { visit } from "unist-util-visit";
import { withBase } from "./base-path";
import { TASK_TEST_ATTR } from "./remark-task-test";

// Gated pages and sections (lib/gated-content.ts) are served as HTML by /api/gated after a flag
// check, never rendered into the static site. This plugin runs on each gated file after
// rehype-code, so code keeps its highlighting, and exports the body as `html`. That export lives
// only in the server bundle. Components, images and type hovers would need the browser to load
// public assets or code for them, so v1 refuses them: gated content is plain MDX.

const GATED_PATH = /[\\/]\.generated[\\/]gated[\\/]/;

/** Whether `file` is gated content, which remark plugins must not turn into components. */
export const isGatedFile = (file?: VFile) => GATED_PATH.test(file?.path ?? "");

// Media would be copied to public/ (scripts/build-search-index.mjs), where anyone can fetch it.
const REFUSED_ELEMENTS: Record<string, string> = {
  img: "an image",
  video: "a video",
  source: "a video source",
  iframe: "an iframe",
  Popup: "a type hover (twoslash)",
};

type Node = Root | RootContent;

export function rehypeGated() {
  return (tree: Root, file: VFile) => {
    if (!isGatedFile(file)) return;
    const fail = (what: string, node: Node) =>
      file.fail(
        `Gated content is plain MDX only (v1): found ${what}. Components, images and interactive code blocks are not supported in docs-gated/.`,
        node as never
      );
    visit(tree, (node: Node) => {
      switch (node.type) {
        case "mdxJsxFlowElement":
        case "mdxJsxTextElement":
          return fail(`<${node.name ?? "fragment"}>`, node);
        case "mdxFlowExpression":
        case "mdxTextExpression":
          return fail("a {expression}", node);
        case "element": {
          const refused = REFUSED_ELEMENTS[node.tagName];
          if (refused) return fail(refused, node);
          if (node.properties[TASK_TEST_ATTR] !== undefined || node.properties.dataTaskTest)
            return fail("a task test", node);
          if (node.tagName === "a") node.properties.href = withBase(node.properties.href);
        }
      }
    });
    // ESM (the frontmatter export, imports) isn't body content.
    const body = tree.children.filter((n) => n.type !== "mdxjsEsm");
    const html = toHtml(body as Element[]);
    tree.children.push({
      type: "mdxjsEsm",
      value: "",
      data: {
        estree: {
          type: "Program",
          sourceType: "module",
          body: [
            {
              type: "ExportNamedDeclaration",
              specifiers: [],
              source: null,
              attributes: [],
              declaration: {
                type: "VariableDeclaration",
                kind: "const",
                declarations: [
                  {
                    type: "VariableDeclarator",
                    id: { type: "Identifier", name: "html" },
                    init: { type: "Literal", value: html },
                  },
                ],
              },
            },
          ],
        },
      },
    } as RootContent);
  };
}
