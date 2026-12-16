import { getFormProps, getInputProps, useForm } from "@conform-to/react";
import { parseWithZod } from "~/utils/conform";
import {
  BookOpenIcon,
  ExclamationTriangleIcon,
  ShieldCheckIcon,
  TrashIcon,
} from "@heroicons/react/20/solid";
import { ShieldExclamationIcon } from "@heroicons/react/24/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { Form, useActionData, useFetcher } from "@remix-run/react";
import { type ActionFunction, type LoaderFunctionArgs, json } from "@remix-run/server-runtime";
import { useState } from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { PageBody, PageContainer } from "~/components/layout/AppLayout";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { McpClientName } from "~/components/mcp/McpClientName";
import { Badge } from "~/components/primitives/Badge";
import { Callout } from "~/components/primitives/Callout";
import { ClipboardField } from "~/components/primitives/ClipboardField";
import { DateTime } from "~/components/primitives/DateTime";
import { Dialog, DialogContent, DialogHeader, DialogTrigger } from "~/components/primitives/Dialog";
import { ExpiryDatePicker, type ExpiryPreset } from "~/components/ExpiryDatePicker";
import { Fieldset } from "~/components/primitives/Fieldset";
import { FormButtons } from "~/components/primitives/FormButtons";
import { FormError } from "~/components/primitives/FormError";
import { Hint } from "~/components/primitives/Hint";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { NavBar, PageAccessories, PageTitle } from "~/components/primitives/PageHeader";
import { Paragraph } from "~/components/primitives/Paragraph";
import { Select, SelectItem } from "~/components/primitives/Select";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableCellMenu,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { redirectWithSuccessMessage } from "~/models/message.server";
import { prisma } from "~/db.server";
import { extractClientIp } from "~/utils/extractClientIp.server";
import { mcpBlockingOrganizations } from "~/mcp/policy/mcpAccess.server";
import { logger } from "~/services/logger.server";
import { rbac } from "~/services/rbac.server";
import {
  type CreatedPersonalAccessToken,
  type ObfuscatedPersonalAccessToken,
  createPersonalAccessToken,
  getValidPersonalAccessTokens,
  isAllowedPersonalAccessTokenExpiry,
  type PersonalAccessTokenExpiryOption,
  personalAccessTokenExpiryOptions,
  revokePersonalAccessToken,
} from "~/services/personalAccessToken.server";
import { requireRecentMfa } from "~/services/mfa/mfaPolicy.server";
import { requireUserId } from "~/services/session.server";
import { staffBoundTokens } from "~/services/staffAccess.server";
import { apiKeyExpiryDay, apiKeyExpiryTimestamp } from "~/utils/apiKeyExpiry";
import { hasConnectionTypes, mcpClientKindLabel } from "~/utils/mcpClient";
import { docsPath, personalAccessTokensPath } from "~/utils/pathBuilder";

import { WhenAgentUnavailable } from "~/components/dashboard-agent/WhenAgentUnavailable";
import { pageMeta } from "~/utils/pageTitle";

export const meta = pageMeta("Personal Access Tokens");

// Shared between the create-token panel hint and the listing column
// header tooltip so the cap is explained identically in both places.
const MAX_ROLE_EXPLANATION =
  "The token can act with up to this role. Your current role in each org is the actual ceiling. The token never grants permissions that are beyond your own user role.";

