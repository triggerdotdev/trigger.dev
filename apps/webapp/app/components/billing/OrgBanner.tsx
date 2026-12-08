import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher, useLocation } from "@remix-run/react";
import { DateTime } from "~/components/primitives/DateTime";
import { environmentFullTitle } from "~/components/environments/EnvironmentLabel";
import { AnimatedOrgBannerBar } from "~/components/billing/AnimatedOrgBannerBar";
import { OrgBannerKind, selectOrgBanner } from "~/components/billing/selectOrgBanner";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { Dialog, DialogContent, DialogHeader, DialogTrigger } from "~/components/primitives/Dialog";
import { FormButtons } from "~/components/primitives/FormButtons";
import { Paragraph } from "~/components/primitives/Paragraph";
import { SpinnerWhite } from "~/components/primitives/Spinner";
import { useEnvironment, useOptionalEnvironment } from "~/hooks/useEnvironment";
import {
  useOptionalOrganization,
  useOrganization,
  useBillingLimit,
  useCanManageBilling,
  useCanManageBillingLimits,
  useDeploysAwaitCardVerification,
  useUnpaidInvoices,
} from "~/hooks/useOrganizations";
import { useOptionalProject, useProject } from "~/hooks/useProject";
import { useShowSelfServe } from "~/hooks/useShowSelfServe";
import { useCurrentPlan } from "~/routes/_app.orgs.$organizationSlug/route";
import { freeCardStepPath } from "~/components/billing/freeCardStepPath";
import { concurrencyPath, v3BillingLimitsPath, v3BillingPath } from "~/utils/pathBuilder";
import { ENVIRONMENT_PAUSE_SOURCE_BILLING_LIMIT } from "~/utils/environmentPauseSource";
import {
  type UnpaidInvoice,
  unpaidInvoiceConsequence,
  unpaidInvoiceHeadline,
} from "~/utils/unpaidInvoices";

/** Wire values for the billing-limits route action's "remove the limit" submission. */
const BILLING_LIMIT_INTENT = "billing-limit";
const BILLING_LIMIT_MODE_NONE = "none";

function getUpgradeResetDate(): Date {
  const nextMonth = new Date();
  nextMonth.setUTCDate(1);
  nextMonth.setUTCHours(0, 0, 0, 0);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  return nextMonth;
}

export function OrgBanner() {
  const organization = useOptionalOrganization();
  const project = useOptionalProject();
  const environment = useOptionalEnvironment();
  const billingLimit = useBillingLimit();
  const currentPlan = useCurrentPlan();
  const showSelfServe = useShowSelfServe();
  const deploysAwaitCardVerification = useDeploysAwaitCardVerification();
  const unpaidInvoices = useUnpaidInvoices();
  const location = useLocation();

  // Billing-limit pauses are surfaced by the dedicated limit banners (grace/rejected).
  // Don't also raise the generic "environment paused" warning for them — that would
  // alarm the user during the async resolve→ok window, when billing is already `ok`
  // but converge hasn't finished unpausing envs yet. Manual pauses still warn.
  const isPaused = !!(
    organization &&
    project &&
    environment &&
    environment.paused &&
    environment.pauseSource !== ENVIRONMENT_PAUSE_SOURCE_BILLING_LIMIT
  );
  const isArchived = !!(organization && project && environment && environment.archivedAt);

  const bannerKind = selectOrgBanner({
    billingLimit,
    hasUnpaidInvoice: unpaidInvoices.length > 0,
    hasExceededFreeTier: currentPlan?.v3Usage.hasExceededFreeTier === true,
    showEnvironmentWarning: isPaused || isArchived,
    deploysAwaitCardVerification,
    showSelfServe,
    isFreePlan: currentPlan?.v3Subscription?.isPaying === false,
  });

  const hideConcurrencyButton = location.pathname.endsWith("/concurrency");
  const hideBillingLimitBanner = location.pathname.endsWith("/settings/billing-limits");

  switch (bannerKind) {
    case OrgBannerKind.UnpaidInvoice:
      return organization ? <UnpaidInvoiceBanner invoices={unpaidInvoices} /> : null;
    case OrgBannerKind.LimitRejected:
      return hideBillingLimitBanner ? null : <LimitRejectedBanner />;
    case OrgBannerKind.LimitGrace:
      return hideBillingLimitBanner ? null : <LimitGraceBanner />;
    case OrgBannerKind.NoLimitConfigured:
      return hideBillingLimitBanner ? null : <NoLimitConfiguredBanner />;
    case OrgBannerKind.Upgrade:
      return organization ? <UpgradeBanner /> : null;
    case OrgBannerKind.EnvironmentWarning:
      return isArchived ? (
        <ArchivedEnvironmentBanner />
      ) : (
        <PausedEnvironmentBanner hideButton={hideConcurrencyButton} />
      );
    case OrgBannerKind.CardVerification:
      return organization ? <CardVerificationBanner /> : null;
    default:
      return null;
  }
}

