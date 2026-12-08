import { Form, useNavigation, useSearchParams } from "@remix-run/react";
import { redirect } from "@remix-run/server-runtime";
import { tryCatch } from "@trigger.dev/core/v3";
import type { RedeemedCoupon } from "@trigger.dev/plugins";
import { useEffect, useRef } from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { PageBody, PageContainer } from "~/components/layout/AppLayout";
import { Button } from "~/components/primitives/Buttons";
import { DateTime } from "~/components/primitives/DateTime";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { NavBar, PageTitle } from "~/components/primitives/PageHeader";
import { Paragraph } from "~/components/primitives/Paragraph";
import {
  SettingsContainer,
  SettingsHeader,
  SettingsSection,
} from "~/components/primitives/SettingsLayout";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { redirectWithErrorMessage, redirectWithSuccessMessage } from "~/models/message.server";
import { resolveOrgIdFromSlug } from "~/models/organization.server";
import { checkRedeemCodeRateLimit } from "~/services/couponRateLimit.server";
import { couponRefusalMessage, couponsController } from "~/services/coupons.server";
import { logger } from "~/services/logger.server";
import { bustPromoCreditsCache } from "~/services/platform.v3.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { burstConfetti } from "~/utils/confetti";
import { formatCurrency } from "~/utils/numberFormatter";
import { pageMeta } from "~/utils/pageTitle";
import {
  OrganizationParamsSchema,
  organizationPath,
  organizationRedeemCodePath,
} from "~/utils/pathBuilder";

export const meta = pageMeta("Redeem a code");

const routeOptions = {
  params: OrganizationParamsSchema,
  context: async (params: z.infer<typeof OrganizationParamsSchema>) => {
    const organizationId = await resolveOrgIdFromSlug(params.organizationSlug);
    return organizationId ? { organizationId } : {};
  },
  // Credits change what the org is billed.
  authorization: {
    action: "manage" as const,
    resource: { type: "billing" as const },
    message: "With your current role, you can't redeem codes for this organization.",
  },
};

export const loader = dashboardLoader(routeOptions, async ({ params, context }) => {
  const coupons = await couponsController();
  if (!coupons || !context.organizationId) {
    throw redirect(organizationPath({ slug: params.organizationSlug }));
  }

  const [error, redemptions] = await tryCatch(coupons.listRedemptions(context.organizationId));
  if (error) {
    logger.error("Couldn't list redeemed codes", { organizationId: context.organizationId, error });
  }
  return typedjson({ redemptions: redemptions ?? [], listFailed: !!error });
});

const FormSchema = z.object({ code: z.string().trim().min(1).max(100) });

export const action = dashboardAction(routeOptions, async ({ request, params, user, context }) => {
  const path = organizationRedeemCodePath({ slug: params.organizationSlug });
  const coupons = await couponsController();
  if (!coupons || !context.organizationId) {
    return redirect(organizationPath({ slug: params.organizationSlug }));
  }

  const form = FormSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!form.success) return redirectWithErrorMessage(path, request, "Enter a code to redeem.");

  if (!(await checkRedeemCodeRateLimit(user.id))) {
    return redirectWithErrorMessage(path, request, "Too many attempts. Try again in an hour.");
  }

  const [error, result] = await tryCatch(
    coupons.redeem({
      code: form.data.code,
      source: "redeem_page",
      organizationId: context.organizationId,
      userId: user.id,
    })
  );
  if (error) {
    logger.error("Redeeming a code failed", { organizationId: context.organizationId, error });
    return redirectWithErrorMessage(path, request, "We couldn't redeem that code. Try again.");
  }
  if (!result.applied) {
    return redirectWithErrorMessage(path, request, couponRefusalMessage(result.reason));
  }

  bustPromoCreditsCache(context.organizationId);
  return redirectWithSuccessMessage(
    `${path}?${REDEEMED_PARAM}=1`,
    request,
    `Code redeemed: ${formatCurrency(result.amountInCents / 100, false)} of credits added.`
  );
});

const REDEEMED_PARAM = "redeemed";

const SOURCE_LABELS: Record<NonNullable<RedeemedCoupon["source"]>, string> = {
  signup: "Signup",
  upgrade: "Upgrade",
  redeem_page: "This page",
};

export default function Page() {
  const { redemptions, listFailed } = useTypedLoaderData<typeof loader>();
  const navigation = useNavigation();
  const isRedeeming = navigation.state !== "idle" && navigation.formMethod === "POST";
  const codeInput = useRef<HTMLInputElement>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const redeemed = searchParams.has(REDEEMED_PARAM);

  useEffect(() => {
    if (!redeemed) return;
    if (codeInput.current) burstConfetti(codeInput.current);
    // Drop the flag so a reload doesn't celebrate again.
    setSearchParams(
      (params) => {
        params.delete(REDEEMED_PARAM);
        return params;
      },
      { replace: true, preventScrollReset: true }
    );
  }, [redeemed, setSearchParams]);

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title="Redeem a code" />
      </NavBar>
      <PageBody scrollable>
        <SettingsContainer className="flex flex-col pb-4">
          <SettingsSection>
            <SettingsHeader
              title="Redeem a code"
              description="Enter a promo or gift code to add its credits to this organization."
            />
            <Form method="post" className="flex items-end gap-2 pt-4">
              <InputGroup fullWidth>
                <Label htmlFor="code">Code</Label>
                <Input
                  ref={codeInput}
                  id="code"
                  name="code"
                  required
                  maxLength={100}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="LAUNCH25"
                />
              </InputGroup>
              <Button type="submit" variant="primary/medium" disabled={isRedeeming}>
                {isRedeeming ? "Redeeming…" : "Redeem"}
              </Button>
            </Form>
          </SettingsSection>
          <SettingsSection>
            <SettingsHeader title="Redeemed codes" />
            {listFailed ? (
              <Paragraph variant="small" className="pt-4">
                We couldn't load the codes this organization has redeemed.
              </Paragraph>
            ) : (
              <Table className="mt-4">
                <TableHeader>
                  <TableRow>
                    <TableHeaderCell>Code</TableHeaderCell>
                    <TableHeaderCell>Credits</TableHeaderCell>
                    <TableHeaderCell>Redeemed</TableHeaderCell>
                    <TableHeaderCell>From</TableHeaderCell>
                    <TableHeaderCell>Credits expire</TableHeaderCell>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {redemptions.length === 0 ? (
                    <TableBlankRow colSpan={5}>No codes redeemed yet.</TableBlankRow>
                  ) : (
                    redemptions.map((redemption) => (
                      <TableRow key={`${redemption.code}-${redemption.redeemedAt}`}>
                        <TableCell className="font-mono">{redemption.code}</TableCell>
                        <TableCell>
                          {formatCurrency(redemption.amountInCents / 100, false)}
                        </TableCell>
                        <TableCell>
                          <DateTime date={redemption.redeemedAt} includeTime={false} />
                        </TableCell>
                        <TableCell>
                          {redemption.source ? SOURCE_LABELS[redemption.source] : "–"}
                        </TableCell>
                        <TableCell>
                          {redemption.creditExpiresAt ? (
                            <DateTime date={redemption.creditExpiresAt} includeTime={false} />
                          ) : (
                            "Never"
                          )}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            )}
          </SettingsSection>
        </SettingsContainer>
      </PageBody>
    </PageContainer>
  );
}
