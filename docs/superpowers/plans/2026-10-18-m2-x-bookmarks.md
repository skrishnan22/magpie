# M2: X Bookmark Sync Implementation Plan

> **For agentic workers:** Use the executing-plans skill to implement this plan sequentially, task by task, with a verification checkpoint after each task. Follow the repository's test-audit guidance when adding tests.

**Goal:** Make X bookmarks searchable through Magpie using full post text and available link metadata, with a resumable backfill and bounded incremental sync.

**Architecture:** Keep one Cloudflare Worker and the existing D1/R2/Vectorize/Workers AI bindings. An `XSyncWorkflow` fetches bookmark pages, archives their API responses, records X saves, and dispatches the existing `IngestWorkflow`. That workflow gains an X-post content path which renders the archived API content instead of fetching the post or linked article; embedding, chunking, and indexing stay shared.

**Tech stack:** TypeScript, Zod, Cloudflare Workflows, D1, R2, Vectorize, Workers AI, MCP SDK, Vitest, Node.js CLI scripts.

## Existing decisions and evidence

Read `DESIGN.md`, especially Sources, X auth, X API facts, Data model, and Milestones. This plan implements M2; it does not repeat M0 discovery.

- `scripts/spike/x-bookmarks.mjs` already signs OAuth 1.0a requests and fetched bookmarks successfully in the October 13 smoke test.
- Saved responses exist in the original checkout, outside this worktree:
  - `/Users/skrishnan/development/magpie/scripts/spike/out/bookmarks-plain-1791911373507.json`
  - `/Users/skrishnan/development/magpie/scripts/spike/out/bookmarks-exp-1791911385481.json`
- Each response contains 10 posts, including three `note_tweet` bodies. The expanded response also contains 10 users, four referenced posts, and three media records.
- Saved URL entities contain `expanded_url`, `unwound_url`, `title`, and `description`. Metadata is optional; a missing title must not trigger an article fetch.
- The M0 design records newest-bookmarked-first ordering and no bookmark timestamp. Use first observation as `saved_at`; keep publication time separately in the archived post.
- Historical owned-read and expansion billing observations are evidence from M0, not a guarantee of current prices. The approximate 800-bookmark retrieval cap remains unverified.
- Current official reference: <https://docs.x.com/x-api/users/get-bookmarks>. It describes pagination but now uses `post.fields`/`note_post` terminology, while our successful saved response uses `tweet.fields`/`note_tweet`. Preserve the verified request as the starting point and make schema compatibility part of the bounded live acceptance check. Do not silently replace working authentication or guess through repeated paid requests.

## Scope and constraints

- Index full post text, author, publication date, post URL, and linked URLs with titles/descriptions when present in the response. Prefer long-post text over truncated `text`.
- Include quoted-post text only when it is returned in the requested expansions. Missing/deleted/protected references are omitted; do not issue additional lookup calls.
- Preserve raw API pages in private R2 storage for reprocessing without another paid X read.
- A bookmarked post is its own document, identified by its canonical `https://x.com/i/status/<post-id>` URL. An external article URL is metadata, not the identity of this document. This keeps different tweets about one article distinct and avoids replacing an existing Chrome article with tweet text.
- Nonempty short posts are valid content. The article extraction heuristic of fewer than 500 characters must not label ordinary tweets `thin`.
- Do not fetch linked articles, crawl threads, transcribe media, or caption images in M2. Article enrichment remains a separate future change; no placeholder enrichment tool is added here.
- Keep `/ingest` scoped to Chrome. X ingestion is an internal Worker path using authenticated X responses, not an expansion of the public Chrome payload schema.
- Reuse the current embedding model, namespace convention, chunker, FTS query handling, rank fusion, and document read tools. No new Cloudflare resource or dependency is required by default.
- Retain the current OAuth 1.0a credentials approach. No periodic refresh job is introduced for these credentials. Surface an authentication failure and require credential repair.
- All normal tests remain offline. No X, AI, or Vectorize request is made while implementing or running tests.
- Live X calls require explicit approval of the maximum records and expected current charge. Deploying code does not authorize a full paid backfill or enabling cron.
- Execute in the existing harness-managed worktree. Do not create a nested worktree or include `.env*`, `.dev.vars`, or unredacted bookmark responses in commits.

