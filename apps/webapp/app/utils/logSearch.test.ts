import { buildSearchText } from "@internal/clickhouse";
import { describe, expect, it } from "vitest";
import {
  escapeClickHouseLike,
  LOGS_SEARCH_EXCLUDED_TEXT_PATTERN,
  LOGS_SEARCH_EXCLUDED_TEXT_REGEX,
  hasMinimumLogsSearchLength,
  logsSearchExpansionPeriod,
  logsSearchPredicate,
  normalizeLogsSearchTerm,
  prepareLogsSearchPage,
} from "./logSearch";

describe("log search normalization", () => {
  it("normalizes punctuation while preserving unicode, paths, and ids", () => {
    expect(
      normalizeLogsSearchTerm("TypeError: Zahlungsübersicht failed, retrying (/api/orders/42)")
    ).toBe("typeerror:zahlungsübersicht failed retrying /api/orders/42");
    expect(normalizeLogsSearchTerm('"status_code": 500')).toBe("status_code:500");
    expect(normalizeLogsSearchTerm("status_code:500")).toBe("status_code:500");
  });

  it("uses the same locale-independent casing as ClickHouse", () => {
    expect(normalizeLogsSearchTerm("I İ ı İSTANBUL ΟΣ")).toBe("i i ı i stanbul ος");
  });

  it("escapes LIKE wildcards without escaping path separators", () => {
    expect(escapeClickHouseLike("/api/a_b/100%")).toBe("/api/a\\_b/100\\%");
  });

  it("uses token matching only for ASCII letters", () => {
    expect(logsSearchPredicate("attempt")).toEqual({ kind: "word", term: "attempt" });
  });

  it("keeps partial ids and numeric terms on LIKE", () => {
    expect(logsSearchPredicate("zahlung123")).toEqual({
      kind: "id",
      pattern: "%zahlung123%",
    });
    expect(logsSearchPredicate("123")).toEqual({ kind: "id", pattern: "%123%" });
    expect(logsSearchPredicate("run_abc123")).toEqual({
      kind: "id",
      pattern: "%run\\_abc123%",
    });
    expect(logsSearchPredicate("api/orders:42@example.com+retry")).toEqual({
      kind: "id",
      pattern: "%api/orders:42@example.com+retry%",
    });
    expect(logsSearchPredicate("/api/orders/42")).toEqual({
      kind: "id",
      pattern: "%/api/orders/42%",
    });
  });

  it("keeps non-ASCII terms, phrases, and irregular delimiter shapes on LIKE", () => {
    expect(logsSearchPredicate("你好世界")).toEqual({
      kind: "phrase",
      pattern: "%你好世界%",
    });
    expect(logsSearchPredicate("café")).toEqual({
      kind: "phrase",
      pattern: "%café%",
    });
    expect(logsSearchPredicate("attempt failed")).toEqual({
      kind: "phrase",
      pattern: "%attempt failed%",
    });
    expect(logsSearchPredicate("run_abc123 other")).toEqual({
      kind: "phrase",
      pattern: "%run\\_abc123 other%",
    });
    expect(logsSearchPredicate("___")).toEqual({
      kind: "phrase",
      pattern: "%\\_\\_\\_%",
    });
  });

  it("requires at least three unicode characters after trimming", () => {
    expect(hasMinimumLogsSearchLength("ab")).toBe(false);
    expect(hasMinimumLogsSearchLength("  ab  ")).toBe(false);
    expect(hasMinimumLogsSearchLength("abc")).toBe(true);
    expect(hasMinimumLogsSearchLength("日本語")).toBe(true);
  });

  it("only offers a strictly wider retained search range", () => {
    const to = new Date("2026-08-14T12:00:00.000Z");

    expect(logsSearchExpansionPeriod(new Date("2026-08-14T11:00:00.000Z"), to, 1)).toBe("1d");
    expect(logsSearchExpansionPeriod(new Date("2026-08-13T12:00:00.000Z"), to, 1)).toBeUndefined();
    expect(logsSearchExpansionPeriod(new Date("2026-08-13T12:00:00.000Z"), to, 7)).toBe("7d");
  });

  it("removes projector retry copies after bounded overfetch", () => {
    const row = (fingerprint: string) => ({
      projection_fingerprint_string: fingerprint,
      trace_id: `trace_${fingerprint}`,
      span_id: `span_${fingerprint}`,
      run_id: `run_${fingerprint}`,
      start_time: "2026-08-14 12:00:00.000000000",
    });
    const page = prepareLogsSearchPage([row("a"), row("a"), row("b"), row("c"), row("d")], 2, 5);

    expect(page.rows.map((item) => item.projection_fingerprint_string)).toEqual(["a", "b"]);
    expect(page.hasMore).toBe(true);
  });

  it("keeps pagination open when retries fill the overfetch bound", () => {
    const duplicate = {
      projection_fingerprint_string: "same",
      trace_id: "trace",
      span_id: "span",
      run_id: "run",
      start_time: "2026-08-14 12:00:00.000000000",
    };

    expect(prepareLogsSearchPage([duplicate, duplicate, duplicate, duplicate], 2, 4)).toEqual({
      rows: [duplicate],
      hasMore: true,
    });
  });
});

describe("log search excluded text", () => {
  // ClickHouse LIKE: % matches any run of characters, _ matches one character.
  const matchesLike = (text: string, pattern: string) =>
    new RegExp(
      `^${pattern
        .split("")
        .map((char) =>
          char === "%" ? ".*" : char === "_" ? "." : char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
        )
        .join("")}$`,
      "s"
    ).test(text);

  const isExcluded = (text: string) =>
    matchesLike(text, LOGS_SEARCH_EXCLUDED_TEXT_PATTERN) &&
    new RegExp(LOGS_SEARCH_EXCLUDED_TEXT_REGEX).test(text);

  it("matches stored search text that holds a waitpoint callback URL", () => {
    const searchText = buildSearchText(
      "wait.createToken()",
      JSON.stringify({
        id: "waitpoint_abc123",
        url: "https://api.example.com/api/v1/waitpoints/tokens/waitpoint_abc123/callback/0f1e2d3c4b5a",
      })
    );

    expect(isExcluded(searchText)).toBe(true);
  });

  it("does not match other search text", () => {
    const searchText = buildSearchText(
      "wait.createToken()",
      JSON.stringify({
        id: "waitpoint_abc123",
        "http.url": "https://example.com/api/v1/waitpoints/tokens",
        webhook: "https://example.com/hooks/callback/1",
      })
    );

    expect(isExcluded(searchText)).toBe(false);
  });

  it("does not match a token lookup URL followed by an unrelated callback URL", () => {
    const searchText = buildSearchText(
      "Webhook registration failed",
      JSON.stringify({
        lookup: "https://api.example.com/api/v1/waitpoints/tokens/waitpoint_abc123",
        webhook: "https://example.com/hooks/callback/1",
      })
    );

    expect(isExcluded(searchText)).toBe(false);
  });
});
