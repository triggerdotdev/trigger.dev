import { CheckIcon, CreditCardIcon, XMarkIcon } from "@heroicons/react/20/solid";
import { ArrowDownCircleIcon, ArrowUpCircleIcon } from "@heroicons/react/24/outline";
import { Form, useFetcher, useLocation, useNavigation } from "@remix-run/react";
import { json } from "@remix-run/server-runtime";
import { uiComponent } from "@team-plain/ui-components";
import {
  type AddOnPricing,
  type FreePlanDefinition,
  type Limits,
  type PaidPlanDefinition,
  type Plans,
  type SetPlanBody,
  type SubscriptionResult,
} from "@trigger.dev/platform";
import React, { useEffect, useState } from "react";
import { z } from "zod";
import { DefinitionTip } from "~/components/DefinitionTooltip";
import { Feedback } from "~/components/Feedback";
import { Callout } from "~/components/primitives/Callout";
import { useFeatureFlags } from "~/hooks/useFeatureFlags";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { CheckboxWithLabel } from "~/components/primitives/Checkbox";
import { DateTime } from "~/components/primitives/DateTime";
import { FormError } from "~/components/primitives/FormError";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { Spinner } from "~/components/primitives/Spinner";
import { TextArea } from "~/components/primitives/TextArea";
import { TextLink, textLinkClassName } from "~/components/primitives/TextLink";
import { useToast } from "~/components/primitives/Toast";
import { prisma } from "~/db.server";
import { redirectWithErrorMessage } from "~/models/message.server";
import { resolveOrgIdFromSlug } from "~/models/organization.server";
import { tryCatch } from "@trigger.dev/core/v3";
import { logger } from "~/services/logger.server";
import { bustPromoCreditsCache, setPlan } from "~/services/platform.v3.server";
import { couponRefusalMessage, couponsController } from "~/services/coupons.server";
import { checkRedeemCodeRateLimit } from "~/services/couponRateLimit.server";
import { routeFreePlanToCardStep } from "~/services/freeCardStep.server";
import { clearPromoCodeCookie, getPromoCodeFromCookie } from "~/services/promoCode.server";
import { isPromoCodeSignup } from "~/utils/promoCodeSignup";
import { dashboardAction } from "~/services/routeBuilders/dashboardBuilder";
import { engine } from "~/v3/runEngine.server";
import { freeCardStepPath } from "~/components/billing/freeCardStepPath";
import { planButton, type ScheduledPlan } from "~/components/billing/freePlanLabel";
import { cn } from "~/utils/cn";
import { sendToPlain } from "~/utils/plain.server";
import { formatCurrency } from "~/utils/numberFormatter";
import { useIsUsingCouponsPlugin } from "~/routes/_app.orgs.$organizationSlug/route";
import { EnvironmentLabel } from "~/components/environments/EnvironmentLabel";

function WhiteSpinnerIcon() {
  return <Spinner color="white" />;
}

/** Why the code given with an upgrade can't be used, or null when it can. */
async function checkUpgradeCode(
  code: string,
  organizationId: string,
  userId: string
): Promise<string | null> {
  const coupons = await couponsController();
  if (!coupons) return "Promo codes aren't available.";
  // Checking answers whether a code exists, so it shares the redeem page's limit on guesses.
  if (!(await checkRedeemCodeRateLimit(userId)))
    return "Too many promo code attempts. Try again in an hour.";
  const [error, check] = await tryCatch(
    coupons.check({ code, source: "upgrade", organizationId, userId })
  );
  if (error) {
    logger.error("Promo code check failed", { organizationId, error });
    return "We couldn't check that promo code. Try again, or upgrade without it.";
  }
  return check.valid ? null : couponRefusalMessage(check.reason);
}

/** A white spinner would vanish on the secondary button's light surface. */
function InheritSpinnerIcon() {
  return <Spinner color="inherit" />;
}

export type PromoCheckResult = { promoError: string | null };

const Params = z.object({
  organizationSlug: z.string(),
});

const schema = z.object({
  type: z.enum(["free", "paid"]),
  planCode: z.string().optional(),
  promoCode: z.string().trim().max(100).optional(),
  callerPath: z.string(),
  reasons: z.union([z.string(), z.array(z.string())]).optional(),
  message: z.string().optional(),
});

