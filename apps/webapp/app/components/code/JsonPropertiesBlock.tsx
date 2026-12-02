import { ChevronRightIcon } from "@heroicons/react/20/solid";
import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { useSearchParams } from "~/hooks/useSearchParam";
import { cn } from "~/utils/cn";
import { Badge } from "../primitives/Badge";
import SegmentedControl from "../primitives/SegmentedControl";
import { SimpleTooltip } from "../primitives/Tooltip";
import { CodeBlock } from "./CodeBlock";
import {
  hasUnpackedString,
  type JsonNode,
  parseTree,
  PROPERTIES_VIEW_PARAM,
} from "./jsonProperties";

const VIEW_OPTIONS = [
  { value: "pretty", label: "Pretty", tooltip: "Unpack JSON stored as text into a tree" },
  { value: "raw", label: "Raw", tooltip: "Show the properties as they were recorded" },
];

type JsonPropertiesBlockProps = {
  /** JSON text, as stored on the span */
  code: string;
  /** Title shown in the header row */
  rowTitle: ReactNode;
  maxLines?: number;
};

/**
 * Span properties with a Pretty / Raw toggle, kept in the URL. Pretty unpacks JSON that was
 * stored as a string (for example a webhook body) into a collapsible tree.
 */
export function JsonPropertiesBlock({ code, rowTitle, maxLines = 20 }: JsonPropertiesBlockProps) {
  const { value, replace } = useSearchParams();
  const tree = useMemo(() => parseTree(code), [code]);
  const view = value(PROPERTIES_VIEW_PARAM) === "raw" ? "raw" : "pretty";
  const showTree = tree !== undefined && view === "pretty";

  return (
    <CodeBlock
      rowTitle={
        tree ? (
          <span className="flex items-center gap-2">
            <span>{rowTitle}</span>
            <SegmentedControl
              name="properties-view"
              ariaLabel="Properties view"
              variant="secondary/small"
              value={view}
              options={VIEW_OPTIONS}
              onChange={(next) =>
                replace({ [PROPERTIES_VIEW_PARAM]: next === "raw" ? "raw" : undefined })
              }
            />
          </span>
        ) : (
          rowTitle
        )
      }
      code={code}
      maxLines={maxLines}
      showLineNumbers={false}
      showCopyButton
      showTextWrapping={!showTree}
      showOpenInModal
    >
      {showTree ? <JsonTree node={tree} /> : undefined}
    </CodeBlock>
  );
}

const AUTO_EXPAND_MAX_CHILDREN = 20;

function JsonTree({ node }: { node: JsonNode }) {
  const autoExpandDepth = hasUnpackedString(node) ? 3 : 2;
  return (
    <div className="font-mono leading-relaxed" translate="no">
      <TreeNode node={node} depth={0} autoExpandDepth={autoExpandDepth} isLast />
    </div>
  );
}

function TreeNode({
  name,
  node,
  depth,
  autoExpandDepth,
  isLast,
}: {
  name?: string;
  node: JsonNode;
  depth: number;
  autoExpandDepth: number;
  isLast: boolean;
}) {
  const count =
    node.kind === "array" ? node.items.length : node.kind === "object" ? node.entries.length : 0;
  // Large nodes start closed so a big payload doesn't render thousands of rows up front.
  // shortcut: an opened node renders every child; add paging if users open huge arrays.
  const [open, setOpen] = useState(
    depth === 0 || (depth < autoExpandDepth && count <= AUTO_EXPAND_MAX_CHILDREN)
  );
  const comma = isLast ? null : <span className="text-code-foreground">,</span>;
  const label =
    name !== undefined ? (
      <>
        <span className="text-code-object-key">{JSON.stringify(name)}</span>
        <span className="text-code-foreground">: </span>
      </>
    ) : null;

  if (node.kind === "primitive") {
    return (
      <div className="whitespace-pre-wrap break-all pl-4">
        {label}
        <PrimitiveValue value={node.value} />
        {comma}
      </div>
    );
  }

  const isArray = node.kind === "array";
  const [openBracket, closeBracket] = isArray ? ["[", "]"] : ["{", "}"];

  if (count === 0) {
    return (
      <div className="pl-4">
        {label}
        <span className="text-code-foreground">
          {openBracket}
          {closeBracket}
        </span>
        {comma}
      </div>
    );
  }

  const summary = isArray
    ? `${count} ${count === 1 ? "item" : "items"}`
    : `${count} ${count === 1 ? "key" : "keys"}`;

  return (
    <div>
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="group flex min-w-0 items-start rounded-sm text-left hover:bg-background-hover focus-custom"
        >
          <ChevronRightIcon
            className={cn(
              "mt-[0.2em] size-4 shrink-0 text-text-dimmed transition-transform group-hover:text-text-bright",
              open && "rotate-90"
            )}
          />
          <span className="min-w-0 break-all">
            {label}
            <span className="text-code-foreground">{openBracket}</span>
            {!open && (
              <>
                <span className="px-1 text-text-dimmed">{summary}</span>
                <span className="text-code-foreground">{closeBracket}</span>
                {comma}
              </>
            )}
          </span>
        </button>
        {node.fromString && (
          <SimpleTooltip
            asChild
            button={
              <Badge variant="extra-small" className="mt-0.5 font-sans">
                JSON string
              </Badge>
            }
            content="Stored as text and unpacked here. Switch to Raw to see the original."
            disableHoverableContent
          />
        )}
      </div>
      {open && (
        <>
          <div className="ml-2 border-l border-grid-dimmed pl-2">
            {isArray
              ? node.items.map((child, index) => (
                  <TreeNode
                    key={index}
                    node={child}
                    depth={depth + 1}
                    autoExpandDepth={autoExpandDepth}
                    isLast={index === node.items.length - 1}
                  />
                ))
              : node.entries.map(([key, child], index) => (
                  <TreeNode
                    key={key}
                    name={key}
                    node={child}
                    depth={depth + 1}
                    autoExpandDepth={autoExpandDepth}
                    isLast={index === node.entries.length - 1}
                  />
                ))}
          </div>
          <div className="pl-4">
            <span className="text-code-foreground">{closeBracket}</span>
            {comma}
          </div>
        </>
      )}
    </div>
  );
}

function PrimitiveValue({ value }: { value: null | boolean | number | string }) {
  if (value === null) return <span className="text-code-keyword">null</span>;
  if (typeof value === "boolean") return <span className="text-code-builtin">{String(value)}</span>;
  if (typeof value === "number") return <span className="text-code-builtin">{value}</span>;
  return <span className="text-code-string">{JSON.stringify(value)}</span>;
}
