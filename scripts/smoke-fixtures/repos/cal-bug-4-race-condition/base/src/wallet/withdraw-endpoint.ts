import { processWithdrawal, type WalletRepository } from "./withdraw-service.js";

export interface WithdrawHttpRequest {
  userId: string;
  amountCents: number;
}

export async function handleWithdrawPost(
  repo: WalletRepository,
  req: WithdrawHttpRequest,
): Promise<{ status: number; body: { payoutId: string; remainingCents: number } }> {
  const result = await processWithdrawal(repo, req.userId, req.amountCents);
  return { status: 200, body: result };
}