## File ownership

- `apps/worker/src/x.ts`: X response schemas, OAuth request signing, one-page fetch, post normalization, markdown rendering.
- `apps/worker/src/x-sync.ts`: `XSyncWorkflow`, page persistence, daily read reservation, cursor progression, and single-active-run dispatch.
- `apps/worker/src/workflow.ts`: existing ingestion workflow; selects fetched article or archived X-post content, then uses its existing indexing steps.
- `apps/worker/src/mcp.ts`: adds `sync_now` and `recent_saves`; keeps `search` and `get_document`.
- `apps/worker/src/search.ts`: exposes X author/post provenance and implements recent-save reads alongside the existing document reads.
- `apps/worker/src/index.ts`: exports both Workflow classes and adds the scheduled handler.
- `apps/worker/migrations/0004_x_sync.sql`: content discriminator, sync state, and daily read reservations.
- `scripts/backfill/x.mjs`: invokes the deployed `sync_now` tool with an explicit item limit and prints its run ID. It does not implement a second X API client.
- Tests: `apps/worker/test/x.test.ts`, `x-sync.test.ts`, and focused additions to existing Workflow and MCP/search tests.
- Sanitized fixtures: `apps/worker/test/fixtures/x-page.json` and `x-last-page.json`.

## Shared interfaces

Use these names across tasks. Define the Zod response schema and infer `XPage` from it in `x.ts`; do not maintain parallel hand-written API response types.

```ts
interface XPost {
  id: string;
  url: string;
  title: string;
  text: string;
  author: string | null;
  publishedAt: string | null;
  links: { url: string; title: string | null; description: string | null }[];
  quote: { url: string; text: string; author: string | null } | null;
}

interface XCredentials {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

// x.ts
// XPage is z.infer<typeof XPageSchema>.
// Request nonces/timestamps are supplied so signing tests are deterministic.
declare function signXRequest(input: {
  url: URL; credentials: XCredentials; nonce: string; timestamp: string;
}): string;
declare function fetchXPage(input: {
  credentials: XCredentials; userId: string; cursor: string | null; maxResults: number;
}): Promise<XPage>;
declare function normalizeXPage(page: XPage): XPost[];
declare function renderXPost(post: XPost): string;

// x-sync.ts
interface XSyncParams { maxItems: number }
declare function startXSync(env: Env, params: XSyncParams): Promise<{
  run_id: string; reused: boolean;
}>;
// The Workflow returns counts and pause/completion reason, not raw API bodies.
interface XSyncResult {
  observed: number; replayed: number; new_saves: number; dispatched: number;
  reason: "caught_up" | "item_limit" | "daily_budget";
}

// search.ts
declare function recentSaves(env: Env, input: {
  source?: "chrome" | "x"; limit: number;
}): Promise<{
  document_id: string; source: string; source_id: string;
  saved_at: string; title: string | null; url: string;
  author: string | null; extract_status: string;
}[]>;
```

## Task 1: Parse and render saved X responses offline

**Files:** create `src/x.ts`, `test/x.test.ts`, and the two sanitized fixtures under `apps/worker/`.

**Consumes:** M0 script and saved response shapes. **Produces:** the `x.ts` interfaces above, with no persistence or scheduling.

- [ ] Build small synthetic fixtures retaining the observed structure: a long post, a normal short post, one quoted post, a linked article with metadata, a missing author, a missing reference, and two pagination pages. Replace real IDs, text, handles, URLs, and pagination tokens with synthetic values. Do not commit private saved bookmark lists.
- [ ] Write normalization/rendering tests first. Assert observable content: the complete long-post body appears once; a quoted body and link metadata appear when available; the canonical post URL is independent of the external article URL; missing expansions do not crash. Example core assertion:

  ```ts
  const [post] = normalizeXPage(XPageSchema.parse(fixture));
  expect(post?.url).toBe("https://x.com/i/status/123");
  expect(post?.text).toBe("Complete long-post body from the fixture");
  expect(renderXPost(post!)).toContain("Article title from the fixture");
  ```

