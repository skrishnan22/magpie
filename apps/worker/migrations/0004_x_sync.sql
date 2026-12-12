ALTER TABLE documents ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'article'
  CHECK (content_kind IN ('article', 'x_post'));

CREATE TABLE x_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  phase TEXT NOT NULL DEFAULT 'backfill' CHECK (phase IN ('backfill', 'incremental')),
  next_cursor TEXT,
  pending_page_key TEXT,
  scan_started_at TEXT,
  active_run_id TEXT,
  last_success_at TEXT,
  auth_status TEXT NOT NULL DEFAULT 'ready' CHECK (auth_status IN ('ready', 'needs_login')),
  last_error TEXT
);
INSERT INTO x_sync_state (id) VALUES (1);

CREATE TABLE x_read_budget (
  day TEXT PRIMARY KEY,
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0)
);
