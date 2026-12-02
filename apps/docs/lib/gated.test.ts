import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Element, Root } from "hast";
import type { Root as MdRoot } from "mdast";
import { VFile } from "vfile";
import { afterEach, describe, expect, it } from "vitest";
import { frontmatter, prepareGatedContent } from "./gated-content.ts";
import { DOCS_FLAGS } from "./gated-flags.ts";
import { requestGrant, signGrant, verifyGrant } from "./gated-grant.ts";
import { checkPublicPage, gatedSlots } from "./gated-slots.ts";
import { rehypeGated, remarkGated } from "./rehype-gated.ts";
import { remarkNpmTabs } from "./remark-npm-tabs.ts";

// Base64 DER, as DOCS_GRANT_PRIVATE_KEY and DOCS_GRANT_PUBLIC_KEY hold them.
function keyPair(type: "ed25519" | "ec" = "ed25519") {
  const { privateKey, publicKey } =
    type === "ec"
      ? generateKeyPairSync("ec", { namedCurve: "P-256" })
      : generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}
const KEYS = keyPair();
const now = Date.UTC(2026, 10, 30);
const exp = now / 1000 + 600;

// Catches: the docs accepting a flag the dashboard never reports (a page nobody can see), or the
// dashboard reporting one the docs drop.
it("DOCS_FLAGS matches the dashboard's list", () => {
  const webapp = readFileSync(
    path.join(import.meta.dirname, "../../webapp/app/services/docsReader.server.ts"),
    "utf8"
  );
  const list = /export const DOCS_FLAGS = \[([^\]]*)\]/.exec(webapp)?.[1];
  expect(list).toBeDefined();
  expect([...list!.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...DOCS_FLAGS]);
});

describe("verifyGrant", () => {
  const grant = signGrant({ userId: "u1", flags: ["hasDocsPanel"], exp }, KEYS.privateKey);

  it("accepts a grant signed with the pair's private key until it expires", () => {
    expect(verifyGrant(grant, KEYS.publicKey, now)).toEqual({
      userId: "u1",
      flags: ["hasDocsPanel"],
      exp,
    });
    expect(verifyGrant(grant, KEYS.publicKey, exp * 1000)).toBeNull();
  });

  it("refuses another key, a changed payload, junk, and no key", () => {
    expect(verifyGrant(grant, keyPair().publicKey, now)).toBeNull();
    // A key of another type never verifies, whatever signed the grant.
    expect(verifyGrant(grant, keyPair("ec").publicKey, now)).toBeNull();
    // The private key in place of the public one.
    expect(verifyGrant(grant, KEYS.privateKey, now)).toBeNull();
    const [, sig] = grant.split(".");
    const forged = Buffer.from(
      JSON.stringify({ userId: "u1", flags: ["hasDocsPanel"], exp: exp + 3600 })
    ).toString("base64url");
    expect(verifyGrant(`${forged}.${sig}`, KEYS.publicKey, now)).toBeNull();
    for (const junk of ["", "a", "a.b", `${grant}.x`, "..", undefined, null])
      expect(verifyGrant(junk, KEYS.publicKey, now)).toBeNull();
    expect(verifyGrant(grant, undefined, now)).toBeNull();
    expect(verifyGrant(grant, "", now)).toBeNull();
  });

  it("drops flags the docs don't gate on", () => {
    const other = signGrant(
      { userId: "u1", flags: ["hasAiAccess", "hasDocsPanel"] as never, exp },
      KEYS.privateKey
    );
    expect(verifyGrant(other, KEYS.publicKey, now)?.flags).toEqual(["hasDocsPanel"]);
  });

  it("reads the grant from a bearer header only", () => {
    const req = (auth?: string) =>
      new Request("https://x/api/gated/nav", auth ? { headers: { authorization: auth } } : {});
    expect(requestGrant(req(`Bearer ${grant}`))).toBe(grant);
    expect(requestGrant(req(grant))).toBeUndefined();
    expect(requestGrant(req())).toBeUndefined();
  });
});

