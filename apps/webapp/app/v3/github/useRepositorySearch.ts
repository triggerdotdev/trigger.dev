import { useEffect, useState } from "react";
import {
  RepositorySearchAnswerSchema,
  type RepositorySearchResponse,
  type RepositorySearchStatus,
  type SearchedRepository,
  repositorySearchResult,
} from "./repositorySearch";

const REPOSITORY_SEARCH_DELAY_MS = 250;

/**
 * Searches one installation's repositories on the server as the user types, after a pause.
 * `searchPath` is the repository search route's path, without its query.
 *
 * A plain request rather than a Remix fetcher: a fetcher's failed load goes to the page's error
 * boundary, and during a rolling deploy an instance still on the previous build has no search
 * route, so it would replace the settings page. Here any failure is the search's own "failed".
 */
export function useRepositorySearch({
  installation,
  search,
  searchPath,
}: {
  installation: { id: string; repositories: SearchedRepository[] } | undefined;
  search: string;
  searchPath: string;
}): { repositories: SearchedRepository[]; status: RepositorySearchStatus } {
  const [answer, setAnswer] = useState<RepositorySearchResponse>();
  const [isLoading, setIsLoading] = useState(false);
  const query = search.trim();
  const installationId = installation?.id;

  useEffect(() => {
    if (!installationId || !query) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setIsLoading(true);
      const searched = await searchRepositories(
        `${searchPath}?${new URLSearchParams({ installationId, q: query })}`,
        { installationId, query },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setAnswer(searched);
      setIsLoading(false);
    }, REPOSITORY_SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setIsLoading(false);
    };
  }, [installationId, query, searchPath]);

  return repositorySearchResult({
    firstPage: installation?.repositories ?? [],
    installationId,
    query,
    answer,
    isLoading,
  });
}

/** The server's answer to one search, or a failed one for anything that isn't that answer. */
async function searchRepositories(
  url: string,
  search: { installationId: string; query: string },
  signal: AbortSignal
): Promise<RepositorySearchResponse> {
  const failed = { ...search, repositories: [], error: true };
  try {
    // A lapsed session redirects to the login page: not followed, it's a failed search.
    const response = await fetch(url, {
      signal,
      redirect: "manual",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return failed;
    const parsed = RepositorySearchAnswerSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : failed;
  } catch {
    // A dropped connection, a body that isn't JSON, or this search being cancelled.
    return failed;
  }
}
