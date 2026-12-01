import { describe, expect, it } from "vitest";
import {
  parsePacketAsJson,
  prettyPrintPacket,
  resolvePresignedPacketUrl,
} from "../src/v3/utils/ioSerialization.js";
import { BUFFER_ENVELOPE_PACKET_TYPE } from "../src/v3/schemas/schemas.js";

const envelope = JSON.stringify({
  items: [
    { data: JSON.stringify({ id: "a" }), dataType: "application/json" },
    {
      data: '{"json":{"at":"2026-11-26T00:00:00.000Z"},"meta":{"values":{"at":["Date"]}}}',
      dataType: "application/super+json",
    },
    { data: "item_1/payload.json", dataType: "application/store" },
  ],
});

describe("buffer envelope packets", () => {
  // Catches: runs.retrieve returning the raw envelope string instead of the window's items.
  it("parses as the array of items, keeping stored items as references", async () => {
    const items = await parsePacketAsJson({
      data: envelope,
      dataType: BUFFER_ENVELOPE_PACKET_TYPE,
    });
    expect(items).toEqual([
      { id: "a" },
      { at: "2026-11-26T00:00:00.000Z" },
      "[stored item: item_1/payload.json]",
    ]);
  });

  // Catches: the dashboard payload view showing item packets instead of the items.
  it("pretty prints as a JSON array", async () => {
    const printed = await prettyPrintPacket(envelope, BUFFER_ENVELOPE_PACKET_TYPE);
    expect(JSON.parse(printed)[0]).toEqual({ id: "a" });
  });

  // Catches: GET /api/v3/runs 500ing on a replay whose envelope type labels an object store path.
  it("returns non-JSON data as is instead of throwing", async () => {
    const path = "run_abc/payload.json";
    await expect(
      parsePacketAsJson({ data: path, dataType: BUFFER_ENVELOPE_PACKET_TYPE })
    ).resolves.toBe(path);
  });
});

describe("an offloaded buffer envelope", () => {
  // Catches: runs.retrieve returning a big window's payload as the raw envelope string, where
  // the same run with an inline payload returns the array of items.
  it("resolves from its presigned URL as the array of items", async () => {
    const envelope = JSON.stringify({
      items: [
        { data: JSON.stringify({ n: 1 }), dataType: "application/json" },
        { data: "two", dataType: "text/plain" },
      ],
    });
    const url = `data:${BUFFER_ENVELOPE_PACKET_TYPE},${encodeURIComponent(envelope)}`;
    expect(await resolvePresignedPacketUrl(url)).toEqual([{ n: 1 }, "two"]);
  });
});
