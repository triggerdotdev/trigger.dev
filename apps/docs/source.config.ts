import { defineCollections, defineConfig, defineDocs } from "fumadocs-mdx/config";
import { pageSchema } from "fumadocs-core/source/schema";
import { remarkMdxMermaid } from "fumadocs-core/mdx-plugins/remark-mdx-mermaid";
import { z } from "zod";
import { remarkMintlify } from "./lib/remark-mintlify";
import { remarkNpmTabs } from "./lib/remark-npm-tabs";
import { remarkDeployExample } from "./lib/remark-deploy-example";
import { remarkTaskTest, TASK_TEST_ATTR, TASK_TEST_META } from "./lib/remark-task-test";
import { triggerDark, triggerLight } from "./lib/shiki-themes";
import { headingSlugger } from "./lib/slug";
import { twoslashTransformers } from "./lib/twoslash";
import { rehypeCodeDefaultOptions } from "fumadocs-core/mdx-plugins/rehype-code";
import { rehypeLazyHovers, rehypeTokenClasses } from "./lib/rehype-code-weight";
import { rehypeHiddenToc } from "./lib/rehype-hidden-toc";
import { rehypeGated, remarkGated } from "./lib/rehype-gated";
import { DOCS_FLAGS } from "./lib/gated-flags";

const sluggers = new WeakMap<object, (text: string) => string>();

// Builds: each page's compiled body is its own chunk (see `async` below).
const lazyBodies = process.env.NODE_ENV !== "development";

// Public docs pages in `dir`. Options stay inline: defineDocs infers the page type from them.
const publicDocs = (dir: string) =>
  defineDocs({
    dir,
    docs: {
      // Builds: each page's compiled body is its own chunk, loaded when the page renders. Eager bodies
      // put every page into one huge chunk that each route and build worker had to load.
      // Dev: eager. Turbopack dev builds every lazy chunk on the first request, and 430 of them
      // took twice as long as one big chunk. Read bodies through loadPage (lib/source.ts).
      async: lazyBodies,
      files: ["**/*.mdx", "!snippets/**", "!node_modules/**"],
      schema: pageSchema.extend({
        sidebarTitle: z.string().optional(),
        openapi: z.string().optional(),
        hidden: z.boolean().optional(),
        noindex: z.boolean().optional(),
        url: z.string().optional(),
        mode: z.string().optional(),
        tag: z.string().optional(),
        flag: z
          .never({
            error: "`flag` pages live in docs-gated/ (lib/gated-content.ts), not the public tree",
          })
          .optional(),
      }),
      // Static markdown (JSX kept as source); lib/source.ts inlines snippets for agents. A <Gated>
      // slot has nothing in it for agents, so it is left out.
      postprocess: {
        includeProcessedMarkdown: {
          output: "string" as const,
          headingIds: false,
          filterElement: (node: { type: string; name?: string | null }) =>
            !(node.type === "mdxJsxFlowElement" && node.name === "Gated"),
        },
      },
    },
  });

// Content is read in place from trigger.dev/docs; snippets are compiled only when imported.
export const docs = publicDocs("../../docs");

// Gated pages and sections, copied from docs-gated/ by lib/gated-content.ts. Only the server reads
// them (lib/gated.ts): /api/gated/nav and the loadGated server action, which renders them per request.
export const gated = defineCollections({
  type: "doc",
  dir: ".generated/gated",
  async: lazyBodies,
  schema: z.object({
    title: z.string().optional(),
    sidebarTitle: z.string().optional(),
    description: z.string().optional(),
    flag: z.enum(DOCS_FLAGS),
    // The sidebar page (a docs.json path) a gated page is listed right after.
    after: z.string().optional(),
    // Optional sidebar section heading grouping gated pages placed after the same `after` page.
    group: z.string().optional(),
    // Optional sort order among gated pages sharing the same `after` page.
    order: z.number().optional(),
  }),
});

// Public pages that hold the leak check's fixture sections (docs-gated/fixtures/public). Empty
// unless the build sets DOCS_GATED_FIXTURES=1.
export const gatedFixturePages = publicDocs(".generated/gated-fixture-pages");

export default defineConfig({
  mdxOptions: {
    // Snippets are rendered by other pages without props, so components come from a provider.
    providerImportSource: "docs-mdx-components", // alias in next.config.mjs
    remarkPlugins: (v) => [
      remarkNpmTabs,
      remarkMintlify,
      // After the tabs on purpose: its commands stay npm. An example can pin a package manager
      // (Corepack then refuses yarn or pnpm in it); npm runs in every example.
      remarkDeployExample,
      remarkTaskTest,
      remarkMdxMermaid,
      ...v,
      // Last, so it sees every code block: gated code gets no type hovers.
      remarkGated,
    ],
    // Heading ids as the previous site made them, so existing deep links keep working.
    remarkHeadingOptions: {
      slug(root, _heading, text) {
        let slug = sluggers.get(root);
        if (!slug) sluggers.set(root, (slug = headingSlugger()));
        return slug(text);
      },
    },
    // Images stay plain <img> tags; the img component adds the /docs base path.
    remarkImageOptions: false,
    // After rehype-code: token classes first, so popup HTML gets them too.
    rehypePlugins: [rehypeTokenClasses, rehypeGated, rehypeLazyHovers, rehypeHiddenToc],
    rehypeCodeOptions: {
      themes: { light: triggerLight, dark: triggerDark },
      fallbackLanguage: "text",
      // Fumadocs' attributes, plus the "Test in dashboard" path from lib/remark-task-test.ts.
      parseMetaString(meta, node, tree) {
        const attrs = rehypeCodeDefaultOptions.parseMetaString?.(meta, node, tree) ?? {};
        const test = TASK_TEST_META.exec(meta)?.[1];
        return test ? { ...attrs, [TASK_TEST_ATTR]: test } : attrs;
      },
      transformers: [...(rehypeCodeDefaultOptions.transformers ?? []), ...twoslashTransformers()],
    },
  },
});
