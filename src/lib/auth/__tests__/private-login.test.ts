import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedUserIds, isAllowedUser, PRIVATE_SITE_MESSAGE } from "../allowed";

/** A private site (docs/private-login.md): only the owner's account gets in; every other is signed out. */
const OWNER = "7b5fdc2d-d7dd-464d-a9cc-e6834bcada91";
const STRANGER = "11111111-2222-4333-8444-555555555555";

const session = vi.hoisted(() => ({
  sub: null as string | null,
  signedOut: 0,
  signInUser: null as string | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { to });
  },
}));
vi.mock("@/lib/supabase/config", () => ({
  persistenceMode: () => "supabase",
  supabasePublicConfig: () => ({ url: "https://example.supabase.co", key: "publishable" }),
}));
const client = (setAll?: (c: Array<{ name: string; value: string; options: object }>) => void) => ({
  auth: {
    getClaims: async () => ({ data: session.sub ? { claims: { sub: session.sub } } : null, error: null }),
    signOut: async () => {
      session.signedOut++;
      setAll?.([{ name: "sb-auth-token", value: "", options: { maxAge: 0, path: "/" } }]);
      return { error: null };
    },
    signInWithPassword: async () => ({ data: { user: { id: session.signInUser } }, error: null }),
  },
});
vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _u: string,
    _k: string,
    o: { cookies: { setAll: (c: Array<{ name: string; value: string; options: object }>) => void } },
  ) => client(o.cookies.setAll),
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: async () => client() }));

const { proxy } = await import("@/proxy");
const { getCurrentUser } = await import("@/server/auth");
const { signIn } = await import("@/server/auth-actions");

const at = (path: string) => new NextRequest(new URL(path, "https://studio.example"));

beforeEach(() => {
  session.sub = null;
  session.signedOut = 0;
  vi.stubEnv("PRISM_STUDIO_ALLOWED_USER_IDS", OWNER);
});
afterEach(() => vi.unstubAllEnvs());

describe("only the allowed accounts", () => {
  it("reads the list; an empty list allows every account, as before", () => {
    expect(allowedUserIds({ PRISM_STUDIO_ALLOWED_USER_IDS: ` ${OWNER.toUpperCase()} , ,x ` })).toEqual([
      OWNER,
      "x",
    ]);
    expect(isAllowedUser(OWNER, { PRISM_STUDIO_ALLOWED_USER_IDS: OWNER })).toBe(true);
    expect(isAllowedUser(STRANGER, { PRISM_STUDIO_ALLOWED_USER_IDS: OWNER })).toBe(false);
    expect(isAllowedUser(STRANGER, {})).toBe(true);
    expect(isAllowedUser(null, {})).toBe(false);
  });

  it("the owner passes the door; another account is signed out and sent to sign-in, told why", async () => {
    session.sub = OWNER;
    expect((await proxy(at("/projects/x"))).status).toBe(200);
    expect(session.signedOut).toBe(0);

    session.sub = STRANGER;
    const page = await proxy(at("/projects/x"));
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe("https://studio.example/login?private=1");
    expect(session.signedOut).toBe(1);
    // the session cookie is cleared on the way out
    expect(page.cookies.get("sb-auth-token")?.value).toBe("");
    // the sign-in page itself, once told
    expect((await proxy(at("/login?private=1"))).status).toBe(200);
    const api = await proxy(at("/api/assets/a"));
    expect(api.status).toBe(403);
  });

  it("no user for any other account, so every page, route and action refuses it", async () => {
    session.sub = OWNER;
    expect(await getCurrentUser()).toMatchObject({ id: OWNER, kind: "supabase" });
    session.sub = STRANGER;
    // getCurrentUser is cached per request in React; outside a request each call reads again
    expect(await getCurrentUser()).toBeNull();
  });

  it("a right password for another account is signed straight back out", async () => {
    const form = new FormData();
    form.set("email", "someone@example.com");
    form.set("password", "pw");
    session.signInUser = STRANGER;
    expect(await signIn({ error: null }, form)).toEqual({ error: PRIVATE_SITE_MESSAGE });
    expect(session.signedOut).toBe(1);
    session.signInUser = OWNER;
    await expect(signIn({ error: null }, form)).rejects.toMatchObject({ to: "/" });
  });
});