// PATs aren't org-scoped, but the RBAC plugin's allRoles is org-keyed
// (a plugin may also expose org-defined custom roles alongside the
// global system roles). The picker shows the assignable system role
// catalogue for the user's primary org — joining `allRoles` (for the
// full Role with permissions) against `systemRoles` (for the per-org
// `available` flag, which gates roles by plan tier). This is a UI-only
// convenience — the chosen role becomes a global TokenRole that
// applies wherever the PAT is used. Custom (org-defined) roles are
// out of scope for v1: their org-binding semantics for a multi-org
// user's PAT need a separate design pass.
async function loadSystemRolesForUser(userId: string) {
  const orgMember = await prisma.orgMember.findFirst({
    where: { userId },
    select: { organizationId: true },
    orderBy: { createdAt: "asc" },
  });
  if (!orgMember) {
    return {
      roles: [],
      userRoleId: null as string | null,
      orgId: null as string | null,
    };
  }

  const [allRoles, systemRoles, userRole] = await Promise.all([
    rbac.allRoles(orgMember.organizationId),
    rbac.systemRoles(orgMember.organizationId),
    rbac.getUserRole({ userId, organizationId: orgMember.organizationId }),
  ]);

  // Restrict the picker to system roles the plan permits assigning —
  // anything else would be a noisy create-time failure (or, with a
  // permissive fallback, a token bound to a role this org isn't
  // allowed to issue).
  const availableIds = new Set((systemRoles ?? []).filter((r) => r.available).map((r) => r.id));
  const roles = allRoles.filter((r) => r.isSystem && availableIds.has(r.id));

  return {
    roles,
    userRoleId: userRole?.id ?? null,
    orgId: orgMember.organizationId,
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const userId = await requireUserId(request);
  await requireRecentMfa(request, { userId, action: "accessTokens" });

  try {
    const [personalAccessTokens, { roles, userRoleId, orgId: _orgId }, bindings] =
      await Promise.all([
        getValidPersonalAccessTokens(userId),
        loadSystemRolesForUser(userId),
        staffBoundTokens(userId),
      ]);

    // Default the role picker to the user's own role in their primary
    // org so a freshly-created PAT isn't more privileged than the
    // person creating it. Falls back to the most-restrictive role
    // available on the org's plan if they don't have one. When the
    // user isn't a member of any org or no RBAC plugin is installed,
    // the picker is hidden anyway, so defaultRoleId is just a
    // placeholder.
    // Clamp to roles the picker actually renders (`roles` already
    // joins systemRoles ∩ assignableRoleIds). If userRoleId points at
    // a custom or plan-blocked role, the hidden form value would
    // otherwise post a roleId the action's revalidation rejects with
    // 400. Fall through to the most-restrictive assignable role.
    const assignableIds = new Set(roles.map((r) => r.id));
    const lowestAssignable = roles.at(-1)?.id ?? "";
    const defaultRoleId =
      userRoleId && assignableIds.has(userRoleId) ? userRoleId : lowestAssignable;

    // The "Maximum role" column is a plugin concept — the OSS fallback
    // has no TokenRole store, so only surface it when a plugin is
    // installed. Tokens without a cap (legacy, or created when no
    // plugin was present) render as "-".
    const blocking = await mcpBlockingOrganizations(userId, [
      ...new Set(personalAccessTokens.flatMap((pat) => pat.mcpClient?.id ?? [])),
    ]).catch((error: unknown) => {
      logger.warn("Couldn't read where the user's MCP connections are blocked", { userId, error });
      return new Map<string, string[]>();
    });
    const withBlocks = personalAccessTokens.map(({ mcpClient, ...pat }) => {
      const boundTo = bindings.find((binding) => binding.tokenId === pat.id) ?? null;
      if (!mcpClient) return { ...pat, mcpClient: null, blockedIn: [], boundTo };
      const { id, ...client } = mcpClient;
      return { ...pat, mcpClient: client, blockedIn: blocking.get(id) ?? [], boundTo };
    });

    const showMaxRole = await rbac.isUsingPlugin();
    const tokensWithMaxRole = showMaxRole
      ? await Promise.all(
          withBlocks.map(async (pat) => ({
            ...pat,
            maxRole: (await rbac.getTokenRole(pat.id))?.name ?? null,
          }))
        )
      : withBlocks.map((pat) => ({ ...pat, maxRole: null as string | null }));

    return typedjson({
      personalAccessTokens: tokensWithMaxRole,
      roles,
      defaultRoleId,
      showMaxRole,
      expiryOptions: personalAccessTokenExpiryOptions(),
    });
  } catch (error) {
    if (error instanceof Response) {
      throw error;
    }

    console.error(error);
    throw new Response(undefined, {
      status: 400,
      statusText: "Something went wrong, if this problem persists please contact support.",
    });
  }
};

const CreateTokenSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    tokenName: z
      .string({ error: "You must enter a name" })
      .min(2, "Your name must be at least 2 characters long")
      .max(50, "Your name must be 50 characters or less"),
    // Optional — when no RBAC plugin is installed the UI hides the
    // dropdown and submits no roleId; the action passes that through
    // and createPersonalAccessToken just doesn't write a TokenRole.
    roleId: z.string().optional(),
    // Checked against the allowed range in the action.
    expiresAt: z.coerce.date({ error: "Choose when the token expires" }),
  }),
  z.object({
    action: z.literal("revoke"),
    tokenId: z.string(),
  }),
]);

