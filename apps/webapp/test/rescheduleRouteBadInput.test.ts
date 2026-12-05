import { describe, expect, it, vi } from "vitest";

vi.mock("~/services/apiAuth.server", () => ({
  authenticateApiKeyWithScope: async () => ({
    ok: true,
    authentication: { environment: { id: "env_1", organizationId: "org_1" } },
  }),
}));

import { action } from "~/routes/api.v1.runs.$runParam.reschedule";

function reschedule(raw: string) {
  return action({
    request: new Request("http://localhost/api/v1/runs/run_1/reschedule", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    }),
    params: { runParam: "run_1" },
    context: {},
  } as any) as Promise<Response>;
}

describe("reschedule route", () => {
  // Catches: a body that isn't JSON threw a SyntaxError from request.json() (a 500) instead of a 400.
  it("answers 400 for a malformed JSON body", async () => {
    const response = await reschedule('{"delay":');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request body" });
  });

  it("still validates a well-formed body", async () => {
    const response = await reschedule('{"delay":"99999999999w"}');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid delay: 99999999999w" });
  });
});
