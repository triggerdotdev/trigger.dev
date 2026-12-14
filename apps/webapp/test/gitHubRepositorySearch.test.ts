import { postgresTest } from "@internal/testcontainers";
import { PrismaClient } from "@trigger.dev/database";
import { describe, expect, it, vi } from "vitest";
import { repositorySearchResult } from "~/v3/github/repositorySearch";
import {
  GITHUB_INSTALLATION_ID_MAX_LENGTH,
  GITHUB_REPOSITORY_LIST_LIMIT,
  GITHUB_REPOSITORY_SEARCH_LIMIT,
  GITHUB_REPOSITORY_SEARCH_MAX_LENGTH,
  listGitHubAppInstallations,
  searchGitHubAppRepositories,
  searchRepositoriesForConnectDialog,
} from "~/presenters/v3/gitHubRepositories.server";
import { createTestOrgProjectWithMember, uniqueId } from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 120_000 });

// More repositories than the connect dialog loads up front.
const REPOSITORY_COUNT = GITHUB_REPOSITORY_LIST_LIMIT + 50;

const repositoryName = (index: number) => `repo-${String(index).padStart(3, "0")}`;
const repositoryNames = Array.from({ length: REPOSITORY_COUNT }, (_, i) => repositoryName(i));

let appInstallationId = 1_000;

async function createInstallation(
  prisma: PrismaClient,
  organizationId: string,
  names: string[],
  state: { suspendedAt?: Date; deletedAt?: Date } = {}
) {
  appInstallationId += 1;
  const installation = await prisma.githubAppInstallation.create({
    data: {
      appInstallationId: BigInt(appInstallationId),
      targetId: 1n,
      targetType: "Organization",
      accountHandle: uniqueId("acme"),
      repositorySelection: "ALL",
      organizationId,
      ...state,
    },
  });
  // Stored in reverse name order, as a sync from GitHub can leave them, so a list
  // with no order of its own does not happen to come back sorted.
  await prisma.githubRepository.createMany({
    data: [...names].reverse().map((name, index) => ({
      githubId: BigInt(index + 1),
      name,
      fullName: `acme/${name}`,
      htmlUrl: `https://github.com/acme/${name}`,
      private: index % 2 === 0,
      defaultBranch: "main",
      installationId: installation.id,
    })),
  });
  return installation;
}

async function seed(prisma: PrismaClient) {
  const { user, organization } = await createTestOrgProjectWithMember(prisma);
  const installation = await createInstallation(prisma, organization.id, repositoryNames);
  return { user, organization, installation };
}

