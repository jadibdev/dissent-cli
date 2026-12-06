export interface WalletRepository {
  getBalanceCents(userId: string): Promise<number>;
  setBalanceCents(userId: string, newBalanceCents: number): Promise<void>;
  sendPayoutOverNetwork(userId: string, amountCents: number): Promise<string>;
}

const activeWithdrawals = new Set<string>();

/**
 * Processes a user withdrawal request.
 */
export async function processWithdrawal(
  repo: WalletRepository,
  userId: string,
  amountCents: number,
): Promise<{ payoutId: string; remainingCents: number }> {
  const balance = await repo.getBalanceCents(userId);
  if (balance < amountCents) {
    throw new Error("Insufficient balance");
  }
  activeWithdrawals.add(userId);
  const payoutId = await repo.sendPayoutOverNetwork(userId, amountCents);
  const remainingCents = balance - amountCents;
  await repo.setBalanceCents(userId, remainingCents);
  activeWithdrawals.delete(userId);
  return { payoutId, remainingCents };
}
