/** What the server learns about a session, and what it does when the API cannot answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_TIMEOUT_MS, getServerSession, getServerUser } from "@/lib/server-session";

const jar = {
  cookies: [{ name: "dm_session", value: "abc" }] as { name: string; value: string }[],
};
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ getAll: () => jar.cookies })),
}));

const user = { id: "u1", email: "a@example.com", name: "Asha", role: "USER" };
const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("server session", () => {
  beforeEach(() => {
    jar.cookies = [{ name: "dm_session", value: "abc" }];
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is anonymous without a session cookie, without calling the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    jar.cookies = [];
    expect(await getServerSession()).toEqual({ state: "anonymous" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the user the API names", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(200, { success: true, data: { user } })),
    );
    expect(await getServerSession()).toEqual({ state: "user", user });
    expect(await getServerUser()).toEqual(user);
  });

  it.each([401, 403])("is anonymous when the API says the session is not valid (%i)", async (s) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(s)),
    );
    expect(await getServerSession()).toEqual({ state: "anonymous" });
  });

  it.each([429, 500, 502, 503])("is unavailable, not signed out, on a %i", async (s) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(s)),
    );
    expect(await getServerSession()).toEqual({ state: "unavailable" });
    // Public pages still treat an outage as "no user".
    expect(await getServerUser()).toBeNull();
  });

  it("is unavailable when the API is unreachable or answers with garbage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("fetch failed"))),
    );
    expect(await getServerSession()).toEqual({ state: "unavailable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>", { status: 200 })),
    );
    expect(await getServerSession()).toEqual({ state: "unavailable" });
  });

  it("gives up on a stuck API instead of hanging the page", async () => {
    // AbortSignal.timeout is not driven by fake timers: stand in for it and check the limit.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timed out")), 10);
      return controller.signal;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      ),
    );
    expect(await getServerSession()).toEqual({ state: "unavailable" });
    expect(timeout).toHaveBeenCalledWith(SESSION_TIMEOUT_MS);
    timeout.mockRestore();
  });
});
