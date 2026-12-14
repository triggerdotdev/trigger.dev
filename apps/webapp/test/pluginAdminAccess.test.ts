import { describe, expect, it } from "vitest";
import { AdminNotFound, resolvePluginAdmin } from "~/services/pluginAdminAccess";

const admin = { id: "user_admin", admin: true };
const otherAdmin = { id: "user_other_admin", admin: true };
const member = { id: "user_member", admin: false };
const users = new Map([admin, otherAdmin, member].map((u) => [u.id, u]));
const loadUser = async (id: string) => users.get(id) ?? null;

describe("resolvePluginAdmin", () => {
  // Catches: a plugin page or action reachable by a signed-in user who isn't an admin, or
  // answered with anything but a 404.
  it("gives a non-admin a 404", async () => {
    const result = resolvePluginAdmin({
      sessionUser: member,
      impersonatorUserId: undefined,
      loadUser,
    });
    await expect(result).rejects.toBeInstanceOf(AdminNotFound);
    await expect(result).rejects.toMatchObject({ status: 404 });
  });

  it("acts as the signed-in admin", async () => {
    expect(
      await resolvePluginAdmin({ sessionUser: admin, impersonatorUserId: undefined, loadUser })
    ).toBe(admin.id);
  });

  // Catches: an admin impersonating another admin writing history (or acting) as the impersonated
  // user instead of themselves.
  it("acts as the real admin while impersonating", async () => {
    expect(
      await resolvePluginAdmin({ sessionUser: otherAdmin, impersonatorUserId: admin.id, loadUser })
    ).toBe(admin.id);
  });

  // Catches: the check trusting the session user's admin flag while impersonating, so a real user
  // who is no longer an admin keeps access through an impersonation started before.
  it("gives a 404 when the user behind the impersonation is no longer an admin", async () => {
    await expect(
      resolvePluginAdmin({ sessionUser: otherAdmin, impersonatorUserId: member.id, loadUser })
    ).rejects.toBeInstanceOf(AdminNotFound);
    await expect(
      resolvePluginAdmin({ sessionUser: otherAdmin, impersonatorUserId: "user_gone", loadUser })
    ).rejects.toBeInstanceOf(AdminNotFound);
  });

  // Catches: an admin impersonating a non-admin reaching plugin pages as that user.
  it("gives a 404 while impersonating a non-admin", async () => {
    await expect(
      resolvePluginAdmin({ sessionUser: member, impersonatorUserId: admin.id, loadUser })
    ).rejects.toBeInstanceOf(AdminNotFound);
  });
});
