import { canonicalizeUrl, documentId } from "@magpie/core";
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import xLastPageFixture from "./fixtures/x-last-page.json";
import xPageFixture from "./fixtures/x-page.json";
import { reserveDailyReads, startXSync, type XSyncResult } from "../src/x-sync";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM saves"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM documents"),
    env.DB.prepare("DELETE FROM x_read_budget"),
    env.DB.prepare(
      `UPDATE x_sync_state SET phase = 'backfill', next_cursor = NULL, pending_page_key = NULL,
         scan_started_at = NULL, active_run_id = NULL, last_success_at = NULL,
         auth_status = 'ready', last_error = NULL WHERE id = 1`,
    ),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function runSyncToTerminal(
  maxItems: number,
  expectedStatus: "complete" | "errored" = "complete",
  envOverride: Env = env,
) {
  const started = await startXSync(envOverride, { maxItems });
  await using instance = await introspectWorkflowInstance(env.X_SYNC, started.run_id);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.disableSleeps();
  });
  await instance.waitForStatus(expectedStatus);
  const output = expectedStatus === "complete" ? ((await instance.getOutput()) as XSyncResult) : null;
  return { started, output };
}

describe("XSyncWorkflow", () => {
  it("completes multi-page backfill, recovers from page-two failure, and switches to incremental", async () => {
    const createBatch = vi.spyOn(env.INGEST, "createBatch").mockResolvedValue({
      instances: [],
      errors: [],
    } as never);

    // Page 1 succeeds, page 2 fails with 503 on all retries (4 attempts total).
    let page2Calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      const token = url.searchParams.get("pagination_token");
      if (!token) return jsonResponse(xPageFixture);
      if (token === "cursor_page_2") {
        page2Calls++;
        return new Response("upstream unavailable", { status: 503 });
      }
      throw new Error(`unexpected token ${token}`);
    });

    const firstRun = await runSyncToTerminal(40, "errored");
    expect(firstRun.started.reused).toBe(false);
    expect(page2Calls).toBe(4);
    expect(createBatch).toHaveBeenCalledTimes(1);

    const stateAfterFail = await env.DB.prepare(
      "SELECT phase, next_cursor, pending_page_key, active_run_id, last_success_at, last_error FROM x_sync_state WHERE id = 1",
    ).first<{
      phase: string;
      next_cursor: string | null;
      pending_page_key: string | null;
      active_run_id: string | null;
      last_success_at: string | null;
      last_error: string | null;
    }>();
    expect(stateAfterFail?.phase).toBe("backfill");
    expect(stateAfterFail?.next_cursor).toBe("cursor_page_2");
    expect(stateAfterFail?.active_run_id).toBeNull();
    expect(stateAfterFail?.last_success_at).toBeNull();
    expect(stateAfterFail?.last_error).toContain("503");

    // Page 1 saves are persisted and its raw R2 page remains archived.
    const docsAfterPage1 = await env.DB.prepare("SELECT id, raw_key, workflow_started FROM documents").all<{
      id: string;
      raw_key: string;
      workflow_started: number;
    }>();
    expect(docsAfterPage1.results).toHaveLength(3);
    expect(docsAfterPage1.results.every((d) => d.workflow_started === 1)).toBe(true);
    const archivedPage1 = await env.BUCKET.get(docsAfterPage1.results[0]!.raw_key);
    expect(archivedPage1).not.toBeNull();

    // Now page 2 succeeds -> backfill completes and transitions to incremental.
    fetchSpy.mockImplementation(async (input) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("pagination_token")).toBe("cursor_page_2");
      return jsonResponse(xLastPageFixture);
    });

    const secondRun = await runSyncToTerminal(20, "complete");
    expect(secondRun.output).toEqual({
      observed: 1,
      replayed: 0,
      new_saves: 1,
      dispatched: 1,
      reason: "caught_up",
    });

    const stateAfterComplete = await env.DB.prepare(
      "SELECT phase, next_cursor, pending_page_key, active_run_id, last_success_at, last_error FROM x_sync_state WHERE id = 1",
    ).first<{
      phase: string;
      next_cursor: string | null;
      pending_page_key: string | null;
      active_run_id: string | null;
      last_success_at: string | null;
      last_error: string | null;
    }>();
    expect(stateAfterComplete?.phase).toBe("incremental");
    expect(stateAfterComplete?.next_cursor).toBeNull();
    expect(stateAfterComplete?.pending_page_key).toBeNull();
    expect(stateAfterComplete?.active_run_id).toBeNull();
    expect(stateAfterComplete?.last_success_at).toBeTruthy();
    expect(stateAfterComplete?.last_error).toBeNull();

    const totalSaves = await env.DB.prepare("SELECT count(*) AS n FROM saves WHERE source = 'x'").first("n");
    expect(totalSaves).toBe(4);
  });

  it("replays an archived pending page to recover undispatched posts with zero additional X calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse(xPageFixture));

    // Simulate dispatch failing on every retry in run 1.
    const createBatch = vi
      .spyOn(env.INGEST, "createBatch")
      .mockRejectedValue(new Error("workflow service temporarily unavailable"));

    await runSyncToTerminal(20, "errored");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Saves were written, workflow_started is still 0, and pending_page_key points to the archived page.
    const pendingState = await env.DB.prepare("SELECT pending_page_key, next_cursor FROM x_sync_state WHERE id = 1")
      .first<{ pending_page_key: string | null; next_cursor: string | null }>();
    expect(pendingState?.pending_page_key).toMatch(/^raw\/x\/pages\/.+\.json$/);
    expect(pendingState?.next_cursor).toBeNull();
    expect(await env.BUCKET.head(pendingState!.pending_page_key!)).not.toBeNull();

    const originalSavedAt = await env.DB.prepare("SELECT saved_at FROM saves WHERE id = 'x:1001'").first("saved_at");
    const undispatchedBefore = await env.DB.prepare(
      "SELECT count(*) AS n FROM documents WHERE workflow_started = 0",
    ).first("n");
    expect(undispatchedBefore).toBe(3);

    // Run 2: dispatch now succeeds (including a 10405 already-exists error treated as dispatched).
    // Give maxItems = 1 and fail fetch if called on replay; then return last page on page 2.
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(async (input) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("pagination_token")).toBe("cursor_page_2");
      return jsonResponse(xLastPageFixture);
    });
    createBatch.mockReset();
    createBatch.mockResolvedValue({
      instances: [],
      errors: [{ index: 0, code: 10405, message: "already exists" }],
    } as never);

    // First test with maxItems = 20 so replay happens (0 X calls for page 1) then page 2 fetches.
    const recovery = await runSyncToTerminal(20, "complete");
    expect(fetchSpy).toHaveBeenCalledTimes(1); // Only page 2 was fetched; page 1 was replayed!
    expect(recovery.output).toEqual({
      observed: 1,
      replayed: 3,
      new_saves: 1,
      dispatched: 4,
      reason: "caught_up",
    });

    // First-seen timestamp was preserved on replay.
    const savedAtAfter = await env.DB.prepare("SELECT saved_at FROM saves WHERE id = 'x:1001'").first("saved_at");
    expect(savedAtAfter).toBe(originalSavedAt);
    const undispatchedAfter = await env.DB.prepare(
      "SELECT count(*) AS n FROM documents WHERE workflow_started = 0",
    ).first("n");
    expect(undispatchedAfter).toBe(0);
  });

  it("stops incremental scans only on pages whose saves all existed before scan_started_at", async () => {
    vi.spyOn(env.INGEST, "createBatch").mockResolvedValue({ instances: [], errors: [] } as never);

    // Seed an existing older bookmark and switch to incremental phase.
    const oldCanonical = canonicalizeUrl("https://x.com/i/status/1004");
    const oldDocId = await documentId(oldCanonical);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO documents (id, canonical_url, url, content_kind, raw_key, workflow_started) VALUES (?, ?, ?, 'x_post', 'raw/x/pages/old.json', 1)",
      ).bind(oldDocId, oldCanonical, oldCanonical),
      env.DB.prepare(
        "INSERT INTO saves (id, source, source_id, document_id, saved_at) VALUES ('x:1004', 'x', '1004', ?, '2026-01-01T00:00:00.000Z')",
      ).bind(oldDocId),
      env.DB.prepare("UPDATE x_sync_state SET phase = 'incremental' WHERE id = 1"),
    ]);

    // Page 1 has 3 new posts (next_token = cursor_page_2); page 2 has only post 1004 (pre-existing).
    // Even if run 1 stops at item_limit after page 1, run 2 resumes with the same scan_started_at
    // and stops on page 2 without requesting page 3.
    const page2WithMoreCursor = {
      ...xLastPageFixture,
      meta: { result_count: 1, next_token: "cursor_page_3_should_not_be_fetched" },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const token = new URL(String(input)).searchParams.get("pagination_token");
      if (!token) return jsonResponse(xPageFixture);
      if (token === "cursor_page_2") return jsonResponse(page2WithMoreCursor);
      throw new Error(`should not fetch ${token}`);
    });

    // Run 1 capped at 20 items -> fetches page 1 (maxResults=20), hits item_limit before page 2.
    const run1 = await runSyncToTerminal(20, "complete");
    expect(run1.output).toEqual({
      observed: 3,
      replayed: 0,
      new_saves: 3,
      dispatched: 3,
      reason: "item_limit",
    });

    const midState = await env.DB.prepare("SELECT next_cursor, scan_started_at FROM x_sync_state WHERE id = 1")
      .first<{ next_cursor: string | null; scan_started_at: string | null }>();
    expect(midState?.next_cursor).toBe("cursor_page_2");
    expect(midState?.scan_started_at).toBeTruthy();

    // Run 2 resumes from cursor_page_2, sees post 1004 existed before scan_started_at, stops with caught_up.
    const run2 = await runSyncToTerminal(20, "complete");
    expect(run2.output).toEqual({
      observed: 1,
      replayed: 0,
      new_saves: 0,
      dispatched: 0,
      reason: "caught_up",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const endState = await env.DB.prepare("SELECT next_cursor, scan_started_at FROM x_sync_state WHERE id = 1")
      .first<{ next_cursor: string | null; scan_started_at: string | null }>();
    expect(endState).toEqual({ next_cursor: null, scan_started_at: null });
  });

  it("records needs_login on 401 without retries and respects 429 reset retries", async () => {
    vi.spyOn(env.INGEST, "createBatch").mockResolvedValue({ instances: [], errors: [] } as never);

    // 401 -> immediate terminal needs_login.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("unauthorized", { status: 401 }));

    await runSyncToTerminal(10, "errored");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const authState = await env.DB.prepare("SELECT auth_status, last_error FROM x_sync_state WHERE id = 1").first<{
      auth_status: string;
      last_error: string | null;
    }>();
    expect(authState?.auth_status).toBe("needs_login");
    expect(authState?.last_error).toContain("401");

    // 429 followed by 200 -> retries after sleep and clears auth_status/error.
    let rlCalls = 0;
    fetchSpy.mockImplementation(async () => {
      rlCalls++;
      if (rlCalls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "x-rate-limit-reset": String(Math.floor(Date.now() / 1000) + 60) },
        });
      }
      return jsonResponse(xLastPageFixture);
    });

    const res = await runSyncToTerminal(10, "complete");
    expect(rlCalls).toBe(2);
    expect(res.output?.reason).toBe("caught_up");
    const recovered = await env.DB.prepare("SELECT auth_status, last_error FROM x_sync_state WHERE id = 1").first();
    expect(recovered).toEqual({ auth_status: "ready", last_error: null });
  });

  it("enforces daily read budget atomically across concurrent reservations and stops before calling X", async () => {
    const day = "2026-10-18";
    const results = await Promise.all(Array.from({ length: 10 }, () => reserveDailyReads(env.DB, day, 20, 50)));
    const granted = results.filter((r) => r !== null);
    expect(granted).toHaveLength(2); // 2 * 20 = 40 <= 50; third would be 60 > 50.

    const reserved = await env.DB.prepare("SELECT reserved FROM x_read_budget WHERE day = ?")
      .bind(day)
      .first("reserved");
    expect(reserved).toBe(40);

    // Workflow stops with daily_budget and makes zero X calls when today's budget is exhausted.
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO x_read_budget (day, reserved) VALUES (?, 1000)").bind(today).run();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const run = await runSyncToTerminal(20, "complete");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(run.output).toEqual({
      observed: 0,
      replayed: 0,
      new_saves: 0,
      dispatched: 0,
      reason: "daily_budget",
    });
  });

  it("coordinates single active run for overlapping startXSync calls and recovers lost workflow start", async () => {
    // 1. Overlapping startXSync calls return the same run ID and only call create once.
    const createSpy = vi.spyOn(env.X_SYNC, "create").mockResolvedValue({
      id: "mock-id",
      status: async () => ({ status: "running" }),
    } as never);
    const getSpy = vi.spyOn(env.X_SYNC, "get").mockResolvedValue({
      id: "mock-id",
      status: async () => ({ status: "running" }),
    } as never);

    const [a, b] = await Promise.all([startXSync(env, { maxItems: 20 }), startXSync(env, { maxItems: 20 })]);
    expect(a.run_id).toBe(b.run_id);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // 2. Lost workflow-start response: active_run_id exists in D1, get() says not found -> retries same ID.
    createSpy.mockClear();
    getSpy.mockRejectedValueOnce(new Error("Workflow instance not found"));
    const recovered = await startXSync(env, { maxItems: 20 });
    expect(recovered).toEqual({ run_id: a.run_id, reused: true });
    expect(createSpy).toHaveBeenCalledWith({ id: a.run_id, params: { maxItems: 20 } });

    // 3. Transient status lookup error must NOT launch a replacement run.
    createSpy.mockClear();
    getSpy.mockRejectedValueOnce(new Error("D1/Workflow control plane timeout"));
    await expect(startXSync(env, { maxItems: 20 })).rejects.toThrow("control plane timeout");
    expect(createSpy).not.toHaveBeenCalled();
  });
});
