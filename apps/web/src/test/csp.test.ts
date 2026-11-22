import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, isLoopbackHost } from "@/lib/csp";

describe("content security policy", () => {
  it("upgrades insecure requests in production on a real domain", () => {
    expect(contentSecurityPolicy("n", false)).toContain("upgrade-insecure-requests");
    expect(contentSecurityPolicy("n", false, true)).toContain("upgrade-insecure-requests");
  });

  it("does not upgrade in development or when served from this machine", () => {
    expect(contentSecurityPolicy("n", true)).not.toContain("upgrade-insecure-requests");
    expect(contentSecurityPolicy("n", false, false)).not.toContain("upgrade-insecure-requests");
  });

  it("only loopback hosts count as local", () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["dealmind.in", "app.localhost.example.com", "10.0.0.5"])
      expect(isLoopbackHost(h)).toBe(false);
  });
});
