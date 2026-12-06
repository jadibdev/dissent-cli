import { transferFundsAtomically, type LedgerDatabase } from "./ledger-writer.js";

export async function settlePayout(
  db: LedgerDatabase,
  fromAccountId: string,
  toAccountId: string,
  amountCents: number,
  notifySettled: (toAccountId: string, amountCents: number) => Promise<void>,
): Promise<boolean> {
  const receipt = await transferFundsAtomically(db, fromAccountId, toAccountId, amountCents);
  if (receipt.committed) {
    await notifySettled(toAccountId, receipt.amountCents);
    return true;
  }
  return false;
}