describe("public pages", () => {
  const gated = { present: true, pages: [], sections: ["ab12"], errors: [] };

  it("accept only <Gated id> slots, outside code", () => {
    const src = [
      "---",
      "title: X",
      "---",
      '<Gated id="ab12" />',
      "```mdx",
      "<Gated>inside code is an example</Gated>",
      "```",
    ].join("\n");
    expect(gatedSlots(src)).toEqual({ ids: ["ab12"], errors: [] });
    expect(checkPublicPage(src, "x.mdx", gated)).toEqual([]);
  });

  // Catches: gated text written into the public tree, which is published.
  it("refuse inline gated content, other attributes and `flag` frontmatter", () => {
    expect(checkPublicPage("<Gated>secret</Gated>", "x.mdx", gated)).toHaveLength(1);
    expect(checkPublicPage('<Gated flag="hasDocsPanel" />', "x.mdx", gated)).toHaveLength(1);
    // Catches: a tag wrapped over lines slipping past a line-by-line scan.
    expect(
      checkPublicPage('<Gated\n  id="zz99"\n>\nsecret\n</Gated>', "x.mdx", gated)
    ).toHaveLength(1);
    expect(gatedSlots('<Gated\n  id="ab12"\n/>')).toEqual({ ids: ["ab12"], errors: [] });
    expect(checkPublicPage("---\nflag: hasDocsPanel\n---\nhi", "x.mdx", gated)).toHaveLength(1);
  });

  // Catches: a fence opened on a list marker read as closing later, hiding the slots after it.
  it("read fences opened on a list marker or in a quote", () => {
    const src =
      '- ~~~mdx\n  <Gated>x</Gated>\n  ~~~\n\n> ```\n> <Gated />\n> ```\n\n<Gated id="ab12" />';
    expect(gatedSlots(src)).toEqual({ ids: ["ab12"], errors: [] });
    // A fence that ends with its quote, and a quoted fence inside a top-level one.
    expect(gatedSlots('> ```bash\n> echo hello\n\n<Gated id="ab12" />').ids).toEqual(["ab12"]);
    expect(gatedSlots("~~~md\n> ~~~\n<Gated>x</Gated>\n~~~")).toEqual({ ids: [], errors: [] });
  });

  // Catches: a slot the docs publisher can't see (it finds `<Gated id="...">` as written), or one
  // the build doesn't check because it sits inside an expression.
  it("refuse other spellings and slots inside expressions", () => {
    for (const src of [
      "<Gated id='ab12' />",
      '<Gated id = "ab12" />',
      '<Gated id="ab12"></Gated>',
      '{<Gated id="zz99" />}',
      '<Note title={<Gated id="zz99" />}>x</Note>',
    ])
      expect(gatedSlots(src).errors, src).toHaveLength(1);
    expect(gatedSlots('\uFEFF---\ntitle: X\n---\n<Gated id="ab12" />')).toEqual({
      ids: ["ab12"],
      errors: [],
    });
    // Comments and strings in expressions aren't slots.
    expect(gatedSlots('{/* <Gated id="x" /> */}\n\n{"<Gated />"}')).toEqual({
      ids: [],
      errors: [],
    });
  });

  it("refuse an unknown id only when gated content is present", () => {
    const src = '<Gated id="zz99" />';
    expect(checkPublicPage(src, "x.mdx", gated)).toEqual([
      'x.mdx: <Gated id="zz99" /> has no docs-gated/sections/zz99.mdx',
    ]);
    expect(checkPublicPage(src, "x.mdx", { ...gated, present: false })).toEqual([]);
  });
});

// Catches: the build disagreeing with the sidebar (fumadocs reads real YAML) about a hidden or
// link-out page, or search losing the end of a title, when a value has a quote or `#` in it.
describe("frontmatter", () => {
  it("reads values as YAML does: quotes, escapes and trailing comments", () => {
    const fm = frontmatter(
      [
        "---",
        "hidden: true # for now",
        'url: "" # served here',
        'title: "Filter by \\"urgent\\" #priority" # note',
        "description: 'It''s here' # note",
        "keywords: C#, F#",
        "---",
      ].join("\n")
    );
    expect(fm).toEqual({
      hidden: "true",
      url: "",
      title: 'Filter by "urgent" #priority',
      description: "It's here",
      keywords: "C#, F#",
    });
  });
});

