import { reciprocalRankFusion, toFtsQuery } from "@magpie/core";
import { embedQuery } from "./embed";

export interface SaveInfo {
  source: string;
  source_id: string;
  // Chrome records when you bookmarked. X does not, so for X saves we only know when the sync first saw the post.
  saved_at?: string;
  first_synced_at?: string;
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
  published_at?: string;
  // Other saved URLs holding the same content.
  also_at?: string[];
  saves: SaveInfo[];
}

export interface DocumentView {
  id: string;
  title: string | null;
  url: string;
  extract_status: string;
  published_at?: string;
  saves: SaveInfo[];
  markdown: string | null;
  total_chars: number;
  truncated: boolean;
  next_offset: number | null;
}

export interface RecentSave {
  document_id: string;
  source: string;
  source_id: string;
  saved_at?: string;
  first_synced_at?: string;
  published_at?: string;
  title: string | null;
  url: string;
  author: string | null;
  extract_status: string;
}

const MAX_DOCUMENT_CHARS = 40_000;
// Chunks taken from each leg, whatever `limit` is, so a smaller limit returns a prefix of a larger one.
// Far more than `limit`, because one long document can hold many of them. 100 is Vectorize's topK maximum.
const CANDIDATES = 100;
// Cosine similarity below which a passage is taken to be unrelated. Measured on 55 queries against the saved library:
// 98% of the relevant results score at least this, and queries with nothing relevant score below it.
// It belongs to EMBEDDING_MODEL, so measure again if that changes.
export const MIN_SIMILARITY = 0.4;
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

export async function ftsSearch(
  db: D1Database,
  query: string,
  limit: number,
  operator: "OR" | "AND" = "OR",
): Promise<string[]> {
  const match = toFtsQuery(query, operator);
  if (!match) return [];
  const { results } = await db
    .prepare("SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?")
    .bind(match, limit)
    .all<{ chunk_id: string }>();
  return results.map((r) => r.chunk_id);
}

async function vectorSearch(env: Env, query: string, limit: number): Promise<VectorizeMatch[]> {
  const vector = await embedQuery(env.AI, query);
  const { matches } = await env.VECTORS.query(vector, {
    topK: limit,
    namespace: env.VECTOR_NAMESPACE,
  });
  return matches;
}

// A single leg is only for measuring what each one contributes.
export type SearchMode = "hybrid" | "keyword" | "vector";

export async function hybridSearch(
  env: Env,
  query: string,
  limit: number,
  mode: SearchMode = "hybrid",
): Promise<SearchHit[]> {
  const [semantic, keyword, everyWord] = await Promise.all([
    mode === "keyword" ? [] : vectorSearch(env, query, CANDIDATES),
    mode === "vector" ? [] : ftsSearch(env.DB, query, CANDIDATES),
    mode === "hybrid" ? ftsSearch(env.DB, query, CANDIDATES, "AND") : [],
  ]);
  const fused = reciprocalRankFusion([semantic.map((m) => m.id), keyword]);
  if (!fused.length) return [];

  const byId = await chunksById(
    env.DB,
    fused.map((f) => f.id),
  );

  // A document needs one passage that is either similar enough or contains every word of the query. This only drops
  // documents and leaves the order alone. Keyword-only mode has no similarity to judge by.
  const strong = [...semantic.filter((m) => m.score >= MIN_SIMILARITY).map((m) => m.id), ...everyWord];
  const relevant = new Set(strong.map((id) => byId.get(id)?.document_id));

  // One hit per document: its best-ranked chunk. Ids missing from D1 (orphan vectors) are skipped.
  // Copies of a page saved under different URLs open with the same chunk, and share one hit.
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const byContent = new Map<string, SearchHit>();
  const documentsOf = new Map<SearchHit, string[]>();
  for (const { id, score } of fused) {
    const row = byId.get(id);
    if (!row || seen.has(row.document_id)) continue;
    if (mode !== "keyword" && !relevant.has(row.document_id)) continue;
    seen.add(row.document_id);
    const content = row.opening ?? row.document_id;
    const original = byContent.get(content);
    if (original) {
      (original.also_at ??= []).push(row.url);
      documentsOf.get(original)!.push(row.document_id);
      continue;
    }
    // Keep reading past the limit, so a hit's copies do not depend on how many results were asked for.
    if (hits.length === limit) continue;
    const hit: SearchHit = {
      document_id: row.document_id,
      title: row.title,
      url: row.url,
      heading: row.heading,
      text: preview(row.text),
      score: Number(score.toFixed(5)),
      ...(row.published_at && { published_at: row.published_at }),
      saves: [],
    };
    hits.push(hit);
    byContent.set(content, hit);
    documentsOf.set(hit, [row.document_id]);
  }

  const saves = await savesFor(env.DB, [...documentsOf.values()].flat());
  for (const hit of hits) hit.saves = documentsOf.get(hit)!.flatMap((id) => saves.get(id) ?? []);
  return hits;
}