export const action: ActionFunction = async ({ request }) => {
  const userId = await requireUserId(request);
  const formData = await request.formData();
  const submission = parseWithZod(formData, { schema: CreateTokenSchema });

  if (submission.status !== "success") {
    return json(submission.reply());
  }

  switch (submission.value.action) {
    case "create": {
      await requireRecentMfa(request, { userId, action: "accessTokens" });
      try {
        // Revalidate the submitted roleId against the plan-allowed set
        // — the loader filters the picker, but a hand-crafted POST can
        // still submit any string. Empty / undefined is fine: that
        // means "no role" and createPersonalAccessToken just doesn't
        // write a TokenRole.
        const submittedRoleId = submission.value.roleId;
        if (submittedRoleId) {
          const { roles } = await loadSystemRolesForUser(userId);
          const allowed = new Set(roles.map((r) => r.id));
          if (!allowed.has(submittedRoleId)) {
            return json(
              { errors: { body: "Selected role isn't available on this plan" } },
              { status: 400 }
            );
          }
        }

        const { expiresAt } = submission.value;
        if (!isAllowedPersonalAccessTokenExpiry(expiresAt)) {
          const { options, maxDays } = personalAccessTokenExpiryOptions();
          const longest = options.find((option) => option.value === maxDays)?.label;
          return json(
            submission.reply({
              fieldErrors: {
                expiresAt: [`Choose a date from today to ${longest} from now`],
              },
            }),
            { status: 400 }
          );
        }

        const tokenResult = await createPersonalAccessToken({
          name: submission.value.tokenName,
          userId,
          roleId: submittedRoleId,
          expiresAt,
          auditSource: {
            ip: extractClientIp(request.headers.get("x-forwarded-for")),
            userAgent: request.headers.get("user-agent"),
          },
        });

        return json({ ...submission.reply(), payload: { token: tokenResult } });
      } catch (error: any) {
        return json({ errors: { body: error.message } }, { status: 400 });
      }
    }
    case "revoke": {
      try {
        await revokePersonalAccessToken(submission.value.tokenId, userId);

        return redirectWithSuccessMessage(
          personalAccessTokensPath(),
          request,
          "Personal Access Token revoked"
        );
      } catch (error: any) {
        return json({ errors: { body: error.message } }, { status: 400 });
      }
    }
    default: {
      submission.value satisfies never;
      return json({ errors: { body: "Invalid action" } }, { status: 400 });
    }
  }
};

