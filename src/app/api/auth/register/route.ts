import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { clientIp, rateLimitOrReject } from "@/lib/rate-limit";
import { mintEmailVerifyToken } from "@/lib/auth/email-verify-token";
import { sendVerificationEmail } from "@/lib/email";

// POST /api/auth/register
//
// Creates a password account in an UNVERIFIED state and emails a verification
// link; the account can't sign in with its password until the link is clicked.
// This stops an attacker from pre-registering someone else's address.
//
// The response is identical whether or not the email is already registered,
// so this endpoint can't be used to discover who has an account.
export async function POST(req: Request) {
  const limited = await rateLimitOrReject(`register:${clientIp(req)}`, "signup");
  if (limited) return limited;

  let body: { email?: string; password?: string; name?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const email = body.email?.toLowerCase().trim();
  const password = body.password;
  const name = body.name?.trim() || null;

  if (!email || !password) {
    return Response.json({ error: "Email and password are required" }, { status: 400 });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: "Invalid email address" }, { status: 400 });
  }
  if (password.length < 8) {
    return Response.json({ error: "Password must be at least 8 characters" }, { status: 400 });
  }
  // bcrypt only uses the first 72 bytes and long inputs are a cheap CPU lever.
  if (password.length > 128) {
    return Response.json({ error: "Password must be at most 128 characters" }, { status: 400 });
  }

  const [existing] = await db
    .select({ id: users.id, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  const generic = Response.json({ ok: true, verify: true }, { status: 201 });

  // Already a verified account: do nothing, say nothing.
  if (existing?.emailVerified) return generic;

  const passwordHash = await bcrypt.hash(password, 12);
  let userId: string;

  if (existing) {
    // Unverified leftover (possibly a squatter): the person now proving they
    // can receive mail at this address replaces the password.
    await db.update(users).set({ passwordHash, name }).where(eq(users.id, existing.id));
    userId = existing.id;
  } else {
    const [created] = await db
      .insert(users)
      .values({ email, name, passwordHash, emailVerified: null })
      .returning({ id: users.id });
    userId = created.id;
  }

  const origin =
    process.env.NEXTAUTH_URL ??
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : process.env.VERCEL_URL
        ? `https://${process.env.VERCEL_URL}`
        : "http://localhost:3000");
  const token = await mintEmailVerifyToken(userId, email);
  await sendVerificationEmail(email, `${origin}/api/auth/verify-email?token=${token}`);

  return generic;
}
