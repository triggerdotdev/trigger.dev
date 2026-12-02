import { describe, expect, it } from "vitest";
import { parseTree } from "~/components/code/jsonProperties";

describe("parseTree", () => {
  it("unpacks JSON stored as a string, including JSON nested inside it", () => {
    const body = JSON.stringify({
      type: "meeting.speech",
      data: { words: [{ text: "using" }], meta: JSON.stringify({ host: true }) },
    });
    const tree = parseTree(JSON.stringify({ id: "live-meeting-5", action: body }, null, 2));

    expect(tree).toEqual({
      kind: "object",
      fromString: false,
      entries: [
        ["id", { kind: "primitive", value: "live-meeting-5" }],
        [
          "action",
          {
            kind: "object",
            fromString: true,
            entries: [
              ["type", { kind: "primitive", value: "meeting.speech" }],
              [
                "data",
                {
                  kind: "object",
                  fromString: false,
                  entries: [
                    [
                      "words",
                      {
                        kind: "array",
                        fromString: false,
                        items: [
                          {
                            kind: "object",
                            fromString: false,
                            entries: [["text", { kind: "primitive", value: "using" }]],
                          },
                        ],
                      },
                    ],
                    [
                      "meta",
                      {
                        kind: "object",
                        fromString: true,
                        entries: [["host", { kind: "primitive", value: true }]],
                      },
                    ],
                  ],
                },
              ],
            ],
          },
        ],
      ],
    });
  });

  it("leaves strings that are not JSON objects or arrays alone", () => {
    const tree = parseTree(JSON.stringify({ broken: "{not json", number: "42", text: "hi" }));

    expect(tree).toEqual({
      kind: "object",
      fromString: false,
      entries: [
        ["broken", { kind: "primitive", value: "{not json" }],
        ["number", { kind: "primitive", value: "42" }],
        ["text", { kind: "primitive", value: "hi" }],
      ],
    });
  });

  it("keeps JSON text as a string when unpacking would round a large integer", () => {
    const action = '{"id":9223372036854775807,"type":"invoice.paid"}';
    const tree = parseTree(JSON.stringify({ action }));

    expect(tree).toEqual({
      kind: "object",
      fromString: false,
      entries: [["action", { kind: "primitive", value: action }]],
    });
  });

  it("returns undefined when the properties are not a JSON object or array", () => {
    expect(parseTree('"just a string"')).toBeUndefined();
    expect(parseTree("not json")).toBeUndefined();
  });
});
