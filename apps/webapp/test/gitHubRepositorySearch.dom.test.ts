// @vitest-environment jsdom
import type { EntryRoute } from "@remix-run/react/dist/routes";
import { createClientRoutes } from "@remix-run/react/dist/routes";
import type { RouteModules } from "@remix-run/react/dist/routeModules";
import { createRequestHandler, type ServerBuild } from "@remix-run/server-runtime";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { Outlet, RouterProvider, createMemoryRouter } from "react-router-dom";
import { typedjson } from "remix-typedjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRepositorySearch } from "~/v3/github/useRepositorySearch";

// The connect dialog's page and its repository search route, as the Remix build declares them.
const PAGE_ROUTE_ID = "routes/settings";
const SEARCH_ROUTE_ID =
  "routes/resources.orgs.$organizationSlug.projects.$projectParam.env.$envParam.github-repositories";
const SEARCH_PATH = "/resources/orgs/acme/projects/web/env/prod/github-repositories";
const BOUNDARY_TEXT = "The settings page's error boundary";

type Repository = { id: string; name: string; fullName: string; private: boolean; htmlUrl: string };

const repository = (index: number): Repository => ({
  id: `repo_${index}`,
  name: `repo-${index}`,
  fullName: `acme/repo-${index}`,
  private: false,
  htmlUrl: `https://github.com/acme/repo-${index}`,
});

const INSTALLATION_ID = "inst_1";
const FIRST_PAGE = [repository(1), repository(2)];
// Beyond the first page: only the server's search finds them.
const STORED = [...FIRST_PAGE, repository(10), repository(11), repository(12)];

/** A webapp instance: the real Remix server runtime, with or without the search route. */
function webappInstance({
  hasSearchRoute,
  search = async ({ request }) => {
    const url = new URL(request.url);
    const query = url.searchParams.get("q") ?? "";
    // The answer the real loader sends: `searchRepositoriesForConnectDialog`, as typedjson.
    return typedjson({
      installationId: url.searchParams.get("installationId") ?? "",
      query,
      repositories: STORED.filter((repo) => repo.name.includes(query)),
      error: false,
    });
  },
}: {
  hasSearchRoute: boolean;
  search?: (args: { request: Request }) => Promise<Response>;
}) {
  const page = () => null;
  const build = {
    mode: "production",
    entry: {
      module: {
        // As entry.server does: the page's HTML, with the status Remix chose (404 for no route).
        default: (_request: Request, status: number) =>
          new Response("<html></html>", { status, headers: { "Content-Type": "text/html" } }),
        handleError: () => {},
      },
    },
    routes: {
      root: { id: "root", path: "", module: { default: page } },
      [PAGE_ROUTE_ID]: {
        id: PAGE_ROUTE_ID,
        parentId: "root",
        path: "settings",
        module: { default: page },
      },
      ...(hasSearchRoute && {
        [SEARCH_ROUTE_ID]: {
          id: SEARCH_ROUTE_ID,
          parentId: "root",
          path: "resources/orgs/:organizationSlug/projects/:projectParam/env/:envParam/github-repositories",
          module: { loader: search },
        },
      }),
    },
    assets: { entry: { imports: [], module: "" }, routes: {}, url: "", version: "test" },
    publicPath: "/",
    assetsBuildDirectory: "",
    future: {},
    isSpaMode: false,
  } as unknown as ServerBuild;
  return createRequestHandler(build, "production");
}

/** The load balancer between the browser and the instances of a rolling deploy. */
function routeRequestsTo(
  answer: (request: Request, signal: AbortSignal | undefined) => Promise<Response>
) {
  const requests: { url: URL; signal: AbortSignal | undefined }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    let url = new URL(href, "http://localhost");
    const signal = init?.signal ?? undefined;
    // As fetch does: follow redirects, up to its limit, unless asked not to.
    for (let redirects = 0; ; redirects++) {
      requests.push({ url, signal });
      const response = await answer(new Request(url), signal);
      const location = response.headers.get("Location");
      const isRedirect = response.status >= 300 && response.status < 400 && location !== null;
      if (!isRedirect || init?.redirect === "manual" || redirects === MAX_REDIRECTS) {
        return response;
      }
      url = new URL(location, url);
    }
  });
  return requests;
}

