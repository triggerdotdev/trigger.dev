import { describe, expect, it } from "vitest";
import type { Root } from "fumadocs-core/page-tree";
import { gatedPageView, withGatedPages, withGatedTabs, type GatedNavItem } from "./gated-view";
import type { Reader } from "./reader";

const anonymous: Reader = { kind: "anonymous" };
const loading: Reader = { kind: "loading" };
const signedIn = (docsFlags: string[]): Reader => ({
  kind: "signed-in",
  user: { id: "u", name: null, avatarUrl: null },
  projects: [],
  project: null,
  docsFlags,
});
const page = { title: "T", description: null, html: "<p>x</p>" };

describe("gatedPageView", () => {
  // Catches: a hydration mismatch, or a skeleton in the static HTML, if the server render and
  // hydration showed anything but the 404 the build wrote.
  it("is the 404 in the server render and hydration, whoever reads", () => {
    for (const reader of [anonymous, loading, signedIn(["hasDocsPanel"])])
      for (const p of [undefined, null, page]) expect(gatedPageView(reader, null, p)).toBe("404");
  });

  // Catches: the 404 flashing for a flagged reader before `me` and the page fetch answer.
  it("waits while a reader who may have a flag loads, then shows the page", () => {
    expect(gatedPageView(loading, true, undefined)).toBe("wait");
    expect(gatedPageView(signedIn(["hasDocsPanel"]), true, undefined)).toBe("wait");
    expect(gatedPageView(signedIn(["hasDocsPanel"]), true, page)).toBe("page");
  });

  it("shows the 404 once the page fetch finds nothing or fails", () => {
    expect(gatedPageView(signedIn(["hasDocsPanel"]), true, null)).toBe("404");
  });

  // Catches: signed-out readers, or readers without a flag, waiting on a skeleton for nothing.
  it("shows the 404 at once to readers who can't open a gated page", () => {
    expect(gatedPageView(loading, false, undefined)).toBe("404");
    expect(gatedPageView(anonymous, false, undefined)).toBe("404");
    expect(gatedPageView(anonymous, true, undefined)).toBe("404");
    expect(gatedPageView(signedIn([]), true, undefined)).toBe("404");
  });
});

describe("withGatedPages", () => {
  const tree = (): Root => ({
    name: "Docs",
    children: [
      {
        type: "folder",
        name: "Documentation",
        root: true,
        children: [
          { type: "separator", name: "Private networking" },
          { type: "page", name: "Overview", url: "/pn/overview" },
          { type: "page", name: "AWS console", url: "/pn/aws" },
          { type: "page", name: "Troubleshooting", url: "/pn/troubleshooting" },
          {
            type: "folder",
            name: "Hooks",
            index: { type: "page", name: "Hooks", url: "/hooks" },
            children: [{ type: "page", name: "useRun", url: "/hooks/use-run" }],
          },
        ],
      },
    ],
  });
  const item = (url: string, after: string): GatedNavItem => ({ url, title: url, after });
  const urls = (root: Root) =>
    JSON.stringify(root.children, (k, v) => (k === "$id" ? undefined : v)).match(/"url":"[^"]+"/g);

  it("places each page right after its `after` page, keeping their order", () => {
    const merged = withGatedPages(tree(), [
      item("/beta/b", "/pn/aws"),
      item("/beta/a", "/pn/aws"),
      item("/beta/c", "/hooks/use-run"),
    ]);
    expect(urls(merged)).toEqual([
      '"url":"/pn/overview"',
      '"url":"/pn/aws"',
      '"url":"/beta/b"',
      '"url":"/beta/a"',
      '"url":"/pn/troubleshooting"',
      '"url":"/hooks"',
      '"url":"/hooks/use-run"',
      '"url":"/beta/c"',
    ]);
  });

  it("puts a page after a folder's index page first in that folder", () => {
    const merged = withGatedPages(tree(), [item("/beta/x", "/hooks")]);
    expect(urls(merged)?.slice(-3)).toEqual([
      '"url":"/hooks"',
      '"url":"/beta/x"',
      '"url":"/hooks/use-run"',
    ]);
  });

  it("groups gated pages under a sidebar separator after ungrouped pages", () => {
    const merged = withGatedPages(tree(), [
      item("/beta/inline", "/pn/troubleshooting"),
      {
        url: "/beta/overview",
        title: "Overview",
        after: "/pn/troubleshooting",
        group: "Beta section",
      },
      {
        url: "/beta/network",
        title: "Network",
        after: "/pn/troubleshooting",
        group: "Beta section",
      },
    ]);
    const docFolder = merged.children[0];
    expect(docFolder?.type).toBe("folder");
    if (docFolder?.type !== "folder") return;
    const afterIdx = docFolder.children.findIndex(
      (n) => n.type === "page" && n.url === "/pn/troubleshooting"
    );
    expect(
      docFolder.children.slice(afterIdx, afterIdx + 5).map((n) => ({
        type: n.type,
        name: n.name,
        url: n.type === "page" ? n.url : undefined,
      }))
    ).toEqual([
      { type: "page", name: "Troubleshooting", url: "/pn/troubleshooting" },
      { type: "page", name: "/beta/inline", url: "/beta/inline" },
      { type: "separator", name: "Beta section", url: undefined },
      { type: "page", name: "Overview", url: "/beta/overview" },
      { type: "page", name: "Network", url: "/beta/network" },
    ]);
  });

  // Catches: the sidebar never showing the pages (fumadocs re-reads the tree only on a new $id),
  // or the shared public tree being changed for the next reader.
  it("returns a new tree with a new $id and leaves the public tree alone", () => {
    const pub = tree();
    const before = JSON.stringify(pub);
    const merged = withGatedPages(pub, [item("/beta/x", "/pn/aws")]);
    expect(merged.$id).not.toBe(pub.$id);
    expect(JSON.stringify(pub)).toBe(before);
    expect(withGatedPages(pub, [])).toBe(pub);
  });
});

describe("withGatedTabs", () => {
  // Catches: the phone section switcher losing its selection on a gated page, because no tab's
  // URL set held its URL.
  it("adds each gated page to the tab its `after` page is in, leaving the public sets alone", () => {
    const docs = { title: "Docs", url: "/a", urls: new Set(["/a", "/b"]) };
    const guides = { title: "Guides", url: "/g", urls: new Set(["/g"]) };
    const tabs = withGatedTabs([docs, guides], [{ url: "/beta/x", title: "X", after: "/b" }]);
    expect([...tabs[0].urls]).toEqual(["/a", "/b", "/beta/x"]);
    expect(tabs[1]).toBe(guides);
    expect([...docs.urls]).toEqual(["/a", "/b"]);
  });
});
