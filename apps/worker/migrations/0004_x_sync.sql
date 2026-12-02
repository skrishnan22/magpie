ALTER TABLE documents ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'article'
  CHECK (content_kind IN ('article', 'x_post'));
