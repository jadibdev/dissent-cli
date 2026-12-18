export interface AccountRecord {
  id: number;
  email: string;
  tier: string;
  activeSeats: number;
}

export interface DbClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export async function findAccountById(db: DbClient, id: number): Promise<AccountRecord | null> {
  const rows = await db.query<AccountRecord>(
    "SELECT id, email, tier, active_seats AS activeSeats FROM accounts WHERE id = ? AND deleted_at IS NULL",
    [id],
  );
  return rows[0] ?? null;
}
