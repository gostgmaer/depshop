/**
 * Guest search: a visitor can search without an account.
 *
 * A guest is a User row with `isGuest = true`: a random identity that isn't linked to
 * the IAM, with an undeliverable `@guest.dealmind.invalid` address. That way every
 * existing ownership rule (searches belong to a user), plan limit, cascade and retention
 * rule applies unchanged.
 *
 * The guest's credential is a separate HttpOnly cookie holding `<userId>.<HMAC>`
 * (HMAC-SHA256 with SESSION_SECRET). It is honoured ONLY by routes that opt in with
 * `allowGuest` / `ensureGuest` (search). `requireAuth`, so every account feature
 * (watchlists, alerts, notifications, billing, settings, admin), never accepts it.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import type { PrismaClient } from "@dealmind/db";
import { AppError, ErrorCode } from "@dealmind/shared";
import type { Redis } from "ioredis";
import type { AuthContext } from "./session-service.js";

export const GUEST_EMAIL_DOMAIN = "guest.dealmind.invalid";
/** How long the guest cookie lives (searches themselves follow the normal retention). */
export const GUEST_COOKIE_DAYS = 30;

/**
 * Caps how many NEW guest identities one network address may create. Each guest has its own
 * daily search allowance, so without this a script that drops its cookie gets a fresh
 * allowance on every request (the per-IP request limit is then the only brake).
 */
export interface NewGuestLimiter {
  allow(ipAddress: string): Promise<boolean>;
}

/** The address a limit is counted against: IPv6 clients are grouped by /64, as one subscriber owns that. */
export function limitKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const [head, tail = ""] = ip.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back]
    : front;
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** Fixed one-hour window in Redis, shared by every API instance. Fails open if Redis is down. */
export class RedisNewGuestLimiter implements NewGuestLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly maxPerHour: number,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  async allow(ipAddress: string): Promise<boolean> {
    if (this.maxPerHour <= 0) return true; // 0 = no limit
    const key = `${this.prefix}:guest-new:${limitKey(ipAddress)}`;
    try {
      // EXPIRE ... NX in the same transaction: a crash between the two can't leave a counter
      // without an expiry (which would block that address for good).
      const results = await this.redis.multi().incr(key).expire(key, 3_600, "NX").exec();
      const count = Number(results?.[0]?.[1]);
      return !(count > this.maxPerHour);
    } catch (err) {
      this.onError(err);
      return true;
    }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class GuestService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secret: string,
    private readonly newGuests: NewGuestLimiter | null = null,
  ) {}

  private mac(userId: string): string {
    return createHmac("sha256", this.secret).update(`dealmind-guest:${userId}`).digest("base64url");
  }

  sign(userId: string): string {
    return `${userId}.${this.mac(userId)}`;
  }

  /** The guest user id in a cookie value, or null when it isn't a valid signature. */
  verify(token: string | undefined): string | null {
    if (!token) return null;
    const dot = token.indexOf(".");
    if (dot < 0) return null;
    const userId = token.slice(0, dot);
    if (!UUID.test(userId)) return null;
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.mac(userId));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return userId;
  }

  /** Resolves a guest cookie to an identity (the user must still exist, be a guest and be active). */
  async resolve(token: string | undefined): Promise<AuthContext | null> {
    const userId = this.verify(token);
    if (!userId) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isGuest: true, status: true },
    });
    if (!user?.isGuest || user.status !== "ACTIVE") return null;
    return guestContext(user.id);
  }

  /** Creates a guest identity for a visitor at `ipAddress`; refuses when that address made too many. */
  async create(ipAddress?: string): Promise<{ auth: AuthContext; token: string }> {
    if (this.newGuests && ipAddress && !(await this.newGuests.allow(ipAddress))) {
      throw new AppError(
        ErrorCode.RATE_LIMITED,
        "Too many new visitors from your network. Sign in, or try again later.",
      );
    }
    const id = randomUUID();
    const user = await this.prisma.user.create({
      data: {
        id,
        iamUserId: randomUUID(), // unique placeholder: a guest has no IAM identity
        email: `guest-${id}@${GUEST_EMAIL_DOMAIN}`,
        name: "Guest",
        isGuest: true,
        preference: { create: {} },
      },
      select: { id: true },
    });
    return { auth: guestContext(user.id), token: this.sign(user.id) };
  }
}

export function guestContext(userId: string): AuthContext {
  return { sessionId: `guest:${userId}`, userId, role: "USER", emailVerified: false, guest: true };
}