- [ ] Run `pnpm --filter @magpie/worker test x.test`; confirm the expected missing-module/export failure before implementation.
- [ ] Implement Zod parsing at the HTTP boundary. Require post IDs and text; keep author/reference/link metadata optional and tolerate unrelated additional fields. Accept the observed `note_tweet` and documented `note_post` long-text shapes explicitly. Prefer their entities when extracting links; fall back to ordinary post entities. Do not concatenate a truncated copy of the same text.
- [ ] Render readable markdown containing the post body, quote if available, author, publication date, and links. Use a deterministic title consisting of author plus the first 80 characters of post text. Keep first-seen time out of the embedding text so retries do not change the content.
- [ ] Port the existing OAuth signer. Test it against an independently specified OAuth 1.0 HMAC-SHA1 example, including percent encoding and query parameter sorting; do not derive expected signatures with the signer under test.
- [ ] Mock network only for the one-page client. Prove that it signs the complete pagination query, respects `maxResults`, rejects malformed responses, classifies 401/403 as terminal authentication/permission failures, and reports 429 reset information. Set a 30-second request timeout; do not add hidden client retries.
- [ ] Run the focused test and typecheck; commit this unit as `feat(worker): normalize X bookmark pages and sign API requests`.

## Task 2: Index archived X posts through the existing ingestion workflow

**Files:** create the document-kind portion of `0004_x_sync.sql`; modify `workflow.ts`, `search.ts`; extend existing Workflow and search tests.

**Consumes:** `XPageSchema`, `normalizeXPage`, `renderXPost`. **Produces:** the existing `IngestWorkflow` accepts a document whose `content_kind` is `x_post` and whose `raw_key` references its archived API page. Its event payload remains `{ documentId: string }`.

- [ ] Add the discriminator with the article default so every existing Chrome document keeps its meaning:

  ```sql
  ALTER TABLE documents ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'article'
    CHECK (content_kind IN ('article', 'x_post'));
  ```

- [ ] Seed a real D1 X document/save pair and archived synthetic page in R2. Write a Workflow integration test that ingests a short post with a linked article. Make ordinary page `fetch` throw in this test. Assert `extract_status = 'ok'`, `extract_method = 'x_api'`, readable R2 markdown, matching FTS content, and Vectorize entries in the current namespace. Assert the linked article body is absent. This test owns the short-post and no-article-fetch contracts.
- [ ] Run the existing Workflow test file and observe that the new scenario fails before changing the workflow.
- [ ] Extend its load step to select `content_kind`, `raw_key`, and the X save's `source_id`. For `x_post`, the fetch step validates the archived R2 object exists and returns its key without making an HTTP request. Its extraction step parses that page, selects the matching post ID, and calls `renderXPost`. A missing post or empty body is an explicit terminal error, not a successful empty document.
- [ ] Keep the current article fetch/extraction path and the shared `index` step. X posts use `ok` for nonempty rendered content, independently of the article-only 500-character threshold. Preserve the existing deterministic vector IDs and stale-vector cleanup on reruns.
- [ ] Extend save metadata returned by search/document reads with `source_id` and `author`; keep existing fields compatible. The existing markdown contains linked URLs, so a new link table or search tool is unnecessary.
- [ ] Exercise a rerun with a shorter synthetic post: obsolete chunks disappear, the save stays singular, and `saved_at` stays unchanged. Existing article tests remain the regression owner for article fetching and thin classification.
- [ ] Run `pnpm --filter @magpie/worker test workflow search`, then `pnpm typecheck`; commit as `feat(worker): index X API content through ingestion workflow`.

## Task 3: Resumable X pagination, bounded reads, and safe dispatch

**Files:** create `x-sync.ts` and `test/x-sync.test.ts`; extend `0004_x_sync.sql`, `index.ts`, `wrangler.jsonc`, and generated Worker types. The migration is assembled across Tasks 2–3 and first applied to production in Task 5.

