-- The owner's own notes and ratings (D1). Safe to run again:
-- npx wrangler d1 execute game-pulse --remote --file schema.sql
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, game TEXT NOT NULL, text TEXT NOT NULL,
  created INTEGER NOT NULL,   -- ms
  remind TEXT                 -- YYYY-MM-DD or NULL
);
CREATE INDEX IF NOT EXISTS notes_owner ON notes (owner, created);
CREATE TABLE IF NOT EXISTS tiers (owner TEXT NOT NULL, game TEXT NOT NULL, tier TEXT NOT NULL, PRIMARY KEY (owner, game));