describe("the GitHub connect dialog's repositories", () => {
  // Catches: an installation with more repositories than the dialog loads listing an
  // arbitrary subset, so which repositories a user could pick changed from load to load.
  postgresTest("lists each installation's first repositories by name", async ({ prisma }) => {
    const { organization } = await seed(prisma);

    const [installation] = await listGitHubAppInstallations(prisma, organization.id);

    expect(installation.repositories.map((repository) => repository.name)).toEqual(
      repositoryNames.slice(0, GITHUB_REPOSITORY_LIST_LIMIT)
    );
  });

  // Catches: a repository past the dialog's first page that no search could find,
  // because the search only filtered the repositories already loaded.
  postgresTest("lists or finds every stored repository by its name", async ({ prisma }) => {
    const { user, organization, installation } = await seed(prisma);

    const [listed] = await listGitHubAppInstallations(prisma, organization.id);
    const listedNames = new Set(listed.repositories.map((repository) => repository.name));
    const unreachable: string[] = [];
    for (const name of repositoryNames) {
      if (listedNames.has(name)) continue;
      const found = await searchGitHubAppRepositories(prisma, {
        userId: user.id,
        organizationId: organization.id,
        installationId: installation.id,
        query: name.toUpperCase(),
      });
      if (!found.some((repository) => repository.fullName === `acme/${name}`)) {
        unreachable.push(name);
      }
    }

    expect(listedNames.size).toBe(GITHUB_REPOSITORY_LIST_LIMIT);
    expect(unreachable).toEqual([]);
  });

  // Catches: a search that returns every match of a short query, or returns them in
  // an order that changes between keystrokes.
  postgresTest("returns a bounded page of matches ordered by name", async ({ prisma }) => {
    const { user, organization, installation } = await seed(prisma);

    const found = await searchGitHubAppRepositories(prisma, {
      userId: user.id,
      organizationId: organization.id,
      installationId: installation.id,
      query: "repo-",
    });

    expect(found.map((repository) => repository.name)).toEqual(
      repositoryNames.slice(0, GITHUB_REPOSITORY_SEARCH_LIMIT)
    );
  });

  // Catches: a repository named exactly as searched that never came back, because more names
  // containing the query sorted before it than one search returns, and it sat past the first page.
  postgresTest("finds the repository named exactly as searched first", async ({ prisma }) => {
    const { user, organization } = await createTestOrgProjectWithMember(prisma);
    // Every `team-web-*` sorts before `web`, and there are more than either limit.
    const longerNames = Array.from(
      { length: GITHUB_REPOSITORY_LIST_LIMIT + 50 },
      (_, i) => `team-web-${String(i).padStart(3, "0")}`
    );
    const installation = await createInstallation(prisma, organization.id, [...longerNames, "web"]);

    const found = await searchGitHubAppRepositories(prisma, {
      userId: user.id,
      organizationId: organization.id,
      installationId: installation.id,
      query: "WEB",
    });

    expect(found.map((repository) => repository.name)).toEqual([
      "web",
      ...longerNames.slice(0, GITHUB_REPOSITORY_SEARCH_LIMIT - 1),
    ]);
  });

  // Catches: a search that reaches repositories through an installation id alone, so a
  // member of one organization could list another organization's repositories.
  postgresTest(
    "finds nothing in an installation the caller's organization doesn't own",
    async ({ prisma }) => {
      const caller = await seed(prisma);
      const other = await seed(prisma);
      // The caller belongs to this organization too, but is searching from their own.
      const alsoMember = await seed(prisma);
      await prisma.orgMember.create({
        data: {
          userId: caller.user.id,
          organizationId: alsoMember.organization.id,
          role: "MEMBER",
        },
      });
      const suspended = await createInstallation(prisma, caller.organization.id, ["repo-hidden"], {
        suspendedAt: new Date(),
      });
      const deleted = await createInstallation(prisma, caller.organization.id, ["repo-hidden"], {
        deletedAt: new Date(),
      });

      // Each query is a stored repository's exact name, so both the exact lookup and the
      // substring search must keep to the caller's scope.
      const cases = [
        {
          name: "the installation of another organization the caller belongs to",
          userId: caller.user.id,
          organizationId: caller.organization.id,
          installationId: alsoMember.installation.id,
          query: repositoryName(0),
        },
        {
          name: "an organization the caller isn't a member of",
          userId: caller.user.id,
          organizationId: other.organization.id,
          installationId: other.installation.id,
          query: repositoryName(0),
        },
        {
          name: "a suspended installation",
          userId: caller.user.id,
          organizationId: caller.organization.id,
          installationId: suspended.id,
          query: "repo-hidden",
        },
        {
          name: "a deleted installation",
          userId: caller.user.id,
          organizationId: caller.organization.id,
          installationId: deleted.id,
          query: "repo-hidden",
        },
      ];

      for (const { name, ...scope } of cases) {
        const found = await searchGitHubAppRepositories(prisma, scope);
        expect(found, name).toEqual([]);
      }
    }
  );

  // Catches: a search passing `_` and `%` through as LIKE wildcards, so `_` matched any
  // character and `%` matched every repository.
  postgresTest("matches `_` and `%` literally", async ({ prisma }) => {
    const { user, organization } = await createTestOrgProjectWithMember(prisma);
    const installation = await createInstallation(prisma, organization.id, [
      "api_v1",
      "apixv1",
      "docs\\site",
    ]);
    const search = (query: string) =>
      searchGitHubAppRepositories(prisma, {
        userId: user.id,
        organizationId: organization.id,
        installationId: installation.id,
        query,
      }).then((found) => found.map((repository) => repository.name));

    expect(await search("i_v")).toEqual(["api_v1"]);
    // Also catches the exact match listed twice, since the substring search finds it too.
    expect(await search("api_v1")).toEqual(["api_v1"]);
    expect(await search("%")).toEqual([]);
    expect(await search("s\\s")).toEqual(["docs\\site"]);
  });
});