const MAX_REDIRECTS = 20;

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});

/**
 * Renders the dialog's search on a page of a browser running this build's client: the real
 * Remix client routes (whose manifest has the search route) in the real router.
 */
async function renderSearchPage() {
  let setSearch: (search: string) => void = () => {};
  function Page() {
    const [search, setSearchState] = useState("");
    setSearch = setSearchState;
    const { repositories, status } = useRepositorySearch({
      installation: { id: INSTALLATION_ID, repositories: FIRST_PAGE },
      search,
      searchPath: SEARCH_PATH,
    });
    return createElement(
      "div",
      null,
      createElement("p", { "data-testid": "status" }, status),
      createElement(
        "ul",
        null,
        repositories.map((repo) => createElement("li", { key: repo.id }, repo.name))
      )
    );
  }
  const entryRoute = (route: Partial<EntryRoute> & { id: string }): EntryRoute => ({
    path: "",
    hasAction: false,
    hasLoader: false,
    hasClientAction: false,
    hasClientLoader: false,
    hasErrorBoundary: false,
    module: "",
    ...route,
  });
  const manifest = {
    root: entryRoute({ id: "root", hasErrorBoundary: true }),
    [PAGE_ROUTE_ID]: entryRoute({
      id: PAGE_ROUTE_ID,
      parentId: "root",
      path: "settings",
      hasErrorBoundary: true,
    }),
    [SEARCH_ROUTE_ID]: entryRoute({
      id: SEARCH_ROUTE_ID,
      parentId: "root",
      path: "resources/orgs/:organizationSlug/projects/:projectParam/env/:envParam/github-repositories",
      hasLoader: true,
    }),
  };
  const Boundary = () => createElement("p", null, BOUNDARY_TEXT);
  const routeModules = {
    root: { default: () => createElement(Outlet), ErrorBoundary: Boundary },
    [PAGE_ROUTE_ID]: { default: Page, ErrorBoundary: Boundary },
    [SEARCH_ROUTE_ID]: {},
  } as unknown as RouteModules;

  // react-router's own constructor, as Remix's: it wires each route's ErrorBoundary.
  const router = createMemoryRouter(
    createClientRoutes(manifest, routeModules, null, {} as never, false),
    {
      initialEntries: ["/settings"],
      hydrationData: { loaderData: { root: null, [PAGE_ROUTE_ID]: null } },
    }
  );

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(RouterProvider, { router })));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
    router.dispose();
  };

  const status = () => container.querySelector("[data-testid=status]")?.textContent;
  const names = () => Array.from(container.querySelectorAll("li"), (item) => item.textContent);
  const type = async (search: string) => {
    await act(async () => setSearch(search));
  };
  return { router, container, status, names, type };
}

