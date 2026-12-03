import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isAllowedUser } from "@/lib/auth/allowed";
import { supabasePublicConfig } from "./config";

/**
 * Refreshes the Auth session on every request (cookie rotation) and reports whether the caller is
 * signed in. Uses getClaims(): the JWT signature is verified, the cookie contents are never trusted raw.
 */
export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });
  const { url, key } = supabasePublicConfig();

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (toSet) => {
        for (const { name, value } of toSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of toSet) response.cookies.set(name, value, options);
      },
    },
  });

  const { data } = await supabase.auth.getClaims();
  const sub = data?.claims?.sub ? String(data.claims.sub) : null;
  // a verified session of an account this site does not allow (docs/private-login.md): signed out here and now
  if (sub && !isAllowedUser(sub)) {
    await supabase.auth.signOut({ scope: "local" });
    return { response: () => response, signedIn: false, denied: true };
  }
  return { response: () => response, signedIn: Boolean(sub), denied: false };
}
