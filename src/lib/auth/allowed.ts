/**
 * PRIVATE SITE (docs/private-login.md): only the accounts named in `PRISM_STUDIO_ALLOWED_USER_IDS` (auth.users ids,
 * comma-separated) may use the app. Any other signed-in account is signed out and turned away at the door (the proxy),
 * gets no user from `getCurrentUser` (so every page, route and server action refuses it), and is signed straight out
 * again at sign-in. Unset or empty: every account is allowed, as before (so the site cannot lock its owner out by a
 * missing setting). This is the app's lock; Supabase's own "Allow new users to sign up" switch is the database's.
 */
export function allowedUserIds(env: Record<string, string | undefined> = process.env): string[] {
  return (env.PRISM_STUDIO_ALLOWED_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedUser(
  userId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!userId) return false;
  const allowed = allowedUserIds(env);
  return allowed.length === 0 || allowed.includes(userId.toLowerCase());
}

export const PRIVATE_SITE_MESSAGE = "This site is private. Only its owner's account can sign in.";
