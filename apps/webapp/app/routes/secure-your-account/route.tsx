import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { redirect } from "@remix-run/node";
import type { ShouldRevalidateFunction } from "@remix-run/react";
import { useFetcher } from "@remix-run/react";
import { ShieldCheckIcon } from "lucide-react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { BackgroundWrapper } from "~/components/BackgroundWrapper";
import { AppContainer, MainCenteredContainer } from "~/components/layout/AppLayout";
import { Button } from "~/components/primitives/Buttons";
import { FormButtons } from "~/components/primitives/FormButtons";
import { FormTitle } from "~/components/primitives/FormTitle";
import { Paragraph } from "~/components/primitives/Paragraph";
import {
  shouldShowMfaOnboardingStep,
  skipMfaOnboarding,
} from "~/services/mfa/mfaOnboarding.server";
import { requireUser, requireUserId } from "~/services/session.server";
import { sanitizeRedirectPath } from "~/utils";
import { pageMeta } from "~/utils/pageTitle";
import { MfaQrCodeForm, MfaRecoveryCodesForm } from "../resources.account.mfa.setup/MfaSetupDialog";
import { useMfaSetup } from "../resources.account.mfa.setup/useMfaSetup";

export const meta = pageMeta("Secure your account");

export async function loader({ request }: LoaderFunctionArgs) {
  const user = await requireUser(request);
  const redirectTo = sanitizeRedirectPath(new URL(request.url).searchParams.get("redirectTo"));

  // Already set MFA up or already skipped this once: never show it again.
  if (!shouldShowMfaOnboardingStep(user)) {
    throw redirect(redirectTo);
  }

  return typedjson({ redirectTo });
}

export async function action({ request }: ActionFunctionArgs) {
  const userId = await requireUserId(request);
  const formData = await request.formData();
  const redirectTo = sanitizeRedirectPath(formData.get("redirectTo")?.toString());
  await skipMfaOnboarding(userId);
  return redirect(redirectTo);
}

// Turning MFA on would make the loader redirect away before the recovery codes are shown.
export const shouldRevalidate: ShouldRevalidateFunction = () => false;

export default function Page() {
  const { redirectTo } = useTypedLoaderData<typeof loader>();
  const { state, actions } = useMfaSetup(false);
  const skipFetcher = useFetcher<typeof action>();
  const isSkipping = skipFetcher.state !== "idle";

  const recoveryCodes = state.recoveryCodes?.length ? state.recoveryCodes : undefined;
  const hasStartedSetup = Boolean(state.setupData) || Boolean(recoveryCodes);

  return (
    <AppContainer className="bg-background-deep">
      <BackgroundWrapper>
        <MainCenteredContainer
          variant="onboarding"
          className="max-w-116 rounded-lg border border-grid-bright bg-background-dimmed p-5 shadow-lg"
        >
          <FormTitle
            LeadingIcon={<ShieldCheckIcon className="size-7 text-indigo-500" />}
            title={recoveryCodes ? "Recovery codes" : "Secure your account"}
            description={
              hasStartedSetup
                ? undefined
                : "Add an authenticator app as a second step when you sign in, so a leaked password alone isn't enough to get into your account."
            }
          />

          {recoveryCodes ? (
            <MfaRecoveryCodesForm
              recoveryCodes={recoveryCodes}
              onContinue={() => actions.saveRecoveryCodes(redirectTo)}
            />
          ) : state.setupData ? (
            <MfaQrCodeForm
              setupData={state.setupData}
              error={state.error}
              isSubmitting={state.isSubmitting}
              onValidate={actions.validateTotp}
              onCancel={actions.cancelSetup}
            />
          ) : (
            <FormButtons
              cancelButton={
                <skipFetcher.Form method="post">
                  <input type="hidden" name="redirectTo" value={redirectTo} />
                  <Button type="submit" variant="tertiary/medium" isLoading={isSkipping}>
                    Skip for now
                  </Button>
                </skipFetcher.Form>
              }
              confirmButton={
                <Button
                  type="button"
                  variant="primary/medium"
                  isLoading={state.isSubmitting}
                  onClick={actions.enableMfa}
                >
                  Set up now
                </Button>
              }
            />
          )}

          {hasStartedSetup ? null : (
            <Paragraph variant="small" className="pt-3 text-center">
              You can turn this on or off any time from your account security settings.
            </Paragraph>
          )}
        </MainCenteredContainer>
      </BackgroundWrapper>
    </AppContainer>
  );
}