**Consumes:** `fetchXPage`, `normalizeXPage`, the existing ingestion Workflow binding. **Produces:** `XSyncWorkflow`, `startXSync`, `XSyncParams`, and `XSyncResult`.

- [ ] Add one control row and one counter per UTC day:

  ```sql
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
  ```

- [ ] Configure an `X_SYNC` Workflow binding for `XSyncWorkflow` and export the class from `index.ts` in this same task; leave cron disabled. Add a proposed conservative `X_READS_PER_DAY="1000"` configuration value, parsed once as a positive integer, separate from the explicit per-run `maxItems` limit. It bounds requested base-post reads, not a guaranteed dollar charge. Additional paid lookups are prohibited by this plan.
- [ ] Before implementation, test page-two failure and recovery using real D1/R2 and mocked X responses/Workflow bindings. Persisted saves must not be skipped after interruption; the first completed page must remain archived. Test overlapping `startXSync` calls returning the same active run and no duplicate paid page fetch.
- [ ] Reserve a requested page's capacity atomically before calling X:

  ```sql
  INSERT INTO x_read_budget (day, reserved) VALUES (?, 0)
    ON CONFLICT(day) DO NOTHING;
  UPDATE x_read_budget SET reserved = reserved + ?
    WHERE day = ? AND reserved + ? <= ? RETURNING reserved;
  ```

  Use `maxResults = min(20, remaining per-run capacity)`. No returned row means stop with `daily_budget`; do not issue the request. Do not refund reservations for failed/ambiguous requests. Reserve again before each HTTP retry; this deliberately overcounts uncertainty. D1 chooses the current UTC day for each reservation, including a retry after midnight.

- [ ] Before fetching a page, allocate its immutable R2 key as `pending_page_key` in D1 under the active run's ownership. Use `raw/x/pages/<unique-page-id>.json`; the key survives a replacement run. If that object already exists, parse and replay it without reserving capacity or calling X. Otherwise, reserve capacity, fetch, archive the successful JSON response at that key, and validate it. Malformed archived content stops with an actionable error and remains available for offline repair; it must not trigger repeated paid fetches.
- [ ] Use a Workflow step for each paid page fetch, returning only the R2 key, next cursor, and post IDs to Workflow state. Do not return entire long-post responses through step state. The per-run limit caps newly requested base posts; replaying a previously paid pending page may process more stored posts without increasing paid-read usage. Count replayed observations separately in operational output so this distinction is visible.
- [ ] For each page, write documents and saves transactionally, preserving the first save on conflict. Each X document points to that immutable page key; its canonical URL comes from the post ID. Store the post body in `saves.note`, author in `saves.author`, and the same captured first-observation timestamp in `saves.saved_at`. Do not overwrite an existing Chrome document's article text or a previously recorded X save.
- [ ] Dispatch all unconfirmed ingestion jobs from that page using the existing `ingest-<documentId>` ID convention. Treat confirmed existing instances as dispatched, as `/ingest` already does. A failed/ambiguous start leaves `workflow_started = 0` and prevents cursor advancement; retrying must recover it, even though the save now exists. Reuse the existing dispatch behavior without introducing a generic multi-source ingestion framework.
- [ ] Advance `next_cursor` and clear `pending_page_key` atomically only after the entire page is durably recorded and all required dispatches are confirmed. Compare both the active run ID and pending key in that update; an already committed update is an idempotent success. Extraction itself runs asynchronously and may finish after the sync; report those failures through document status, not by replaying paid X pages.
- [ ] For backfill, continue from the persisted cursor across bounded runs and do not stop on known IDs. When the API returns no next cursor, atomically switch to `incremental`, clear cursor/scan start, and record success.
- [ ] For incremental scans, capture `scan_started_at` once and retain it across interruption or an item-limit pause. Stop after processing a whole page whose saves all existed **before that scan began** and have confirmed dispatch. Saves inserted by an interrupted scan are not a stopping boundary when that scan resumes. This avoids skipping older unseen posts after a partial failure. At catch-up, clear the cursor and scan start so the following run begins at the newest page.
- [ ] A 401/403 records `needs_login` and the error, then stops. For 429, respect the reset time within bounded Workflow retries; do not spin. For network/5xx failures use three retries with backoff. An exhausted retry preserves the current cursor and reports the error. Do not mark a failed partial scan as successful.
- [ ] Implement single-active-run coordination with `active_run_id`. Claim a new ID using a conditional D1 update; only the winning ID may fetch pages or advance the cursor. If a prior start response was lost, retry creation of that same stored ID. If its Workflow is queued/running/waiting, reuse it; if terminal, clear the pointer with a comparison against that exact ID before claiming another. A transient status lookup failure must not launch a replacement. A terminal run's cleanup may clear only its own pointer.
- [ ] Add focused tests for daily cap concurrency, lost Workflow-start responses, partial-page dispatch recovery from an archived pending page with zero additional X calls, preserved first-seen timestamps, resumed incremental boundaries, 401, and 429. Mock only external X/AI/Vectorize access; do not simulate the D1 transaction behavior in a mock. A lost HTTP response before R2 persistence can still require another X request; charge that retry against the conservative budget rather than claiming exactly-once billing.
- [ ] Add the four X credential names to the Worker secret contract and test bindings, regenerate with `pnpm --filter @magpie/worker types`, then run focused tests, `pnpm test`, and `pnpm typecheck`. Commit as `feat(worker): sync X bookmarks with resumable bounded pagination`.

