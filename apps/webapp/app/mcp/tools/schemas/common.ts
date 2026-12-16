import { z } from "zod";

// Any JSON value. The type list only changes the served JSON Schema; validation stays z.any(), with no parsing cost.
export const jsonPayload = z
  .any()
  .meta({ type: ["object", "array", "string", "number", "boolean", "null"] });

const ProjectRefSchema = z
  .string()
  .describe(
    "Project ref (proj_…). Get it from list_projects. Without it the call is refused with the projects you can use."
  )
  .optional();

export const CommonProjectsInput = z.object({
  projectRef: ProjectRefSchema,
  environment: z
    .enum(["dev", "staging", "prod", "preview"])
    .describe("Environment: dev, staging, prod or preview. Defaults to dev.")
    .default("dev"),
  branch: z
    .string()
    .describe('Preview branch name, only with environment "preview" (or a dev branch with "dev").')
    .optional(),
});

export type CommonProjectsInput = z.output<typeof CommonProjectsInput>;

const RUN_ENVIRONMENT = "Environment the run is in. Leave it out and the run is found by its ID.";
const EnvironmentName = z.enum(["dev", "staging", "prod", "preview"]);

export const RunEnvironmentArgument = EnvironmentName.describe(RUN_ENVIRONMENT).optional();

export const RunProjectRefArgument = z
  .string()
  .describe("Project ref (proj_…). Get it from list_projects. Can be left out with a run ID.")
  .optional();

export const CommonRunsInput = CommonProjectsInput.extend({
  environment: EnvironmentName.describe(RUN_ENVIRONMENT).default("dev"),
  runId: z.string().describe("The ID of the run to get the details of, starts with run_"),
});
