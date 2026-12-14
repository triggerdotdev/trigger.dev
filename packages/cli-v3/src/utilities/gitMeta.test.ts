import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitMeta, getCiBranch, sanitizeGitRemoteUrl } from "./gitMeta.js";

describe("sanitizeGitRemoteUrl", () => {
  it.each([
    ["https://token@example.com/org/repo.git", "https://example.com/org/repo.git"],
    ["https://user:password@example.com/org/repo.git", "https://example.com/org/repo.git"],
    ["ssh://git@example.com/org/repo.git", "ssh://example.com/org/repo.git"],
    ["https:/user:secret@example.com/org/repo.git", "https://example.com/org/repo.git"],
    ["https:user:secret@example.com/org/repo.git", "https://example.com/org/repo.git"],
    ["https:\\user:secret@example.com\\org\\repo.git", "https://example.com/org/repo.git"],
    [" https:/user:secret@example.com/org/repo.git ", "https://example.com/org/repo.git"],
  ])("strips userinfo from URL and scheme-looking remotes", (remote, expected) => {
    expect(sanitizeGitRemoteUrl(remote)).toBe(expected);
  });

  it.each([
    "git@example.com:org/repo.git",
    "example.com:org/repo.git",
    "/workspace/repo",
    "../repo",
    "./repo",
    "repo",
    "C:\\workspace\\repo",
    "file:///workspace/repo.git",
  ])("preserves scp-style and local remotes", (remote) => {
    expect(sanitizeGitRemoteUrl(remote)).toBe(remote);
  });

  it.each([
    "https://user:secret@ invalid/repo.git",
    "https:/user:secret@ invalid/repo.git",
    " https:/user:secret@ invalid/repo.git ",
  ])("omits malformed URL-style remotes", (remote) => {
    expect(sanitizeGitRemoteUrl(remote)).toBeUndefined();
  });
});

describe("getCiBranch", () => {
  it("returns undefined outside CI", () => {
    expect(getCiBranch({})).toBeUndefined();
  });

  it("reads GitLab branch and merge request pipelines", () => {
    expect(getCiBranch({ GITLAB_CI: "true", CI_COMMIT_BRANCH: "feature/login" })).toBe(
      "feature/login"
    );
    expect(
      getCiBranch({
        GITLAB_CI: "true",
        CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature/login",
        CI_COMMIT_BRANCH: "main",
      })
    ).toBe("feature/login");
  });

  it("prefers the pull request branch over the target branch on Travis", () => {
    expect(
      getCiBranch({ TRAVIS: "true", TRAVIS_PULL_REQUEST_BRANCH: "", TRAVIS_BRANCH: "main" })
    ).toBe("main");
    expect(
      getCiBranch({ TRAVIS: "true", TRAVIS_PULL_REQUEST_BRANCH: "fix", TRAVIS_BRANCH: "main" })
    ).toBe("fix");
  });

  it("strips branch refs and skips other refs on Azure Pipelines", () => {
    expect(getCiBranch({ TF_BUILD: "True", BUILD_SOURCEBRANCH: "refs/heads/feature/login" })).toBe(
      "feature/login"
    );
    expect(
      getCiBranch({ TF_BUILD: "True", BUILD_SOURCEBRANCH: "refs/tags/v1.0.0" })
    ).toBeUndefined();
    expect(
      getCiBranch({
        TF_BUILD: "True",
        SYSTEM_PULLREQUEST_SOURCEBRANCH: "refs/heads/feature/login",
        BUILD_SOURCEBRANCH: "refs/pull/12/merge",
      })
    ).toBe("feature/login");
  });

  it("only reads the detected provider's variables", () => {
    expect(getCiBranch({ BRANCH_NAME: "not-jenkins" })).toBeUndefined();
    expect(getCiBranch({ GITLAB_CI: "true", BRANCH_NAME: "not-jenkins" })).toBeUndefined();
    expect(
      getCiBranch({ JENKINS_URL: "https://ci.example.com", BRANCH_NAME: "feature/login" })
    ).toBe("feature/login");
  });
});

describe("createGitMeta on a GitHub Actions pull request", () => {
  let root: string | undefined;
  const cwd = process.cwd();

  afterEach(async () => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  function git(dir: string, args: string[]) {
    return execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  }

  // A checkout that lacks the pull request's head commit, as a shallow CI checkout does,
  // with an origin that has it: only a `git fetch` can bring the commit in
  async function pullRequestCheckout() {
    root = await mkdtemp(join(tmpdir(), "trigger-git-meta-"));
    const origin = join(root, "origin");
    const checkout = join(root, "checkout");
    await mkdir(origin);
    await mkdir(checkout);
    git(origin, ["init", "-q", "-b", "feature/pr"]);
    await writeFile(join(origin, "file.txt"), "x");
    git(origin, ["add", "."]);
    git(origin, ["commit", "-q", "-m", "pr head"]);
    const headSha = git(origin, ["rev-parse", "HEAD"]);
    git(checkout, ["init", "-q"]);
    git(checkout, ["remote", "add", "origin", origin]);

    const eventPath = join(root, "event.json");
    await writeFile(
      eventPath,
      JSON.stringify({ pull_request: { head: { ref: "feature/pr", sha: headSha }, state: "open" } })
    );
    for (const [name, value] of Object.entries({
      TRIGGER_GITHUB_APP: "",
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: "0".repeat(40),
      GITHUB_REF: "refs/pull/1/merge",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_PULL_REQUEST_NUMBER: "",
    })) {
      vi.stubEnv(name, value);
    }
    // The GitHub Actions path runs git in the current directory, as the job's checkout
    process.chdir(checkout);

    return { checkout, headSha };
  }

  function hasCommit(dir: string, sha: string) {
    try {
      git(dir, ["cat-file", "-e", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  // characterization: deploy's behaviour, which the offline option must leave as it is
  it("fetches the head commit for its message by default", async () => {
    const { checkout, headSha } = await pullRequestCheckout();

    const meta = await createGitMeta(checkout);

    expect(meta).toMatchObject({ commitRef: "feature/pr", commitMessage: "pr head" });
    expect(hasCommit(checkout, headSha)).toBe(true);
  });

  it("never runs git fetch when offline, and still reads the branch", async () => {
    const { checkout, headSha } = await pullRequestCheckout();

    const meta = await createGitMeta(checkout, { offline: true });

    expect(meta).toMatchObject({ commitRef: "feature/pr", commitSha: headSha });
    expect(meta?.commitMessage).toBeUndefined();
    expect(hasCommit(checkout, headSha)).toBe(false);
  });
});
