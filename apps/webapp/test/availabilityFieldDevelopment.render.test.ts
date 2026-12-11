import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AvailabilityField } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/AvailabilityField";
import { DEVELOPMENT_BUILDS_ONLY_MESSAGE } from "~/v3/environmentVariables/dashboardAvailability";

function render(development: "only" | "included") {
  return renderToString(
    createElement(AvailabilityField, {
      availability: { runs: false, builds: true },
      onChange: () => {},
      touched: true,
      development,
    })
  );
}

const posted = (html: string, name: string) =>
  html.match(new RegExp(`name="${name}" value="(\\w+)"`))?.[1];

describe("Available in with Development as a target", () => {
  it("locks Development alone to runs and posts runs, whatever was chosen before", () => {
    const html = render("only");
    expect(posted(html, "availableInRuns")).toBe("true");
    expect(posted(html, "availableInBuilds")).toBe("false");
    expect(html.match(/<input type="checkbox"[^>]*disabled=""/g)).toHaveLength(2);
    expect(html).not.toContain(DEVELOPMENT_BUILDS_ONLY_MESSAGE);
  });

  it("keeps the choice and warns when Development is one of several targets", () => {
    const html = render("included");
    expect(posted(html, "availableInRuns")).toBe("false");
    expect(posted(html, "availableInBuilds")).toBe("true");
    expect(html).not.toMatch(/<input type="checkbox"[^>]*disabled=""/);
    expect(html).toContain(DEVELOPMENT_BUILDS_ONLY_MESSAGE);
  });
});