export const action = dashboardAction(
  {
    params: Params,
    context: async (params) => {
      const organizationId = await resolveOrgIdFromSlug(params.organizationSlug);
      return organizationId ? { organizationId } : {};
    },
    authorization: { action: "manage", resource: { type: "billing" } },
  },
  async ({ request, params, user }) => {
    const { organizationSlug } = params;
    const formData = await request.formData();
    const reasons = formData.getAll("reasons");
    const message = formData.get("message");

    const form = schema.parse({
      ...Object.fromEntries(formData),
      reasons,
      message: message || undefined,
    });

    const organization = await prisma.organization.findFirst({
      where: { slug: organizationSlug, members: { some: { userId: user.id } } },
    });

    if (!organization) {
      throw await redirectWithErrorMessage(form.callerPath, request, "Organization not found");
    }

    // The upgrade dialog checks a code before it submits the upgrade.
    if (formData.get("intent") === "checkPromo") {
      const promoError = form.promoCode
        ? await checkUpgradeCode(form.promoCode, organization.id, user.id)
        : "Enter a promo code.";
      return json<PromoCheckResult>({ promoError });
    }

    let payload: SetPlanBody;

    switch (form.type) {
      case "free": {
        try {
          if (reasons.length > 0 || (message && message.toString().trim() !== "")) {
            await sendToPlain({
              userId: user.id,
              email: user.email,
              name: user.name ?? "",
              title: "Plan cancelation feedback",
              organizationId: organization.id,
              organizationName: organization.title,
              components: [
                uiComponent.text({
                  text: `${user.name} (${user.email}) just canceled their plan.`,
                }),
                uiComponent.divider({ spacingSize: "M" }),
                ...(reasons.length > 0
                  ? [
                      uiComponent.spacer({ size: "L" }),
                      uiComponent.text({
                        size: "L",
                        color: "NORMAL",
                        text: "Reasons:",
                      }),
                      uiComponent.text({
                        text: reasons.join(", "),
                      }),
                    ]
                  : []),
                ...(message
                  ? [
                      uiComponent.spacer({ size: "L" }),
                      uiComponent.text({
                        size: "L",
                        color: "NORMAL",
                        text: "Comment:",
                      }),
                      uiComponent.text({
                        text: message.toString(),
                      }),
                    ]
                  : []),
              ],
            });
          }
        } catch (e) {
          logger.error("Failed to submit to Plain the unsubscribe reason", {
            error: e,
            organizationSlug,
          });
        }
        payload = {
          type: "free" as const,
          userId: user.id,
        };
        break;
      }
      case "paid": {
        if (form.planCode === undefined) {
          throw await redirectWithErrorMessage(form.callerPath, request, "Not a valid plan");
        }
        // The dialog checked the code (rate limited) before submitting. It isn't checked again here:
        // a check without the limit would answer guesses, and billing checks it again on redemption.
        const promoCode = form.promoCode || undefined;
        // shortcut: @trigger.dev/platform 1.6.0's SetPlanBody predates `promoCode`, which billing accepts;
        // inline it once the webapp is on a release that has it.
        const paid = {
          type: "paid" as const,
          planCode: form.planCode,
          userId: user.id,
          ...(promoCode && { promoCode }),
        };
        payload = paid;
        break;
      }
      default: {
        throw new Error("Invalid form type");
      }
    }

    const result = await setPlan(organization, request, form.callerPath, payload, {
      invalidateBillingCache: engine.invalidateBillingCache.bind(engine),
      // Redeem a promo code carried from the /promo landing page. This runs only
      // once the Free plan has actually been provisioned (the grant target), so a
      // failed plan change never burns the one-time code. Best-effort: it must
      // never change the plan-selection outcome.
      onFreePlanProvisioned: async (response) => {
        const promoCode = await getPromoCodeFromCookie(request);
        if (!promoCode) {
          return;
        }
        const account = await prisma.user.findUnique({
          where: { id: user.id },
          select: { createdAt: true },
        });
        if (!account || !isPromoCodeSignup(organization.createdAt, account.createdAt)) return;
        const coupons = await couponsController();
        if (!coupons) return;
        const [error, applied] = await tryCatch(
          coupons.redeem({
            code: promoCode,
            source: "signup",
            organizationId: organization.id,
            userId: user.id,
          })
        );
        if (error) {
          logger.error("Signup promo code not redeemed", {
            organizationId: organization.id,
            error,
          });
          return;
        }
        if (applied.applied) {
          bustPromoCreditsCache(organization.id);
          response.headers.append("Set-Cookie", await clearPromoCodeCookie());
        }
      },
    });

    if (form.type !== "free") return result;
    return routeFreePlanToCardStep(result, organization);
  }
);

const HIPAA_ADD_ON_PRICE = "$500/month";

const pricingDefinitions = {
  usage: {
    title: "Usage",
    content: "The compute cost when tasks are executing.",
  },
  concurrentRuns: {
    title: "Concurrent runs",
    content: "The number of runs that can be executed at the same time.",
  },
  additionalConcurrency: {
    title: "Additional concurrency",
  },
  taskRun: {
    title: "Task runs",
    content: "A single execution of a task.",
  },
  tasks: {
    title: "Tasks",
    content:
      "Tasks are functions that can run for a long time and provide strong resilience to failure.",
  },
  environment: {
    title: "Environments",
    content: "The different environments available for running your tasks.",
  },
  schedules: {
    title: "Schedules",
    content: "You can attach recurring schedules to tasks using cron syntax.",
  },
  additionalSchedules: {
    title: "Additional schedules",
    content: "Then $10/month per 1,000",
  },
  alerts: {
    title: "Alert destination",
    content:
      "A single email address, Slack channel, or webhook URL that you want to send alerts to.",
  },
  realtime: {
    title: "Realtime connections",
    content:
      "Realtime allows you to send the live status and data from your runs to your frontend. This is the number of simultaneous Realtime connections that can be made.",
  },
  additionalRealtimeConnections: {
    title: "Additional Realtime connections",
    content: "Then $10/month per 1000",
  },
  additionalSeats: {
    title: "Additional seats",
    content: "Then $20/month per seat",
  },
  branches: {
    title: "Branches",
    content:
      "Preview branches allow you to test changes before deploying to production. You can have a limited number active at once (but can archive old ones).",
  },
  additionalBranches: {
    title: "Additional branches",
    content: "Then $10/month per branch",
  },
  metricDashboards: {
    title: "Custom dashboards",
    content: "Custom metric dashboards for monitoring and visualizing your task data.",
  },
  additionalDashboards: {
    title: "Additional dashboards",
    content: "Then $10/month per dashboard",
  },
  queryPeriod: {
    title: "Query period",
    content: "The maximum number of days a query can look back when analyzing your task data.",
  },
  hipaaBaa: {
    title: "HIPAA BAA",
    content:
      "A signed Business Associate Agreement (BAA) is required to run tasks that process Protected Health Information (PHI) on Trigger.dev Cloud.",
  },
};

