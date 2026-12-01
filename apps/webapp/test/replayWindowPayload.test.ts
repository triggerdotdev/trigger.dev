import { describe, expect, it } from "vitest";
import { bufferAnnotation, replayWindowPayload } from "~/v3/buffer/replayWindowPayload";

const ENVELOPE = "application/x-trigger-buffer+json";
const buffer = { itemCount: 2, closeReason: "count", firstItemAt: 1, closedAt: 2 };

describe("replayWindowPayload", () => {
  it("leaves a run that isn't buffered alone", () => {
    expect(
      replayWindowPayload({ payload: "{}", payloadType: "application/json", annotations: {} })
    ).toBeUndefined();
  });

  it("makes an inline window editable", () => {
    const payload = JSON.stringify({
      items: [
        { data: '{"a":1}', dataType: "application/json" },
        { data: '{"a":2}', dataType: "application/json" },
      ],
    });
    expect(
      replayWindowPayload({ payload, payloadType: ENVELOPE, annotations: { buffer } })
    ).toEqual({ itemCount: 2, editable: true });
  });

  // Catches: the editor showing "[stored item: ...]" strings that a submit would send as items.
  it("keeps a window with an item stored on its own read-only", () => {
    const payload = JSON.stringify({
      items: [
        { data: '{"a":1}', dataType: "application/json" },
        { data: "run_1/payload-1.json", dataType: "application/store" },
      ],
    });
    expect(
      replayWindowPayload({ payload, payloadType: ENVELOPE, annotations: { buffer } })?.editable
    ).toBe(false);
  });

  // Catches: an offloaded window (application/store) losing its window treatment in the dialog.
  it("keeps an offloaded window read-only, found by its annotation", () => {
    expect(
      replayWindowPayload({
        payload: "run_1/payload.json",
        payloadType: "application/store",
        annotations: {
          buffer: { itemCount: 100, closeReason: "count", firstItemAt: 1, closedAt: 2 },
        },
      })
    ).toEqual({ itemCount: 100, editable: false });
  });
});

describe("bufferAnnotation", () => {
  // Catches: a malformed or missing buffer field throwing, or a plain run's other annotations
  // deciding whether its buffer field is read.
  it("reads only the buffer field", () => {
    expect(bufferAnnotation(null)).toBeUndefined();
    expect(bufferAnnotation({ triggerSource: "sdk" })).toBeUndefined();
    expect(bufferAnnotation({ buffer: { itemCount: "x" } })).toBeUndefined();
    expect(bufferAnnotation({ triggerSource: 42, buffer })).toEqual(buffer);
  });
});
