import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import {
  reconciliations,
  splitwiseExpenses,
  transactions,
} from "@/lib/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import {
  RECONCILIATION_TYPES,
  STATES,
} from "@/lib/reconciliation/types";
import type { MatchReason } from "@/lib/db/schema";

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return new Response("Unauthorized", { status: 401 });
  }
  const userId = session.user.id;

  let body: { reconIds?: unknown; splitwiseExpenseId?: unknown };
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (
    !Array.isArray(body.reconIds) ||
    body.reconIds.length < 2 ||
    body.reconIds.length > 100 ||
    !body.reconIds.every((x) => typeof x === "string") ||
    typeof body.splitwiseExpenseId !== "string" ||
    !body.splitwiseExpenseId
  ) {
    return new Response("reconIds (≥2) and splitwiseExpenseId required", {
      status: 400,
    });
  }

  const reconIds = body.reconIds as string[];
  const splitwiseExpenseId = body.splitwiseExpenseId;

  // Verify all recon rows belong to this user and are PERSONAL_EXPENSE
  const reconRows = await db
    .select({
      id: reconciliations.id,
      transactionId: reconciliations.transactionId,
    })
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.userId, userId),
        inArray(reconciliations.id, reconIds),
        eq(reconciliations.reconciliationType, RECONCILIATION_TYPES.PERSONAL_EXPENSE),
      ),
    );

  if (reconRows.length !== reconIds.length) {
    return new Response("One or more rows not found or not personal expenses", {
      status: 404,
    });
  }

  // Verify the Splitwise expense belongs to this user
  const [swExp] = await db
    .select({ id: splitwiseExpenses.id, userShare: splitwiseExpenses.userShare })
    .from(splitwiseExpenses)
    .where(
      and(
        eq(splitwiseExpenses.id, splitwiseExpenseId),
        eq(splitwiseExpenses.userId, userId),
      ),
    )
    .limit(1);

  if (!swExp) {
    return new Response("Splitwise expense not found", { status: 404 });
  }

  // Fetch bank amounts for proportional actualAmount distribution
  const txnIds = reconRows
    .map((r) => r.transactionId)
    .filter((id): id is string => !!id);

  const txnAmounts = await db
    .select({ id: transactions.id, amount: transactions.amount })
    .from(transactions)
    .where(inArray(transactions.id, txnIds));

  const amtById = new Map(txnAmounts.map((t) => [t.id, Number(t.amount)]));
  const totalBankAmt = txnAmounts.reduce((s, t) => s + Number(t.amount), 0);
  const userShare = Number(swExp.userShare);

  const groupId = crypto.randomUUID();
  const manualReason: MatchReason[] = [
    { kind: "text", weight: 1, detail: "Manually grouped by user" },
  ];

  // Create N:1 group — one row per bank txn, each pointing to the same SW
  // expense. Delete + inserts run as one atomic batch so a failure part-way
  // can't leave the user's transactions without any reconciliation row.
  const inserts = reconRows.map((row) => {
    const bankAmt = row.transactionId ? (amtById.get(row.transactionId) ?? 0) : 0;
    const proportion = totalBankAmt > 0 ? bankAmt / totalBankAmt : 1 / reconRows.length;
    return db.insert(reconciliations).values({
      userId,
      transactionId: row.transactionId ?? null,
      splitwiseExpenseId,
      actualAmount: (userShare * proportion).toFixed(2),
      reconciliationType: RECONCILIATION_TYPES.FRONTED_SHARED_EXPENSE,
      state: STATES.MANUAL_MATCH,
      confidence: null,
      matchReasons: manualReason,
      nmGroupId: groupId,
      linkedExpenses: null,
    });
  });

  await db.batch([
    db
      .delete(reconciliations)
      .where(
        and(
          eq(reconciliations.userId, userId),
          inArray(reconciliations.id, reconIds),
        ),
      ),
    ...inserts,
  ] as unknown as [(typeof inserts)[number], ...(typeof inserts)[number][]]);

  return Response.json({ ok: true, groupId });
}
