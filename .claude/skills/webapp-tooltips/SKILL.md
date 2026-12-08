---
name: webapp-tooltips
description: Use when adding or changing a tooltip in the webapp (apps/webapp), including `SimpleTooltip`, `InfoIconTooltip`, `Tooltip`/`TooltipProvider`, a `Button`'s `tooltip` prop, a `TableHeaderCell` `tooltip`, or `DefinitionTip`. Covers when a tooltip opens instantly or after a delay, and when its content may be hovered.
allowed-tools: Read, Edit, Glob, Grep
---

# Webapp tooltips

All tooltips come from `apps/webapp/app/components/primitives/Tooltip.tsx`. Don't import `@radix-ui/react-tooltip` directly. The shared components already follow the three rules below, so most tooltips need no extra props.

## The rules

1. **Content with no action is not hoverable.** If the content has no link, button, copy control or other action, and doesn't scroll, the tooltip closes as soon as the pointer leaves the trigger. It can't cover what's underneath, and a pointer passing by doesn't keep it open. This is the default (`disableHoverableContent` is on). Only content that holds an action opts out with `disableHoverableContent={false}`, so the pointer can reach the action. Scrollable content (a `max-h-*` with `overflow-y-auto`/`overflow-auto`) counts as interactive too: the pointer has to reach it to scroll, so it opts out the same way.
2. **An intentional indicator opens instantly.** A trigger that tells the user a tooltip is there, such as an info "i" icon, a "?" icon or a dotted/dashed underline, uses no delay: `delayDuration={0}`.
   - **Exception: the collapsed side menu.** Tooltips that label items in the collapsed (icon-only) side menu open instantly too (`delayDuration={0}`, or `isCollapsed ? 0 : 500` when the tooltip also shows in the expanded menu). The icon-only menu is itself the indicator.
3. **Everything else waits 500ms.** A tooltip with no visual hint that it exists (table cells, truncated text, buttons, badges) opens after 500ms, so it doesn't pop up while the pointer is passing through. This is the default, so don't set a delay.

## Defaults

| Component | Hoverable content | Open delay |
| --- | --- | --- |
| `TooltipProvider` (and so `Tooltip`, which inherits from it) | off | 500ms |
| `SimpleTooltip` | off | 500ms |
| `InfoIconTooltip` | off | 0 (rule 2) |
| `Button` / `LinkButton` `tooltip` | off | 500ms (`tooltipDelay` overrides) |
| `TableHeaderCell` `tooltip` (renders `InfoIconTooltip`) | off (`disableTooltipHoverableContent`) | 0 |
| `DefinitionTip` (dashed underline) | off | 0 |
| `MiddleTruncate` | off (`disableTooltipHoverableContent`) | 500ms (`tooltipDelay` overrides) |

## Examples

```tsx
// Rule 3: no extra props.
<SimpleTooltip button={<span className="truncate">{name}</span>} content={name} />
<Button variant="minimal/small" tooltip="Copy" LeadingIcon={ClipboardIcon} />

// Rule 2: prefer InfoIconTooltip for an "i" icon, it has no delay already.
<InfoIconTooltip content="How many runs can execute at once." />

// Rule 2 with any other indicator trigger: set the delay to 0.
<SimpleTooltip
  delayDuration={0}
  button={<QuestionMarkIcon className="size-4 text-text-dimmed" />}
  content="What is a run?"
/>
<SimpleTooltip
  delayDuration={0}
  button={<span className="underline decoration-dotted underline-offset-2">3 IPs</span>}
  content={ipList}
/>

// Rule 1 opt-out: the content holds a link, so it must stay hoverable.
<InfoIconTooltip
  disableHoverableContent={false}
  content={<TextLink to={docsPath("idempotency")}>Read docs</TextLink>}
/>
<TableHeaderCell
  disableTooltipHoverableContent={false}
  tooltip={
    <LinkButton to={docsPath("v3/triggering")} variant="docs/small">
      Read docs
    </LinkButton>
  }
>
  TTL
</TableHeaderCell>

// Rule 1 opt-out: the tooltip body is height-capped and scrolls, so it must stay hoverable.
<MiddleTruncate
  text={longValue}
  tooltipContentClassName="max-h-64 overflow-y-auto"
  disableTooltipHoverableContent={false}
/>
```

## Checklist

- Don't add `disableHoverableContent` or a 500ms delay by hand; they're the defaults.
- Set `disableHoverableContent={false}` (or `disableTooltipHoverableContent={false}` on `TableHeaderCell` and `MiddleTruncate`) only when the content has an action or scrolls. Content rendered by a helper component counts too: check it for `CopyButton`, `ClipboardField`, `TextLink`, `LinkButton`, `Button` or a default "Read docs" link (e.g. `MachineTooltipInfo`), and for a `max-h-*` + `overflow-*-auto` container.
- Set `delayDuration={0}` only when the trigger itself is an indicator (info icon, "?" icon, dotted or dashed underline), or for a collapsed side menu tooltip.
- When building a `Tooltip` by hand, wrap it in `TooltipProvider` from `primitives/Tooltip`, which carries both defaults.
