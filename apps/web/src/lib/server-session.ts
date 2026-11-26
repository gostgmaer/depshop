import type { MeResponse, PublicUser, SuccessBody } from "@dealmind/shared";
import { cookies } from "next/headers";

const API_URL = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4000";

/** A page render must not hang on a stuck API; this runs on every private page. */
export const SESSION_TIMEOUT_MS = 5_000;

/**
 * Who the session cookie belongs to, as far as the API could tell:
 * - `user`: a valid session;
 * - `anonymous`: no cookie, or the API said the session is not (or no longer) valid;
 * - `unavailable`: the API could not answer (down, slow, 5xx, rate-limited). Not the same
 *   as signed out: sending a signed-in user to /login because the API blinked is wrong.
 */
export type ServerSession =
  { state: "user"; user: PublicUser } | { state: "anonymous" } | { state: "unavailable" };

/**
 * Server-side session check: asks the API who the session cookie belongs to.
 * The cookie is validated by the API (never trusted by mere presence).
 */
export async function getServerSession(): Promise<ServerSession> {
  const jar = await cookies();
  const cookieHeader = jar
    .getAll()
    .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
    .join("; ");
  if (!cookieHeader.includes("dm_session=")) return { state: "anonymous" };
  try {
    const res = await fetch(`${API_URL}/api/v1/auth/me`, {
      headers: { cookie: cookieHeader, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return { state: "anonymous" };
    if (!res.ok) return { state: "unavailable" };
    return { state: "user", user: ((await res.json()) as SuccessBody<MeResponse>).data.user };
  } catch {
    return { state: "unavailable" };
  }
}

/** The signed-in user, or null. For pages that work for everyone (an outage reads as signed out). */
export async function getServerUser(): Promise<PublicUser | null> {
  const session = await getServerSession();
  return session.state === "user" ? session.user : null;
}
