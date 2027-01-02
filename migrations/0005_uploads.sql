-- Zips sent with a one-time link, each waiting to be published. The zip itself
-- is in R2 at u/<id>. The content host takes one in and never gives one out.
CREATE TABLE uploads (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT UNIQUE,       -- SHA-256 of the link's token, hex; NULL once it has been used
  size        INTEGER NOT NULL,  -- bytes the zip has to be
  sha256      TEXT NOT NULL,     -- hash it has to have, hex
  created_at  INTEGER NOT NULL,  -- unix seconds; the link and the upload both expire by it
  uploaded_at INTEGER            -- NULL until the zip is in
);

CREATE INDEX uploads_created_at ON uploads (created_at);
