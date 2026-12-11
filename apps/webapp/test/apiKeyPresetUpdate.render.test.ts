// @vitest-environment jsdom
import { type ApiKeyCapabilityCatalogue } from "@trigger.dev/plugins";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { OperatingSystemContextProvider } from "~/components/primitives/OperatingSystemProvider";
import { ShortcutsProvider } from "~/components/primitives/ShortcutsProvider";
import { ApiKeyAccessCell } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.apikeys/ApiKeyAccessCell";
import { PresetUpdate } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.apikeys/PresetUpdate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The truncated label measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const level = (id: string, label: string) => ({ id, label, scopes: [] });
const catalogue: ApiKeyCapabilityCatalogue = {
  available: true,
  capabilities: [
    {
      id: "buildEnvVars",
      label: "Build env vars",
      levels: [level("none", "None"), level("readWrite", "Read & write")],
    },
    {
      id: "branches",
      label: "Preview branches",
      levels: [level("none", "None"), level("manage", "Manage")],
    },
  ],
};

describe("PresetUpdate", () => {
  // Catches: the note or the update missing from a key that reads every variable, a second update
  // button, or the update not said to narrow the key to build variables.
  it("gives a key that reads every variable one preset update that says it narrows", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          OperatingSystemContextProvider,
          { platform: "mac" },
          createElement(
            ShortcutsProvider,
            null,
            createElement(PresetUpdate, {
              catalogue,
              presetLabel: "Deploy only",
              drift: [
                {
                  capabilityId: "buildEnvVars",
                  from: "none",
                  to: "readWrite",
                  gains: true,
                  loses: false,
                },
                { capabilityId: "branches", from: "none", to: "manage", gains: true, loses: false },
              ],
              narrowsToBuildEnvVars: true,
              readsAllEnvVars: true,
              canEditAccess: true,
              onUpdate: () => {},
            })
          )
        )
      );
    });

    const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
    expect(buttons).toEqual(["Update to current preset"]);
    expect(container.textContent).toContain(
      "This key can read every environment variable. Deploys only need the variables available in builds."
    );
    expect(container.textContent).toContain(
      "Deploy only now reads only build variables and adds Preview branches."
    );
    act(() => root.unmount());
  });
});

describe("ApiKeyAccessCell", () => {
  async function renderCell(readsAllEnvVars: boolean) {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          OperatingSystemContextProvider,
          { platform: "mac" },
          createElement(ApiKeyAccessCell, { label: "Deploy only", hasDrift: true, readsAllEnvVars })
        )
      );
    });
    const markers = {
      warnings: [...container.querySelectorAll('[role="img"]')].map((marker) =>
        marker.getAttribute("aria-label")
      ),
      driftDots: container.querySelectorAll(".rounded-full").length,
    };
    act(() => root.unmount());
    return markers;
  }

  // Catches: a marked key showing two markers or a warning that doesn't name the fix, or the
  // drift dot lost on keys that aren't marked.
  it("gives a marked key one warning that names the update, and keeps the drift dot on others", async () => {
    expect(await renderCell(true)).toEqual({
      warnings: [
        "This key can read every environment variable. Update it to the current Deploy only preset to limit it to build variables.",
      ],
      driftDots: 0,
    });
    expect(await renderCell(false)).toEqual({ warnings: [], driftDots: 1 });
  });
});
