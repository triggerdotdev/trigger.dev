// Kept free of server imports so the check can be tested on its own.

export class AdminNotFound extends Response {
  constructor() {
    super("Not Found", { status: 404 });
  }
}

/**
 * The user id to act as on plugin pages: the signed-in admin. While impersonating it is the admin
 * behind the impersonation, never the impersonated user, and anyone who isn't an admin gets a 404.
 */
export async function resolvePluginAdmin(input: {
  sessionUser: { id: string; admin: boolean };
  impersonatorUserId: string | undefined;
  loadUser(id: string): Promise<{ id: string; admin: boolean } | null>;
}): Promise<string> {
  const realUser =
    input.impersonatorUserId === undefined || input.impersonatorUserId === input.sessionUser.id
      ? input.sessionUser
      : await input.loadUser(input.impersonatorUserId);
  if (!realUser?.admin || !input.sessionUser.admin) throw new AdminNotFound();
  return realUser.id;
}
