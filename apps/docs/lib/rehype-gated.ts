import type { Root, RootContent } from "hast";
import type { Root as MdRoot } from "mdast";
import type { VFile } from "vfile";
import { visit } from "unist-util-visit";

// Gated pages and sections (lib/gated-content.ts) compile like public pages, with the same MDX
// components, and render per request in the loadGated server action (lib/gated-action.tsx), never
// into the static site. Two things can't work that way, because they publish files anyone can fetch:
// media (copied to public/ by scripts/build-search-index.mjs) and type hovers (served by /hovers).
// Media and a nested <Gated> stop the build; code blocks just render without type hovers.

const GATED_PATH = /[\\/]\.generated[\\/]gated[\\/]/;

/** Whether `file` is gated content. */
const isGatedFile = (file?: VFile) => GATED_PATH.test(file?.path ?? "");

const REFUSED: Record<string, string> = {
  img: "an image",
  video: "a video",
  source: "a video source",
  iframe: "an iframe",
  Gated: "a <Gated> slot",
};

/** Every gated code block gets `no-twoslash` (read by lib/twoslash.ts), so none gets type hovers,
 * whatever alias names its language (`typescript` becomes `ts` before the filter sees it). */
export function remarkGated() {
  return (tree: MdRoot, file?: VFile) => {
    if (!isGatedFile(file)) return;
    visit(tree, "code", (node) => {
      node.meta = node.meta ? `${node.meta} no-twoslash` : "no-twoslash";
    });
  };
}

/** Stops the build on media or a nested <Gated> in gated content. */
export function rehypeGated() {
  return (tree: Root, file: VFile) => {
    if (!isGatedFile(file)) return;
    visit(tree, (node: Root | RootContent) => {
      const jsx = node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";
      const name = node.type === "element" ? node.tagName : jsx ? node.name : undefined;
      // A component's image prop (<Card img="...">) shows an image too.
      const imgProp =
        jsx && node.attributes.some((a) => a.type === "mdxJsxAttribute" && a.name === "img");
      const refused = (name ? REFUSED[name] : undefined) ?? (imgProp ? "an image" : undefined);
      if (refused)
        file.fail(
          `Gated content can't hold ${refused}: images, videos and iframes would be published in public/, and a gated section can't hold another.`,
          node as never
        );
    });
  };
}