describe("the GitHub connect dialog's repository search", () => {
  // Catches: a search the caller may not run, or one the database failed, throwing from
  // the loader, which replaced the whole settings page with its error boundary.
  postgresTest("answers a refused or failed search with an error", async ({ prisma }) => {
    const { user, organization, installation } = await seed(prisma);
    const scope = {
      userId: user.id,
      organizationId: organization.id,
      installationId: installation.id,
      query: "repo-001",
    };
    const unreachable = new PrismaClient({
      datasources: { db: { url: "postgresql://nobody@127.0.0.1:1/none?connect_timeout=2" } },
    });

    try {
      // Longer than any GitHub repository name: nothing to find and no query to run, so even
      // a database that can't be reached answers without an error.
      const tooLong = "r".repeat(GITHUB_REPOSITORY_SEARCH_MAX_LENGTH + 1);
      expect(
        await searchRepositoriesForConnectDialog(unreachable, {
          ...scope,
          query: tooLong,
          canManageGithub: true,
        })
      ).toEqual({
        installationId: installation.id,
        query: tooLong,
        repositories: [],
        error: false,
      });
      // A malformed installation id is refused before any query: a query would find nothing
      // and answer without an error.
      for (const installationId of ["", "i".repeat(GITHUB_INSTALLATION_ID_MAX_LENGTH + 1)]) {
        expect(
          await searchRepositoriesForConnectDialog(prisma, {
            ...scope,
            installationId,
            canManageGithub: true,
          })
        ).toEqual({ installationId, query: "repo-001", repositories: [], error: true });
      }
      expect(
        await searchRepositoriesForConnectDialog(prisma, { ...scope, canManageGithub: true })
      ).toMatchObject({
        installationId: installation.id,
        query: "repo-001",
        repositories: [expect.objectContaining({ name: "repo-001" })],
        error: false,
      });
      expect(
        await searchRepositoriesForConnectDialog(prisma, { ...scope, canManageGithub: false })
      ).toEqual({
        installationId: installation.id,
        query: "repo-001",
        repositories: [],
        error: true,
      });
      expect(
        await searchRepositoriesForConnectDialog(unreachable, { ...scope, canManageGithub: true })
      ).toEqual({
        installationId: installation.id,
        query: "repo-001",
        repositories: [],
        error: true,
      });
    } finally {
      await unreachable.$disconnect();
    }
  });
});

describe("what the GitHub connect dialog offers while the user searches", () => {
  const firstPage = [
    { id: "r1", name: "api-worker" },
    { id: "r2", name: "docs" },
  ];
  const answer = (query: string, repositories = [{ id: "r9", name: "zz-docs-site" }]) => ({
    installationId: "inst-1",
    query,
    repositories,
    error: false,
  });
  const searching = { firstPage, installationId: "inst-1", isLoading: false };

  // characterization: each state keeps the first page, so the list never blanks. Each name is the
  // regression the case catches.
  it.each([
    {
      name: "a cleared search shows the first page, not the last answer's matches",
      input: { ...searching, query: "", answer: answer("docs") },
      status: "idle",
    },
    {
      name: "before any answer it says Searching…, not No matching repositories",
      input: { ...searching, query: "docs", answer: undefined },
      status: "searching",
    },
    {
      name: "after switching accounts the other installation's answer is ignored",
      input: {
        ...searching,
        query: "docs",
        answer: { ...answer("docs"), installationId: "inst-2" },
      },
      status: "searching",
    },
    {
      name: "a failed search says Couldn't search, not Searching… forever",
      input: { ...searching, query: "docs", answer: { ...answer("docs", []), error: true } },
      status: "failed",
    },
    {
      name: "a newer search after a failed one says Searching…, not the old failure",
      input: {
        ...searching,
        query: "docs",
        answer: { ...answer("docs", []), error: true },
        isLoading: true,
      },
      status: "searching",
    },
  ])("$name", ({ input, status }) => {
    expect(repositorySearchResult(input)).toEqual({ repositories: firstPage, status });
  });

  // Catches: first-page repositories the dialog's fuzzy filter matched (`apiworker` finds
  // `api-worker`) vanishing once the server, which matches names literally, answered without them.
  it("offers the first page beside the server's matches once answered", () => {
    const serverMatches = [firstPage[1], { id: "r9", name: "zz-docs-site" }];

    expect(
      repositorySearchResult({ ...searching, query: "docs", answer: answer("docs", serverMatches) })
    ).toEqual({ repositories: [...firstPage, serverMatches[1]], status: "idle" });
    expect(
      repositorySearchResult({ ...searching, query: "apiworker", answer: answer("apiworker", []) })
    ).toEqual({ repositories: firstPage, status: "idle" });
  });

  // characterization: catches the list blanking between keystrokes, when the last answer's
  // matches were dropped while a newer search was on its way.
  it("keeps the last answer's matches while a newer search is on its way", () => {
    for (const input of [
      { ...searching, query: "docs-", answer: answer("docs") },
      { ...searching, query: "docs", answer: answer("docs"), isLoading: true },
    ]) {
      const result = repositorySearchResult(input);
      expect(result.status).toBe("searching");
      expect(result.repositories).toEqual(expect.arrayContaining(answer("docs").repositories));
    }
  });
});
