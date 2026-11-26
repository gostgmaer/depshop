import type { PrismaClient } from "@dealmind/db";
import { describe, expect, it, vi } from "vitest";
import type { LoginThrottle } from "../../lib/login-throttle.js";
import type { IamClient } from "../iam/iam-client.js";
import type { IamTokenVerifier } from "../iam/iam-token-verifier.js";
import { AuthService } from "./auth-service.js";
import type { AuthContext, SessionService } from "./session-service.js";

function setup(iam: Partial<Record<"logout" | "revokeSession", unknown>>) {
  const sessions = {
    getIamAccessToken: vi.fn().mockResolvedValue("iam-token"),
    revoke: vi.fn().mockResolvedValue(undefined),
    revokeOwned: vi.fn().mockResolvedValue({ revoked: true, iamSessionId: "iam-s2" }),
  };
  const warn = vi.fn();
  const service = new AuthService(
    {} as PrismaClient,
    sessions as unknown as SessionService,
    iam as unknown as IamClient,
    {} as IamTokenVerifier,
    {} as LoginThrottle,
    { signedIn: vi.fn(), passwordChanged: vi.fn(), log: { warn } },
  );
  return { service, sessions, warn };
}

const auth = { sessionId: "s1", userId: "u1" } as AuthContext;

describe("upstream session clean-up", () => {
  it("still signs the user out when the IAM is down, and leaves a trace of the failure", async () => {
    const { service, sessions, warn } = setup({
      logout: vi.fn().mockRejectedValue(new Error("IAM unreachable")),
    });
    await expect(service.logout(auth)).resolves.toBeUndefined();
    expect(sessions.revoke).toHaveBeenCalledWith("s1"); // the local session is ended regardless
    expect(warn).toHaveBeenCalledWith({ err: "IAM unreachable" }, "IAM clean-up failed: logout");
  });

  it("revokes one session locally and logs when its IAM session could not be revoked", async () => {
    const { service, sessions, warn } = setup({
      revokeSession: vi.fn().mockRejectedValue(new Error("IAM timeout")),
    });
    await expect(service.revokeSession(auth, "s2")).resolves.toBeUndefined();
    expect(sessions.revokeOwned).toHaveBeenCalledWith("u1", "s2");
    expect(warn).toHaveBeenCalledWith(
      { err: "IAM timeout" },
      "IAM clean-up failed: revoke session",
    );
  });

  it("says nothing when the clean-up works", async () => {
    const { service, warn } = setup({ logout: vi.fn().mockResolvedValue(undefined) });
    await service.logout(auth);
    expect(warn).not.toHaveBeenCalled();
  });
});
