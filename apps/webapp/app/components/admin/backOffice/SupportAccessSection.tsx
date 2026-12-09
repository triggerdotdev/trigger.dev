import { Form } from "@remix-run/react";
import type { SupportAccessMode } from "@trigger.dev/database";
import { Button } from "~/components/primitives/Buttons";
import { FormError } from "~/components/primitives/FormError";
import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import * as Property from "~/components/primitives/PropertyTable";

export const SUPPORT_ACCESS_INTENT = "set-support-access-disallowed";
export const SUPPORT_ACCESS_SAVED_VALUE = "support-access";

const MODE_LABEL: Record<SupportAccessMode, string> = {
  ALLOW: "Allow",
  REQUIRES_REQUEST: "Requires request",
  DISALLOW: "Disallowed",
};

type Props = {
  mode: SupportAccessMode;
  error?: string;
  savedJustNow: boolean;
  isSubmitting: boolean;
};

export function SupportAccessSection({ mode, error, savedJustNow, isSubmitting }: Props) {
  const disallowed = mode === "DISALLOW";

  return (
    <section className="flex flex-col gap-3 rounded-md border border-grid-bright bg-background-bright p-4">
      <div className="flex items-center justify-between">
        <Header2>Support Access</Header2>
        <Form method="post">
          <input type="hidden" name="intent" value={SUPPORT_ACCESS_INTENT} />
          <input type="hidden" name="disallowed" value={disallowed ? "false" : "true"} />
          <Button
            type="submit"
            variant={disallowed ? "tertiary/small" : "danger/small"}
            disabled={isSubmitting}
          >
            {disallowed ? "Stop disallowing" : "Disallow Support Access"}
          </Button>
        </Form>
      </div>

      {savedJustNow && (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 px-3 py-2">
          <Paragraph variant="small" className="text-green-500">
            Saved.
          </Paragraph>
        </div>
      )}

      <FormError>{error}</FormError>

      <Property.Table>
        <Property.Item>
          <Property.Label>Mode</Property.Label>
          <Property.Value>{MODE_LABEL[mode]}</Property.Value>
        </Property.Item>
      </Property.Table>

      <Paragraph variant="small" className="text-text-dimmed">
        {disallowed
          ? "Staff can't use Support Access for this organization, and its members can't change this. Stopping it puts the organization on Requires request."
          : "Disallowing blocks Support Access for this organization, unless it's banned. Pending requests are cancelled and approvals end. Members can't turn it back on."}
      </Paragraph>
    </section>
  );
}
