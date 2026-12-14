import { z } from "zod";

export type RepositorySearchStatus = "idle" | "searching" | "failed";

type RepositorySearchAnswer<TRepository> = {
  installationId: string;
  query: string;
  repositories: TRepository[];
  error: boolean;
};

/** What the repository search route answers: `searchRepositoriesForConnectDialog`'s result. */
export const RepositorySearchAnswerSchema = z.object({
  installationId: z.string(),
  query: z.string(),
  repositories: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      fullName: z.string(),
      private: z.boolean(),
      htmlUrl: z.string(),
    })
  ),
  error: z.boolean(),
});

export type RepositorySearchResponse = z.infer<typeof RepositorySearchAnswerSchema>;
export type SearchedRepository = RepositorySearchResponse["repositories"][number];

/**
 * The repositories the connect dialog offers for one installation, and where its search stands:
 * the installation's first page by name, and, once the server has answered a search, the matches
 * it found beyond that page. The dialog's own filter narrows and ranks them. While a newer search
 * is on its way the last answer stays, so the list doesn't blank. `answer` is the server's
 * latest, whichever search it was for.
 */
export function repositorySearchResult<TRepository extends { id: string }>({
  firstPage,
  installationId,
  query,
  answer,
  isLoading,
}: {
  firstPage: TRepository[];
  installationId: string | undefined;
  query: string;
  answer: RepositorySearchAnswer<TRepository> | undefined;
  isLoading: boolean;
}): { repositories: TRepository[]; status: RepositorySearchStatus } {
  if (!query) return { repositories: firstPage, status: "idle" };

  const installationAnswer = answer?.installationId === installationId ? answer : undefined;
  const isAnswered = installationAnswer?.query === query && !isLoading;
  if (!installationAnswer || installationAnswer.error) {
    return { repositories: firstPage, status: isAnswered ? "failed" : "searching" };
  }
  return {
    repositories: withMatchesBeyond(firstPage, installationAnswer.repositories),
    status: isAnswered ? "idle" : "searching",
  };
}

// The server matches names literally, while the dialog's filter also matches loosely
// (`apiworker` finds `api-worker`), so the first page stays for the filter to match.
function withMatchesBeyond<TRepository extends { id: string }>(
  firstPage: TRepository[],
  matches: TRepository[]
) {
  const firstPageIds = new Set(firstPage.map((repository) => repository.id));
  return [...firstPage, ...matches.filter((repository) => !firstPageIds.has(repository.id))];
}
