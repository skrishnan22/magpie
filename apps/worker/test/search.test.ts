import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ftsSearch, getDocument, hybridSearch } from "../src/search";

afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM saves"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM documents"),
  ]);
  for (const [id, text] of [
    ["rust", "Rust async runtimes schedule futures"],
    ["garden", "Gardening for balconies"],
  ]) {
    await env.DB.prepare(
      "INSERT INTO documents (id, canonical_url, url, title, markdown_key, extract_status) VALUES (?, ?, ?, ?, ?, 'ok')",
    )
      .bind(id, `https://example.com/${id}`, `https://example.com/${id}`, id, `md/${id}.md`)
      .run();
    await env.DB.prepare(
      "INSERT INTO saves (id, source, source_id, document_id, saved_at, folder) VALUES (?, 'chrome', ?, ?, '2026-10-01T00:00:00Z', 'Reading')",
    )
      .bind(id, id, id)
      .run();
    await env.BUCKET.put(`md/${id}.md`, `# ${id}\n\n${text}`);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO chunks (id, document_id, idx, heading, text, embedding_model) VALUES (?, ?, 0, 'Overview', ?, 'test')",
      ).bind(`test:${id}:0`, id, text),
      env.DB.prepare("INSERT INTO chunks_fts (chunk_id, document_id, text, title) VALUES (?, ?, ?, ?)").bind(
        `test:${id}:0`,
        id,
        text,
        id,
      ),
    ]);
  }
});

function mockRetrieval(ids: string[]) {
  vi.spyOn(env.AI, "run").mockResolvedValue({
    data: [Array<number>(1024).fill(0.1)],
  });
  return vi.spyOn(env.VECTORS, "query").mockResolvedValue({
    count: ids.length,
    matches: ids.map((id) => ({ id, score: 0.9 })),
  });
}

