import { canonicalizeUrl, documentId } from "@magpie/core";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  XApiError,
  XAuthError,
  XPageSchema,
  XRateLimitError,
  fetchXPage,
  normalizeXPage,
  xUserIdFromAccessToken,
  type XCredentials,
} from "./x";

export interface XSyncParams {
  maxItems: number;
}

export interface XSyncResult {
  observed: number;
  replayed: number;
  new_saves: number;
  dispatched: number;
  reason: "caught_up" | "item_limit" | "daily_budget";
}

interface SyncStateRow {
  phase: "backfill" | "incremental";
  next_cursor: string | null;
  pending_page_key: string | null;
  scan_started_at: string | null;
  active_run_id: string | null;
  last_success_at: string | null;
  auth_status: "ready" | "needs_login";
  last_error: string | null;
}

const MAX_PAGE_SIZE = 20;
const MAX_RATE_LIMIT_RETRIES = 2;
const TERMINAL_STATUSES = new Set(["complete", "errored", "terminated"]);
const DB_STEP_OPTIONS = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
} satisfies WorkflowStepConfig;
const FETCH_STEP_OPTIONS = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
} satisfies WorkflowStepConfig;

export function parseDailyReadLimit(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`X_READS_PER_DAY must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`X_READS_PER_DAY must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export async function reserveDailyReads(
  db: D1Database,
  day: string,
  amount: number,
  dailyLimit: number,
): Promise<number | null> {
  const [, updated] = await db.batch<{ reserved: number }>([
    db.prepare("INSERT INTO x_read_budget (day, reserved) VALUES (?, 0) ON CONFLICT(day) DO NOTHING").bind(day),
    db
      .prepare(
        "UPDATE x_read_budget SET reserved = reserved + ? WHERE day = ? AND reserved + ? <= ? RETURNING reserved",
      )
      .bind(amount, day, amount, dailyLimit),
  ]);
  return updated?.results[0]?.reserved ?? null;
}

function getXCredentials(env: Env): { credentials: XCredentials; userId: string } {
  const credentials: XCredentials = {
    consumerKey: env.X_CONSUMER_KEY,
    consumerSecret: env.X_CONSUMER_SECRET,
    accessToken: env.X_ACCESS_TOKEN,
    accessTokenSecret: env.X_ACCESS_TOKEN_SECRET,
  };
  if (
    !credentials.consumerKey ||
    !credentials.consumerSecret ||
    !credentials.accessToken ||
    !credentials.accessTokenSecret
  ) {
    throw new NonRetryableError("Missing X OAuth 1.0a credentials");
  }
  return { credentials, userId: xUserIdFromAccessToken(credentials.accessToken) };
}

function isNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("not found") || message.includes("10200");
}

function isAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("already exists") || message.includes("10405");
}

export async function startXSync(
  env: Env,
  params: XSyncParams,
): Promise<{ run_id: string; reused: boolean }> {
  if (!Number.isInteger(params.maxItems) || params.maxItems < 1 || params.maxItems > 800) {
    throw new Error("maxItems must be an integer between 1 and 800");
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await env.DB.prepare("SELECT active_run_id FROM x_sync_state WHERE id = 1").first<{
      active_run_id: string | null;
    }>();
    const existingId = state?.active_run_id ?? null;

    if (existingId) {
      let existingStatus: string | null = null;
      try {
        const instance = await env.X_SYNC.get(existingId);
        const info = await instance.status();
        existingStatus = info.status;
      } catch (error) {
        if (!isNotFoundError(error)) {
          // Transient status lookup failure must not launch a replacement.
          throw error;
        }
        // Prior start response was lost before Workflow creation completed: retry same stored ID.
        try {
          await env.X_SYNC.create({ id: existingId, params });
        } catch (createError) {
          if (!isAlreadyExistsError(createError)) throw createError;
        }
        return { run_id: existingId, reused: true };
      }

      if (!TERMINAL_STATUSES.has(existingStatus)) {
        return { run_id: existingId, reused: true };
      }

      // Terminal run: clear pointer only if it still matches that exact ID.
      await env.DB.prepare("UPDATE x_sync_state SET active_run_id = NULL WHERE id = 1 AND active_run_id = ?")
        .bind(existingId)
        .run();
    }

    const candidateId = `x-sync-${crypto.randomUUID()}`;
    const claimed = await env.DB.prepare(
      "UPDATE x_sync_state SET active_run_id = ? WHERE id = 1 AND active_run_id IS NULL RETURNING active_run_id",
    )
      .bind(candidateId)
      .first<{ active_run_id: string }>();

    if (!claimed) {
      // Another caller won the claim; loop to inspect and reuse the active run.
      continue;
    }

    try {
      await env.X_SYNC.create({ id: candidateId, params });
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
    }
    return { run_id: candidateId, reused: false };
  }

  throw new Error("Unable to coordinate active X sync run");
}

