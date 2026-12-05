import { describe, expect, it } from "vitest";
import { isSourceApiKeyActive } from "./sourceApiKey.js";

type Row = { revokedAt: Date | null; expiresAt: Date | null; quarantinedAt: Date | null };

function fakeDb(row: Row | null) {
  const db = {
    reads: 0,
    row,
    apiKey: {
      findUnique: async () => {
        db.reads++;
        return db.row;
      },
    },
  };
  return db;
}

const live: Row = { revokedAt: null, expiresAt: null, quarantinedAt: null };

describe("isSourceApiKeyActive", () => {
  // Catches: a cache coming back, which lets a quarantined key's tokens read until it expires.
  it("reads the key on every use, so a quarantine ends its tokens on the next one", async () => {
    const db = fakeDb({ ...live });
    expect(await isSourceApiKeyActive(db as never, "key_1")).toBe(true);
    db.row = { ...live, quarantinedAt: new Date() };
    expect(await isSourceApiKeyActive(db as never, "key_1")).toBe(false);
    expect(db.reads).toBe(2);
  });

  it("refuses a missing, revoked or expired key", async () => {
    const past = new Date(Date.now() - 1000);
    for (const row of [null, { ...live, revokedAt: past }, { ...live, expiresAt: past }]) {
      expect(await isSourceApiKeyActive(fakeDb(row) as never, "key_1")).toBe(false);
    }
  });
});
