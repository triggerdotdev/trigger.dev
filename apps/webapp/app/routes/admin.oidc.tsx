import { useFetcher, useRevalidator } from "@remix-run/react";
import { useState } from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Paragraph } from "~/components/primitives/Paragraph";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/primitives/Popover";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import {
  externalOidcSigningService,
  internalRunSigningService,
  signingServiceFor,
} from "~/services/oidc/instance.server";
import {
  OidcSigningKeyError,
  type OidcSigningStatus,
} from "~/services/oidc/signingKeyService.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { adminOriginForRequest } from "~/services/adminOrigin.server";
import { requestUrl } from "~/utils/requestUrl.server";

const PurposeSchema = z.enum(["EXTERNAL_OIDC", "INTERNAL_RUN"]);
type Purpose = z.infer<typeof PurposeSchema>;

const MutationSchema = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("generate"), purpose: PurposeSchema }),
  z.object({ intent: z.literal("activate"), purpose: PurposeSchema, keyId: z.string().min(1) }),
  z.object({ intent: z.literal("disable"), purpose: PurposeSchema }),
]);

type MutationResult = { success?: boolean; error?: string };

const ISSUER_SETTING: Record<Purpose, string> = {
  EXTERNAL_OIDC: "OIDC_ISSUER_URL",
  INTERNAL_RUN: "RUN_TOKEN_ISSUER_URL",
};

export const loader = dashboardLoader(
  { authorization: { requireSuper: true, orStaff: "PLATFORM_SECURITY" } },
  async () => {
    const [external, internal] = await Promise.all([
      externalOidcSigningService.getSigningStatus(),
      internalRunSigningService.getSigningStatus(),
    ]);
    return typedjson(
      {
        keySets: [
          { purpose: "EXTERNAL_OIDC" as const, issuer: env.OIDC_ISSUER_URL, status: external },
          { purpose: "INTERNAL_RUN" as const, issuer: env.RUN_TOKEN_ISSUER_URL, status: internal },
        ],
        now: Date.now(),
      },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  }
);

export const action = dashboardAction(
  { authorization: { requireSuper: true, orStaff: "PLATFORM_SECURITY" } },
  async ({ request, user }) => {
    if (request.method !== "POST") {
      return typedjson(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: "POST" } }
      );
    }
    // SameSite cookies alone do not protect against other origins on the same site.
    const expectedOrigin = adminOriginForRequest(request) ?? requestUrl(request).origin;
    if (request.headers.get("Origin") !== expectedOrigin) {
      return typedjson({ error: "Invalid request origin" }, { status: 403 });
    }
    const result = MutationSchema.safeParse(Object.fromEntries(await request.formData()));
    if (!result.success) {
      return typedjson({ error: "Invalid key operation" }, { status: 400 });
    }

    const service = signingServiceFor(result.data.purpose);
    if (!service.issuer) {
      return typedjson(
        { error: `Configure ${ISSUER_SETTING[result.data.purpose]} before managing these keys` },
        { status: 400 }
      );
    }

    try {
      switch (result.data.intent) {
        case "generate":
          await service.generateStagedKey(user.id);
          break;
        case "activate":
          await service.activateKey(result.data.keyId, user.id);
          break;
        case "disable":
          await service.disableSigning(user.id);
          break;
      }
      return typedjson({ success: true });
    } catch (error) {
      if (error instanceof OidcSigningKeyError) {
        return typedjson({ error: error.message }, { status: 409 });
      }
      logger.error("OIDC signing key operation failed", {
        operation: result.data.intent,
        purpose: result.data.purpose,
        userId: user.id,
      });
      return typedjson(
        {
          error: "Key operation failed. Refresh the page and check the key status before retrying.",
        },
        { status: 409 }
      );
    }
  }
);

export default function AdminOidcRoute() {
  const { keySets, now } = useTypedLoaderData<typeof loader>();
  const revalidator = useRevalidator();

  return (
    <main className="flex h-full flex-col gap-6 overflow-y-auto px-4 pb-4">
      <div className="flex items-center justify-between gap-4">
        <Paragraph className="text-text-bright">OIDC signing keys</Paragraph>
        <Button
          variant="tertiary/small"
          onClick={() => revalidator.revalidate()}
          disabled={revalidator.state !== "idle"}
        >
          Refresh
        </Button>
      </div>
      {keySets.map((keySet) => (
        <KeySet key={keySet.purpose} {...keySet} now={now} />
      ))}
      <Paragraph variant="small">
        Keys use RS256. Private keys are encrypted and are never displayed. Each key set rotates
        independently. Refresh after the activation-ready time to enable activation.
      </Paragraph>
    </main>
  );
}

const KEY_SET_COPY: Record<Purpose, { title: string; description: string }> = {
  EXTERNAL_OIDC: {
    title: "External OIDC",
    description:
      "Signs tokens for external relying parties such as cloud providers. Public keys are published at the issuer's JWKS URL.",
  },
  INTERNAL_RUN: {
    title: "Internal run tokens",
    description:
      "Signs per-attempt run tokens accepted by the Trigger API. Public keys are never published.",
  },
};

