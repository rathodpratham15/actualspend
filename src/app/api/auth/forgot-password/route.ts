// POST /api/auth/forgot-password
// Body: { email: string }
//
// Generates a one-time reset token (expires 1 hour), stores the SHA-256
// hash in the DB, and sends the raw token in an email link.
//
// Always returns 200 regardless of whether the email exists or how it signs in — we never
// confirm or deny that an account is registered.

import { db } from "@/lib/db";
import { users, passwordResetTokens } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { randomBytes, createHash } from "crypto";
import { sendPasswordResetEmail } from "@/lib/email";
import { clientIp, rateLimitOrReject } from "@/lib/rate-limit";

export async function POST(req: Request) {
  const limited = await rateLimitOrReject(`forgot:ip:${clientIp(req)}`, "email");
  if (limited) return limited;

  let body: { email?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: true }); // silent — don't reveal parsing errors
  }

  const email = body.email?.toLowerCase().trim();
  if (!email) return Response.json({ ok: true });

  // Per-address cap so one inbox can't be bombed from many IPs.
  const limitedEmail = await rateLimitOrReject(`forgot:email:${email}`, "email");
  if (limitedEmail) return limitedEmail;

  const [user] = await db
    .select({ id: users.id, email: users.email, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  // No account with this email at all — stay silent (don't confirm existence).
  if (!user) return Response.json({ ok: true });

  // Google-only accounts have no password to reset. Stay silent — the
  // response must not reveal which sign-in method an address uses.
  if (!user.passwordHash) return Response.json({ ok: true });

  // Invalidate any existing unexpired tokens for this user.
  await db
    .delete(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.userId, user.id),
        // Keep used rows: their usedAt is what revokes older sessions.
        isNull(passwordResetTokens.usedAt),
      ),
    );

  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await db.insert(passwordResetTokens).values({
    userId: user.id,
    tokenHash,
    expiresAt,
  });

  const origin =
    process.env.NEXTAUTH_URL ??
    (process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : "http://localhost:3000");

  const resetUrl = `${origin}/reset-password?token=${rawToken}`;
  await sendPasswordResetEmail(user.email, resetUrl);

  return Response.json({ ok: true });
}