## Task 4: Manual MCP sync, recent saves, and scheduled entrypoint

**Files:** modify `mcp.ts`, `search.ts`, `index.ts`; create `scripts/backfill/x.mjs`; extend transport/search tests and add `scripts/backfill/x.test.mjs` to the root test command.

**Consumes:** `startXSync` and `recentSaves` interfaces. **Produces:** a manual run command and a scheduled handler using the same sync owner.

- [ ] Add MCP `sync_now` with `max_items` as an integer from 1 to 800, default 20. Return `run_id`, `reused`, and a clear statement that ingestion is asynchronous. Add `recent_saves` with optional `source` (`chrome` or `x`) and `limit` (1–50, default 20).
- [ ] Read recent saves with a join from `saves` to `documents`, ordered by `saved_at DESC, saves.id DESC`. Return first-observed bookmark time and document extraction status. Do not present post publication time as bookmark time.
- [ ] Extend the authenticated MCP transport tests to invoke both tools, validate limits, filter recent X saves, and verify that concurrent sync requests reuse one run. Existing route tests remain the owner of bearer-token separation.
- [ ] Make `scripts/backfill/x.mjs --limit 10` call the deployed `sync_now` tool using `MAGPIE_URL` and `MAGPIE_MCP_TOKEN` from environment or the worktree-root `.dev.vars`. Require an explicit positive `--limit`; do not default the backfill CLI to 800. Print the accepted run ID and reuse flag; never print credentials. Test against a local HTTP fixture, including non-200 and MCP `isError` responses.
- [ ] Implement `scheduled` in `index.ts` using `ctx.waitUntil(startXSync(env, { maxItems: 20 }))`; it shares the same active-run and cursor logic as MCP. Keep triggers absent until live acceptance is approved.
- [ ] Run `pnpm test`, `pnpm typecheck`, and `pnpm --filter @magpie/worker exec wrangler deploy --dry-run`. Commit as `feat(worker): expose manual X sync and recent saves over MCP`.

## Task 5: Deploy and validate a bounded import

**Files:** update `scripts/backfill/README.md` and `DESIGN.md`; local ignored secret files only for deployment configuration.

**Consumes:** the deployed M2 interfaces and existing M0 credentials. **Produces:** recorded acceptance evidence for 10 posts, then an independently approved backfill and cron rollout.

