import { type Prisma, type PrismaReplicaClient } from "@trigger.dev/database";
import { logger } from "~/services/logger.server";

/** Repositories each installation lists up front in the connect dialog. */
export const GITHUB_REPOSITORY_LIST_LIMIT = 200;
/** Repositories one search in the connect dialog returns. */
export const GITHUB_REPOSITORY_SEARCH_LIMIT = 50;
/** GitHub caps a repository name at 100 characters, so a longer search matches nothing. */
export const GITHUB_REPOSITORY_SEARCH_MAX_LENGTH = 100;
/** Longer than any installation id (a cuid), so a longer one is malformed. */
export const GITHUB_INSTALLATION_ID_MAX_LENGTH = 64;

const repositorySelect = {
  id: true,
  name: true,
  fullName: true,
  htmlUrl: true,
  private: true,
} satisfies Prisma.GithubRepositorySelect;

// By name, then id, so a page is the same on every load.
const repositoryOrder = [
  { name: "asc" },
  { id: "asc" },
] satisfies Prisma.GithubRepositoryOrderByWithRelationInput[];

/** The organization's active installations, each with its first repositories by name. */
export function listGitHubAppInstallations(prisma: PrismaReplicaClient, organizationId: string) {
  return prisma.githubAppInstallation.findMany({
    where: {
      organizationId,
      deletedAt: null,
      suspendedAt: null,
    },
    select: {
      id: true,
      accountHandle: true,
      targetType: true,
      appInstallationId: true,
      repositories: {
        select: repositorySelect,
        orderBy: repositoryOrder,
        take: GITHUB_REPOSITORY_LIST_LIMIT,
      },
    },
    take: 20,
    orderBy: {
      createdAt: "desc",
    },
  });
}

type RepositorySearchScope = {
  userId: string;
  organizationId: string;
  installationId: string;
  query: string;
};

// Prisma passes `contains`, and `equals` ignoring case, to ILIKE as is, so `_` and `%` would
// match any character.
function escapeLikePattern(text: string) {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * The stored repositories of one active installation whose name contains `query`, ignoring
 * case: the one named exactly `query` first, when there is one, then the rest by name. The
 * installation must belong to `organizationId`, and `userId` must be a member of it: any other
 * installation id finds nothing.
 */
export async function searchGitHubAppRepositories(
  prisma: PrismaReplicaClient,
  { userId, organizationId, installationId, query }: RepositorySearchScope
) {
  const inInstallation = {
    installationId,
    installation: {
      organizationId,
      deletedAt: null,
      suspendedAt: null,
      organization: { members: { some: { userId } } },
    },
  } satisfies Prisma.GithubRepositoryWhereInput;

  // Looked up on its own, since more names containing it can sort before it than one search
  // returns. GitHub names are unique within an account, ignoring case, so there is at most one.
  const [exactMatch, matches] = await Promise.all([
    prisma.githubRepository.findFirst({
      where: { ...inInstallation, name: { equals: escapeLikePattern(query), mode: "insensitive" } },
      select: repositorySelect,
      orderBy: repositoryOrder,
    }),
    prisma.githubRepository.findMany({
      where: {
        ...inInstallation,
        name: { contains: escapeLikePattern(query), mode: "insensitive" },
      },
      select: repositorySelect,
      orderBy: repositoryOrder,
      take: GITHUB_REPOSITORY_SEARCH_LIMIT,
    }),
  ]);
  if (!exactMatch) return matches;

  const otherMatches = matches.filter((repository) => repository.id !== exactMatch.id);
  return [exactMatch, ...otherMatches].slice(0, GITHUB_REPOSITORY_SEARCH_LIMIT);
}

/**
 * The connect dialog's answer to one search. A search the caller may not run, or one that
 * failed, comes back as an answer marked `error`, which the dialog shows as a failed search.
 */
export async function searchRepositoriesForConnectDialog(
  prisma: PrismaReplicaClient,
  { canManageGithub, ...scope }: RepositorySearchScope & { canManageGithub: boolean }
) {
  const answer = { installationId: scope.installationId, query: scope.query };
  const isInstallationIdValid =
    scope.installationId.length > 0 &&
    scope.installationId.length <= GITHUB_INSTALLATION_ID_MAX_LENGTH;
  if (!canManageGithub || !isInstallationIdValid) {
    return { ...answer, repositories: [], error: true };
  }
  if (scope.query.length > GITHUB_REPOSITORY_SEARCH_MAX_LENGTH) {
    return { ...answer, repositories: [], error: false };
  }

  try {
    const repositories = await searchGitHubAppRepositories(prisma, scope);
    return { ...answer, repositories, error: false };
  } catch (error) {
    logger.error("Failed to search GitHub repositories", {
      organizationId: scope.organizationId,
      userId: scope.userId,
      installationId: scope.installationId,
      error,
    });
    return { ...answer, repositories: [], error: true };
  }
}