export class XSyncWorkflow extends WorkflowEntrypoint<Env, XSyncParams> {
  async run(event: WorkflowEvent<XSyncParams>, step: WorkflowStep): Promise<XSyncResult> {
    const { env } = this;
    const runId = event.instanceId;
    const dailyLimit = parseDailyReadLimit(env.X_READS_PER_DAY);
    let remainingNew = event.payload.maxItems;
    let observed = 0;
    let replayed = 0;
    let newSaves = 0;
    let dispatched = 0;

    try {
      for (let pageIndex = 0; ; pageIndex++) {
        const plan = await step.do(`plan-page-${pageIndex}`, DB_STEP_OPTIONS, async () => {
          const state = await env.DB.prepare(
            `SELECT phase, next_cursor, pending_page_key, scan_started_at, active_run_id,
                    last_success_at, auth_status, last_error
               FROM x_sync_state WHERE id = 1`,
          ).first<SyncStateRow>();
          if (!state || state.active_run_id !== runId) {
            throw new NonRetryableError(`sync run ${runId} no longer owns x_sync_state`);
          }

          let scanStartedAt = state.scan_started_at;
          if (state.phase === "incremental" && !scanStartedAt) {
            scanStartedAt = new Date().toISOString();
            await env.DB.prepare(
              "UPDATE x_sync_state SET scan_started_at = ? WHERE id = 1 AND active_run_id = ? AND scan_started_at IS NULL",
            )
              .bind(scanStartedAt, runId)
              .run();
          }

          if (state.pending_page_key) {
            const archived = await env.BUCKET.head(state.pending_page_key);
            if (archived) {
              return {
                mode: "replay" as const,
                pageKey: state.pending_page_key,
                phase: state.phase,
                cursor: state.next_cursor,
                scanStartedAt,
                maxResults: 0,
              };
            }
            if (remainingNew <= 0) {
              return { mode: "stop" as const, reason: "item_limit" as const };
            }
            return {
              mode: "fetch" as const,
              pageKey: state.pending_page_key,
              phase: state.phase,
              cursor: state.next_cursor,
              scanStartedAt,
              maxResults: Math.min(MAX_PAGE_SIZE, remainingNew),
            };
          }

          if (remainingNew <= 0) {
            return { mode: "stop" as const, reason: "item_limit" as const };
          }

          const pageKey = `raw/x/pages/${crypto.randomUUID()}.json`;
          await env.DB.prepare(
            "UPDATE x_sync_state SET pending_page_key = ? WHERE id = 1 AND active_run_id = ? AND pending_page_key IS NULL",
          )
            .bind(pageKey, runId)
            .run();

          return {
            mode: "fetch" as const,
            pageKey,
            phase: state.phase,
            cursor: state.next_cursor,
            scanStartedAt,
            maxResults: Math.min(MAX_PAGE_SIZE, remainingNew),
          };
        });

        if (plan.mode === "stop") {
          return {
            observed,
            replayed,
            new_saves: newSaves,
            dispatched,
            reason: plan.reason,
          };
        }

        let wasReplay = plan.mode === "replay";

        if (plan.mode === "fetch") {
          let fetchedOk = false;
          for (let rlAttempt = 0; rlAttempt <= MAX_RATE_LIMIT_RETRIES; rlAttempt++) {
            const fetchResult = await step.do(
              `fetch-page-${pageIndex}-${rlAttempt}`,
              FETCH_STEP_OPTIONS,
              async () => {
                // If an earlier attempt already archived this page in R2, do not reserve or call X again.
                const existing = await env.BUCKET.head(plan.pageKey);
                if (existing) {
                  return {
                    status: "ok" as const,
                    replayed: true,
                    pageKey: plan.pageKey,
                    nextCursor: null as string | null,
                    postIds: [] as string[],
                  };
                }

                const utcDay = new Date().toISOString().slice(0, 10);
                const reserved = await reserveDailyReads(env.DB, utcDay, plan.maxResults, dailyLimit);
                if (reserved === null) {
                  await env.DB.prepare(
                    "UPDATE x_sync_state SET pending_page_key = NULL WHERE id = 1 AND active_run_id = ? AND pending_page_key = ?",
                  )
                    .bind(runId, plan.pageKey)
                    .run();
                  return { status: "daily_budget" as const };
                }

                const { credentials, userId } = getXCredentials(env);
                try {
                  const page = await fetchXPage({
                    credentials,
                    userId,
                    cursor: plan.cursor,
                    maxResults: plan.maxResults,
                  });
                  await env.BUCKET.put(plan.pageKey, JSON.stringify(page), {
                    httpMetadata: { contentType: "application/json; charset=utf-8" },
                  });
                  return {
                    status: "ok" as const,
                    replayed: false,
                    pageKey: plan.pageKey,
                    nextCursor: page.meta?.next_token ?? null,
                    postIds: page.data.map((post) => post.id),
                  };
                } catch (error) {
                  if (error instanceof XAuthError) {
                    await env.DB.prepare(
                      "UPDATE x_sync_state SET auth_status = 'needs_login', last_error = ? WHERE id = 1 AND active_run_id = ?",
                    )
                      .bind(error.message.slice(0, 500), runId)
                      .run();
                    throw new NonRetryableError(error.message);
                  }
                  if (error instanceof XRateLimitError) {
                    return {
                      status: "rate_limited" as const,
                      resetAtMs: error.resetAtMs,
                      message: error.message,
                    };
                  }
                  if (error instanceof XApiError && !error.retryable) {
                    throw new NonRetryableError(error.message);
                  }
                  throw error;
                }
              },
            );

            if (fetchResult.status === "daily_budget") {
              return {
                observed,
                replayed,
                new_saves: newSaves,
                dispatched,
                reason: "daily_budget",
              };
            }

            if (fetchResult.status === "rate_limited") {
              if (rlAttempt >= MAX_RATE_LIMIT_RETRIES) {
                throw new NonRetryableError(fetchResult.message);
              }
              const waitMs = fetchResult.resetAtMs
                ? Math.max(1_000, Math.min(fetchResult.resetAtMs - Date.now(), 15 * 60 * 1000))
                : 60_000;
              await step.sleep(`rate-limit-${pageIndex}-${rlAttempt}`, `${Math.ceil(waitMs / 1000)} seconds`);
              continue;
            }

            if (fetchResult.replayed) {
              wasReplay = true;
            } else {
              remainingNew -= plan.maxResults;
            }
            fetchedOk = true;
            break;
          }

          if (!fetchedOk) {
            throw new NonRetryableError("X rate limit retries exhausted");
          }
        }

        const recorded = await step.do(`record-page-${pageIndex}`, DB_STEP_OPTIONS, async () => {
          const raw = await env.BUCKET.get(plan.pageKey);
          if (!raw) {
            throw new NonRetryableError(`archived X page ${plan.pageKey} missing from R2`);
          }
          let page: ReturnType<typeof XPageSchema.parse>;
          try {
            page = XPageSchema.parse(await raw.json());
          } catch (error) {
            throw new NonRetryableError(
              `malformed archived X page ${plan.pageKey}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }

          const posts = normalizeXPage(page);
          const nextCursor = page.meta?.next_token ?? null;
          if (!posts.length) {
            return {
              nextCursor,
              observedCount: 0,
              newSavesCount: 0,
              pendingDocIds: [] as string[],
              allPreexistingBeforeScan: false,
            };
          }

          const observedAt = new Date().toISOString();
          const statements: D1PreparedStatement[] = [];
          const saveIds: string[] = [];

          for (const post of posts) {
            const canonical = canonicalizeUrl(post.url);
            const docId = await documentId(canonical);
            const saveId = `x:${post.id}`;
            saveIds.push(saveId);
            statements.push(
              env.DB.prepare(
                `INSERT INTO documents (id, canonical_url, url, title, content_kind, raw_key)
                 VALUES (?, ?, ?, ?, 'x_post', ?)
                 ON CONFLICT DO NOTHING RETURNING id`,
              ).bind(docId, canonical, post.url, post.title, plan.pageKey),
              env.DB.prepare(
                `INSERT INTO saves (id, source, source_id, document_id, saved_at, title, note, author)
                 VALUES (?, 'x', ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(source, source_id) DO NOTHING RETURNING id`,
              ).bind(saveId, post.id, docId, observedAt, post.title, post.text, post.author),
            );
          }

          const batchResults = await env.DB.batch([
            ...statements,
            env.DB.prepare(
              `SELECT s.id AS save_id, s.saved_at, d.id AS document_id, d.workflow_started
                 FROM saves s JOIN documents d ON d.id = s.document_id
                WHERE s.id IN (${saveIds.map(() => "?").join(",")})`,
            ).bind(...saveIds),
          ]);

          const insertResults = batchResults.slice(0, -1);
          const newSavesCount = insertResults
            .filter((_, i) => i % 2 === 1)
            .reduce((count, result) => count + result.results.length, 0);

          const rows = (batchResults.at(-1)?.results ?? []) as {
            save_id: string;
            saved_at: string;
            document_id: string;
            workflow_started: number;
          }[];

          const pendingDocIds = [
            ...new Set(rows.filter((row) => row.workflow_started === 0).map((row) => row.document_id)),
          ];
          const allPreexistingBeforeScan =
            Boolean(plan.scanStartedAt) &&
            rows.length === saveIds.length &&
            rows.every((row) => row.saved_at < plan.scanStartedAt!);

          return {
            nextCursor,
            observedCount: posts.length,
            newSavesCount,
            pendingDocIds,
            allPreexistingBeforeScan,
          };
        });

        let dispatchedThisPage = 0;
        if (recorded.pendingDocIds.length) {
          dispatchedThisPage = await step.do(`dispatch-page-${pageIndex}`, DB_STEP_OPTIONS, async () => {
            const pending = recorded.pendingDocIds;
            const batch = await env.INGEST.createBatch({
              instances: pending.map((id) => ({ id: `ingest-${id}`, params: { documentId: id } })),
            });
            const failedIndices = new Set(
              batch.errors.filter((error) => error.code !== 10405).map((error) => error.index),
            );
            const started = pending.filter((_, i) => !failedIndices.has(i));
            const failed = pending.filter((_, i) => failedIndices.has(i));

            if (started.length) {
              await env.DB.prepare(
                `UPDATE documents SET workflow_started = 1 WHERE id IN (${started.map(() => "?").join(",")})`,
              )
                .bind(...started)
                .run();
            }

            if (failed.length) {
              throw new Error(`failed to dispatch ${failed.length} ingestion workflow(s)`);
            }
            return started.length;
          });
        }

        const caughtUp =
          plan.phase === "backfill"
            ? !recorded.nextCursor
            : !recorded.nextCursor || (recorded.observedCount > 0 && recorded.allPreexistingBeforeScan);

        await step.do(`advance-page-${pageIndex}`, DB_STEP_OPTIONS, async () => {
          const result = caughtUp
            ? await env.DB.prepare(
                `UPDATE x_sync_state
                    SET phase = 'incremental',
                        next_cursor = NULL,
                        pending_page_key = NULL,
                        scan_started_at = NULL,
                        last_success_at = ?,
                        auth_status = 'ready',
                        last_error = NULL
                  WHERE id = 1 AND active_run_id = ? AND pending_page_key = ?`,
              )
                .bind(new Date().toISOString(), runId, plan.pageKey)
                .run()
            : await env.DB.prepare(
                `UPDATE x_sync_state
                    SET next_cursor = ?,
                        pending_page_key = NULL,
                        auth_status = 'ready',
                        last_error = NULL
                  WHERE id = 1 AND active_run_id = ? AND pending_page_key = ?`,
              )
                .bind(recorded.nextCursor, runId, plan.pageKey)
                .run();

          if ((result.meta.changes ?? 0) === 0) {
            const current = await env.DB.prepare(
              "SELECT active_run_id, pending_page_key FROM x_sync_state WHERE id = 1",
            ).first<{ active_run_id: string | null; pending_page_key: string | null }>();
            if (current?.active_run_id !== runId || current.pending_page_key !== null) {
              throw new NonRetryableError(`sync run ${runId} lost ownership before advancing cursor`);
            }
          }
        });

        if (wasReplay) {
          replayed += recorded.observedCount;
        } else {
          observed += recorded.observedCount;
        }
        newSaves += recorded.newSavesCount;
        dispatched += dispatchedThisPage;

        if (caughtUp) {
          return {
            observed,
            replayed,
            new_saves: newSaves,
            dispatched,
            reason: "caught_up",
          };
        }
      }
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await step.do("record-error", DB_STEP_OPTIONS, async () => {
        await env.DB.prepare("UPDATE x_sync_state SET last_error = ? WHERE id = 1 AND active_run_id = ?")
          .bind(message, runId)
          .run();
      });
      throw error;
    } finally {
      await step.do("release-active-run", DB_STEP_OPTIONS, async () => {
        await env.DB.prepare("UPDATE x_sync_state SET active_run_id = NULL WHERE id = 1 AND active_run_id = ?")
          .bind(runId)
          .run();
      });
    }
  }
}
