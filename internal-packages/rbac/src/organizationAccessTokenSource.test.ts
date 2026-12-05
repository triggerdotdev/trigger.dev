import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, it } from "vitest";
import { isSourceOrganizationAccessTokenActive } from "./organizationAccessTokenSource.js";
import {
  createPublicTokenSubjectCodec,
  createSourceOrganizationAccessTokenCodec,
  createSourcePersonalAccessTokenCodec,
} from "./publicTokenSubject.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN_ID = "cmoat0000000000000000000001";
const NOW = new Date("2026-12-04T12:00:00Z");

type Row = { revokedAt: Date | null; expiresAt: Date | null };

function database(rows: Record<string, Row>) {
  const lookups: string[] = [];
  const db = {
    organizationAccessToken: {
      findFirst: async ({ where }: { where: { id: string } }) => {
        lookups.push(where.id);
        return rows[where.id] ?? null;
      },
    },
  } as unknown as Pick<PrismaClient, "organizationAccessToken">;
  return { db, lookups };
}

describe("the source organization access token codec", () => {
  /** Catches: the raw token id showing up in a public token. */
  it("seals the id and opens it again", () => {
    const codec = createSourceOrganizationAccessTokenCodec(SECRET);

    const sealed = codec.encode(TOKEN_ID);

    expect(sealed.startsWith("oat_v1_")).toBe(true);
    expect(sealed).not.toContain(TOKEN_ID);
    expect(codec.decode(sealed)).toBe(TOKEN_ID);
  });

  /** Catches: values sealed for another claim opening as a source token, or the reverse. */
  it("doesn't open values sealed for subjects or source PATs, and theirs don't open its values", () => {
    const codec = createSourceOrganizationAccessTokenCodec(SECRET);
    const subjects = createPublicTokenSubjectCodec(SECRET);
    const sourcePats = createSourcePersonalAccessTokenCodec(SECRET);

    expect(codec.decode(subjects.encode(TOKEN_ID))).toBeUndefined();
    expect(codec.decode(sourcePats.encode(TOKEN_ID))).toBeUndefined();
    expect(subjects.decode(codec.encode(TOKEN_ID))).toBeUndefined();
    expect(sourcePats.decode(codec.encode(TOKEN_ID))).toBeUndefined();
  });
});

describe("isSourceOrganizationAccessTokenActive", () => {
  const codec = createSourceOrganizationAccessTokenCodec(SECRET);
  const claim = (oat: unknown) => ({ act: { oat } });

  /** Catches: tokens without a source organization access token being looked up or refused. */
  it("is active without a lookup when the token names no source", async () => {
    const { db, lookups } = database({});

    for (const payload of [{}, { act: { sub: "usr_1", pat: "pat_v1_x" } }, { act: "usr_1" }]) {
      expect(await isSourceOrganizationAccessTokenActive(payload, codec, db, NOW)).toBe(true);
    }
    expect(lookups).toEqual([]);
  });

  it("is active while the source token is neither revoked nor expired", async () => {
    const { db, lookups } = database({
      [TOKEN_ID]: { revokedAt: null, expiresAt: new Date(NOW.getTime() + 60_000) },
      other: { revokedAt: null, expiresAt: null },
    });

    expect(
      await isSourceOrganizationAccessTokenActive(claim(codec.encode(TOKEN_ID)), codec, db, NOW)
    ).toBe(true);
    expect(
      await isSourceOrganizationAccessTokenActive(claim(codec.encode("other")), codec, db, NOW)
    ).toBe(true);
    expect(lookups).toEqual([TOKEN_ID, "other"]);
  });

  /** Catches: a revoked, expired or deleted row counting as active. */
  it("is inactive once the source token is revoked, expired or gone", async () => {
    const sealed = claim(codec.encode(TOKEN_ID));
    const rows: Record<string, Row>[] = [
      { [TOKEN_ID]: { revokedAt: NOW, expiresAt: null } },
      { [TOKEN_ID]: { revokedAt: null, expiresAt: new Date(NOW.getTime() - 1) } },
      {},
    ];

    for (const row of rows) {
      expect(
        await isSourceOrganizationAccessTokenActive(sealed, codec, database(row).db, NOW)
      ).toBe(false);
    }
  });

  /** Catches: a token the replica hasn't seen yet counting as gone. */
  it("reads the primary when the replica has no row yet", async () => {
    const sealed = claim(codec.encode(TOKEN_ID));
    const replica = database({});
    const primary = database({ [TOKEN_ID]: { revokedAt: null, expiresAt: null } });

    expect(
      await isSourceOrganizationAccessTokenActive(sealed, codec, replica.db, NOW, primary.db)
    ).toBe(true);
    expect(
      await isSourceOrganizationAccessTokenActive(sealed, codec, replica.db, NOW, database({}).db)
    ).toBe(false);
    expect(primary.lookups).toEqual([TOKEN_ID]);

    const seen = database({ [TOKEN_ID]: { revokedAt: NOW, expiresAt: null } });
    const unused = database({});
    expect(
      await isSourceOrganizationAccessTokenActive(sealed, codec, seen.db, NOW, unused.db)
    ).toBe(false);
    expect(unused.lookups).toEqual([]);
  });

  /** Catches: a malformed or foreign `act.oat` being skipped instead of failing closed. */
  it("is inactive when the claim doesn't open", async () => {
    const { db, lookups } = database({ [TOKEN_ID]: { revokedAt: null, expiresAt: null } });
    const foreign = createSourceOrganizationAccessTokenCodec("another-secret").encode(TOKEN_ID);

    for (const value of [TOKEN_ID, foreign, "", 42, null]) {
      expect(await isSourceOrganizationAccessTokenActive(claim(value), codec, db, NOW)).toBe(false);
    }
    expect(
      await isSourceOrganizationAccessTokenActive(claim(codec.encode(TOKEN_ID)), undefined, db, NOW)
    ).toBe(false);
    expect(lookups).toEqual([]);
  });
});
