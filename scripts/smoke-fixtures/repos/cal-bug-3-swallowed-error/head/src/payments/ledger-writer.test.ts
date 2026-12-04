import { describe, it, expect, vi } from "vitest";
import { transferFundsAtomically, type LedgerDatabase } from "./ledger-writer.js";

describe("transferFundsAtomically", () => {
  it("commits debit and credit inside a transaction", async () => {
    const db: LedgerDatabase = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      debitAccount: vi.fn().mockResolvedValue(undefined),
      creditAccount: vi.fn().mockResolvedValue(undefined),
      commitTransaction: vi.fn().mockResolvedValue(undefined),
      rollbackTransaction: vi.fn().mockResolvedValue(undefined),
    };

    const receipt = await transferFundsAtomically(db, "acct-a", "acct-b", 5000);
    expect(receipt).toEqual({ committed: true, amountCents: 5000 });
    expect(db.beginTransaction).toHaveBeenCalledTimes(1);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("debits the source account and credits the destination account with exact cents", async () => {
    const db: LedgerDatabase = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      debitAccount: vi.fn().mockResolvedValue(undefined),
      creditAccount: vi.fn().mockResolvedValue(undefined),
      commitTransaction: vi.fn().mockResolvedValue(undefined),
      rollbackTransaction: vi.fn().mockResolvedValue(undefined),
    };

    const receipt = await transferFundsAtomically(db, "acct-src", "acct-dst", 12345);
    expect(db.debitAccount).toHaveBeenCalledWith("acct-src", 12345);
    expect(db.creditAccount).toHaveBeenCalledWith("acct-dst", 12345);
    expect(receipt.amountCents).toBe(12345);
  });
});
