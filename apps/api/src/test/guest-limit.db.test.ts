/**
 * Each guest has its own daily search allowance, so a script that drops its cookie would get a
 * new allowance on every request. The number of NEW guest identities per network address per
 * hour is therefore capped; returning guests and signed-in accounts are not counted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RedisNewGuestLimiter, limitKey } from "../modules/auth/guest-service.js";
import {
  Agent,
  type TestContext,
  createTestApp,
  deleteRedisPrefix,
  signUp,
  truncateAll,
} from "./harness.js";

let ctx: TestContext;
const QUERY = { query: "Find a smartphone under ₹30,000 with 8GB RAM" };

beforeAll(async () => {
  ctx = await createTestApp({ GUEST_IDENTITIES_PER_IP_PER_HOUR: "2" });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await truncateAll(ctx.prisma);
  await deleteRedisPrefix(ctx.redis, ctx.prefix);
  ctx.iam.reset();
});

describe("new guest identities per network address", () => {
  it("refuses a new guest past the limit without creating an identity, and keeps serving the others", async () => {
    const first = new Agent(ctx.app);
    const second = new Agent(ctx.app);
    expect((await first.post("/api/v1/search", QUERY)).statusCode).toBe(202);
    expect((await second.post("/api/v1/search", QUERY)).statusCode).toBe(202);

    const third = new Agent(ctx.app);
    const refused = await third.post("/api/v1/search", QUERY);
    expect(refused.statusCode).toBe(429);
    expect(refused.json<{ error: { code: string; message: string } }>().error).toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("Sign in") as string,
    });
    expect(third.cookie("dm_guest")).toBeUndefined(); // no identity, no cookie
    expect(await ctx.prisma.user.count({ where: { isGuest: true } })).toBe(2);

    // A guest that already has an identity is not a new guest: it keeps searching.
    expect(
      (await first.post("/api/v1/search", { query: "Find a laptop under 50000" })).statusCode,
    ).toBe(202);
    expect(await ctx.prisma.user.count({ where: { isGuest: true } })).toBe(2);
  });

  it("does not count signed-in accounts", async () => {
    const a = new Agent(ctx.app);
    const b = new Agent(ctx.app);
    await a.post("/api/v1/search", QUERY);
    await b.post("/api/v1/search", QUERY); // the address is now at its limit
    const { agent: member } = await signUp(ctx, "member@example.com");
    expect((await member.post("/api/v1/search", QUERY)).statusCode).toBe(202);
  });
});

describe("RedisNewGuestLimiter", () => {
  const limiter = (max: number, onError = () => undefined) =>
    new RedisNewGuestLimiter(ctx.redis, ctx.prefix, max, onError);

  it("counts each address on its own", async () => {
    const l = limiter(2);
    expect(await l.allow("203.0.113.1")).toBe(true);
    expect(await l.allow("203.0.113.1")).toBe(true);
    expect(await l.allow("203.0.113.1")).toBe(false);
    expect(await l.allow("203.0.113.2")).toBe(true); // a different address is unaffected
  });

  it("always sets an expiry, so a counter can never block an address for good", async () => {
    await limiter(5).allow("203.0.113.9");
    const ttl = await ctx.redis.ttl(`${ctx.prefix}:guest-new:203.0.113.9`);
    expect(ttl).toBeGreaterThan(3_500);
    expect(ttl).toBeLessThanOrEqual(3_600);
  });

  it("is switched off by 0", async () => {
    const l = limiter(0);
    for (let i = 0; i < 5; i++) expect(await l.allow("203.0.113.5")).toBe(true);
  });

  it("fails open, and says so, when Redis cannot be used", async () => {
    const errors: unknown[] = [];
    const broken = new RedisNewGuestLimiter(
      {
        multi: () => {
          throw new Error("redis down");
        },
      } as never,
      "p",
      1,
      (e) => errors.push(e),
    );
    expect(await broken.allow("203.0.113.7")).toBe(true);
    expect(errors).toHaveLength(1);
  });
});

describe("limitKey", () => {
  it("keeps IPv4 addresses as they are", () => {
    expect(limitKey("203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 clients by /64, however the address is written", () => {
    const expected = "2001:db8:abcd:12::/64";
    expect(limitKey("2001:db8:abcd:12::1")).toBe(expected);
    expect(limitKey("2001:0db8:abcd:0012:ffff:ffff:ffff:ffff")).toBe(expected);
    expect(limitKey("2001:DB8:ABCD:12:1:2:3:4")).toBe(expected);
    expect(limitKey("2001:db8:abcd:13::1")).not.toBe(expected);
    expect(limitKey("::1")).toBe("0:0:0:0::/64");
  });
});