export default function Page() {
  const { personalAccessTokens, roles, defaultRoleId, showMaxRole, expiryOptions } =
    useTypedLoaderData<typeof loader>();
  const showConnectionType = hasConnectionTypes(personalAccessTokens);

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title="Personal Access Tokens" />
        <PageAccessories>
          <WhenAgentUnavailable>
            <LinkButton
              LeadingIcon={BookOpenIcon}
              to={docsPath("management/overview#personal-access-token-pat")}
              variant="docs/small"
            >
              Personal Access Token docs
            </LinkButton>
          </WhenAgentUnavailable>
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="primary/small">Create new token…</Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogHeader>Create a Personal Access Token</DialogHeader>
              <CreatePersonalAccessToken
                roles={roles}
                defaultRoleId={defaultRoleId}
                expiryOptions={expiryOptions}
              />
            </DialogContent>
          </Dialog>
        </PageAccessories>
      </NavBar>

      <PageBody scrollable={false}>
        <div className="grid max-h-full grid-rows-1">
          <Table containerClassName="border-t-0">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Name</TableHeaderCell>
                <TableHeaderCell>Token</TableHeaderCell>
                {showConnectionType && <TableHeaderCell>Connection type</TableHeaderCell>}
                {showMaxRole && (
                  <TableHeaderCell tooltip={MAX_ROLE_EXPLANATION}>Maximum role</TableHeaderCell>
                )}
                <TableHeaderCell>Created</TableHeaderCell>
                <TableHeaderCell>Last accessed</TableHeaderCell>
                <TableHeaderCell>Expires</TableHeaderCell>
                <TableHeaderCell hiddenLabel>Delete</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {personalAccessTokens.length > 0 ? (
                personalAccessTokens.map((personalAccessToken) => {
                  return (
                    <TableRow key={personalAccessToken.id} className="group">
                      <TableCell>
                        <span className="inline-flex items-center gap-1.5">
                          {personalAccessToken.name}
                          {personalAccessToken.blockedIn.length > 0 && (
                            <McpBlockedIndicator blockedIn={personalAccessToken.blockedIn} />
                          )}
                          {personalAccessToken.boundTo && (
                            <StaffGrantBadge boundTo={personalAccessToken.boundTo} />
                          )}
                        </span>
                      </TableCell>
                      <TableCell>{personalAccessToken.obfuscatedToken}</TableCell>
                      {showConnectionType && (
                        <TableCell>
                          {personalAccessToken.mcpClient ? (
                            <McpClientLabel client={personalAccessToken.mcpClient} />
                          ) : (
                            <span className="text-text-dimmed">-</span>
                          )}
                        </TableCell>
                      )}
                      {showMaxRole && <TableCell>{personalAccessToken.maxRole ?? "-"}</TableCell>}
                      <TableCell>
                        <DateTime date={personalAccessToken.createdAt} />
                      </TableCell>
                      <TableCell>
                        {personalAccessToken.lastAccessedAt ? (
                          <DateTime date={personalAccessToken.lastAccessedAt} />
                        ) : (
                          "Never"
                        )}
                      </TableCell>
                      <TableCell>
                        {personalAccessToken.expiresAt && personalAccessToken.isExpiringSoon ? (
                          <SimpleTooltip
                            button={
                              <span className="inline-flex items-center gap-1 text-warning">
                                <ExclamationTriangleIcon className="size-4 shrink-0" />
                                <span>
                                  Expires <DateTime date={personalAccessToken.expiresAt} />
                                </span>
                              </span>
                            }
                            content="To get a token with a later expiry, create a new one."
                          />
                        ) : personalAccessToken.expiresAt && personalAccessToken.isExpired ? (
                          <ExpiredLabel>
                            Expired <DateTime date={personalAccessToken.expiresAt} />
                          </ExpiredLabel>
                        ) : personalAccessToken.expiresAt ? (
                          <DateTime date={personalAccessToken.expiresAt} />
                        ) : personalAccessToken.idleTimeoutLabel !== null ? (
                          personalAccessToken.isExpired ? (
                            <ExpiredLabel>Expired (unused)</ExpiredLabel>
                          ) : (
                            `After ${personalAccessToken.idleTimeoutLabel} unused`
                          )
                        ) : (
                          "Never"
                        )}
                      </TableCell>
                      <TableCellMenu
                        isSticky
                        visibleButtons={<RevokePersonalAccessToken token={personalAccessToken} />}
                      />
                    </TableRow>
                  );
                })
              ) : (
                <TableBlankRow colSpan={6 + Number(showMaxRole) + Number(showConnectionType)}>
                  <Paragraph
                    variant="base/bright"
                    className="flex items-center justify-center py-8"
                  >
                    You have no Personal Access Tokens (that haven't been revoked).
                  </Paragraph>
                </TableBlankRow>
              )}
            </TableBody>
          </Table>
        </div>
      </PageBody>
    </PageContainer>
  );
}

type SystemRole = { id: string; name: string; description: string };

function McpClientLabel({
  client,
}: {
  client: Omit<NonNullable<ObfuscatedPersonalAccessToken["mcpClient"]>, "id">;
}) {
  return (
    <SimpleTooltip
      tabbable
      asChild
      button={
        <button type="button" className="cursor-default">
          <Badge variant="extra-small">MCP</Badge>
        </button>
      }
      content={
        <span className="flex items-center gap-1.5">
          <McpClientName client={client} />
          <span>· {mcpClientKindLabel(client.kind)}</span>
        </span>
      }
    />
  );
}

function McpBlockedIndicator({ blockedIn }: { blockedIn: string[] }) {
  const where = blockedIn.join(", ");
  const text = `Blocked in ${where}. This connection can't use MCP tools for ${
    blockedIn.length === 1 ? "that organization" : "those organizations"
  } until an admin unblocks it on the Access page.`;
  return (
    <SimpleTooltip
      tabbable
      button={
        <ExclamationTriangleIcon
          role="img"
          aria-label={text}
          className="size-3.5 shrink-0 text-warning"
        />
      }
      content={text}
      className="max-w-[260px]"
      disableHoverableContent
    />
  );
}

