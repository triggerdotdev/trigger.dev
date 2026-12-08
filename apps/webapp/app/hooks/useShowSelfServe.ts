import { useTypedMatchesData } from "~/hooks/useTypedMatchData";
import type { loader } from "~/routes/_app.orgs.$organizationSlug/route";

function useSubscription() {
  const data = useTypedMatchesData<typeof loader>({ id: "routes/_app.orgs.$organizationSlug" });
  return data?.currentPlan?.v3Subscription;
}

/** Whether the org should see self-serve billing UI (plan picker, Stripe checkout, upgrades). */
export function useShowSelfServe(): boolean {
  return useSubscription()?.showSelfServe ?? true;
}

/** Whether the org may buy add-ons itself. A custom plan can turn this off. */
export function useCanManageAddOns(): boolean {
  const subscription = useSubscription();
  return (subscription?.showSelfServe ?? true) && subscription?.canManageAddOns !== false;
}

/** Whether the org may change its plan itself. A custom plan can turn this off. */
export function useCanChangePlan(): boolean {
  const subscription = useSubscription();
  return (subscription?.showSelfServe ?? true) && subscription?.canChangePlan !== false;
}