type PricingPlansProps = {
  plans: Plans;
  concurrencyAddOnPricing: AddOnPricing;
  subscription?: SubscriptionResult;
  organizationSlug: string;
  hasPromotedPlan: boolean;
  periodEnd: Date;
  /** A Free org whose deploys wait on a verified card: its column asks for the card. */
  awaitsCardVerification?: boolean;
  /** A downgrade waiting for the next 1st; the org keeps its plan until then. */
  scheduledPlan?: ScheduledPlan;
  /** When a downgrade picked now would start, for an org whose downgrades wait for the 1st. */
  downgradesAt?: Date;
};

export function PricingPlans({
  plans,
  concurrencyAddOnPricing,
  subscription,
  organizationSlug,
  hasPromotedPlan,
  periodEnd,
  awaitsCardVerification = false,
  scheduledPlan,
  downgradesAt,
}: PricingPlansProps) {
  return (
    <div className="flex w-full flex-col">
      <div className="flex flex-col gap-3 lg:flex-row">
        <TierFree
          plan={plans.free}
          subscription={subscription}
          organizationSlug={organizationSlug}
          periodEnd={periodEnd}
          awaitsCardVerification={awaitsCardVerification}
          scheduledPlan={scheduledPlan}
        />
        <TierHobby
          plan={plans.hobby}
          organizationSlug={organizationSlug}
          subscription={subscription}
          isHighlighted={hasPromotedPlan}
          scheduledPlan={scheduledPlan}
          downgradesAt={downgradesAt}
        />
        <TierPro
          plan={plans.pro}
          organizationSlug={organizationSlug}
          subscription={subscription}
          concurrencyAddOnPricing={concurrencyAddOnPricing}
          scheduledPlan={scheduledPlan}
        />
      </div>
      <div className="mt-3">
        <TierEnterprise />
      </div>
    </div>
  );
}

const LACKING_FEATURES_REASON = "Lacking features I need";

const DOWNGRADE_REASONS = [
  "The Free plan is all I need",
  "Subscription or usage costs too expensive",
  "Bugs or technical issues",
  "No longer need the service",
  "Found a better alternative",
  LACKING_FEATURES_REASON,
] as const;

