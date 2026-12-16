import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import * as Property from "~/components/primitives/PropertyTable";

type ConcurrencyEnvironment = {
  id: string;
  project: string;
  /** "Production", "Development: owner@acme.test" and so on. */
  label: string;
  limit: number;
  /** What the environment can burst to: the limit times its burst factor. */
  burst: number;
};

type Props = {
  organizationLimit: number;
  environments: ConcurrencyEnvironment[];
  /** True when there are more environments than are listed. */
  more: boolean;
};

/**
 * The org's concurrency limits, read only, so a support session can answer "what is my limit"
 * from here. They change in billing ("Increase concurrency quota"), not in the back office.
 */
export function ConcurrencySection({ organizationLimit, environments, more }: Props) {
  return (
    <section className="flex flex-col gap-3 rounded-md border border-grid-bright bg-background-bright p-4">
      <Header2>Concurrency</Header2>
      <Paragraph variant="small" className="text-text-dimmed">
        Read only. Concurrency quota changes are made in billing with a Billing change grant.
      </Paragraph>
      <Property.Table>
        <Property.Item>
          <Property.Label>Organization limit</Property.Label>
          <Property.Value>{organizationLimit.toLocaleString()}</Property.Value>
        </Property.Item>
        {environments.map((env) => (
          <Property.Item key={env.id}>
            <Property.Label>
              {env.project}: {env.label}
            </Property.Label>
            <Property.Value>
              {env.limit.toLocaleString()}, bursts up to {env.burst.toLocaleString()}
            </Property.Value>
          </Property.Item>
        ))}
      </Property.Table>
      {more && (
        <Paragraph variant="small" className="text-text-dimmed">
          Showing the first {environments.length} environments.
        </Paragraph>
      )}
    </section>
  );
}