describe("prepareGatedContent", () => {
  const dirs: string[] = [];
  afterEach(() => {
    delete process.env.DOCS_GATED_DIR;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup(files: Record<string, string>) {
    const root = mkdtempSync(path.join(tmpdir(), "gated-"));
    dirs.push(root);
    const src = path.join(root, "docs-gated");
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
      writeFileSync(path.join(src, file), body);
    }
    process.env.DOCS_GATED_DIR = src;
    return path.join(root, "app");
  }
  const page = (fm: string) => `---\n${fm}\n---\nbody\n`;
  const options = {
    publicPages: ["queues", "tasks/overview", "hidden-page"],
    navPages: ["queues", "tasks/overview"],
  };

  it("copies pages and sections and checks them", () => {
    const app = setup({
      "beta/thing.mdx": page("title: T\nflag: hasDocsPanel\nafter: queues"),
      "sections/ab12.mdx": page("flag: hasDocsPanel"),
    });
    const content = prepareGatedContent(app, options);
    expect(content).toMatchObject({
      present: true,
      pages: ["beta/thing"],
      sections: ["ab12"],
      errors: [],
    });
    expect(readFileSync(path.join(app, ".generated/gated/sections/ab12.mdx"), "utf8")).toContain(
      "body"
    );
  });

  it("refuses unknown flags, named section ids, missing titles and pages not after a sidebar page", () => {
    const app = setup({
      "a.mdx": page("title: A\nflag: hasAiAccess\nafter: queues"),
      "b.mdx": page("flag: hasDocsPanel\nafter: nope"),
      "c.mdx": page("title: C\nflag: hasDocsPanel\nafter: hidden-page"),
      "d.mdx": page("title: D\nflag: hasDocsPanel\nsection: Documentation"),
      "sections/private-feature.mdx": page("flag: hasDocsPanel"),
    });
    const { errors } = prepareGatedContent(app, options);
    expect(errors.join("\n")).toMatch(/a\.mdx: flag must be one of hasDocsPanel/);
    expect(errors.join("\n")).toMatch(/b\.mdx: a gated page needs a `title`/);
    expect(errors.join("\n")).toMatch(/b\.mdx: `after` must be a page in the sidebar .*got nope/);
    expect(errors.join("\n")).toMatch(
      /c\.mdx: `after` must be a page in the sidebar .*got hidden-page/
    );
    expect(errors.join("\n")).toMatch(/d\.mdx: `after` must be a page in the sidebar .*got none/);
    expect(errors.join("\n")).toMatch(/private-feature\.mdx: a section id is 4 to 8/);
  });

  // Catches: a gated URL that redirects (lib/fallback-redirect.ts) instead of a plain 404, which
  // would hide the page from flagged readers and tell everyone else it is special.
  it("refuses a page whose URL is a public page or folder in any case", () => {
    const fm = "title: T\nflag: hasDocsPanel\nafter: queues";
    const app = setup({ "Queues.mdx": page(fm), "tasks.mdx": page(fm) });
    expect(prepareGatedContent(app, options).errors).toEqual([
      "docs-gated/Queues.mdx: /Queues is a public page or folder (ignoring case)",
      "docs-gated/tasks.mdx: /tasks is a public page or folder (ignoring case)",
    ]);
  });

  it("copies fixtures only when asked", () => {
    const app = setup({
      "fixtures/sections/fx01.mdx": page("flag: hasDocsPanel"),
      "fixtures/public/host.mdx": page("title: Host"),
    });
    expect(prepareGatedContent(app, options).sections).toEqual([]);
    const content = prepareGatedContent(app, { ...options, fixtures: true });
    expect(content.sections).toEqual(["fx01"]);
    expect(
      readFileSync(path.join(app, ".generated/gated-fixture-pages/host.mdx"), "utf8")
    ).toContain("Host");
  });

  it("is empty without a docs-gated directory", () => {
    const app = setup({});
    process.env.DOCS_GATED_DIR = path.join(app, "missing");
    expect(prepareGatedContent(app, options)).toEqual({
      present: false,
      pages: [],
      sections: [],
      errors: [],
    });
  });
});

describe("gated MDX", () => {
  const el = (tagName: string, properties = {}, children: Element["children"] = []): Element => ({
    type: "element",
    tagName,
    properties,
    children,
  });
  const gatedFile = "/app/.generated/gated/sections/ab12.mdx";
  const run = (children: Root["children"], file = gatedFile) => {
    const tree: Root = { type: "root", children };
    rehypeGated()(tree, new VFile({ path: file }));
    return tree;
  };
  const jsx = (name: string) => ({ type: "mdxJsxFlowElement", name, attributes: [], children: [] });

  // Catches: media in gated content, which the build would publish in public/, and a nested slot.
  it("refuses images, videos, iframes and <Gated>", () => {
    for (const node of [
      el("img", { src: "/x.png" }),
      jsx("img"),
      jsx("video"),
      el("source"),
      jsx("iframe"),
      jsx("Gated"),
      { ...jsx("Card"), attributes: [{ type: "mdxJsxAttribute", name: "img", value: "/x.png" }] },
    ])
      expect(() => run([node as never])).toThrow(/Gated content can't hold/);
    expect(() => run([jsx("Card") as never])).not.toThrow();
  });

  // Catches: type hovers in gated code, which would be published under /hovers.
  it("turns type hovers off for every gated code block", () => {
    const code = (lang: string, meta?: string) => ({
      type: "code" as const,
      lang,
      meta,
      value: "",
    });
    const tree: MdRoot = {
      type: "root",
      children: [code("ts"), code("typescript"), code("tsx", 'title="a.tsx"'), code("bash")],
    };
    remarkGated()(tree, new VFile({ path: gatedFile }));
    expect(tree.children.map((c) => (c as { meta?: string }).meta)).toEqual([
      "no-twoslash",
      "no-twoslash",
      'title="a.tsx" no-twoslash',
      "no-twoslash",
    ]);
    const pub: MdRoot = { type: "root", children: [code("ts")] };
    remarkGated()(pub, new VFile({ path: "/repo/docs/queues.mdx" }));
    expect((pub.children[0] as { meta?: string }).meta).toBeUndefined();
  });

  // Catches: npm fences in gated content left as one plain block instead of package manager tabs.
  it("turns npm fences into package manager tabs", () => {
    const tree: MdRoot = {
      type: "root",
      children: [{ type: "code", lang: "bash", value: "npm i -D @trigger.dev/build" }],
    };
    // With a gated file, as unified passes it: the plugin used to skip gated files.
    (remarkNpmTabs() as (tree: MdRoot, file: VFile) => void)(tree, new VFile({ path: gatedFile }));
    expect((tree.children[0] as { name?: string }).name).toBe("CodeGroup");
  });

  it("leaves public pages alone", () => {
    const tree = run([el("img", { src: "/x.png" })], "/repo/docs/queues.mdx");
    expect(tree.children).toHaveLength(1);
  });
});
