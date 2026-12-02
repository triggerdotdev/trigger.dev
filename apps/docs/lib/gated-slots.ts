// The `<Gated id>` slots in public pages (lib/gated-content.ts), read with the MDX parser the
// pages build with, so a code example is never a slot and a fence in a list or quote never hides
// one. Build scripts load this file with type stripping.
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import { stripFrontmatter } from "./content-files.ts";
import { frontmatter } from "./gated-content.ts";
import type { GatedContent } from "./gated-content.ts";

const processor = remark().use(remarkMdx).use(remarkGfm);

const SLOT = /^<Gated\s+id="([^"]*)"\s*\/>$/;

// JSX in an expression, attribute value or export is parsed into `data.estree`, not the tree.
type Jsx = { type?: string; openingElement?: { name?: { name?: string } } };
const inScript = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  (((value as Jsx).type === "JSXElement" &&
    (value as Jsx).openingElement?.name?.name === "Gated") ||
    Object.values(value).some(inScript));

type Node = {
  type: string;
  name?: string | null;
  attributes?: { type: string; name?: string; value?: unknown }[];
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** Section ids of the `<Gated id>` slots in a public page, plus problems with its tags. */
export function gatedSlots(src: string): { ids: string[]; errors: string[] } {
  const ids: string[] = [];
  const errors: string[] = [];
  // A byte-order mark isn't in the parser's offsets, so it would shift every tag's source.
  src = src.replace(/^\uFEFF/, "");
  if ("flag" in frontmatter(src))
    errors.push("`flag` frontmatter: gated pages live in docs-gated/, outside the public tree");
  const body = stripFrontmatter(src);
  let tree: Node;
  try {
    tree = processor.parse(body) as Node;
  } catch (error) {
    return { ids, errors: [...errors, `could not parse the MDX: ${String(error)}`] };
  }
  const visit = (node: Node) => {
    if (
      (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
      node.name === "Gated"
    ) {
      // Exactly the form the docs publisher (.github/scripts/publish-docs.sh) finds slots by.
      const text = body.slice(node.position?.start.offset, node.position?.end.offset);
      const id = SLOT.exec(text)?.[1];
      if (id !== undefined) ids.push(id);
      else {
        // The opening tag only: anything inside it is gated text.
        const start = node.position?.start.offset ?? 0;
        const tag = body.slice(start, body.indexOf(">", start) + 1).replace(/\s+/g, " ");
        errors.push(
          `${tag}: write <Gated id="<id>" /> with the section in docs-gated/sections/<id>.mdx; gated text in the public tree is public`
        );
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  if (inScript(tree))
    errors.push(
      '<Gated> inside an expression, attribute or export: write <Gated id="<id>" /> in the page itself'
    );
  return { ids, errors };
}

/** Problems with the `<Gated>` slots of one public page (`where` names it in messages). */
export function checkPublicPage(src: string, where: string, gated: GatedContent): string[] {
  const { ids, errors } = gatedSlots(src);
  const known = new Set(gated.sections);
  return [
    ...errors.map((e) => `${where}: ${e}`),
    // Without docs-gated/ (the public repository) every slot is empty, which is fine.
    ...(gated.present
      ? ids
          .filter((id) => !known.has(id))
          .map((id) => `${where}: <Gated id="${id}" /> has no docs-gated/sections/${id}.mdx`)
      : []),
  ];
}
