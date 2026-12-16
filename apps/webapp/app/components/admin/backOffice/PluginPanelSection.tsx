import { Form, Link, useNavigation } from "@remix-run/react";
import type {
  AdminAction,
  AdminActionField,
  AdminPanel,
  AdminTone,
  AdminValue,
} from "@trigger.dev/plugins";
import { type ComponentProps, Fragment, useState } from "react";
import { InlineCode } from "~/components/code/InlineCode";
import { Badge } from "~/components/primitives/Badge";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { DateTime, RelativeDateTime } from "~/components/primitives/DateTime";
import { Dialog, DialogContent, DialogHeader, DialogTrigger } from "~/components/primitives/Dialog";
import { FormButtons } from "~/components/primitives/FormButtons";
import { FormError } from "~/components/primitives/FormError";
import { Header2, Header3 } from "~/components/primitives/Headers";
import { Hint } from "~/components/primitives/Hint";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { PaginationControls } from "~/components/primitives/Pagination";
import { Paragraph } from "~/components/primitives/Paragraph";
import * as Property from "~/components/primitives/PropertyTable";
import { Select, SelectItem } from "~/components/primitives/Select";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { TextArea } from "~/components/primitives/TextArea";
import { InfoIconTooltip, SimpleTooltip } from "~/components/primitives/Tooltip";
import { cn } from "~/utils/cn";
import { adminLinkHref } from "./adminLinks";

/** Form intents from a plugin are prefixed so they can't collide with the page's own. */
export const PLUGIN_INTENT_PREFIX = "plugin:";
export const PLUGIN_PANEL_SAVED_VALUE = "plugin-panel";

type FieldErrors = Record<string, string[] | undefined>;

/** The errors an action returned, and which action (intent and fixed values) they belong to. */
type PluginActionResult = { actionKey: string; errors: FieldErrors } | null;

/** Identifies one action on the page, so only its dialog shows its errors. */
function pluginActionKey(intent: string, values: Record<string, string> | undefined) {
  return `${intent}:${JSON.stringify(values ?? {})}`;
}

type Props = {
  panel: AdminPanel;
  /** Sent with each action so the host knows which plugin it is for. */
  pluginId?: string;
  result: PluginActionResult;
  /** Shown in green at the top of the section after an action of this section succeeded. */
  savedMessage?: string | null;
  isSubmitting: boolean;
  /**
   * A whole plugin page's section: a heading over a full-width table, as the admin lists are.
   * Otherwise a card, like the other sections on an organization's page.
   */
  plain?: boolean;
};

