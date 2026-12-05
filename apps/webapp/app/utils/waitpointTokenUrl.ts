import type { RbacAbility } from "@trigger.dev/rbac";

export function withWaitpointUrlForAbility<T extends { id: string; url: string }>(
  ability: Pick<RbacAbility, "can">,
  token: T
): T {
  return ability.can("write", { type: "waitpoints", id: token.id }) ? token : { ...token, url: "" };
}