/** An expired token, styled like an expired API key: dimmed, with a warning icon. */
function ExpiredLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 text-text-dimmed">
      <ExclamationTriangleIcon className="size-4 shrink-0" />
      <span>{children}</span>
    </span>
  );
}

function CreatePersonalAccessToken({
  roles,
  defaultRoleId,
  expiryOptions,
}: {
  roles: SystemRole[];
  defaultRoleId: string;
  expiryOptions: {
    options: PersonalAccessTokenExpiryOption[];
    defaultDays: number;
    maxDays: number;
  };
}) {
  const fetcher = useFetcher<typeof action>();
  const lastSubmission = fetcher.data as any;
  const expiryPresets: ExpiryPreset[] = expiryOptions.options.map((option) => ({
    value: String(option.value),
    label: `In ${option.label}`,
    days: option.value,
  }));
  const [expiration, setExpiration] = useState(String(expiryOptions.defaultDays));
  const [expiryDate, setExpiryDate] = useState<Date | undefined>(() =>
    apiKeyExpiryDay(new Date(), expiryOptions.defaultDays)
  );

  const [form, { tokenName, expiresAt }] = useForm({
    id: "create-personal-access-token",
    // TODO: type this
    lastResult: lastSubmission as any,
    onValidate({ formData }) {
      return parseWithZod(formData, { schema: CreateTokenSchema });
    },
  });

  const token = lastSubmission?.payload?.token
    ? (lastSubmission?.payload?.token as CreatedPersonalAccessToken)
    : undefined;

  // With no RBAC plugin installed, rbac.allRoles returns []; hide the
  // dropdown entirely rather than showing an empty Select.
  // createPersonalAccessToken's roleId is optional, so omitting it
  // produces a working PAT with no explicit role attached (matches
  // pre-RBAC behaviour).
  const showRolePicker = roles.length > 0;
  const [selectedRoleId, setSelectedRoleId] = useState(defaultRoleId);

  return (
    <div className="max-w-full overflow-x-hidden">
      {token ? (
        <div className="flex flex-col gap-2 pt-3">
          <Label>Successfully generated a new token</Label>
          <Callout variant="success">
            Copy this access token and store it in a secure place - you will not be able to see it
            again.
          </Callout>
          <ClipboardField
            secure
            // 7-char "tr_pat_" prefix + 4 token chars, matching the tokens list display
            secureRevealStart={11}
            secureRevealEnd={4}
            value={token.token}
            variant={"secondary/medium"}
            icon={<ShieldExclamationIcon className="size-5 text-success" />}
            className="mt-3"
          />
          {token.expiresAt ? (
            <Paragraph variant="small">
              Expires <DateTime date={token.expiresAt} />
            </Paragraph>
          ) : null}
        </div>
      ) : (
        <fetcher.Form method="post" {...getFormProps(form)}>
          <input type="hidden" name="action" value="create" />
          {showRolePicker && <input type="hidden" name="roleId" value={selectedRoleId} />}
          <Fieldset className="mt-3">
            <InputGroup>
              <Label htmlFor={tokenName.id}>Name</Label>
              <Input
                {...getInputProps(tokenName, { type: "text" })}
                placeholder="Name your Personal Access Token"
                defaultValue=""
                icon={ShieldCheckIcon}
                autoComplete="off"
              />
              <Hint>
                This will help you to identify your token. Tokens called "cli" are automatically
                generated when you login with our CLI.
              </Hint>
              <FormError id={tokenName.errorId}>{tokenName.errors}</FormError>
            </InputGroup>

            {showRolePicker && (
              <InputGroup>
                <Label>Maximum role</Label>
                <Select<string, SystemRole>
                  value={selectedRoleId}
                  setValue={(v) => setSelectedRoleId(v)}
                  items={roles}
                  variant="tertiary/small"
                  dropdownIcon
                  text={(v) => roles.find((r) => r.id === v)?.name ?? "Select a role"}
                >
                  {(items) =>
                    items.map((role) => (
                      <SelectItem key={role.id} value={role.id}>
                        <span className="flex flex-col">
                          <span>{role.name}</span>
                          {role.description ? (
                            <span className="text-xs text-text-dimmed">{role.description}</span>
                          ) : null}
                        </span>
                      </SelectItem>
                    ))
                  }
                </Select>
                <Hint>{MAX_ROLE_EXPLANATION}</Hint>
              </InputGroup>
            )}

            <InputGroup>
              <Label htmlFor="personal-access-token-expiry">Expiration</Label>
              {expiryDate ? (
                <input
                  type="hidden"
                  name={expiresAt.name}
                  value={apiKeyExpiryTimestamp(expiryDate).toISOString()}
                />
              ) : null}
              <ExpiryDatePicker
                id="personal-access-token-expiry"
                presets={expiryPresets}
                maxDays={expiryOptions.maxDays}
                expiration={expiration}
                date={expiryDate}
                onChange={(nextExpiration, date) => {
                  setExpiration(nextExpiration);
                  setExpiryDate(date);
                }}
              />
              <Hint>
                The token stops working at the end of the chosen day, UTC. Create a new one to
                replace it.
              </Hint>
              <FormError id={expiresAt.errorId}>{expiresAt.errors}</FormError>
            </InputGroup>

            <FormButtons
              confirmButton={
                <Button type="submit" variant={"primary/small"}>
                  Create token
                </Button>
              }
              cancelButton={
                <DialogClose asChild>
                  <Button variant={"tertiary/small"}>Cancel</Button>
                </DialogClose>
              }
            />
          </Fieldset>
        </fetcher.Form>
      )}
    </div>
  );
}

