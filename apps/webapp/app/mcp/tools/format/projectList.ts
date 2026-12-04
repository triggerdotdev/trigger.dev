import { fenceUntrusted } from "../../gate/fence.server";
import { quoted } from "./logFields";

const VALUE_CHARS = 256;

export type ListedProject = {
  name: string;
  slug: string;
  externalRef: string;
  organization: { id: string; title: string; slug: string };
};

export type ProjectFilters = { organization?: string; search?: string };

export function filterProjects<T extends ListedProject>(
  projects: T[],
  { organization, search }: ProjectFilters
): T[] {
  const needle = search?.toLowerCase();
  return projects.filter(
    (project) =>
      (organization === undefined || project.organization.slug === organization) &&
      (!needle ||
        [project.name, project.slug, project.externalRef].some((value) =>
          value.toLowerCase().includes(needle)
        ))
  );
}

export function projectListText(
  projects: ListedProject[],
  filters: ProjectFilters,
  memberSlugs: string[] = []
): string {
  const { organization } = filters;
  if (organization !== undefined) {
    if (!memberSlugs.includes(organization)) {
      return `No organization with that slug among yours. Your organization slugs: ${memberSlugs.map((slug) => quoted(slug, VALUE_CHARS)).join(", ")}`;
    }
    if (!projects.some((project) => project.organization.slug === organization)) {
      return `Organization ${quoted(organization, VALUE_CHARS)} has no projects.`;
    }
  }
  const matches = filterProjects(projects, filters);
  if (matches.length === 0) return projects.length === 0 ? "" : "No projects match.";

  const organizations = [
    ...new Map(matches.map((project) => [project.organization.id, project.organization])).values(),
  ];
  const blocks = organizations.map((organization) => ({
    organization,
    rows: matches
      .filter((project) => project.organization.id === organization.id)
      .map(
        (project) =>
          `- ${quoted(project.name, VALUE_CHARS)} projectRef=${project.externalRef} slug=${quoted(project.slug, VALUE_CHARS)}`
      ),
  }));

  const text = blocks.map(({ organization, rows }) =>
    [
      `## Organization id=${organization.id} projects:`,
      fenceUntrusted(
        [
          "",
          `organization ${quoted(organization.title, VALUE_CHARS)} slug=${quoted(organization.slug, VALUE_CHARS)}`,
          ...rows,
          "",
        ].join("\n"),
        "project-list"
      ),
    ].join("\n")
  );

  if (filters.organization === undefined && !filters.search && blocks.length > 1) {
    text.push("Pass organization or search to narrow this list.");
  }
  return text.join("\n");
}