interface ChunkRow {
  id: string;
  document_id: string;
  heading: string | null;
  text: string;
  title: string | null;
  url: string;
  published_at: string | null;
  opening: string | null;
}

async function chunksById(db: D1Database, ids: string[]): Promise<Map<string, ChunkRow>> {
  const statements = [];
  for (let i = 0; i < ids.length; i += D1_MAX_PARAMS) {
    const slice = ids.slice(i, i + D1_MAX_PARAMS);
    statements.push(
      db
        .prepare(
          `SELECT c.id, c.document_id, c.heading, c.text, d.title, d.url, d.published_at, f.text AS opening
             FROM chunks c JOIN documents d ON d.id = c.document_id
             LEFT JOIN chunks f ON f.document_id = c.document_id AND f.idx = 0
            WHERE c.id IN (${slice.map(() => "?").join(",")})`,
        )
        .bind(...slice),
    );
  }
  const batches = await db.batch<ChunkRow>(statements);
  return new Map(batches.flatMap((b) => b.results).map((r) => [r.id, r]));
}

// A part of a long document, ending on a line break where there is one.
function part(markdown: string, offset: number): { text: string; next: number | null } {
  let end = offset + MAX_DOCUMENT_CHARS;
  if (end >= markdown.length) return { text: markdown.slice(offset), next: null };
  const newline = markdown.lastIndexOf("\n", end - 1);
  if (newline >= offset + MAX_DOCUMENT_CHARS / 2) end = newline + 1;
  // Never split a surrogate pair.
  else if (/[\uD800-\uDBFF]/.test(markdown[end - 1]!)) end -= 1;
  return { text: markdown.slice(offset, end), next: end };
}

export async function getDocument(env: Env, id: string, offset = 0): Promise<DocumentView | null> {
  const doc = await env.DB.prepare(
    "SELECT id, title, url, extract_status, markdown_key, published_at FROM documents WHERE id = ?",
  )
    .bind(id)
    .first<{
      id: string;
      title: string | null;
      url: string;
      extract_status: string;
      markdown_key: string | null;
      published_at: string | null;
    }>();
  if (!doc) return null;
  const stored = doc.markdown_key ? await env.BUCKET.get(doc.markdown_key) : null;
  const markdown = stored ? await stored.text() : null;
  const saves = await savesFor(env.DB, [id]);
  const page = markdown === null ? null : part(markdown, offset);
  return {
    id: doc.id,
    title: doc.title,
    url: doc.url,
    extract_status: doc.extract_status,
    ...(doc.published_at && { published_at: doc.published_at }),
    saves: saves.get(id) ?? [],
    markdown: page?.text ?? null,
    total_chars: markdown?.length ?? 0,
    truncated: page !== null && page.next !== null,
    next_offset: page?.next ?? null,
  };
}

function datedSave<T extends { source: string; saved_at?: string }>(save: T) {
  const { saved_at, ...rest } = save;
  return save.source === "x" ? { ...rest, first_synced_at: saved_at } : save;
}

export async function recentSaves(
  env: Env,
  input: { source?: "chrome" | "x"; limit: number },
): Promise<RecentSave[]> {
  const query = input.source
    ? env.DB.prepare(
        `SELECT s.document_id, s.source, s.source_id, s.saved_at,
                COALESCE(d.title, s.title) AS title, d.url, s.author, d.extract_status, d.published_at
           FROM saves s JOIN documents d ON d.id = s.document_id
          WHERE s.source = ?
          ORDER BY s.saved_at DESC, s.id DESC
          LIMIT ?`,
      ).bind(input.source, input.limit)
    : env.DB.prepare(
        `SELECT s.document_id, s.source, s.source_id, s.saved_at,
                COALESCE(d.title, s.title) AS title, d.url, s.author, d.extract_status, d.published_at
           FROM saves s JOIN documents d ON d.id = s.document_id
          ORDER BY s.saved_at DESC, s.id DESC
          LIMIT ?`,
      ).bind(input.limit);

  const { results } = await query.all<RecentSave & { published_at: string | null }>();
  return results.map(({ published_at, ...save }) => datedSave({ ...save, ...(published_at && { published_at }) }));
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
    out.set(document_id, [...(out.get(document_id) ?? []), datedSave(save)]);
  }
  return out;
}
