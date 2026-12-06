export interface LedgerDatabase {
  beginTransaction(): Promise<void>;
  debitAccount(accountId: string, amountCents: number): Promise<void>;
  creditAccount(accountId: string, amountCents: number): Promise<void>;
  commitTransaction(): Promise<void>;
  rollbackTransaction(): Promise<void>;
}

/**
 * Atomically transfers funds between two accounts and returns true only when
 * the transaction is committed.
 */
export async function transferFundsAtomically(
  db: LedgerDatabase,
  fromAccountId: string,
  toAccountId: string,
  amountCents: number,
): Promise<{ committed: boolean; amountCents: number }> {
  await db.beginTransaction();
  try {
    await db.debitAccount(fromAccountId, amountCents);
    await db.creditAccount(toAccountId, amountCents);
    await db.commitTransaction();
    return { committed: true, amountCents };
  } catch (err) {
    await db.rollbackTransaction();
    throw err;
  }
}