- [ ] Review current X credit balance, endpoint pricing, and auto-recharge setting before the first live call. M0 already demonstrated auth; do not rerun the original spike as a prerequisite. Confirm approval for **at most 10 returned base posts, one page**, including the expected charge and requested expansions.
- [ ] Add only these four values from the existing local credentials to the ignored production secret file: `X_CONSUMER_KEY`, `X_CONSUMER_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`. Retain `INGEST_TOKEN` and `MCP_TOKEN`. Do not copy `VECTOR_NAMESPACE=dev` or unrelated credentials. Use file mode 0600 and verify Git ignores it.
- [ ] Apply migrations before deployment and keep cron disabled:

  ```sh
  pnpm --filter @magpie/worker exec wrangler d1 migrations apply magpie --remote
  pnpm --filter @magpie/worker exec wrangler deploy --secrets-file .env.production
  ```

- [ ] From the worktree root with `MAGPIE_URL` and `MAGPIE_MCP_TOKEN` configured, start the approved sample:

  ```sh
  node scripts/backfill/x.mjs --limit 10
  ```

  If the live API rejects the verified request's auth or field names, stop and inspect that response against the official reference. Adjust the specific contract and its offline fixture tests before another approved attempt; do not switch auth flows or repeat speculative requests automatically.

- [ ] Inspect the returned X sync Workflow, then the ingestion Workflows it dispatched. Confirm ten or fewer saves, preserved raw R2 pages, no linked-article fetches, valid short-post status, and completed vector/FTS writes. Do not equate a successful sync dispatch response with indexed content.
- [ ] Through MCP, search for a phrase in a sampled post, retrieve its full long text with `get_document`, and inspect `recent_saves(source="x")`. Record expected post URLs before querying. Include one linked-article metadata query and one missing-expansion case if present in the sample. This is a small retrieval acceptance check, not a corpus-wide quality benchmark.
- [ ] Verify idempotency without paying to read the sample again: replay its archived page through the offline integration test and assert unchanged save/document counts and original `saved_at`. A separate live rescan requires its own bounded approval and recorded API usage.
- [ ] Record observed X resource charges, Workers AI neurons, vector count, and final document statuses. State analytics lag and avoid treating the historical 800-post estimate as an endpoint guarantee.
- [ ] After sample acceptance and approval for the maximum additional reads, continue backfill in bounded runs with the persisted cursor. For example, `--limit 200` caps one run; reaching that cap is a pause, not proof the history is exhausted. Only absence of the API's next cursor completes backfill.
- [ ] Enable cron only after explicit approval and successful backfill. The proposed configuration is:

  ```json
  "triggers": { "crons": ["0 1,13 * * *"] }
  ```

  These are 01:00 and 13:00 UTC. Each invocation requests at most 20 posts; backlog continues from the saved cursor on the next run. A user can request a larger bounded `sync_now` run. Validate that the schedule is enabled, the next run is recorded, and a duplicate trigger reuses an active run.

- [ ] Update the M2 status and operational commands in `DESIGN.md`/`scripts/backfill/README.md`; keep secrets and private fixtures untracked. Commit rollout documentation as `docs: record X sync acceptance and operations`.

## Completion criteria

- [ ] X posts and Chrome articles are searchable together with correct source URLs and author/save provenance.
- [ ] Long post text is preserved; ordinary short posts are indexed successfully; no external article body is fetched by the X path.
- [ ] Raw pages can be reprocessed offline without another X read.
- [ ] Repeated runs, interrupted pagination, and lost dispatch responses neither duplicate saves nor skip persisted-but-undispatched posts.
- [ ] Paid page fetches have per-run limits and atomically enforced daily reservations; concurrent triggers share one active sync.
- [ ] Manual sync and recent saves work over authenticated MCP, and auth failure is visible without a retry storm.
- [ ] Bounded live acceptance, full backfill, and scheduled activation are reported as separate milestones. M2 is complete only after its approved production acceptance checks pass.

## Deliberate exclusions

Full linked-article enrichment, thread crawling, media understanding, bookmark removal reconciliation, post-edit refresh, credential rotation automation, fixes for existing Chrome extraction failures, and the M5 retrieval-quality eval harness are separate changes. Preserve the raw X data and links so those additions do not require a new bookmark import.
