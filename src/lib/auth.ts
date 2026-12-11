import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { and, eq, isNotNull, max } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { passwordResetTokens, users } from "@/lib/db/schema";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { verifySamlTicket } from "@/lib/auth/saml-ticket";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Google,
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const rawEmail = credentials?.email as string | undefined;
        const password = credentials?.password as string | undefined;
        if (!rawEmail || !password || password.length > 128) return null;
        const email = rawEmail.toLowerCase().trim();

        // Throttle password guessing per source IP and per target account.
        const [ipOk, acctOk] = await Promise.all([
          checkRateLimit(`login:ip:${clientIp(request)}`, "login"),
          checkRateLimit(`login:email:${email}`, "login"),
        ]);
        if (!ipOk.ok || !acctOk.ok) return null;

        const [user] = await db
          .select()
          .from(users)
          .where(eq(users.email, email))
          .limit(1);

        if (!user?.passwordHash || user.scimActive === false) return null;
        // Unverified accounts can't use their password until the email link
        // is clicked (prevents pre-registration account takeover).
        if (!user.emailVerified) return null;

        const valid = await bcrypt.compare(password, user.passwordHash);
        if (!valid) return null;

        return { id: user.id, email: user.email, name: user.name };
      },
    }),
    // Bridge provider for SAML SSO — never called directly by users. The
    // /api/auth/saml/acs handler validates the IdP assertion, then mints a
    // one-time ticket and calls signIn("saml", { ticket }) in-process. See
    // src/lib/auth/saml-ticket.ts for why a raw user id can't be trusted here.
    Credentials({
      id: "saml",
      name: "SAML SSO",
      credentials: { ticket: { label: "Ticket", type: "text" } },
      async authorize(credentials) {
        const ticket = credentials?.ticket as string | undefined;
        if (!ticket) return null;

        const userId = await verifySamlTicket(ticket);
        if (!userId) return null;

        const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user || user.scimActive === false) return null;

        return { id: user.id, email: user.email, name: user.name };
      },
    }),
  ],
  session: { strategy: "jwt", maxAge: 14 * 24 * 60 * 60 },
  pages: { signIn: "/login", error: "/login" },
  callbacks: {
    async signIn({ user, account }) {
      // Credentials sign-ins are already verified in authorize(); just pass through.
      if (account?.provider === "credentials") return true;

      if (account?.provider !== "google" || !user.email) return false;

      const [existing] = await db
        .select()
        .from(users)
        .where(eq(users.email, user.email))
        .limit(1);

      if (existing?.scimActive === false) return false;

      if (existing) {
        // Google has just proven control of this inbox. If a password account
        // for the same address was never verified, it may have been
        // pre-registered by someone else — wipe that password and adopt the
        // account as Google-verified.
        if (existing.passwordHash && !existing.emailVerified) {
          await db
            .update(users)
            .set({ passwordHash: null, emailVerified: new Date() })
            .where(eq(users.id, existing.id));
        }
        if (!existing.image && user.image) {
          await db
            .update(users)
            .set({ image: user.image })
            .where(eq(users.id, existing.id));
        }
        user.id = existing.id;
      } else {
        const [created] = await db
          .insert(users)
          .values({
            email: user.email,
            name: user.name ?? null,
            image: user.image ?? null,
            emailVerified: new Date(),
          })
          .returning();
        user.id = created.id;
      }
      return true;
    },
    async jwt({ token, user }) {
      if (user?.id) {
        token.id = user.id;
        token.authAt = Date.now();
        return token;
      }
      // Revoke sessions that predate the user's latest password reset, so a
      // stolen session doesn't survive "I changed my password".
      if (token.id && typeof token.authAt === "number") {
        const [row] = await db
          .select({ lastReset: max(passwordResetTokens.usedAt) })
          .from(passwordResetTokens)
          .where(
            and(
              eq(passwordResetTokens.userId, token.id as string),
              isNotNull(passwordResetTokens.usedAt),
            ),
          );
        if (row?.lastReset && row.lastReset.getTime() > token.authAt) return null;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user && token.id) {
        session.user.id = token.id as string;
      }
      return session;
    },
  },
});
