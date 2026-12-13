-- When the content was written. Only X posts report it.
ALTER TABLE documents ADD COLUMN published_at TEXT;

-- Posts already indexed carry it in the header of their first chunk: "Published: ...\nURL: ...".
UPDATE documents SET published_at = (
  SELECT substr(rest, 1, instr(rest, char(10)) - 1) FROM (
    SELECT substr(text, instr(text, char(10) || 'Published: ') + 12) AS rest FROM chunks
     WHERE chunks.document_id = documents.id AND idx = 0 AND instr(text, char(10) || 'Published: ') > 0
  )
) WHERE content_kind = 'x_post';