function UnpaidInvoiceBanner({ invoices }: { invoices: UnpaidInvoice[] }) {
  const organization = useOrganization();
  const canManageBilling = useCanManageBilling();

  return (
    <UnpaidInvoiceBannerBar
      invoices={invoices}
      organizationTitle={organization.title}
      billingPath={v3BillingPath(organization)}
      canManageBilling={canManageBilling}
    />
  );
}

export function UnpaidInvoiceBannerBar({
  invoices,
  organizationTitle,
  billingPath,
  canManageBilling,
}: {
  invoices: UnpaidInvoice[];
  organizationTitle: string;
  billingPath: string;
  canManageBilling: boolean;
}) {
  return (
    <AnimatedOrgBannerBar
      show={invoices.length > 0}
      variant="error"
      action={
        canManageBilling ? (
          <LinkButton variant="danger/small" leadingIconClassName="px-0" to={billingPath}>
            Update payment method
          </LinkButton>
        ) : undefined
      }
    >
      {invoices.length > 0 ? (
        <>
          <span className="font-medium">{unpaidInvoiceHeadline(invoices)}</span>{" "}
          {unpaidInvoiceConsequence(invoices, organizationTitle)}
          {!canManageBilling ? " Ask an organization admin to update it." : null}
        </>
      ) : null}
    </AnimatedOrgBannerBar>
  );
}

function CardVerificationBanner() {
  const organization = useOrganization();
  const canManageBilling = useCanManageBilling();

  return (
    <AnimatedOrgBannerBar
      show
      variant="warning"
      action={
        canManageBilling ? (
          <LinkButton variant="warning/small" to={freeCardStepPath(organization, "billing")}>
            Verify card
          </LinkButton>
        ) : undefined
      }
    >
      Add a card to unlock your Free tier credits. It’s a verification check only, so you won’t be
      charged.
      {!canManageBilling ? " Ask an organization admin to add one." : null}
    </AnimatedOrgBannerBar>
  );
}

function LimitRejectedBanner() {
  const organization = useOrganization();
  const showSelfServe = useShowSelfServe();
  const canManageBillingLimits = useCanManageBillingLimits();
  const canResolve = showSelfServe && canManageBillingLimits;

  return (
    <AnimatedOrgBannerBar
      show
      variant="error"
      action={
        canResolve ? (
          <LinkButton
            variant="danger/small"
            leadingIconClassName="px-0"
            to={v3BillingLimitsPath(organization)}
          >
            Resolve
          </LinkButton>
        ) : undefined
      }
    >
      <span className="font-medium">Billing limit exceeded</span> — New triggers are currently
      blocked.
      {!canResolve ? " Contact your organization administrator to resolve this issue." : null}
    </AnimatedOrgBannerBar>
  );
}

function LimitGraceBanner() {
  const organization = useOrganization();
  const billingLimit = useBillingLimit();
  const showSelfServe = useShowSelfServe();
  const canManageBillingLimits = useCanManageBillingLimits();
  const canResolve = showSelfServe && canManageBillingLimits;

  const graceEndsAt =
    billingLimit?.isConfigured && billingLimit.limitState.status === "grace"
      ? billingLimit.limitState.graceEndsAt
      : null;

  return (
    <AnimatedOrgBannerBar
      show={graceEndsAt !== null}
      variant="error"
      action={
        canResolve ? (
          <LinkButton
            variant="danger/small"
            leadingIconClassName="px-0"
            to={v3BillingLimitsPath(organization)}
          >
            Resolve
          </LinkButton>
        ) : undefined
      }
    >
      <span className="font-medium">Billing limit reached</span> — Queues have been paused. New runs
      will continue to queue until <DateTime date={graceEndsAt ?? new Date()} includeTime />.
      {!canResolve ? " Contact your organization administrator to resolve this issue." : null}
    </AnimatedOrgBannerBar>
  );
}