describe("the connect dialog's repository search during a rolling deploy", () => {
  // Catches: a search answered by an instance still on the previous build (no search route)
  // replacing the whole settings page with its error boundary.
  it("fails in place when an instance without the search route answers", async () => {
    const previousBuild = webappInstance({ hasSearchRoute: false });
    routeRequestsTo((request) => previousBuild(request));
    const page = await renderSearchPage();

    await page.type("repo-1");
    await vi.waitFor(() => expect(page.status() ?? page.container.textContent).toBe("failed"));

    expect(page.router.state.errors).toBeNull();
    expect(page.container.textContent).not.toContain(BOUNDARY_TEXT);
    expect(page.names()).toEqual(["repo-1", "repo-2"]);
  });

  // Catches: any other answer that isn't the search's (a proxy's page, a dropped connection,
  // another shape) reaching the error boundary, or leaving the search spinning.
  const brokenAnswers: { name: string; answer: () => Promise<Response> }[] = [
    {
      name: "a page that isn't JSON",
      answer: async () =>
        new Response("<html>Bad gateway</html>", { headers: { "Content-Type": "text/html" } }),
    },
    {
      name: "a dropped connection",
      answer: async () => {
        throw new TypeError("Failed to fetch");
      },
    },
    {
      name: "JSON of another shape",
      answer: async () => Response.json({ repositories: "none" }),
    },
    {
      name: "a server error",
      answer: async () => new Response("Unexpected Server Error", { status: 500 }),
    },
  ];
  for (const { name, answer } of brokenAnswers) {
    it(`fails in place on ${name}`, async () => {
      routeRequestsTo(answer);
      const page = await renderSearchPage();

      await page.type("repo-1");
      await vi.waitFor(() => expect(page.status() ?? page.container.textContent).toBe("failed"));

      expect(page.router.state.errors).toBeNull();
      expect(page.names()).toEqual(["repo-1", "repo-2"]);
    });
  }

  // characterization: an instance with the search route answers as before the change.
  it("lists the first page and the matches beyond it from an instance with the search route", async () => {
    const currentBuild = webappInstance({ hasSearchRoute: true });
    const requests = routeRequestsTo((request) => currentBuild(request));
    const page = await renderSearchPage();

    await page.type("repo-1");
    await vi.waitFor(() =>
      expect(page.names()).toEqual(["repo-1", "repo-2", "repo-10", "repo-11", "repo-12"])
    );
    expect(page.status()).toBe("idle");
    expect(requests.map(({ url }) => url.searchParams.get("q"))).toEqual(["repo-1"]);
    expect(requests[0].url.pathname).toBe(SEARCH_PATH);
    expect(requests[0].url.searchParams.get("installationId")).toBe(INSTALLATION_ID);
  });

  // Catches: a lapsed session's redirect to the login page being followed, its HTML fetched
  // and parsed as the search's answer.
  it("fails without following a lapsed session's redirect to the login page", async () => {
    const requests = routeRequestsTo(async (request) =>
      new URL(request.url).pathname === "/login"
        ? new Response("<html>Log in</html>", { headers: { "Content-Type": "text/html" } })
        : new Response(null, { status: 302, headers: { Location: "/login" } })
    );
    const page = await renderSearchPage();

    await page.type("repo-1");
    await vi.waitFor(() => expect(page.status()).toBe("failed"));

    expect(page.names()).toEqual(["repo-1", "repo-2"]);
    expect(requests.map(({ url }) => url.pathname)).toEqual([SEARCH_PATH]);
  });

  // Catches: a cancelled search's late answer overwriting the newer one's results.
  it("cancels the older search when a newer one starts, and drops its late answer", async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstAnswerRead: () => void = () => {};
    const firstRead = new Promise<void>((resolve) => (firstAnswerRead = resolve));
    const currentBuild = webappInstance({
      hasSearchRoute: true,
      search: async ({ request }) => {
        const url = new URL(request.url);
        const query = url.searchParams.get("q") ?? "";
        if (query === "repo-1") await firstHeld;
        return typedjson({
          installationId: INSTALLATION_ID,
          query,
          repositories: STORED.filter((repo) => repo.name.includes(query)),
          error: false,
        });
      },
    });
    // The stub ignores the cancel, as a browser can't take back an answer already received, and
    // tells when the dialog has read the older answer's body.
    const requests = routeRequestsTo(async (request) => {
      const response = await currentBuild(request);
      if (new URL(request.url).searchParams.get("q") !== "repo-1") return response;
      const body = await response.text();
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
            firstAnswerRead();
          },
        },
        // Nothing is read ahead, so `pull` runs only when the dialog reads the body.
        { highWaterMark: 0 }
      );
      return new Response(stream, { status: response.status, headers: response.headers });
    });
    const page = await renderSearchPage();

    await page.type("repo-1");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await page.type("repo-12");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(page.status()).toBe("idle"));

    // The older answer arrives after the newer one, and changes nothing.
    releaseFirst();
    await firstRead;
    await act(async () => {
      // One task after the body is read, the dialog has parsed it and set any state it would.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(page.status()).toBe("idle");
    expect(page.names()).toEqual(["repo-1", "repo-2", "repo-12"]);
  });
});
