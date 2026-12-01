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
import { unstable_isUnrecognizedActionError, usePathname } from "next/navigation";
import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/notebook/page";
import { EmbedFrame } from "@/components/embed";
import { gatedPageView, withGatedPages, withGatedTabs, type GatedNavItem } from "@/lib/gated-view";
import { loadGated } from "@/lib/gated-action";
import { fetchGated, hasSignedInHint, useReader, withGrant } from "@/lib/reader";

// Gated docs in the browser (lib/gated-content.ts), asked for with the reader's grant after the
// page loads, so the static HTML, and everyone without the flag, never has them: the sidebar entries
// from /api/gated/nav, page and section bodies from the loadGated server action, rendered on the
// server with the public pages' MDX components.

type Loaded = Exclude<Awaited<ReturnType<typeof loadGated>>, "refused" | null>;
type GatedSection = Pick<Loaded, "body">;
type GatedPageData = Extract<Loaded, { title: string }>;

/** Gives up on a slow answer, as fetchGated does, so a page shows its 404 instead of a skeleton. */
const within10s = <T,>(p: Promise<T>) =>
  Promise.race([p, new Promise<null>((done) => setTimeout(() => done(null), 10_000))]);

function ask(kind: "nav" | "page" | "section", id: string): Promise<unknown> {
  if (kind === "nav") return fetchGated("nav").then((res) => (res?.ok ? res.json() : null));
  return within10s(
    withGrant(
      (grant) => loadGated(grant, kind, id),
      (a) => a === "refused"
    )
  ).then((a) => (a === "refused" ? null : a), reloadIfRedeployed);
}

const RELOADED = "trigger-docs:reloaded";

/** A deploy since this page loaded retires its action ids. Reload into the new build, keeping the
 * skeleton meanwhile; at most once a minute, so a rollout serving both builds can't loop. */
function reloadIfRedeployed(error: unknown): Promise<never> {
  if (unstable_isUnrecognizedActionError(error)) {
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED)) > 60_000) {
        sessionStorage.setItem(RELOADED, String(Date.now()));
        location.reload();
        return new Promise(() => {});
      }
    } catch {}
  }
  return Promise.reject(error);
}

/** The gated answer for this reader: undefined until it comes, null if it found nothing. */
function useGated<T>(kind: "nav" | "page" | "section", id = ""): T | null | undefined {
  const reader = useReader();
  const flags = reader.kind === "signed-in" ? reader.docsFlags.join() : "";
  const key = `${flags} ${kind} ${id}`;
  const [got, setGot] = useState<{ key: string; data: T | null }>();
  useEffect(() => {
    if (!flags) return;
    let live = true;
    ask(kind, id)
      .catch(() => null)
      .then((data) => live && setGot({ key, data: data as T | null }));
    return () => {
      live = false;
    };
  }, [kind, id, flags, key]);
  // Keyed, so another URL or reader never shows the last answer while its own loads.
  return got?.key === key ? got.data : undefined;
}

// The site marks gated content as a private beta here, in the callout "tip" tone (app/global.css),
// and authors never write the note themselves.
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
  const section = useGated<GatedSection>("section", id);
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
        <div>{section.body}</div>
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

const decodePath = (p: string) => {
  try {
    return decodeURIComponent(p);
  } catch {
    return p; // a malformed escape can't name a gated page; it stays a 404
  }
};

function useGatedPage() {
  const reader = useReader();
  const path = usePathname().replace(/^\/embed(?=\/)/, "");
  // usePathname keeps percent escapes; gated pages are keyed by their file names.
  const page = useGated<GatedPageData>("page", decodePath(path.slice(1)));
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
    <DocsPage toc={page?.toc ?? []}>
      {page ? (
        <>
          <header className="flex flex-col gap-2 border-b pb-6">
            <DocsTitle>{page.title}</DocsTitle>
            {page.description && (
              <DocsDescription className="mb-0">{page.description}</DocsDescription>
            )}
            <PrivateBetaBadge />
          </header>
          <DocsBody>{page.body}</DocsBody>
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
              <DocsBody>{page.body}</DocsBody>
            </>
          ) : (
            <Skeleton />
          )}
        </article>
      )}
    </EmbedFrame>
  );
}
