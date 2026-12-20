import { describe, expect, it } from "vitest";

import { isValidGitBranchName } from "./gitBranch.js";

describe("isValidGitBranchName", () => {
  it("accepts valid branch names", () => {
    expect(isValidGitBranchName("feature/valid-branch")).toBe(true);
    expect(isValidGitBranchName("main")).toBe(true);
  });

  it("rejects names git rejects", () => {
    expect(isValidGitBranchName("foo.")).toBe(false);
    expect(isValidGitBranchName(".foo")).toBe(false);
    expect(isValidGitBranchName("foo/.bar")).toBe(false);
    expect(isValidGitBranchName("foo.lock/bar")).toBe(false);
    expect(isValidGitBranchName("foo.lock")).toBe(false);
  });
});