function KeySet({
  purpose,
  issuer,
  status,
  now,
}: {
  purpose: Purpose;
  issuer: string | undefined;
  status: OidcSigningStatus;
  now: number;
}) {
  const generateFetcher = useFetcher<MutationResult>();
  const copy = KEY_SET_COPY[purpose];
  const keys = [
    ...(status.activeKey ? [status.activeKey] : []),
    ...(status.stagedKey ? [status.stagedKey] : []),
    ...status.retiredKeys,
  ];

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <Paragraph className="text-text-bright">{copy.title}</Paragraph>
          <Paragraph variant="small">{copy.description}</Paragraph>
          <Paragraph variant="small">
            {issuer
              ? `Issuer: ${issuer}${purpose === "EXTERNAL_OIDC" ? "/<organization-slug>" : ""}`
              : `Disabled. Configure ${ISSUER_SETTING[purpose]} to enable it.`}
          </Paragraph>
        </div>
        <generateFetcher.Form method="post">
          <input type="hidden" name="intent" value="generate" />
          <input type="hidden" name="purpose" value={purpose} />
          <Button
            type="submit"
            variant="primary/small"
            disabled={!issuer || !!status.stagedKey || generateFetcher.state !== "idle"}
          >
            Generate key
          </Button>
        </generateFetcher.Form>
      </div>

      {generateFetcher.data?.error && (
        <Callout variant="error">{generateFetcher.data.error}</Callout>
      )}
      <Callout variant={issuer && status.activeKey ? "info" : "warning"}>
        {!issuer
          ? `Token signing is disabled because ${ISSUER_SETTING[purpose]} is not configured. Stored signing keys are unchanged.`
          : status.activeKey
            ? "One key signs new tokens. Staged keys are trusted before activation, and retired public keys remain trusted until existing tokens expire."
            : "No active signing key. Token signing is disabled. Retained public keys can still verify existing tokens."}
      </Callout>
      {issuer && purpose === "EXTERNAL_OIDC" && (
        <Paragraph variant="small">
          Each organization issuer serves discovery at /.well-known/openid-configuration and public
          keys at /.well-known/jwks.json. All organizations share this key set.
        </Paragraph>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHeaderCell>Key ID</TableHeaderCell>
            <TableHeaderCell>Status</TableHeaderCell>
            <TableHeaderCell>Generated</TableHeaderCell>
            <TableHeaderCell>Activation ready</TableHeaderCell>
            <TableHeaderCell>Trusted until</TableHeaderCell>
            <TableHeaderCell>Actions</TableHeaderCell>
          </TableRow>
        </TableHeader>
        <TableBody>
          {keys.length === 0 ? (
            <TableBlankRow colSpan={6}>
              <Paragraph>No signing keys configured</Paragraph>
            </TableBlankRow>
          ) : (
            keys.map((key) => (
              <TableRow key={key.id}>
                <TableCell>
                  <span className="font-mono text-xs">{key.kid}</span>
                </TableCell>
                <TableCell>{key.status}</TableCell>
                <TableCell>{key.createdAt.toLocaleString()}</TableCell>
                <TableCell>
                  {key.status === "STAGED" ? key.readyAt.toLocaleString() : "Not applicable"}
                </TableCell>
                <TableCell>
                  {key.publicUntil ? key.publicUntil.toLocaleString() : "While staged or active"}
                </TableCell>
                <TableCell>
                  {key.status === "STAGED" && (
                    <KeyMutation
                      intent="activate"
                      purpose={purpose}
                      keyId={key.id}
                      disabled={!issuer || key.readyAt.getTime() > now}
                      label="Activate"
                      confirmation="Activate this key? It will sign new tokens. Any current signing key in this set will be retired, but its public key will remain trusted for existing tokens."
                    />
                  )}
                  {key.status === "ACTIVE" && (
                    <KeyMutation
                      intent="disable"
                      purpose={purpose}
                      disabled={!issuer}
                      label="Disable signing"
                      confirmation="Disable token signing for this key set? No new tokens can be signed until another key is activated. Existing tokens remain valid until expiry."
                    />
                  )}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </section>
  );
}

function KeyMutation({
  intent,
  purpose,
  keyId,
  disabled,
  label,
  confirmation,
}: {
  intent: "activate" | "disable";
  purpose: Purpose;
  keyId?: string;
  disabled: boolean;
  label: string;
  confirmation: string;
}) {
  const [open, setOpen] = useState(false);
  const fetcher = useFetcher<MutationResult>();
  const pending = fetcher.state !== "idle";

  return (
    <div className="space-y-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant={intent === "disable" ? "danger/small" : "secondary/small"}
            disabled={disabled || pending}
          >
            {label}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-3">
          <Paragraph variant="small">{confirmation}</Paragraph>
          <div className="flex justify-end gap-2">
            <Button variant="tertiary/small" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <fetcher.Form method="post" onSubmit={() => setOpen(false)}>
              <input type="hidden" name="intent" value={intent} />
              <input type="hidden" name="purpose" value={purpose} />
              {keyId && <input type="hidden" name="keyId" value={keyId} />}
              <Button
                type="submit"
                variant={intent === "disable" ? "danger/small" : "primary/small"}
                disabled={pending}
              >
                {label}
              </Button>
            </fetcher.Form>
          </div>
        </PopoverContent>
      </Popover>
      {fetcher.data?.error && (
        <Paragraph variant="small" className="text-error">
          {fetcher.data.error}
        </Paragraph>
      )}
    </div>
  );
}
