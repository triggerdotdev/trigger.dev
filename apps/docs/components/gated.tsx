"use client";

import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/notebook/page";
import { EmbedFrame } from "@/components/embed";
import { gatedPageView, withGatedPages, withGatedTabs, type GatedNavItem } from "@/lib/gated-view";
import { fetchGated, hasSignedInHint, useReader } from "@/lib/reader";

// Gated docs in the browser (lib/gated-content.ts): fetched from /api/gated with the reader's
// grant after the page loads, so the static HTML, and everyone without the flag, never has them.
// The HTML comes from our own MDX, compiled by lib/rehype-gated.ts with components refused.

type GatedPageData = { title: string; description: string | null; html: string };

/** The gated response at `path` for this reader: undefined until it answers, null if it found nothing. */
function useGated<T>(path: string): T | null | undefined {
  const reader = useReader();
  const flags = reader.kind === "signed-in" ? reader.docsFlags.join() : "";
  const key = `${flags} ${path}`;
  const [got, setGot] = useState<{ key: string; data: T | null }>();
  useEffect(() => {
    if (!flags) return;
    let live = true;
    fetchGated(path)
      .then((res) => (res?.ok ? (res.json() as Promise<T>) : null))
      .catch(() => null)
      .then((data) => live && setGot({ key, data }));
    return () => {
      live = false;
    };
  }, [path, flags, key]);
  // Keyed, so another URL or reader never shows the last answer while its own loads.
  return got?.key === key ? got.data : undefined;
}

const Html = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;

// Gated MDX can't use components, so the site marks it as a private beta here, in the callout
// "tip" tone (app/global.css), and authors never write the note themselves.
const tone = {
  "--tone": "var(--callout-tip)",
  "--tint": "var(--callout-tip-tint)",
} as CSSProperties;

function PrivateBetaBadge() {
  return (
    <div
      style={tone}
      className="not-prose flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem] leading-snug"
    >
      {/* Pure --tone text is under 4.5:1 on the chip in dark mode; 30% foreground lifts it past 5:1 in both themes. */}
      <span className="rounded bg-[color-mix(in_srgb,var(--tone)_14%,transparent)] px-1.5 py-px text-[0.75rem] font-medium text-[color-mix(in_srgb,var(--tone)_70%,var(--color-fd-foreground))]">
        Private beta
      </span>
      <span className="text-fd-muted-foreground">
        Visible to your organization while this feature is in private beta
      </span>
    </div>
  );
}

/** `<Gated id="..." />` in a page: the section's content for readers whose flags open it. */
export function Gated({ id }: { id: string }) {
  const section = useGated<{ html: string }>(`section/${encodeURIComponent(id)}`);
  if (!section) return null;
  return (
    <section
      aria-label="Private beta"
      style={tone}
      className="my-6 overflow-hidden rounded-lg border border-[color-mix(in_srgb,var(--tone)_28%,transparent)]"
    >
      <div className="border-b border-[color-mix(in_srgb,var(--tone)_20%,transparent)] bg-(--tint) px-4 py-2">
        <PrivateBetaBadge />
      </div>
      <div className="px-4 [&>div>:first-child]:mt-4 [&>div>:last-child]:mb-4">
        <Html html={section.html} />
      </div>
    </section>
  );
}

/** The docs layout, with the gated pages the reader's flags open placed in its sidebar tree and section tabs. */
export function GatedDocsLayout(props: ComponentProps<typeof DocsLayout>) {
  const items = useGated<GatedNavItem[]>("nav");
  const tree = useMemo(() => withGatedPages(props.tree, items ?? []), [props.tree, items]);
  const tabs = useMemo(
    () => (Array.isArray(props.tabs) ? withGatedTabs(props.tabs, items ?? []) : props.tabs),
    [props.tabs, items]
  );
  return <DocsLayout {...props} tree={tree} tabs={tabs} />;
}

const noSubscribe = () => () => {};

function useGatedPage() {
  const reader = useReader();
  const path = usePathname().replace(/^\/embed(?=\/)/, "");
  const page = useGated<GatedPageData>(`page${path}`);
  const hint = useSyncExternalStore(
    noSubscribe,
    () => hasSignedInHint(document.cookie),
    () => null
  );
  const view = gatedPageView(reader, hint, page);
  useEffect(() => {
    if (page) document.title = page.title;
  }, [page]);
  // "page" always has one; "wait" never does.
  return { view, page: page ?? null, path };
}

/** A neutral page while it isn't known yet whether this URL is a gated page or a 404. */
function Skeleton() {
  return (
    <div role="status" aria-label="Loading" className="flex animate-pulse flex-col gap-6">
      <div className="flex flex-col gap-3 border-b pb-6">
        <div className="h-8 w-1/2 rounded-md bg-fd-muted" />
        <div className="h-5 w-3/4 rounded-md bg-fd-muted" />
      </div>
      <div className="flex flex-col gap-3">
        {["w-full", "w-11/12", "w-full", "w-2/3"].map((w, i) => (
          <div key={i} className={`h-4 rounded bg-fd-muted ${w}`} />
        ))}
      </div>
    </div>
  );
}

/** The docs 404: the gated page at this URL when the reader's flags open one, else `children`. */
export function GatedPageOr({ children }: { children: ReactNode }) {
  const { view, page } = useGatedPage();
  if (view === "404") return children;
  return (
    <DocsPage toc={[]}>
      {page ? (
        <>
          <header className="flex flex-col gap-2 border-b pb-6">
            <DocsTitle>{page.title}</DocsTitle>
            {page.description && (
              <DocsDescription className="mb-0">{page.description}</DocsDescription>
            )}
            <PrivateBetaBadge />
          </header>
          <DocsBody>
            <Html html={page.html} />
          </DocsBody>
        </>
      ) : (
        <Skeleton />
      )}
    </DocsPage>
  );
}

/**
 * The docs panel's 404: as GatedPageOr, in the panel's frame. The frame tells the dashboard the
 * page's title, so it says nothing until the browser knows (never "Not found" for a gated page).
 */
export function EmbedGatedPageOr({ title, children }: { title: string; children: ReactNode }) {
  const { view, page, path } = useGatedPage();
  const shown = view === "wait" ? "" : (page?.title ?? title);
  return (
    <EmbedFrame title={shown} path={path}>
      {view === "404" ? (
        children
      ) : (
        <article className="mx-auto flex w-full max-w-[860px] flex-col gap-6 px-5 py-5">
          {page ? (
            <>
              <header className="flex flex-col gap-2 border-b pb-5">
                <DocsTitle className="text-2xl">{page.title}</DocsTitle>
                {page.description && (
                  <DocsDescription className="mb-0 text-base">{page.description}</DocsDescription>
                )}
                <PrivateBetaBadge />
              </header>
              <DocsBody>
                <Html html={page.html} />
              </DocsBody>
            </>
          ) : (
            <Skeleton />
          )}
        </article>
      )}
    </EmbedFrame>
  );
}
