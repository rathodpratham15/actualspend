import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

// Build a single Ratelimit instance lazily so the absence of Upstash env vars
// doesn't crash the import (dev / preview environments often won't have them).
// If unconfigured, the limiter is null and check() degrades to "always allow"
// (logged loudly in production).
//
// To enable: set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN.
// Upstash's free tier covers ~10k commands/day which is plenty for this app.

export type RateLimitPolicy = "default" | "login" | "signup" | "email" | "admin";

// Window = how long, max = requests allowed per key within it.
const POLICIES: Record<RateLimitPolicy, { max: number; window: `${number} ${"s" | "m"}` }> = {
  // General API use — generous for normal use, slows a bad actor hammering
  // /api/reconcile.
  default: { max: 30, window: "60 s" },
  // Password guessing: per-IP and per-email keys are both checked.
  login: { max: 10, window: "10 m" },
  // Account creation / reset confirmation, per IP.
  signup: { max: 5, window: "10 m" },
  // Anything that sends an email (forgot-password) — stops inbox bombing.
  email: { max: 3, window: "10 m" },
  admin: { max: 5, window: "10 m" },
};

const limiters = new Map<RateLimitPolicy, Ratelimit | null>();

function getLimiter(policy: RateLimitPolicy): Ratelimit | null {
  if (limiters.has(policy)) return limiters.get(policy) ?? null;
  if (
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN
  ) {
    if (process.env.NODE_ENV === "production") {
      console.error("[rate-limit] Upstash not configured in production — limits are NOT enforced");
    }
    limiters.set(policy, null);
    return null;
  }
  const { max, window } = POLICIES[policy];
  const l = new Ratelimit({
    redis: Redis.fromEnv(),
    limiter: Ratelimit.slidingWindow(max, window),
    analytics: false,
    prefix: `as_rl_${policy}`,
  });
  limiters.set(policy, l);
  return l;
}

/** Best-effort client IP. Vercel sets these headers itself, so they can't be spoofed by the caller. */
export function clientIp(req: Request): string {
  const h = req.headers;
  return (
    h.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
    h.get("x-real-ip") ||
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export type RateLimitResult = {
  ok: boolean;
  limit?: number;
  remaining?: number;
  reset?: number;
};

export async function checkRateLimit(
  key: string,
  policy: RateLimitPolicy = "default",
): Promise<RateLimitResult> {
  const lim = getLimiter(policy);
  if (!lim) return { ok: true };
  try {
    const { success, limit, remaining, reset } = await lim.limit(key);
    return { ok: success, limit, remaining, reset };
  } catch (err) {
    // Upstash quota exhausted, network error, etc. — fail open so the app
    // stays functional. Log so it's visible in Sentry / Vercel logs.
    console.error("[rate-limit] Upstash error, failing open:", err);
    return { ok: true };
  }
}

// Convenience: returns a 429 Response when limit hit, otherwise null. Use:
//   const rl = await rateLimitOrReject(`reconcile:${userId}`);
//   if (rl) return rl;
export async function rateLimitOrReject(
  key: string,
  policy: RateLimitPolicy = "default",
): Promise<Response | null> {
  const r = await checkRateLimit(key, policy);
  if (r.ok) return null;
  return new Response(
    JSON.stringify({
      error: "rate_limited",
      message: "Too many requests. Try again shortly.",
      retryAfterSeconds: r.reset
        ? Math.max(1, Math.ceil((r.reset - Date.now()) / 1000))
        : 60,
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": r.reset
          ? String(Math.max(1, Math.ceil((r.reset - Date.now()) / 1000)))
          : "60",
      },
    },
  );
}