/** Unbiased Fisher-Yates on a copy, so the source array is never mutated. */
function shuffleArray<T>(items: readonly T[]): T[] {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// An org with a shared Slack support channel loses it some time after moving to a plan without Slack
// support, so say when. Keyed on the plan's feature, not its name, so new plans need no change here.
function SlackChannelNotice({ limits, className }: { limits: Limits; className: string }) {
  const { hasSlackSupportChannel, hasSlackSupportAccess } = useFeatureFlags();
  if (
    limits.support === "slack" ||
    hasSlackSupportChannel !== true ||
    hasSlackSupportAccess !== true
  )
    return null;
  return (
    <Callout variant="warning" className={className}>
      Your private Slack Connect channel with the Trigger.dev team will be archived 30 days after
      your plan changes.
    </Callout>
  );
}

/** A stable id per reason, so ids don't move when the list order does. */
function reasonId(reason: string) {
  return `reason-${reason.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export function TierFree({
  plan,
  subscription,
  organizationSlug,
  periodEnd,
  awaitsCardVerification = false,
  scheduledPlan,
}: {
  plan: FreePlanDefinition;
  subscription?: SubscriptionResult;
  organizationSlug: string;
  periodEnd: Date;
  awaitsCardVerification?: boolean;
  scheduledPlan?: ScheduledPlan;
}) {
  const location = useLocation();
  const navigation = useNavigation();
  const formAction = `/resources/orgs/${organizationSlug}/select-plan`;
  const isLoading = navigation.formAction === formAction;
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isLackingFeaturesChecked, setIsLackingFeaturesChecked] = useState(false);
  // Randomised once per mount so list position doesn't bias which reasons get picked.
  const [shuffledReasons] = useState(() => shuffleArray(DOWNGRADE_REASONS));

  // Keyed on the plan, not the object: the billing page revalidates while a change is applying.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
    setIsDialogOpen(false);
  }, [subscription?.plan?.code, subscription?.canceledAt, scheduledPlan?.code]);

  const button = planButton(plan, subscription, scheduledPlan);

  return (
    <TierContainer>
      <PricingHeader title={plan.title} cost={0} />
      {button.confirm === "downgrade" ? (
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen} key="cancel">
          <DialogTrigger asChild>
            <div className="my-6">
              <Button variant="secondary/large" fullWidth className="text-md font-medium">
                {button.label}
              </Button>
            </div>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <Form action={formAction} method="post" id="subscribe">
              <input type="hidden" name="type" value="free" />
              <input type="hidden" name="callerPath" value={location.pathname} />
              <DialogHeader>Downgrade plan?</DialogHeader>
              <div className="flex items-start gap-3 pb-6 pr-2 pt-8">
                <ArrowDownCircleIcon className="size-12 min-w-12 text-error" />
                <Paragraph variant="base/bright" className="text-text-bright">
                  Are you sure you want to downgrade? You will lose access to your current plan's
                  features on{" "}
                  <DateTime includeTime={false} date={new Date(periodEnd.getTime() + 86400000)} />.
                </Paragraph>
              </div>
              <SlackChannelNotice limits={plan.limits} className="mb-4" />
              <div>
                <div className="mb-4">
                  <Header2 className="mb-1">Why are you thinking of downgrading?</Header2>
                  <ul className="space-y-1">
                    {shuffledReasons.map((label) => (
                      <li key={label}>
                        <CheckboxWithLabel
                          id={reasonId(label)}
                          name="reasons"
                          value={label}
                          variant="simple"
                          label={label}
                          labelClassName="text-text-dimmed"
                          onChange={(isChecked: boolean) => {
                            if (label === LACKING_FEATURES_REASON) {
                              setIsLackingFeaturesChecked(isChecked);
                            }
                          }}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <Header2 className="mb-1">
                    {isLackingFeaturesChecked
                      ? "What features do you need? Or how can we improve?"
                      : "What can we do to improve?"}
                  </Header2>
                  <TextArea id="improvement-suggestions" name="message" />
                </div>
              </div>
              <DialogFooter className="mt-2">
                <Button
                  type="button"
                  variant="secondary/medium"
                  onClick={() => setIsDialogOpen(false)}
                >
                  Dismiss
                </Button>
                <Button
                  variant="danger/medium"
                  disabled={isLoading}
                  LeadingIcon={isLoading ? WhiteSpinnerIcon : undefined}
                  type="submit"
                >
                  Downgrade plan
                </Button>
              </DialogFooter>
            </Form>
          </DialogContent>
        </Dialog>
      ) : awaitsCardVerification && subscription?.plan?.type === "free" ? (
        <div className="my-6">
          <LinkButton
            variant="primary/large"
            fullWidth
            LeadingIcon={CreditCardIcon}
            to={freeCardStepPath({ slug: organizationSlug }, "billing")}
          >
            Verify card
          </LinkButton>
        </div>
      ) : (
        <Form action={formAction} method="post" id="subscribe-verified" className="my-6">
          <input type="hidden" name="type" value="free" />
          <input type="hidden" name="callerPath" value={location.pathname} />
          <Button
            variant="secondary/large"
            type="submit"
            form="subscribe-verified"
            fullWidth
            className="text-md font-medium"
            disabled={isLoading || button.disabled}
            LeadingIcon={
              isLoading && navigation.formData?.get("planCode") === null ? Spinner : undefined
            }
          >
            {button.label}
          </Button>
        </Form>
      )}
      <ul className="flex flex-col gap-2.5">
        <FeatureItem checked>
          <DefinitionTip
            title="Free credits"
            content={`You get $${plan.limits.includedUsage / 100} of usage credits each month for free.`}
          >
            ${plan.limits.includedUsage / 100} / month free credits
          </DefinitionTip>
        </FeatureItem>
        <ConcurrentRuns limits={plan.limits} />
        <FeatureItem checked>
          Unlimited{" "}
          <DefinitionTip
            title={pricingDefinitions.tasks.title}
            content={pricingDefinitions.tasks.content}
          >
            tasks
          </DefinitionTip>
        </FeatureItem>
        <TeamMembers limits={plan.limits} />
        <Environments limits={plan.limits} />
        <Branches limits={plan.limits} />
        <MetricDashboards limits={plan.limits} />
        <Schedules limits={plan.limits} />
        <LogRetention limits={plan.limits} />
        <QueryPeriod limits={plan.limits} />
        <SupportLevel limits={plan.limits} />
        <Alerts limits={plan.limits} />
        <RealtimeConcurrency limits={plan.limits} />
      </ul>
    </TierContainer>
  );
}

export function TierHobby({
  plan,
  organizationSlug,
  subscription,
  isHighlighted,
  scheduledPlan,
  downgradesAt,
}: {
  plan: PaidPlanDefinition;
  organizationSlug: string;
  subscription?: SubscriptionResult;
  isHighlighted: boolean;
  scheduledPlan?: ScheduledPlan;
  downgradesAt?: Date;
}) {
  const location = useLocation();
  const navigation = useNavigation();
  const formAction = `/resources/orgs/${organizationSlug}/select-plan`;
  const isLoading = navigation.formAction === formAction;
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  // Keyed on the plan, not the object: the billing page revalidates while a change is applying.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
    setIsDialogOpen(false);
  }, [subscription?.plan?.code, subscription?.canceledAt, scheduledPlan?.code]);

  const button = planButton(plan, subscription, scheduledPlan);

  return (
    <TierContainer isHighlighted={isHighlighted}>
      <PricingHeader title={plan.title} isHighlighted={isHighlighted} cost={plan.tierPrice} />
      <Form action={formAction} method="post" id="subscribe-hobby" className="py-6">
        <input type="hidden" name="type" value="paid" />
        <input type="hidden" name="planCode" value={plan.code} />
        <input type="hidden" name="callerPath" value={location.pathname} />
        {button.confirm === "downgrade" ? (
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen} key="downgrade">
            <DialogTrigger asChild>
              <Button variant="secondary/large" fullWidth className="text-md font-medium">
                {button.label}
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>Downgrade plan?</DialogHeader>
              <div className="mb-2 mt-4 flex items-start gap-3">
                <span>
                  <ArrowDownCircleIcon className="size-12 text-blue-500" />
                </span>
                <Paragraph variant="base/bright" className="text-text-bright">
                  {downgradesAt ? (
                    <>
                      You'll stay on {subscription?.plan?.title} until{" "}
                      <DateTime includeTime={false} date={downgradesAt} timeZone="UTC" />, then move
                      to {plan.title} with its features and included credits. The rest of this month
                      isn't refunded.
                    </>
                  ) : (
                    "By downgrading you will lose access to your current plan's features and your included credits will be reduced."
                  )}
                </Paragraph>
              </div>
              <SlackChannelNotice limits={plan.limits} className="mb-2" />
              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary/medium"
                  onClick={() => setIsDialogOpen(false)}
                >
                  Dismiss
                </Button>
                <Button
                  variant="secondary/medium"
                  disabled={isLoading}
                  LeadingIcon={isLoading ? InheritSpinnerIcon : undefined}
                  form="subscribe-hobby"
                >
                  {`Downgrade to ${plan.title}`}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : button.confirm === "upgrade" ? (
          <UpgradeDialog
            plan={plan}
            formId="subscribe-hobby"
            open={isDialogOpen}
            onOpenChange={setIsDialogOpen}
            isLoading={isLoading}
            triggerVariant={isHighlighted ? "primary/large" : "secondary/large"}
          />
        ) : (
          <Button
            variant={isHighlighted ? "primary/large" : "secondary/large"}
            fullWidth
            className="text-md font-medium"
            form="subscribe-hobby"
            disabled={isLoading || button.disabled}
            LeadingIcon={
              isLoading && navigation.formData?.get("planCode") === plan.code ? Spinner : undefined
            }
          >
            {button.label}
          </Button>
        )}
      </Form>
      <ul className="flex flex-col gap-2.5">
        <FeatureItem checked>
          <DefinitionTip
            disableHoverableContent={false}
            title="Credits included"
            content={
              <Paragraph variant="small/dimmed" spacing>
                This plan includes ${plan.limits.includedUsage / 100} of usage credits each month.
                After that's used, tasks keep running and you're billed per our{" "}
                <TextLink target="_blank" to="https://trigger.dev/pricing#computePricing">
                  compute usage rates
                </TextLink>
                .
              </Paragraph>
            }
          >
            ${plan.limits.includedUsage / 100} / month credits included
          </DefinitionTip>
        </FeatureItem>
        <ConcurrentRuns limits={plan.limits} />
        <FeatureItem checked>
          Unlimited{" "}
          <DefinitionTip
            title={pricingDefinitions.tasks.title}
            content={pricingDefinitions.tasks.content}
          >
            tasks
          </DefinitionTip>
        </FeatureItem>
        <TeamMembers limits={plan.limits} />
        <Environments limits={plan.limits} />
        <Branches limits={plan.limits} />
        <MetricDashboards limits={plan.limits} />
        <Schedules limits={plan.limits} />
        <LogRetention limits={plan.limits} />
        <QueryPeriod limits={plan.limits} />
        <SupportLevel limits={plan.limits} />
        <Alerts limits={plan.limits} />
        <RealtimeConcurrency limits={plan.limits} />
        <HIPAAAddOn price={HIPAA_ADD_ON_PRICE}>
          <Feedback
            defaultValue="hipaa"
            button={
              <span className={cn(textLinkClassName(), "cursor-pointer")}>Request a BAA</span>
            }
          />
        </HIPAAAddOn>
      </ul>
    </TierContainer>
  );
}

export function TierPro({
  plan,
  concurrencyAddOnPricing,
  organizationSlug,
  subscription,
  scheduledPlan,
}: {
  plan: PaidPlanDefinition;
  concurrencyAddOnPricing: AddOnPricing;
  organizationSlug: string;
  subscription?: SubscriptionResult;
  scheduledPlan?: ScheduledPlan;
}) {
  const location = useLocation();
  const navigation = useNavigation();
  const formAction = `/resources/orgs/${organizationSlug}/select-plan`;
  const isLoading = navigation.formAction === formAction;
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  // Keyed on the plan, not the object: the billing page revalidates while a change is applying.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
    setIsDialogOpen(false);
  }, [subscription?.plan?.code, subscription?.canceledAt, scheduledPlan?.code]);

  const button = planButton(plan, subscription, scheduledPlan);

  return (
    <TierContainer>
      <PricingHeader title={plan.title} cost={plan.tierPrice} />
      <Form action={formAction} method="post" id="subscribe-pro">
        <div className="py-6">
          <input type="hidden" name="type" value="paid" />
          <input type="hidden" name="planCode" value={plan.code} />
          <input type="hidden" name="callerPath" value={location.pathname} />
          {button.confirm === "upgrade" ? (
            <UpgradeDialog
              plan={plan}
              formId="subscribe-pro"
              open={isDialogOpen}
              onOpenChange={setIsDialogOpen}
              isLoading={isLoading}
              triggerVariant="secondary/large"
            />
          ) : (
            <Button
              variant="secondary/large"
              fullWidth
              form="subscribe-pro"
              className="text-md font-medium"
              disabled={isLoading || button.disabled}
              LeadingIcon={
                isLoading && navigation.formData?.get("planCode") === plan.code
                  ? Spinner
                  : undefined
              }
            >
              {button.label}
            </Button>
          )}
        </div>
      </Form>
      <ul className="flex flex-col gap-2.5">
        <FeatureItem checked>
          <DefinitionTip
            disableHoverableContent={false}
            title="Credits included"
            content={
              <Paragraph variant="small/dimmed" spacing>
                This plan includes ${plan.limits.includedUsage / 100} of usage credits each month.
                After that's used, tasks keep running and you're billed per our{" "}
                <TextLink target="_blank" to="https://trigger.dev/pricing#computePricing">
                  compute usage rates
                </TextLink>
                .
              </Paragraph>
            }
          >
            ${plan.limits.includedUsage / 100} / month credits included
          </DefinitionTip>
        </FeatureItem>
        <ConcurrentRuns limits={plan.limits}>
          {`Then ${formatCurrency(concurrencyAddOnPricing.centsPerStep / 100, true)}/month per ${
            concurrencyAddOnPricing.stepSize
          }`}
        </ConcurrentRuns>
        <FeatureItem checked>
          Unlimited{" "}
          <DefinitionTip
            title={pricingDefinitions.tasks.title}
            content={pricingDefinitions.tasks.content}
          >
            tasks
          </DefinitionTip>
        </FeatureItem>
        <TeamMembers limits={plan.limits}>{pricingDefinitions.additionalSeats.content}</TeamMembers>
        <Environments limits={plan.limits} />
        <Branches limits={plan.limits}>{pricingDefinitions.additionalBranches.content}</Branches>
        <MetricDashboards limits={plan.limits}>
          {pricingDefinitions.additionalDashboards.content}
        </MetricDashboards>
        <Schedules limits={plan.limits}>{pricingDefinitions.additionalSchedules.content}</Schedules>
        <LogRetention limits={plan.limits} />
        <QueryPeriod limits={plan.limits} />
        <SupportLevel limits={plan.limits} />
        <Alerts limits={plan.limits} />
        <RealtimeConcurrency limits={plan.limits}>
          {pricingDefinitions.additionalRealtimeConnections.content}
        </RealtimeConcurrency>
        <HIPAAAddOn price={HIPAA_ADD_ON_PRICE}>
          <Feedback
            defaultValue="hipaa"
            button={
              <span className={cn(textLinkClassName(), "cursor-pointer")}>Request a BAA</span>
            }
          />
        </HIPAAAddOn>
      </ul>
    </TierContainer>
  );
}

function UpgradeDialog({
  plan,
  formId,
  open,
  onOpenChange,
  isLoading,
  triggerVariant,
}: {
  plan: PaidPlanDefinition;
  formId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isLoading: boolean;
  triggerVariant: "primary/large" | "secondary/large";
}) {
  const isUsingCouponsPlugin = useIsUsingCouponsPlugin();
  const promo = usePromoCheck(formId, open);
  const isBusy = isLoading || promo.isChecking || promo.isAccepted;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant={triggerVariant} fullWidth className="text-md font-medium">
          {`Upgrade to ${plan.title}`}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="font-medium">{`Upgrade to ${plan.title}?`}</DialogTitle>
        </DialogHeader>
        <div className="mb-2 mt-4 flex items-start gap-3">
          <span>
            <ArrowUpCircleIcon className="size-12 text-primary" />
          </span>
          <Paragraph variant="base/bright" className="text-text-bright">
            {`The ${plan.title} plan is $${plan.tierPrice}/month. You get its features straight away and pay for the rest of this month pro rata.`}
          </Paragraph>
        </div>
        {isUsingCouponsPlugin && (
          <InputGroup className="mb-2">
            <Label htmlFor={`${formId}-promo-code`}>Promo code:</Label>
            <Input
              id={`${formId}-promo-code`}
              name="promoCode"
              form={formId}
              placeholder="Optional"
              autoComplete="off"
              spellCheck={false}
              value={promo.code}
              onChange={(e) => promo.setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && promo.check()) e.preventDefault();
              }}
              readOnly={promo.isAccepted}
              containerClassName={cn(
                promo.isAccepted && "border-success hover:border-success",
                promo.error && "border-error"
              )}
            />
            <FormError>{promo.error}</FormError>
          </InputGroup>
        )}
        <DialogFooter>
          <Button type="button" variant="secondary/medium" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary/medium"
            disabled={isBusy}
            LeadingIcon={isBusy ? WhiteSpinnerIcon : undefined}
            form={formId}
            onClick={(e) => {
              if (promo.check()) e.preventDefault();
            }}
          >
            Confirm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const PROMO_ACCEPTED_DELAY_MS = 1000;

/**
 * Checks a typed promo code before the upgrade is submitted. A valid code turns the field green and
 * shows a toast, then the upgrade form is submitted a second later.
 */
function usePromoCheck(formId: string, open: boolean) {
  const fetcher = useFetcher<PromoCheckResult>();
  const toast = useToast();
  const [code, setCode] = useState("");
  const [checkedCode, setCheckedCode] = useState<string | null>(null);
  const isChecking = fetcher.state !== "idle";
  const result = !isChecking && checkedCode === code.trim() ? fetcher.data : undefined;
  const isAccepted = result?.promoError === null;

  // Closing the dialog drops the check, so nothing is submitted after Cancel.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Resets the check when the dialog closes.
    if (!open) setCheckedCode(null);
  }, [open]);

  useEffect(() => {
    if (!isAccepted || !open) return;
    toast.success("Promo code accepted. It will be applied once your upgrade completes.");
    const timer = setTimeout(() => {
      (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit();
    }, PROMO_ACCEPTED_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isAccepted, open, formId, toast]);

  return {
    code,
    setCode,
    isChecking,
    isAccepted,
    error: result?.promoError ?? null,
    /** Starts a check when there's an unchecked code; true when the submit should wait for it. */
    check(): boolean {
      const typed = code.trim();
      if (!typed || isAccepted) return false;
      const form = document.getElementById(formId) as HTMLFormElement | null;
      if (!form) return false;
      const data = new FormData(form);
      data.set("promoCode", typed);
      data.set("intent", "checkPromo");
      setCheckedCode(typed);
      fetcher.submit(data, { method: "post", action: form.getAttribute("action") ?? undefined });
      return true;
    },
  };
}

export function TierEnterprise() {
  return (
    <TierContainer>
      <div className="mb-4 flex w-full flex-col items-start justify-between gap-4 lg:flex-row lg:items-center">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-xl font-medium text-text-dimmed">Enterprise</h2>
          <p className="font-sans text-lg font-normal text-text-bright">Tailor a custom plan</p>
        </div>
        <div className="w-full lg:w-auto lg:max-w-64">
          <Feedback
            defaultValue="enterprise"
            button={
              <div className="flex h-10 w-full cursor-pointer items-center justify-center rounded border border-border-bright/50 bg-secondary px-8 text-base font-medium shadow-xs transition hover:bg-background-raised dark:border-border-bright dark:hover:border-border-brighter">
                <span className="text-center text-text-bright">Contact us</span>
              </div>
            }
          />
        </div>
      </div>
      <div className="flex w-full flex-wrap items-start justify-between gap-2 lg:flex-nowrap">
        <ul className="flex w-full flex-col gap-y-3 lg:gap-y-1">
          <FeatureItem checked checkedColor="bright">
            All Pro plan features +
          </FeatureItem>
          <FeatureItem checked checkedColor="bright">
            Custom log retention
          </FeatureItem>
        </ul>
        <ul className="flex w-full flex-col gap-y-3 lg:gap-y-1">
          <FeatureItem checked checkedColor="bright">
            Priority support
          </FeatureItem>
          <FeatureItem checked checkedColor="bright">
            Role-based access control
          </FeatureItem>
        </ul>
        <ul className="flex w-full flex-col gap-y-3 lg:gap-y-1">
          <FeatureItem checked checkedColor="bright">
            SOC 2 report
          </FeatureItem>
          <FeatureItem checked checkedColor="bright">
            SSO
          </FeatureItem>
        </ul>
        <ul className="flex w-full flex-col gap-y-3 lg:gap-y-1">
          <HIPAAAddOn checkedColor="bright">
            <Feedback
              defaultValue="hipaa"
              button={
                <span className={cn(textLinkClassName(), "cursor-pointer")}>Request a BAA</span>
              }
            />
          </HIPAAAddOn>
        </ul>
      </div>
    </TierContainer>
  );
}

function TierContainer({
  children,
  isHighlighted,
  className,
}: {
  children: React.ReactNode;
  isHighlighted?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex w-full min-w-64 flex-col p-6",
        isHighlighted ? "border border-indigo-500" : "border border-grid-dimmed",
        className
      )}
    >
      {children}
    </div>
  );
}

function PricingHeader({
  title,
  cost: flatCost,
  isHighlighted,
  per = "/month",
  maximumFractionDigits = 0,
}: {
  title: string;
  cost?: number;
  isHighlighted?: boolean;
  per?: string;
  maximumFractionDigits?: number;
}) {
  const dollarFormatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits,
  });

  return (
    <div className="flex flex-col gap-2">
      <h2
        className={cn(
          "text-xl font-medium",
          isHighlighted ? "text-indigo-500" : "text-text-dimmed"
        )}
      >
        {title}
      </h2>
      {flatCost === 0 || flatCost ? (
        <h3 className="text-4xl font-medium tabular-nums text-text-bright">
          {dollarFormatter.format(flatCost)}
          <span className="ml-1 text-sm font-normal tracking-wide text-text-dimmed">{per}</span>
        </h3>
      ) : (
        <h2 className="text-4xl font-medium">Custom</h2>
      )}
    </div>
  );
}

function FeatureItem({
  checked,
  checkedColor = "primary",
  children,
}: {
  checked?: boolean;
  checkedColor?: "primary" | "bright";
  children: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-2">
      {checked ? (
        <CheckIcon
          className={cn(
            "mt-0.5 size-4 min-w-4",
            checkedColor === "primary" ? "text-primary" : "text-text-bright"
          )}
        />
      ) : (
        <XMarkIcon className="mt-0.5 size-4 min-w-4 text-text-faint" />
      )}
      <div
        className={cn(
          "font-sans text-sm font-normal",
          checked ? "text-text-bright" : "text-text-dimmed"
        )}
      >
        {children}
      </div>
    </li>
  );
}

function ConcurrentRuns({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  return (
    <FeatureItem checked>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-center gap-1">
          {limits.concurrentRuns.canExceed ? (
            <>
              {limits.concurrentRuns.number}
              {"+"}
            </>
          ) : (
            <>{limits.concurrentRuns.number} </>
          )}
          <DefinitionTip
            title={pricingDefinitions.concurrentRuns.title}
            content={
              <div className="flex flex-col">
                <Paragraph variant="small/dimmed" spacing>
                  {pricingDefinitions.concurrentRuns.content}
                </Paragraph>

                <div className="flex items-center gap-x-1">
                  <EnvironmentLabel environment={{ type: "PRODUCTION" }} />
                  <span>
                    {limits.concurrentRuns.production}
                    {limits.concurrentRuns.canExceed ? "+" : ""}
                  </span>
                </div>
                <div className="flex items-center gap-x-1">
                  <EnvironmentLabel environment={{ type: "STAGING" }} />
                  <span>
                    {limits.concurrentRuns.staging}
                    {limits.concurrentRuns.canExceed ? "+" : ""}
                  </span>
                </div>
                <div className="flex items-center gap-x-1">
                  <EnvironmentLabel environment={{ type: "PREVIEW" }} />
                  <span>
                    {limits.concurrentRuns.preview}
                    {limits.concurrentRuns.canExceed ? "+" : ""}
                  </span>
                </div>
                <div className="flex items-center gap-x-1">
                  <EnvironmentLabel environment={{ type: "DEVELOPMENT" }} />
                  <span>
                    {limits.concurrentRuns.development}
                    {limits.concurrentRuns.canExceed ? "+" : ""}
                  </span>
                </div>
              </div>
            }
          >
            concurrent runs
          </DefinitionTip>
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}

function TeamMembers({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  return (
    <FeatureItem checked>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-center gap-1">
          {limits.teamMembers.number}
          {limits.teamMembers.canExceed ? "+" : ""} team members
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}

function Environments({ limits }: { limits: Limits }) {
  return (
    <FeatureItem checked>
      {limits.hasStagingEnvironment ? "Dev, Preview and Prod" : "Dev and Prod"}{" "}
      <DefinitionTip
        title={pricingDefinitions.environment.title}
        content={pricingDefinitions.environment.content}
      >
        environments
      </DefinitionTip>
    </FeatureItem>
  );
}

function Schedules({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  return (
    <FeatureItem checked>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-center gap-1">
          {limits.schedules.number}
          {limits.schedules.canExceed ? "+" : ""}{" "}
          <DefinitionTip
            title={pricingDefinitions.schedules.title}
            content={pricingDefinitions.schedules.content}
          >
            schedules
          </DefinitionTip>
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}

function LogRetention({ limits }: { limits: Limits }) {
  return <FeatureItem checked>{limits.logRetentionDays.number} day log retention</FeatureItem>;
}

function SupportLevel({ limits }: { limits: Limits }) {
  return (
    <FeatureItem checked>
      {limits.support === "community" ? "Community support" : "Priority support"}
    </FeatureItem>
  );
}

function Alerts({ limits }: { limits: Limits }) {
  if (limits.alerts.number === 0) {
    return (
      <FeatureItem>
        <DefinitionTip
          title={pricingDefinitions.alerts.title}
          content={pricingDefinitions.alerts.content}
        >
          Alert destinations
        </DefinitionTip>
      </FeatureItem>
    );
  }

  return (
    <FeatureItem checked>
      {limits.alerts.number}
      {limits.alerts.canExceed ? "+" : ""}{" "}
      <DefinitionTip
        title={pricingDefinitions.alerts.title}
        content={pricingDefinitions.alerts.content}
      >
        alert destinations
      </DefinitionTip>
    </FeatureItem>
  );
}

function RealtimeConcurrency({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  return (
    <FeatureItem checked>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-start gap-1">
          {limits.realtimeConcurrentConnections.canExceed ? (
            <>
              {limits.realtimeConcurrentConnections.number}
              {"+"}
            </>
          ) : (
            <>{limits.realtimeConcurrentConnections.number} </>
          )}{" "}
          <DefinitionTip
            title={pricingDefinitions.realtime.title}
            content={pricingDefinitions.realtime.content}
          >
            concurrent Realtime connections
          </DefinitionTip>
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}

function MetricDashboards({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  if (limits.metricDashboards.number === 0) {
    return (
      <FeatureItem>
        <DefinitionTip
          title={pricingDefinitions.metricDashboards.title}
          content={pricingDefinitions.metricDashboards.content}
        >
          Custom dashboards
        </DefinitionTip>
      </FeatureItem>
    );
  }

  return (
    <FeatureItem checked>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-center gap-1">
          {limits.metricDashboards.number}
          {limits.metricDashboards.canExceed ? "+" : ""}{" "}
          <DefinitionTip
            title={pricingDefinitions.metricDashboards.title}
            content={pricingDefinitions.metricDashboards.content}
          >
            custom {limits.metricDashboards.number === 1 ? "dashboard" : "dashboards"}
          </DefinitionTip>
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}

function QueryPeriod({ limits }: { limits: Limits }) {
  return (
    <FeatureItem checked>
      {limits.queryPeriodDays.number} {limits.queryPeriodDays.number === 1 ? "day" : "days"}{" "}
      <DefinitionTip
        title={pricingDefinitions.queryPeriod.title}
        content={pricingDefinitions.queryPeriod.content}
      >
        query period
      </DefinitionTip>
    </FeatureItem>
  );
}

function HIPAAAddOn({
  price,
  children,
  checkedColor = "primary",
}: {
  price?: string;
  children?: React.ReactNode;
  checkedColor?: "primary" | "bright";
}) {
  return (
    <FeatureItem checked checkedColor={checkedColor}>
      <div className="flex flex-col gap-y-0.5">
        <div>
          <DefinitionTip
            title={pricingDefinitions.hipaaBaa.title}
            content={pricingDefinitions.hipaaBaa.content}
          >
            HIPAA BAA
          </DefinitionTip>{" "}
          add-on
        </div>
        {(price || children) && (
          <span className="text-xs text-text-dimmed">
            {price}
            {price && children && " · "}
            {children}
          </span>
        )}
      </div>
    </FeatureItem>
  );
}

function Branches({ limits, children }: { limits: Limits; children?: React.ReactNode }) {
  return (
    <FeatureItem checked={limits.branches.number > 0}>
      <div className="flex flex-col gap-y-0.5">
        <div className="flex items-center gap-1">
          {limits.branches.number > 0 && (
            <>
              {limits.branches.number}
              {limits.branches.canExceed ? "+ " : " "}
            </>
          )}
          <DefinitionTip
            title={pricingDefinitions.branches.title}
            content={pricingDefinitions.branches.content}
          >
            {limits.branches.number > 0 ? "preview" : "Preview"} branches
          </DefinitionTip>
        </div>
        {children && <span className="text-xs text-text-dimmed">{children}</span>}
      </div>
    </FeatureItem>
  );
}
