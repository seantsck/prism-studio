# A private site: only the owner's account

Prism Studio is for one account. Two locks keep everyone else out:

1. **Supabase (the database's lock): sign-ups off.** In the Supabase dashboard for project `lyqdxiyjperhniwhzsvg`:
   Authentication → Sign In / Providers → turn off **Allow new users to sign up**. With it off, nobody can create an
   account at all, not through the app and not by calling Supabase directly with the site's public key. This is the
   lock that matters most: a stranger's own account could otherwise reach the database with the public key and queue
   work the worker pays for. Only the owner can change it; the app cannot.
2. **The app's lock: `PRISM_STUDIO_ALLOWED_USER_IDS`** (Vercel, web project, Production and Preview): the auth.users
   ids allowed to use the app, comma-separated. Any other account with a valid password or session is:
   - signed out at the door (`src/proxy.ts` via `updateSession`) and sent to `/login?private=1`, which says "This site
     is private. Only its owner's account can sign in." (an API request gets 403);
   - no user at all to `getCurrentUser` / `requireUser`, so every page, route and server action refuses it;
   - signed straight back out by the sign-in form, with the same message.

   Unset or empty: every account is allowed, as before, so a missing setting can never lock the owner out. The id is
   not a secret (it is in every session token the owner's browser holds).

There is no sign-up page in the app (only sign-in, forgot password and update password), and the owner's password
reset still works: its recovery session is the owner's own account.

The hosted database has exactly one account (created 2026-10-12, the owner's, with all 5 projects).
