-- Private documents. The content host reads none of these tables; publishing
-- a document copies it into an item of its own.
--
-- Every row belongs to a space, and the space is part of every key.
CREATE TABLE docs (
  space      TEXT NOT NULL,
  slug       TEXT NOT NULL,
  title      TEXT NOT NULL,
  format     TEXT NOT NULL CHECK (format IN ('markdown', 'html')),
  body       TEXT NOT NULL,             -- html: the index.html of a one-page bundle
  hash       TEXT NOT NULL,             -- SHA-256 of body, hex
  version    INTEGER NOT NULL,          -- moves with every new body
  write_id   TEXT NOT NULL,             -- the write that made this row what it is
  archived   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,          -- unix seconds
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  deleted_at INTEGER,                   -- kept 30 days, so that a delete can be undone
  PRIMARY KEY (space, slug)
);

-- Every body a document has had, the current one included.
CREATE TABLE doc_revisions (
  space   TEXT NOT NULL,
  slug    TEXT NOT NULL,
  version INTEGER NOT NULL,
  title   TEXT NOT NULL,
  format  TEXT NOT NULL,
  body    TEXT NOT NULL,
  hash    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  by      TEXT NOT NULL,
  PRIMARY KEY (space, slug, version)
);

-- The search index: a document's sections, each a row of docs_fts whose rowid
-- is the section's id here.
CREATE TABLE doc_sections (
  id    INTEGER PRIMARY KEY,
  space TEXT NOT NULL,
  slug  TEXT NOT NULL,
  n     INTEGER NOT NULL,
  UNIQUE (space, slug, n)
);
CREATE VIRTUAL TABLE docs_fts USING fts5 (title, text, tokenize = 'porter unicode61');

-- For an item published from a document: which one, and the hash of the body
-- it is a copy of. Never served, and cleared when the item is replaced by
-- something else.
ALTER TABLE items ADD COLUMN doc_space TEXT;
ALTER TABLE items ADD COLUMN doc_slug TEXT;
ALTER TABLE items ADD COLUMN doc_hash TEXT;
CREATE INDEX items_doc ON items (doc_space, doc_slug) WHERE doc_space IS NOT NULL;
