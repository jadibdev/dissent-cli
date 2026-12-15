import type { DbClient } from "../accounts/model.js";

export interface ActiveTierSummary {
  id: number;
  tier: string;
  activeSeats: number;
}

export async function listActiveAccountsBySeatCount(db: DbClient): Promise<ActiveTierSummary[]> {
  return db.query<ActiveTierSummary>(
    "SELECT id, tier, active_seats AS activeSeats FROM accounts WHERE deleted_at IS NULL ORDER BY active_seats DESC",
  );
}