describe("search", () => {
  it.each([
    ["scheduling", ["test:rust:0"]],
    ['title:gardening* "', ["test:garden:0"]],
    ["AND OR NOT", []],
    ["!!!", []],
  ])("executes safe stemmed FTS for %j", async (query, expected) => {
    const hits = await ftsSearch(env.DB, query, 10);
    expect(hits).toEqual(expected);
  });

  // Vectorize returns at most topK matches, so the mock must too.
  function mockTopK(ids: string[]) {
    vi.spyOn(env.AI, "run").mockResolvedValue({ data: [Array<number>(1024).fill(0.1)] });
    vi.spyOn(env.VECTORS, "query").mockImplementation(async (_vector, options) => {
      const matches = ids.slice(0, options?.topK).map((id) => ({ id, score: 0.9 }));
      return { count: matches.length, matches };
    });
  }

  async function addLongDocument(chunks: number): Promise<string[]> {
    await env.DB.prepare(
      "INSERT INTO documents (id, canonical_url, url, title, extract_status) VALUES ('long', 'https://example.com/long', 'https://example.com/long', 'long', 'ok')",
    ).run();
    const ids = Array.from({ length: chunks }, (_, i) => `test:long:${String(i).padStart(3, "0")}`);
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO chunks (id, document_id, idx, text, embedding_model) VALUES (?, 'long', ?, 'filler', 'test')",
        ).bind(id, i),
      ),
    );
    return ids;
  }

  it("still returns other documents when one long document matches many chunks", async () => {
    mockTopK([...(await addLongDocument(95)), "test:rust:0"]);
    const hits = await hybridSearch(env, "unfindable", 2);
    expect(hits.map((hit) => hit.document_id)).toEqual(["long", "rust"]);
  });

  it("ranks the same regardless of how many results are asked for", async () => {
    mockTopK(["test:garden:0", ...(await addLongDocument(25)), "test:rust:0"]);
    const [few, many] = [await hybridSearch(env, "async", 1), await hybridSearch(env, "async", 20)];
    expect(few[0]?.document_id).toBe(many[0]?.document_id);
  });

  it.each([
    ["keyword", ["rust"]],
    ["vector", ["garden"]],
  ] as const)("searches only the %s leg when asked", async (mode, expected) => {
    mockTopK(["test:garden:0"]);
    const hits = await hybridSearch(env, "async", 8, mode);
    expect(hits.map((hit) => hit.document_id)).toEqual(expected);
  });

  async function replaceRustPassage(text: string) {
    await env.DB.prepare("UPDATE chunks SET text = ? WHERE id = 'test:rust:0'").bind(text).run();
    mockTopK(["test:rust:0"]);
    return (await hybridSearch(env, "unfindable", 1))[0]!.text;
  }

  it("previews a long passage, cut between words", async () => {
    const text = await replaceRustPassage("futures ".repeat(200));
    expect(text.length).toBeLessThanOrEqual(401);
    expect(text).toMatch(/^(futures )+futures…$/);
  });

  it("drops the header of a stored X post, which repeats other result fields", async () => {
    const text = await replaceRustPassage(
      "@alice: Ship it\n\nAuthor: @alice\nPublished: 2026-10-01T00:00:00.000Z\nURL: https://x.com/i/status/1\n\nShip it today.\n\n## Links\n- [Post](https://example.com/a)",
    );
    expect(text).toBe("Ship it today. ## Links - [Post](https://example.com/a)");
  });

  it("keeps the opening of an article that merely mentions a URL", async () => {
    const text = await replaceRustPassage("Intro.\n\nURL: https://example.com/spec\n\nDetails.");
    expect(text).toBe("Intro. URL: https://example.com/spec Details.");
  });

  it("fuses both rankings, skips orphan vectors, and returns one passage per document with save history", async () => {
    await env.DB.prepare(
      "INSERT INTO chunks (id, document_id, idx, text, embedding_model) VALUES ('test:rust:1', 'rust', 1, 'Another passage', 'test')",
    ).run();
    const vectors = mockRetrieval(["test:missing:0", "test:garden:0", "test:rust:1", "test:rust:0"]);
    const hits = await hybridSearch(env, "async", 2);
    expect(hits.map((hit) => hit.document_id)).toEqual(["rust", "garden"]);
    expect(hits[0]).toMatchObject({
      url: "https://example.com/rust",
      heading: "Overview",
      text: "Rust async runtimes schedule futures",
      saves: [
        {
          source: "chrome",
          source_id: "rust",
          saved_at: "2026-10-01T00:00:00Z",
          folder: "Reading",
          author: null,
        },
      ],
    });
    expect(vectors).toHaveBeenCalledWith(Array(1024).fill(0.1), {
      namespace: "test",
      topK: 100,
    });
    const limited = await hybridSearch(env, "async", 1);
    expect(limited.map((hit) => hit.document_id)).toEqual(["rust"]);
  });

  it("reads a long document in parts that join back exactly, breaking at lines and never inside a character", async () => {
    for (const body of [`${"line of text\n".repeat(8_000)}end`, `x${"\u{1F426}".repeat(45_000)}`]) {
      await env.BUCKET.put("md/rust.md", body);
      const parts: string[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const doc: Awaited<ReturnType<typeof getDocument>> = await getDocument(env, "rust", offset);
        parts.push(doc!.markdown!);
        offset = doc!.next_offset;
      }
      expect(parts.join("")).toBe(body);
      expect(parts.length).toBeGreaterThan(1);
      for (const piece of parts.slice(0, -1)) expect(piece).toMatch(body.includes("\n") ? /\n$/ : /\u{1F426}$/u);
    }
  });

  it("gives copies of one page a single hit that lists the other URLs and all saves", async () => {
    await env.DB.prepare("UPDATE chunks SET text = 'Same handbook'").run();
    mockTopK(["test:rust:0", "test:garden:0"]);
    for (const limit of [1, 8]) {
      const hits = await hybridSearch(env, "unfindable", limit);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ document_id: "rust", also_at: ["https://example.com/garden"] });
      expect(hits[0]!.saves.map((save) => save.source_id)).toEqual(["rust", "garden"]);
    }
  });

  it("calls an X save's date the first sync, and reports when the post was written", async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE saves SET source = 'x' WHERE document_id = 'rust'"),
      env.DB.prepare("UPDATE documents SET published_at = '2026-09-01T00:00:00.000Z' WHERE id = 'rust'"),
    ]);
    mockTopK(["test:rust:0"]);
    const [hit] = await hybridSearch(env, "unfindable", 1);
    expect(hit?.published_at).toBe("2026-09-01T00:00:00.000Z");
    expect(hit?.saves[0]).toMatchObject({ first_synced_at: "2026-10-01T00:00:00Z" });
    expect(hit?.saves[0]).not.toHaveProperty("saved_at");
  });

  it("fills published_at for X posts indexed before the column existed", async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE documents SET content_kind = 'x_post' WHERE id = 'rust'"),
      env.DB.prepare("UPDATE chunks SET text = ? WHERE id = 'test:rust:0'").bind(
        "@a: Hi\n\nAuthor: @a\nPublished: 2026-09-01T00:00:00.000Z\nURL: https://x.com/i/status/1\n\nHi",
      ),
    ]);
    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0005"))!;
    await env.DB.prepare(migration.queries.at(-1)!).run();
    const { results } = await env.DB.prepare("SELECT id, published_at FROM documents ORDER BY id").all();
    expect(results).toEqual([
      { id: "garden", published_at: null },
      { id: "rust", published_at: "2026-09-01T00:00:00.000Z" },
    ]);
  });

  it("drops weak matches unless a passage has every word of the query", async () => {
    mockTopK([]);
    vi.mocked(env.VECTORS.query).mockResolvedValue({
      count: 2,
      matches: [
        { id: "test:rust:0", score: 0.41 },
        { id: "test:garden:0", score: 0.39 },
      ],
    });
    const found = async (query: string, mode?: "vector" | "keyword") =>
      (await hybridSearch(env, query, 8, mode)).map((hit) => hit.document_id).sort();
    expect(await found("unfindable")).toEqual(["rust"]);
    expect(await found("gardening balconies")).toEqual(["garden", "rust"]);
    expect(await found("gardening unfindable")).toEqual(["rust"]);
    expect(await found("gardening balconies", "vector")).toEqual(["rust"]);
    expect(await found("gardening unfindable", "keyword")).toEqual(["garden"]);
  });

  it("returns no documents when neither retriever has a stored match", async () => {
    mockRetrieval(["test:missing:0"]);
    const hits = await hybridSearch(env, "unfindable", 8);
    expect(hits).toEqual([]);
  });

  it("reads markdown and save history, caps long documents, and distinguishes missing content", async () => {
    const doc = await getDocument(env, "rust");
    expect(doc).toMatchObject({
      id: "rust",
      markdown: "# rust\n\nRust async runtimes schedule futures",
      truncated: false,
      saves: [{ folder: "Reading" }],
    });
    await env.BUCKET.put("md/rust.md", "x".repeat(40_001));
    const long = await getDocument(env, "rust");
    expect(long?.markdown).toHaveLength(40_000);
    expect(long).toMatchObject({ truncated: true, total_chars: 40_001, next_offset: 40_000 });
    const rest = await getDocument(env, "rust", 40_000);
    expect(rest).toMatchObject({ markdown: "x", truncated: false, next_offset: null });
    await env.BUCKET.delete("md/rust.md");
    const missingBody = await getDocument(env, "rust");
    expect(missingBody).toMatchObject({ markdown: null, truncated: false });
    const missing = await getDocument(env, "unknown");
    expect(missing).toBeNull();
  });
});

