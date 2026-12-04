import { z } from "zod";

export const ListOrgsInput = z.object({});
export const ListProjectsInput = z.object({
  organization: z.string().min(1).describe("Organization slug, exact match.").optional(),
  search: z
    .string()
    .min(1)
    .describe("Case-insensitive text in a project name, slug or projectRef.")
    .optional(),
});
