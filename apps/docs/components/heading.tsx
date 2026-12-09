"use client";

import { buttonVariants } from "fumadocs-ui/components/ui/button";
import { CopyCheckIcon, LinkIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef } from "react";

type Level = "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

/**
 * Fumadocs' `Heading` (fumadocs-ui/components/heading) with the same markup and classes, except the
 * copy-link button is named with `aria-label` instead of an `sr-only` span. The span put
 * "Copy Anchor Link" in every heading's text, which crawlers and text extractors read as part of
 * the heading. `aria-labelledby` names the heading from its link alone, so screen readers don't add
 * the button's label to the heading either.
 */
export function Heading<T extends Level>({
  as,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<T>, "as"> & { as: T }) {
  const As = as as Level;
  const [copied, setCopied] = useState(false);
  const timeout = useRef<number | undefined>(undefined);
  const labelId = useId();
  useEffect(() => () => window.clearTimeout(timeout.current), []);

  if (!props.id) return <As className={className} {...props} />;

  const onCopy = () => {
    const url = new URL(window.location.href);
    url.hash = props.id!;
    void navigator.clipboard.writeText(url.href).then(() => {
      window.clearTimeout(timeout.current);
      setCopied(true);
      timeout.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <As
      aria-labelledby={labelId}
      {...props}
      className={["group/heading flex scroll-m-28 flex-row items-center gap-1", className]
        .filter(Boolean)
        .join(" ")}
    >
      <a id={labelId} data-card="" href={`#${props.id}`}>
        {props.children}
      </a>
      <button
        type="button"
        aria-live="polite"
        aria-label={copied ? "Copied link to this section" : "Copy link to this section"}
        className={`${buttonVariants({ variant: "ghost", size: "icon-xs" })} not-prose shrink-0 text-fd-muted-foreground opacity-0 transition-opacity group-hover/heading:opacity-100 focus-visible:opacity-100`}
        onClick={onCopy}
      >
        {copied ? <CopyCheckIcon aria-hidden /> : <LinkIcon aria-hidden />}
      </button>
    </As>
  );
}