function NoLimitConfiguredBanner() {
  const organization = useOrganization();
  const canManageBillingLimits = useCanManageBillingLimits();

  return (
    <AnimatedOrgBannerBar
      show
      variant="warning"
      action={
        canManageBillingLimits ? (
          <div className="flex items-center gap-2">
            <NoBillingLimitButton />
            <LinkButton variant="warning/small" to={v3BillingLimitsPath(organization)}>
              Configure limit…
            </LinkButton>
          </div>
        ) : undefined
      }
    >
      {canManageBillingLimits
        ? "Add a billing limit to your account to prevent overspending"
        : "Billing limits are not configured for this organization. Contact an organization administrator to configure them."}
    </AnimatedOrgBannerBar>
  );
}

/**
 * Applies "no billing limit" without leaving the current page, by posting the same intent the
 * billing limits settings form posts. Confirmed first: this removes the org's only guard against
 * runaway spend.
 */
function NoBillingLimitButton() {
  const organization = useOrganization();
  const location = useLocation();
  const fetcher = useFetcher();

  const isSubmitting = fetcher.state !== "idle";

  const removeBillingLimit = () => {
    fetcher.submit(
      {
        intent: BILLING_LIMIT_INTENT,
        mode: BILLING_LIMIT_MODE_NONE,
        returnTo: `${location.pathname}${location.search}`,
      },
      { method: "POST", action: v3BillingLimitsPath(organization) }
    );
  };

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="warning/small">No limit</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>Continue without a billing limit?</DialogHeader>
        <div className="flex flex-col gap-3 pt-3">
          <Paragraph>
            Without a billing limit, runs will continue even if usage spikes unexpectedly. You may
            have to pay higher fees before you notice.
          </Paragraph>
          <FormButtons
            confirmButton={
              <Button
                type="button"
                variant="danger/medium"
                LeadingIcon={isSubmitting ? SpinnerWhite : undefined}
                disabled={isSubmitting}
                onClick={removeBillingLimit}
                shortcut={{ modifiers: ["mod"], key: "enter" }}
              >
                {isSubmitting ? "Applying..." : "No limit"}
              </Button>
            }
            cancelButton={
              <DialogClose asChild>
                <Button variant="tertiary/medium">Cancel</Button>
              </DialogClose>
            }
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function UpgradeBanner() {
  const organization = useOrganization();
  const plan = useCurrentPlan();
  const freeCreditsDollars = (plan?.v3Subscription?.plan?.limits.includedUsage ?? 500) / 100;

  return (
    <AnimatedOrgBannerBar
      show={plan?.v3Usage.hasExceededFreeTier === true}
      variant="error"
      action={
        <LinkButton
          variant="danger/small"
          leadingIconClassName="px-0"
          to={v3BillingPath(organization)}
        >
          Upgrade
        </LinkButton>
      }
    >
      You have exceeded the monthly ${freeCreditsDollars} free credits. Existing runs will be queued
      and new runs won't be created until{" "}
      <DateTime date={getUpgradeResetDate()} includeTime={false} timeZone="utc" />, or you upgrade.
    </AnimatedOrgBannerBar>
  );
}

function PausedEnvironmentBanner({ hideButton }: { hideButton: boolean }) {
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();

  return (
    <AnimatedOrgBannerBar
      show
      variant="warning"
      action={
        hideButton ? undefined : (
          <LinkButton
            variant="tertiary/small"
            to={concurrencyPath(organization, project, environment)}
          >
            Manage
          </LinkButton>
        )
      }
    >
      {environmentFullTitle(environment)} environment paused. No new runs will be dequeued and
      executed.
    </AnimatedOrgBannerBar>
  );
}

function ArchivedEnvironmentBanner() {
  const environment = useEnvironment();

  return (
    <AnimatedOrgBannerBar show variant="warning">
      "{environment.branchName}" branch is archived and is read-only. No new runs will be dequeued
      and executed.
    </AnimatedOrgBannerBar>
  );
}
