import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { verifyEmailVerifyToken } from "@/lib/auth/email-verify-token";

// GET /api/auth/verify-email?token=...
// Marks the account's email as verified, then sends the user to /login.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") ?? "";
  const claims = await verifyEmailVerifyToken(token);

  if (!claims) {
    return Response.redirect(new URL("/login?verify=invalid", url.origin));
  }

  await db
    .update(users)
    .set({ emailVerified: new Date() })
    .where(and(eq(users.id, claims.userId), eq(users.email, claims.email)));

  return Response.redirect(new URL("/login?verify=ok", url.origin));
}
