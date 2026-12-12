import { reciprocalRankFusion, toFtsQuery } from "@magpie/core";
import { embedQuery } from "./embed";

export interface SaveInfo {
  source: string;
  source_id: string;
  saved_at: string;
  folder: string | null;
  author: string | null;
}

export interface SearchHit {
  document_id: string;
  title: string | null;
  url: string;
  heading: string | null;
  text: string;
  score: number;
  saves: SaveInfo[];
}

export interface DocumentView {
  id: string;
  title: string | null;
  url: string;
  extract_status: string;
  saves: SaveInfo[];
  markdown: string | null;
  truncated: boolean;
}

export interface RecentSave {
  document_id: string;
  source: string;
  source_id: string;
  saved_at: string;
  title: string | null;
  url: string;
  author: string | null;
  extract_status: string;
}

const MAX_DOCUMENT_CHARS = 40_000;
// Chunks taken from each leg, whatever `limit` is, so a smaller limit returns a prefix of a larger one.
// Far more than `limit`, because one long document can hold many of them. 100 is Vectorize's topK maximum.
const CANDIDATES = 100;
const D1_MAX_PARAMS = 100;
// Enough to judge relevance, so that many results stay cheap to read. get_document has the full text.
const PREVIEW_CHARS = 400;
// A stored X post opens with its title and these lines, all of which other result fields already carry.
const X_HEADER = /^(?:.*\n\n)?(?:Author: .*\n)?(?:Published: .*\n)?URL: https:\/\/x\.com\/.*\n+/;

function preview(text: string): string {
  const body = text.replace(X_HEADER, "").replace(/\s+/g, " ").trim();
  if (body.length <= PREVIEW_CHARS) return body;
  const cut = body.slice(0, PREVIEW_CHARS + 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 0 ? space : PREVIEW_CHARS)}…`;
}

export async function ftsSearch(db: D1Database, query: string, limit: number): Promise<string[]> {
  const match = toFtsQuery(query);
  if (!match) return [];
  const { results } = await db
    .prepare("SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?")
    .bind(match, limit)
    .all<{ chunk_id: string }>();
  return results.map((r) => r.chunk_id);
}

async function vectorSearch(env: Env, query: string, limit: number): Promise<string[]> {
  const vector = await embedQuery(env.AI, query);
  const { matches } = await env.VECTORS.query(vector, {
    topK: limit,
    namespace: env.VECTOR_NAMESPACE,
  });
  return matches.map((m) => m.id);
}

// A single leg is only for measuring what each one contributes.
export type SearchMode = "hybrid" | "keyword" | "vector";

export async function hybridSearch(
  env: Env,
  query: string,
  limit: number,
  mode: SearchMode = "hybrid",
): Promise<SearchHit[]> {
  const [semantic, keyword] = await Promise.all([
    mode === "keyword" ? [] : vectorSearch(env, query, CANDIDATES),
    mode === "vector" ? [] : ftsSearch(env.DB, query, CANDIDATES),
  ]);
  const fused = reciprocalRankFusion([semantic, keyword]);
  if (!fused.length) return [];

  const byId = await chunksById(
    env.DB,
    fused.map((f) => f.id),
  );

  // One hit per document: its best-ranked chunk. Ids missing from D1 (orphan vectors) are skipped.
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const { id, score } of fused) {
    const row = byId.get(id);
    if (!row || seen.has(row.document_id)) continue;
    seen.add(row.document_id);
    hits.push({
      document_id: row.document_id,
      title: row.title,
      url: row.url,
      heading: row.heading,
      text: preview(row.text),
      score: Number(score.toFixed(5)),
      saves: [],
    });
    if (hits.length === limit) break;
  }

  const saves = await savesFor(
    env.DB,
    hits.map((h) => h.document_id),
  );
  for (const hit of hits) hit.saves = saves.get(hit.document_id) ?? [];
  return hits;
}

interface ChunkRow {
  id: string;
  document_id: string;
  heading: string | null;
  text: string;
  title: string | null;
  url: string;
}

async function chunksById(db: D1Database, ids: string[]): Promise<Map<string, ChunkRow>> {
  const statements = [];
  for (let i = 0; i < ids.length; i += D1_MAX_PARAMS) {
    const slice = ids.slice(i, i + D1_MAX_PARAMS);
    statements.push(
      db
        .prepare(
          `SELECT c.id, c.document_id, c.heading, c.text, d.title, d.url
             FROM chunks c JOIN documents d ON d.id = c.document_id
            WHERE c.id IN (${slice.map(() => "?").join(",")})`,
        )
        .bind(...slice),
    );
  }
  const batches = await db.batch<ChunkRow>(statements);
  return new Map(batches.flatMap((b) => b.results).map((r) => [r.id, r]));
}

export async function getDocument(env: Env, id: string): Promise<DocumentView | null> {
  const doc = await env.DB.prepare("SELECT id, title, url, extract_status, markdown_key FROM documents WHERE id = ?")
    .bind(id)
    .first<{
      id: string;
      title: string | null;
      url: string;
      extract_status: string;
      markdown_key: string | null;
    }>();
  if (!doc) return null;
  const stored = doc.markdown_key ? await env.BUCKET.get(doc.markdown_key) : null;
  const markdown = stored ? await stored.text() : null;
  const saves = await savesFor(env.DB, [id]);
  return {
    id: doc.id,
    title: doc.title,
    url: doc.url,
    extract_status: doc.extract_status,
    saves: saves.get(id) ?? [],
    markdown: markdown?.slice(0, MAX_DOCUMENT_CHARS) ?? null,
    truncated: (markdown?.length ?? 0) > MAX_DOCUMENT_CHARS,
  };
}

export async function recentSaves(
  env: Env,
  input: { source?: "chrome" | "x"; limit: number },
): Promise<RecentSave[]> {
  const query = input.source
    ? env.DB.prepare(
        `SELECT s.document_id, s.source, s.source_id, s.saved_at,
                COALESCE(d.title, s.title) AS title, d.url, s.author, d.extract_status
           FROM saves s JOIN documents d ON d.id = s.document_id
          WHERE s.source = ?
          ORDER BY s.saved_at DESC, s.id DESC
          LIMIT ?`,
      ).bind(input.source, input.limit)
    : env.DB.prepare(
        `SELECT s.document_id, s.source, s.source_id, s.saved_at,
                COALESCE(d.title, s.title) AS title, d.url, s.author, d.extract_status
           FROM saves s JOIN documents d ON d.id = s.document_id
          ORDER BY s.saved_at DESC, s.id DESC
          LIMIT ?`,
      ).bind(input.limit);

  const { results } = await query.all<RecentSave>();
  return results;
}

async function savesFor(db: D1Database, documentIds: string[]): Promise<Map<string, SaveInfo[]>> {
  const out = new Map<string, SaveInfo[]>();
  if (!documentIds.length) return out;
  const { results } = await db
    .prepare(
      `SELECT document_id, source, source_id, saved_at, folder, author FROM saves
        WHERE document_id IN (${documentIds.map(() => "?").join(",")}) ORDER BY saved_at DESC`,
    )
    .bind(...documentIds)
    .all<SaveInfo & { document_id: string }>();
  for (const { document_id, ...save } of results) {
    out.set(document_id, [...(out.get(document_id) ?? []), save]);
  }
  return out;
}
