-- Writes asked for over /mcp that wait for the operator. The call's arguments
-- are in R2 at pending/<id>, since a bundle can be megabytes.
CREATE TABLE pending (
  id         TEXT PRIMARY KEY,
  tool       TEXT NOT NULL,
  caller     TEXT NOT NULL,     -- who Access said asked
  summary    TEXT NOT NULL,
  body       TEXT NOT NULL,     -- what it would do, as the operator reads it (Markdown)
  token      TEXT,              -- the item it was previewed against; NULL = nothing to go stale
  created_at INTEGER NOT NULL,  -- unix seconds
  claimed_at INTEGER            -- set while an approval is being applied
);

CREATE INDEX pending_created_at ON pending (created_at);
