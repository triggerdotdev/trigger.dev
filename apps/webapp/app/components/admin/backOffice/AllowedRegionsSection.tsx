import { Form } from "@remix-run/react";
import { useState } from "react";
import { Button } from "~/components/primitives/Buttons";
import { FormError } from "~/components/primitives/FormError";
import { Header2 } from "~/components/primitives/Headers";
import { Input } from "~/components/primitives/Input";
import { Label } from "~/components/primitives/Label";
import { Paragraph } from "~/components/primitives/Paragraph";
import * as Property from "~/components/primitives/PropertyTable";

export const ALLOWED_REGIONS_INTENT = "change-allowed-regions";
export const ALLOWED_REGIONS_SAVED_VALUE = "allowed-regions";

type FieldErrors = Record<string, string[] | undefined> | null;

type AllowedRegionsProject = {
  id: string;
  name: string;
  slug: string;
  allowedRegions: string[];
  defaultRegion: string | null;
};

type Props = {
  projects: AllowedRegionsProject[];
  errors: FieldErrors;
  savedJustNow: boolean;
  /** False for a staff grant that can view the org but not edit it: the list without the form. */
  canEdit: boolean;
  isSubmitting: boolean;
};

export function AllowedRegionsSection({
  projects,
  errors,
  savedJustNow,
  canEdit,
  isSubmitting,
}: Props) {
  const fieldError = (field: string) =>
    errors && field in errors ? errors[field]?.[0] : undefined;

  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [regions, setRegions] = useState("");
  const [confirmProjectName, setConfirmProjectName] = useState("");
  const project = projects.find((candidate) => candidate.id === projectId);

  return (
    <section className="flex flex-col gap-3 rounded-md border border-grid-bright bg-background-bright p-4">
      <Header2>Allowed regions</Header2>

      {savedJustNow && (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 px-3 py-2">
          <Paragraph variant="small" className="text-green-500">
            Saved.
          </Paragraph>
        </div>
      )}

      <Paragraph variant="small" className="text-text-dimmed">
        A non-empty list is a fixed allow list: the project stops picking up new regions
        automatically.
      </Paragraph>

      {projects.length === 0 ? (
        <Paragraph variant="small" className="text-text-dimmed">
          This organization has no projects.
        </Paragraph>
      ) : (
        <>
          <Property.Table>
            {projects.map((item) => (
              <Property.Item key={item.id}>
                <Property.Label>
                  {item.name} ({item.slug})
                </Property.Label>
                <Property.Value>
                  {item.allowedRegions.length === 0
                    ? "No restriction"
                    : item.allowedRegions.join(", ")}
                  {item.defaultRegion ? ` (default: ${item.defaultRegion})` : ""}
                </Property.Value>
              </Property.Item>
            ))}
          </Property.Table>

          {canEdit && (
            <Form method="post" className="flex flex-col gap-3 pt-2">
              <input type="hidden" name="intent" value={ALLOWED_REGIONS_INTENT} />
              <input type="hidden" name="projectId" value={projectId} />
              <input
                type="hidden"
                name="expectedAllowedRegions"
                value={JSON.stringify(project?.allowedRegions ?? [])}
              />
              <div className="flex flex-col gap-1">
                <Label>Project</Label>
                <select
                  className="h-8 rounded border border-grid-bright bg-background-dimmed px-2 text-sm text-text-bright"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  {projects.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({item.slug})
                    </option>
                  ))}
                </select>
                <FormError>{fieldError("projectId")}</FormError>
              </div>
              <div className="flex flex-col gap-1">
                <Label>Regions (master queues, comma separated)</Label>
                <Input
                  name="regions"
                  value={regions}
                  onChange={(e) => setRegions(e.target.value)}
                />
                <FormError>{fieldError("regions")}</FormError>
              </div>
              <div className="flex flex-col gap-1">
                <Label>
                  To reset, type the project name ({project?.name ?? ""}, slug {project?.slug ?? ""}
                  )
                </Label>
                <Input
                  name="confirmProjectName"
                  value={confirmProjectName}
                  onChange={(e) => setConfirmProjectName(e.target.value)}
                />
              </div>
              <FormError>{fieldError("operation")}</FormError>
              <div className="flex items-center gap-2">
                <Button
                  type="submit"
                  name="operation"
                  value="add"
                  variant="primary/medium"
                  disabled={isSubmitting || !regions.trim()}
                >
                  Add
                </Button>
                <Button
                  type="submit"
                  name="operation"
                  value="remove"
                  variant="secondary/medium"
                  disabled={isSubmitting || !regions.trim()}
                >
                  Remove
                </Button>
                <Button
                  type="submit"
                  name="operation"
                  value="reset"
                  variant="danger/medium"
                  disabled={isSubmitting || !project || confirmProjectName !== project.name}
                >
                  Reset to no restriction
                </Button>
              </div>
            </Form>
          )}
        </>
      )}
    </section>
  );
}