/** Renders a section a plugin describes: properties, a table with row actions, and actions. */
export function PluginPanelSection({
  panel,
  pluginId,
  result,
  savedMessage,
  isSubmitting,
  plain,
}: Props) {
  const actionProps = { pluginId, result, isSubmitting };
  const rowBackground = plain ? "bg-background-dimmed" : "bg-background-bright";

  return (
    <section
      className={cn(
        "flex min-w-0 flex-col gap-3",
        !plain && "rounded-md border border-grid-bright bg-background-bright p-4"
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center gap-1.5">
            <Header2>{panel.title}</Header2>
            {panel.info && <InfoIconTooltip content={panel.info} contentClassName="max-w-xs" />}
          </div>
          {panel.description && (
            <Paragraph variant="small" className="max-w-prose text-text-dimmed">
              {panel.description}
            </Paragraph>
          )}
        </div>
        {panel.actions.length > 0 && (
          <div className="flex shrink-0 items-center gap-2">
            {panel.actions.map((action) => (
              <PluginActionButton
                key={pluginActionKey(action.intent, action.values)}
                action={action}
                size="medium"
                {...actionProps}
              />
            ))}
          </div>
        )}
      </div>

      {panel.notice && (
        <Callout variant={panel.notice.tone === "warning" ? "warning" : "info"}>
          {panel.notice.text}
        </Callout>
      )}

      {savedMessage && (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 px-3 py-2">
          <Paragraph variant="small" className="text-green-500">
            {savedMessage}
          </Paragraph>
        </div>
      )}

      {panel.properties.length > 0 && (
        <Property.Table>
          {panel.properties.map((property) => (
            <Property.Item key={property.label}>
              <Property.Label>{property.label}</Property.Label>
              <Property.Value>
                <AdminValueView value={property.value} />
              </Property.Value>
            </Property.Item>
          ))}
        </Property.Table>
      )}

      {panel.table && (
        <RowCards table={panel.table} background={rowBackground} actionProps={actionProps} />
      )}

      {panel.table && (
        <div className={cn("hidden md:block", !plain && "-mx-4")}>
          <Table>
            <TableHeader>
              <TableRow>
                {panel.table.columns.map((column) => (
                  <TableHeaderCell
                    key={column.key}
                    alignment={column.align ?? "left"}
                    className={cn(column.wrap && wrapClassName)}
                  >
                    {column.label}
                  </TableHeaderCell>
                ))}
                {panel.table.rows.some((row) => row.actions?.length) && (
                  <TableHeaderCell hiddenLabel alignment="right">
                    Actions
                  </TableHeaderCell>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {panel.table.rows.length === 0 ? (
                <TableBlankRow colSpan={panel.table.columns.length + 1}>
                  <Paragraph variant="small" className="text-text-dimmed">
                    {panel.table.emptyText}
                  </Paragraph>
                </TableBlankRow>
              ) : (
                panel.table.rows.map((row) => (
                  <TableRow key={row.id}>
                    {panel.table!.columns.map((column) => (
                      <TableCell
                        key={column.key}
                        alignment={column.align ?? "left"}
                        className={cn(
                          column.wrap && wrapClassName,
                          // Right-aligned columns hold numbers: equal-width digits keep them lined up.
                          column.align === "right" && "tabular-nums"
                        )}
                      >
                        {row.cells[column.key] !== undefined && (
                          <AdminValueView value={row.cells[column.key]} inTable />
                        )}
                      </TableCell>
                    ))}
                    {panel.table!.rows.some((r) => r.actions?.length) && (
                      <TableCell alignment="right">
                        <div className="flex items-center justify-end gap-1">
                          {row.actions?.map((action) => (
                            <PluginActionButton
                              key={pluginActionKey(action.intent, action.values)}
                              action={action}
                              size="small"
                              quiet
                              {...actionProps}
                            />
                          ))}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          {panel.table.pagination && (
            <div className={cn("flex pt-3", !plain && "px-4")}>
              <PaginationControls
                currentPage={panel.table.pagination.page}
                totalPages={panel.table.pagination.totalPages}
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Below md a table's rows stack as cards, each column a labelled line, so a phone reads a row
 * without scrolling sideways. The table takes over from md up.
 */
function RowCards({
  table,
  background,
  actionProps,
}: {
  table: NonNullable<AdminPanel["table"]>;
  background: string;
  actionProps: Omit<ComponentProps<typeof PluginActionButton>, "action" | "size" | "quiet">;
}) {
  return (
    <div className="flex flex-col gap-2 md:hidden">
      {table.rows.length === 0 ? (
        <Paragraph variant="small" className="text-text-dimmed">
          {table.emptyText}
        </Paragraph>
      ) : (
        table.rows.map((row) => (
          <div
            key={row.id}
            className={cn(
              "flex flex-col gap-2 rounded-md border border-grid-bright p-3",
              background
            )}
          >
            <dl className="grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5">
              {table.columns
                .filter((column) => !isBlank(row.cells[column.key]))
                .map((column) => (
                  <Fragment key={column.key}>
                    <dt className="text-xs text-text-dimmed">{column.label}</dt>
                    <dd className="min-w-0 text-sm">
                      <AdminValueView value={row.cells[column.key]} />
                    </dd>
                  </Fragment>
                ))}
            </dl>
            {row.actions && row.actions.length > 0 && (
              <div className="flex flex-wrap items-center justify-end gap-1 border-t border-grid-bright pt-2">
                {row.actions.map((action) => (
                  <PluginActionButton
                    key={pluginActionKey(action.intent, action.values)}
                    action={action}
                    size="small"
                    quiet
                    {...actionProps}
                  />
                ))}
              </div>
            )}
          </div>
        ))
      )}
      {table.pagination && (
        <PaginationControls
          currentPage={table.pagination.page}
          totalPages={table.pagination.totalPages}
        />
      )}
    </div>
  );
}

/** A cell with nothing to show, left out of a row's card. */
function isBlank(value: AdminValue | undefined): boolean {
  if (value === undefined || value === "") return true;
  return typeof value === "object" && value.text === "" && !value.date && !value.secondary;
}

/** Wrapping columns break long text, even without spaces, instead of widening the table. */
const wrapClassName = "min-w-40 whitespace-normal [overflow-wrap:anywhere]";

const toneClasses: Record<AdminTone, string> = {
  default: "text-text-bright",
  dimmed: "text-text-dimmed",
  success: "text-success",
  warning: "text-warning",
  error: "text-error",
};

function AdminValueView({ value, inTable }: { value: AdminValue; inTable?: boolean }) {
  // Outside tables nothing limits a value's width, so long keys, ids and emails break anywhere.
  const breakClassName = inTable ? undefined : "[overflow-wrap:anywhere]";
  if (typeof value === "string")
    return <span className={cn("text-text-bright", breakClassName)}>{value}</span>;
  const tone = toneClasses[value.tone ?? "default"];
  let content = value.date ? (
    <span className={cn(tone, "whitespace-nowrap")}>
      {value.date.style === "relative" ? (
        <RelativeDateTime date={value.date.at} />
      ) : (
        <DateTime date={value.date.at} />
      )}
    </span>
  ) : value.badge ? (
    // Content-wide, not cell-wide. A toned badge (warning, dimmed) takes the tone's color, not blue.
    <Badge
      variant="small"
      className={cn(
        "w-fit",
        // Outside a table a long badge wraps rather than running out of its card.
        !inTable && "h-auto min-h-5 whitespace-normal py-0.5 [overflow-wrap:anywhere]",
        value.tone && tone
      )}
    >
      {value.text}
    </Badge>
  ) : value.code ? (
    // In a table a key or slug stays on one line; a dash is not a place to break it.
    <InlineCode
      variant="extra-small"
      className={cn(tone, inTable ? "text-nowrap" : breakClassName)}
    >
      {value.text}
    </InlineCode>
  ) : (
    <span className={cn(tone, breakClassName)}>{value.text}</span>
  );
  if (value.link) {
    content = (
      <Link
        to={adminLinkHref(value.link)}
        className="underline decoration-charcoal-500 underline-offset-2 transition-colors hover:decoration-text-bright focus-visible:focus-custom"
      >
        {content}
      </Link>
    );
  } else if (value.url && value.url.startsWith("https://")) {
    content = (
      <a
        href={value.url}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-charcoal-500 underline-offset-2 transition-colors hover:decoration-text-bright focus-visible:focus-custom"
      >
        {content}
      </a>
    );
  }
  if (value.tooltip) {
    content = (
      <SimpleTooltip button={content} buttonClassName="text-left" content={value.tooltip} />
    );
  }
  if (value.secondary) {
    return (
      <span className="flex flex-col">
        {content}
        <span className={cn("text-xs text-text-dimmed", breakClassName)}>{value.secondary}</span>
      </span>
    );
  }
  return content;
}

export type ActionButtonProps = {
  action: AdminAction;
  size: "small" | "medium";
  /** In table rows: a danger action shows as a plain button, and turns red in its dialog. */
  quiet?: boolean;
  pluginId?: string;
  result: PluginActionResult;
  isSubmitting: boolean;
};

function HiddenInputs({ action, pluginId }: { action: AdminAction; pluginId?: string }) {
  return (
    <>
      <input type="hidden" name="intent" value={`${PLUGIN_INTENT_PREFIX}${action.intent}`} />
      <input type="hidden" name="actionKey" value={pluginActionKey(action.intent, action.values)} />
      {pluginId !== undefined && <input type="hidden" name="plugin" value={pluginId} />}
      {Object.entries(action.values ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

/** A button that runs the action, straight away when it has no fields, otherwise in a dialog. */
export function PluginActionButton(props: ActionButtonProps) {
  const { action, size, quiet, pluginId, result, isSubmitting } = props;
  const direct = action.fields.length === 0 && !action.warning && !action.confirm;
  const actionKey = pluginActionKey(action.intent, action.values);
  const errors = result?.actionKey === actionKey ? result.errors : null;

  if (direct) {
    return (
      <Form method="post" className="flex flex-col items-end">
        <HiddenInputs action={action} pluginId={pluginId} />
        <Button type="submit" variant={triggerVariant(action, size, quiet)} disabled={isSubmitting}>
          {action.label}
        </Button>
        {errors && <FormError>{Object.values(errors).flat()[0]}</FormError>}
      </Form>
    );
  }
  return <ActionDialog {...props} actionKey={actionKey} errors={errors} />;
}

/** The button that runs an action or opens its dialog. */
function triggerVariant(action: AdminAction, size: "small" | "medium", quiet?: boolean) {
  return quiet && action.variant === "danger"
    ? (`secondary/${size}` as const)
    : (`${action.variant}/${size}` as const);
}

function ActionDialog({
  action,
  size,
  quiet,
  pluginId,
  isSubmitting,
  actionKey,
  errors,
}: ActionButtonProps & { actionKey: string; errors: FieldErrors | null }) {
  const [open, setOpen] = useState(action.open ?? false);
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(action.fields));
  const navigation = useNavigation();

  // Close once this dialog's submission comes back without errors for it. Adjusted during render,
  // so the dialog never paints open after its result has arrived.
  const mine = navigation.state !== "idle" && navigation.formData?.get("actionKey") === actionKey;
  const [wasMine, setWasMine] = useState(mine);
  if (mine !== wasMine) {
    setWasMine(mine);
    if (!mine && !errors) setOpen(false);
  }

  const fieldError = (field: string) => errors?.[field]?.[0];
  const unclaimed = errors
    ? Object.entries(errors).find(([name]) => !action.fields.some((f) => f.name === name))?.[1]?.[0]
    : undefined;
  const incomplete = action.fields.some((field) => {
    const value = values[field.name] ?? "";
    // Exact match, as the server validates it: "BAN " must not enable the button.
    if (field.mustEqual !== undefined) return value !== field.mustEqual;
    // A select only counts as empty when none of its options is the empty value.
    if (field.kind === "select" && field.options?.some((o) => o.value === "")) return false;
    return field.required !== false && value.trim() === "";
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setValues(initialValues(action.fields));
      }}
    >
      <DialogTrigger asChild>
        <Button variant={triggerVariant(action, size, quiet)} disabled={isSubmitting}>
          {action.label}
        </Button>
      </DialogTrigger>
      {/* Short windows: the fields scroll between the fixed title and buttons. dvh follows a phone's
          browser bars, and the fields' scroll doesn't chain to the page behind. */}
      <DialogContent className="max-h-[90dvh] max-w-md grid-rows-[auto_minmax(0,1fr)]">
        <DialogHeader>{action.label}</DialogHeader>
        <Form method="post" className="flex min-h-0 flex-col gap-4 pt-3">
          <HiddenInputs action={action} pluginId={pluginId} />
          <div className="-mx-4 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-1 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control">
            {action.warning && <Callout variant="warning">{action.warning}</Callout>}
            {action.description && (
              <Paragraph variant="small" className="text-text-dimmed">
                {action.description}
              </Paragraph>
            )}
            {fieldGroups(action.fields).map(({ group, fields }) => {
              const inputs = fields.map((field) => (
                <ActionFieldInput
                  key={field.name}
                  field={field}
                  value={values[field.name] ?? ""}
                  onChange={(value) => setValues((prev) => ({ ...prev, [field.name]: value }))}
                  error={fieldError(field.name)}
                />
              ));
              return group ? (
                <fieldset
                  key={`${group}-${fields[0]!.name}`}
                  className="flex flex-col gap-4 border-t border-grid-bright pt-4"
                >
                  <legend className="sr-only">{group}</legend>
                  <Header3 aria-hidden>{group}</Header3>
                  {inputs}
                </fieldset>
              ) : (
                inputs
              );
            })}
            <FormError>{unclaimed}</FormError>
          </div>
          <FormButtons
            confirmButton={
              <Button
                type="submit"
                variant={`${action.variant === "tertiary" ? "secondary" : action.variant}/medium`}
                disabled={isSubmitting || incomplete}
              >
                {action.label}
              </Button>
            }
          />
        </Form>
      </DialogContent>
    </Dialog>
  );
}

/** Runs of consecutive fields that share a group (or have none), in order. */
function fieldGroups(fields: AdminActionField[]) {
  const runs: { group?: string; fields: AdminActionField[] }[] = [];
  for (const field of fields) {
    const last = runs.at(-1);
    if (last && last.group === field.group) last.fields.push(field);
    else runs.push({ group: field.group, fields: [field] });
  }
  return runs;
}

function initialValues(fields: AdminActionField[]): Record<string, string> {
  return Object.fromEntries(fields.map((field) => [field.name, field.defaultValue ?? ""]));
}

function ActionFieldInput({
  field,
  value,
  onChange,
  error,
}: {
  field: AdminActionField;
  value: string;
  onChange(value: string): void;
  error: string | undefined;
}) {
  const id = `plugin-field-${field.name}`;
  return (
    <InputGroup className="max-w-full">
      {field.mustEqual !== undefined ? (
        <Paragraph variant="small/bright">
          Enter <InlineCode variant="small">{field.mustEqual}</InlineCode> to confirm:
        </Paragraph>
      ) : (
        <Label htmlFor={id}>
          {field.label}
          {field.required === false && field.kind !== "select" && (
            <span className="text-text-dimmed"> (optional)</span>
          )}
        </Label>
      )}
      {field.kind === "select" ? (
        <Select
          id={id}
          name={field.name}
          value={value}
          setValue={(next) => {
            if (typeof next === "string") onChange(next);
          }}
          items={field.options ?? []}
          variant="secondary/medium"
          dropdownIcon
          text={
            (field.options ?? []).find((o) => o.value === value)?.label ?? (
              <span className="text-text-dimmed">{field.placeholder ?? "Choose one"}</span>
            )
          }
        >
          {(field.options ?? []).map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </Select>
      ) : field.kind === "textarea" ? (
        <TextArea
          id={id}
          name={field.name}
          rows={3}
          placeholder={field.placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <Input
          id={id}
          name={field.name}
          type="text"
          placeholder={field.placeholder ?? field.mustEqual}
          autoComplete="off"
          fullWidth
          className={cn(field.name === "value" && "font-mono")}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {field.hint && <Hint>{field.hint}</Hint>}
      <FormError>{error}</FormError>
    </InputGroup>
  );
}
