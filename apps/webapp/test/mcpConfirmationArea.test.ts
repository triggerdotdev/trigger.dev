import { describe, expect, it } from "vitest";
import { areaConfirmation, type ConfirmationMode } from "~/utils/mcpConfirmationArea";

const rows = (...modes: ConfirmationMode[]) =>
  modes.map((mode, i) => ({ title: `Tool ${i + 1}`, mode }));

describe("areaConfirmation", () => {
  it.each([
    { name: "all the same", modes: ["skip", "skip"], shown: "skip", exceptions: [] },
    {
      name: "a minority on the other side",
      modes: ["skip", "ask", "skip"],
      shown: "skip",
      exceptions: ["Tool 2"],
    },
    { name: "a tie", modes: ["skip", "ask"], shown: "ask", exceptions: ["Tool 1"] },
  ] as const)("$name", ({ modes, shown, exceptions }) => {
    const summary = areaConfirmation(rows(...modes));
    expect({ shown: summary.shown, exceptions: summary.exceptions }).toEqual({
      shown,
      exceptions,
    });
  });
});