async function rpc(method: string, params?: unknown) {
  const response = await exports.default.fetch(
    new Request("https://magpie.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer test-mcp-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  const data = body.startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
  return JSON.parse(data ?? "null");
}

describe("MCP transport", () => {
  it("initializes, lists tools, searches, and reads a document through authenticated HTTP", async () => {
    const initialized = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(initialized.result.serverInfo.name).toBe("magpie");
    const listed = await rpc("tools/list");
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "get_document",
      "recent_saves",
      "search",
      "sync_now",
    ]);
    mockRetrieval(["test:rust:0"]);
    const searched = await rpc("tools/call", {
      name: "search",
      arguments: { query: "async" },
    });
    expect(JSON.parse(searched.result.content[0].text)[0].document_id).toBe("rust");
    const document = await rpc("tools/call", {
      name: "get_document",
      arguments: { id: "rust" },
    });
    expect(JSON.parse(document.result.content[0].text).markdown).toContain("Rust async");
  });

  it("reports missing documents and rejects invalid search limits and blank queries", async () => {
    const missing = await rpc("tools/call", {
      name: "get_document",
      arguments: { id: "unknown" },
    });
    expect(missing.result.isError).toBe(true);
    mockRetrieval(["test:rust:0"]);
    const widest = await rpc("tools/call", { name: "search", arguments: { query: "async", limit: 40 } });
    expect(widest.result.isError).toBeFalsy();
    for (const args of [{ query: "async", limit: 0 }, { query: "async", limit: 41 }, { query: "  " }]) {
      const invalid = await rpc("tools/call", {
        name: "search",
        arguments: args,
      });
      expect(invalid.error ?? invalid.result?.isError).toBeTruthy();
    }
  });

  it("lists recent saves filtered by source in saved_at DESC order and validates limits", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO documents (id, canonical_url, url, title, content_kind, extract_status) VALUES ('xdoc1', 'https://x.com/i/status/1', 'https://x.com/i/status/1', '@alice: First post', 'x_post', 'ok')",
      ),
      env.DB.prepare(
        "INSERT INTO saves (id, source, source_id, document_id, saved_at, author) VALUES ('x:1', 'x', '1', 'xdoc1', '2026-10-15T12:00:00Z', '@alice')",
      ),
      env.DB.prepare(
        "INSERT INTO documents (id, canonical_url, url, title, content_kind, extract_status) VALUES ('xdoc2', 'https://x.com/i/status/2', 'https://x.com/i/status/2', '@bob: Second post', 'x_post', 'pending')",
      ),
      env.DB.prepare(
        "INSERT INTO saves (id, source, source_id, document_id, saved_at, author) VALUES ('x:2', 'x', '2', 'xdoc2', '2026-10-15T12:00:00Z', '@bob')",
      ),
    ]);

    const xOnly = await rpc("tools/call", {
      name: "recent_saves",
      arguments: { source: "x", limit: 10 },
    });
    const xSaves = JSON.parse(xOnly.result.content[0].text);
    expect(xSaves).toEqual([
      {
        document_id: "xdoc2",
        source: "x",
        source_id: "2",
        first_synced_at: "2026-10-15T12:00:00Z",
        title: "@bob: Second post",
        url: "https://x.com/i/status/2",
        author: "@bob",
        extract_status: "pending",
      },
      {
        document_id: "xdoc1",
        source: "x",
        source_id: "1",
        first_synced_at: "2026-10-15T12:00:00Z",
        title: "@alice: First post",
        url: "https://x.com/i/status/1",
        author: "@alice",
        extract_status: "ok",
      },
    ]);

    for (const args of [{ limit: 0 }, { limit: 51 }, { source: "invalid" }]) {
      const invalid = await rpc("tools/call", { name: "recent_saves", arguments: args });
      expect(invalid.error ?? invalid.result?.isError).toBeTruthy();
    }
  });

  it("invokes sync_now, validates max_items, and reuses one active run across concurrent requests", async () => {
    await env.DB.prepare("UPDATE x_sync_state SET active_run_id = NULL WHERE id = 1").run();
    const createSpy = vi.spyOn(env.X_SYNC, "create").mockResolvedValue({
      id: "mock-run",
      status: async () => ({ status: "running" }),
    } as never);
    vi.spyOn(env.X_SYNC, "get").mockResolvedValue({
      id: "mock-run",
      status: async () => ({ status: "running" }),
    } as never);

    const [r1, r2] = await Promise.all([
      rpc("tools/call", { name: "sync_now", arguments: { max_items: 10 } }),
      rpc("tools/call", { name: "sync_now", arguments: { max_items: 10 } }),
    ]);
    const p1 = JSON.parse(r1.result.content[0].text);
    const p2 = JSON.parse(r2.result.content[0].text);
    expect(p1.run_id).toBe(p2.run_id);
    expect([p1.reused, p2.reused].sort()).toEqual([false, true]);
    expect(p1.note).toMatch(/asynchronously/i);
    expect(createSpy).toHaveBeenCalledTimes(1);

    for (const args of [{ max_items: 0 }, { max_items: 801 }]) {
      const invalid = await rpc("tools/call", { name: "sync_now", arguments: args });
      expect(invalid.error ?? invalid.result?.isError).toBeTruthy();
    }
  });
});