function RevokePersonalAccessToken({
  token,
}: {
  token: Pick<ObfuscatedPersonalAccessToken, "id" | "name"> & { mcpClient: object | null };
}) {
  const lastSubmission = useActionData();

  const [form, _fields] = useForm({
    id: "revoke-personal-access-token",
    // TODO: type this
    lastResult: lastSubmission as any,
    onValidate({ formData }) {
      return parseWithZod(formData, { schema: CreateTokenSchema });
    },
  });

  return (
    <SimpleTooltip
      button={
        <Dialog>
          <DialogTrigger
            asChild
            className="size-6 rounded-sm p-1 text-error transition hover:bg-background-raised"
          >
            <TrashIcon className="size-3" />
          </DialogTrigger>
          <DialogContent className="max-w-md">
            <DialogHeader>Revoke Personal Access Token</DialogHeader>
            <div className="flex flex-col gap-3 pt-3">
              <Paragraph className="mb-1">
                Are you sure you want to revoke "{token.name}"? This can't be reversed.
              </Paragraph>
              {token.mcpClient ? (
                <Paragraph className="mb-1">
                  This revokes this connection only. Other connections the same MCP client has on
                  your account keep working; each is listed separately.
                </Paragraph>
              ) : null}
              <FormButtons
                confirmButton={
                  <Form method="post" {...getFormProps(form)}>
                    <input type="hidden" name="action" value="revoke" />
                    <input type="hidden" name="tokenId" value={token.id} />
                    <Button type="submit" variant="danger/medium">
                      Revoke token
                    </Button>
                  </Form>
                }
                cancelButton={
                  <DialogClose asChild>
                    <Button variant={"tertiary/medium"}>Cancel</Button>
                  </DialogClose>
                }
              />
            </div>
          </DialogContent>
        </Dialog>
      }
      content="Revoke token…"
      side="left"
      disableHoverableContent
    />
  );
}

/** A token bound to a staff access grant also calls the admin API under it, until the grant ends. */
function StaffGrantBadge({ boundTo }: { boundTo: { scopeLabel: string; expiresAt: Date } }) {
  return (
    <SimpleTooltip
      button={
        <Badge
          variant="extra-small"
          className="block max-w-[14rem] truncate leading-[14px] text-warning"
        >
          Bound to {boundTo.scopeLabel}
        </Badge>
      }
      content={
        <span>
          Bound to your staff access grant for {boundTo.scopeLabel}. Until the grant ends (
          <DateTime date={boundTo.expiresAt} />) this token also calls the admin API the grant
          allows. Unbind it on the Staff access page.
        </span>
      }
    />
  );
}
