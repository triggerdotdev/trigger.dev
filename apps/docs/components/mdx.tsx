import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import * as mintlify from "./mintlify";
import { Mermaid } from "./mermaid";
import { CodeSample } from "./code-block";
import { DeployExample } from "./deploy-example";
import { TypeHover } from "./type-hover";
import { SdkType } from "./sdk-type";
import { DashboardFigure } from "./dashboard-figure";
import { DashboardAnchor } from "./dashboard-anchor";
import { Gated } from "./gated";
import { Heading } from "./heading";
import { withBase } from "@/lib/base-path";
import { personalizationEnabled, productionDashboardOrigin } from "@/lib/dashboard-link";

const components = {
  ...defaultMdxComponents,
  ...mintlify,
  Mermaid,
  // Type hover popups on SDK code samples (lib/twoslash.ts, lib/rehype-code-weight.ts).
  TypeHover,
  SdkType,
  // Dashboard screens drawn in code (lib/dashboard-figures.ts).
  DashboardFigure,
  pre: CodeSample,
  // Added after example repo cards by lib/remark-deploy-example.ts.
  DeployExample,
  // A gated section's place in a page (lib/gated-content.ts), filled in the browser.
  Gated,
  // Dashboard links land in the signed-in reader's own project.
  a: ({ href, ...props }: ComponentProps<"a">) =>
    personalizationEnabled && href?.startsWith(productionDashboardOrigin) ? (
      <DashboardAnchor href={href} {...props} />
    ) : (
      <defaultMdxComponents.a href={href} {...props} />
    ),
  // Headings with a copy-link button that adds no text to the heading (components/heading.tsx).
  h1: (props: ComponentProps<"h1">) => <Heading as="h1" {...props} />,
  h2: (props: ComponentProps<"h2">) => <Heading as="h2" {...props} />,
  h3: (props: ComponentProps<"h3">) => <Heading as="h3" {...props} />,
  h4: (props: ComponentProps<"h4">) => <Heading as="h4" {...props} />,
  h5: (props: ComponentProps<"h5">) => <Heading as="h5" {...props} />,
  h6: (props: ComponentProps<"h6">) => <Heading as="h6" {...props} />,
  // Mintlify accepts these aliases or unknown names without failing.
  Warn: mintlify.Warning,
  // Markdown images always carry alt text (possibly empty); a JSX <img> without one is decorative.
  img: ({ src, alt = "", ...props }: ComponentProps<"img">) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={withBase(typeof src === "string" ? src : undefined)}
      alt={alt}
      loading="lazy"
      {...props}
    />
  ),
  video: ({ src, ...props }: ComponentProps<"video">) => (
    // oxlint-disable-next-line jsx-a11y/media-has-caption -- The MDX videos are silent screen recordings; a <track> written in the MDX passes through as a child.
    <video src={withBase(src)} {...props} />
  ),
  source: ({ src, ...props }: ComponentProps<"source">) => (
    <source src={withBase(src)} {...props} />
  ),
} satisfies MDXComponents;

// Snippet .jsx files (feature-status.jsx) use Mintlify components as globals, as Mintlify allows.
Object.assign(globalThis, mintlify);

export function getMDXComponents(extra?: MDXComponents): MDXComponents {
  return { ...components, ...extra };
}

export const useMDXComponents = getMDXComponents;
