import type { Node, Root } from "fumadocs-core/page-tree";
import type { Reader } from "./reader";

// What the browser shows for gated docs (components/gated.tsx), kept apart so it can be tested.

/** A gated page the reader's flags open, from /api/gated/nav: listed in the sidebar after `after`. */
export type GatedNavItem = { url: string; title: string; after: string; group?: string };

/**
 * The sidebar tree with each gated page right after the page its `after` names, in that page's
 * folder (first in a folder whose index page it names). Pages after the same page keep their order.
 * Items with a `group` are placed after ungrouped items under a sidebar separator heading.
 */
export function withGatedPages(tree: Root, items: GatedNavItem[]): Root {
  if (!items.length) return tree;
  const after = (url: string): Node[] => {
    const matched = items.filter((i) => i.after === url);
    if (!matched.length) return [];
    const plain: Node[] = [];
    const grouped = new Map<string, Node[]>();
    for (const item of matched) {
      const node: Node = {
        type: "page",
        name: item.title,
        url: item.url,
        $id: `gated:${item.url}`,
      };
      if (!item.group) {
        plain.push(node);
      } else {
        const list = grouped.get(item.group) ?? [];
        list.push(node);
        grouped.set(item.group, list);
      }
    }
    const groups: Node[] = [];
    for (const [name, pages] of grouped) {
      groups.push({ type: "separator", name, $id: `gated-group:${url}:${name}` }, ...pages);
    }
    return [...plain, ...groups];
  };
  const place = (nodes: Node[]): Node[] =>
    nodes.flatMap((n): Node[] => {
      if (n.type === "page") return [n, ...after(n.url)];
      if (n.type !== "folder") return [n];
      return [{ ...n, children: [...(n.index ? after(n.index.url) : []), ...place(n.children)] }];
    });
  // A new $id: fumadocs' tree context only re-reads the tree when it changes.
  const $id = `${tree.$id ?? "tree"}+${items.map((i) => i.url).join()}`;
  return { ...tree, $id, children: place(tree.children) };
}

/**
 * Section tabs with each gated page added to the URL set of the tab its `after` page is in, so the
 * section switcher knows which section a gated page belongs to.
 */
export function withGatedTabs<T extends { urls?: Set<string> }>(
  tabs: T[],
  items: GatedNavItem[]
): T[] {
  if (!items.length) return tabs;
  return tabs.map((t) => {
    const add = items.filter((i) => t.urls?.has(i.after)).map((i) => i.url);
    return add.length ? { ...t, urls: new Set([...(t.urls ?? []), ...add]) } : t;
  });
}

/** What a URL with no public page shows: the gated page, a neutral skeleton, or the 404. */
export type GatedPageView = "page" | "wait" | "404";

/**
 * `hint` is the dashboard's signed-in cookie (lib/reader.ts), null in the server render and
 * hydration, which must match the static 404. `page` is the gated page fetch: undefined while it
 * hasn't answered (or wasn't sent), null when it found nothing or failed.
 */
export function gatedPageView(
  reader: Reader,
  hint: boolean | null,
  page: object | null | undefined
): GatedPageView {
  if (hint === null) return "404";
  if (page) return "page";
  if (page === null) return "404";
  // Only a reader who may hold a flag waits: one with the hint while `me` loads, or with flags
  // while the page loads. Everyone else gets the 404 at once.
  if (reader.kind === "loading") return hint ? "wait" : "404";
  return reader.kind === "signed-in" && reader.docsFlags.length > 0 ? "wait" : "404";
}
