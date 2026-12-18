CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free',
  active_seats INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT
);
