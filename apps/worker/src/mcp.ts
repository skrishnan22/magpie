import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getDocument, hybridSearch, recentSaves } from "./search";
import { startXSync } from "./x-sync";

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

export function createServer(env: Env): McpServer {
  const server = new McpServer({ name: "magpie", version: "0.1.0" });

  server.registerTool(
    "search",
    {
      description:
        "Search the user's personal knowledge base (saved Chrome and X bookmarks). " +
        "Hybrid keyword + semantic search; returns one result per document with its URL, when/where it was saved, " +
        "and a short preview of the best-matching passage. Use get_document for the full text. " +
        "published_at is when an X post was written. X saves have first_synced_at, which is not when it was bookmarked. " +
        "Weak matches are dropped, so you may get fewer results than the limit, or none. " +
        "Ordering is rough, so judge relevance yourself; some results may still be unrelated. " +
        "For everything on a topic, use limit 40 and search again with different wording.",
      inputSchema: {
        query: z.string().trim().min(1).describe("What to look for, in natural language or keywords"),
        limit: z.number().int().min(1).max(40).optional().describe("Max documents to return (default 8, max 40)"),
        mode: z
          .enum(["hybrid", "keyword", "vector"])
          .optional()
          .describe("Search quality evaluation only; leave unset"),
      },
    },
    async ({ query, limit, mode }) => {
      const hits = await hybridSearch(env, query, limit ?? 8, mode);
      return json(hits);
    },
  );

  server.registerTool(
    "get_document",
    {
      description:
        "Fetch a saved document's extracted markdown and its save history, up to 40k chars at a time. " +
        "If next_offset is not null, call again with it as offset to read on.",
      inputSchema: {
        id: z.string().describe("document_id from a search result"),
        offset: z.number().int().min(0).optional().describe("next_offset from the previous call (default 0)"),
      },
    },
    async ({ id, offset }) => {
      const doc = await getDocument(env, id, offset);
      return doc ? json(doc) : { ...json({ error: `no document ${id}` }), isError: true };
    },
  );

  server.registerTool(
    "sync_now",
    {
      description:
        "Trigger a bounded X bookmark sync run. Reuses an already-active sync run if one is in progress. " +
        "Sync and downstream document ingestion run asynchronously.",
      inputSchema: {
        max_items: z
          .number()
          .int()
          .min(1)
          .max(800)
          .optional()
          .describe("Maximum new X bookmarks to request in this run (1-800, default 20)"),
      },
    },
    async ({ max_items }) => {
      const started = await startXSync(env, { maxItems: max_items ?? 20 });
      return json({
        ...started,
        note: "X sync and downstream document ingestion run asynchronously; check workflow status or query recent_saves/search after completion.",
      });
    },
  );

  server.registerTool(
    "recent_saves",
    {
      description:
        "List recently saved bookmarks, newest first, optionally filtered by source. " +
        "Chrome saves are ordered by saved_at, when they were bookmarked. X saves are ordered by first_synced_at, " +
        "when the sync first saw them: X does not say when a post was bookmarked.",
      inputSchema: {
        source: z.enum(["chrome", "x"]).optional().describe("Optional source filter ('chrome' or 'x')"),
        limit: z.number().int().min(1).max(50).optional().describe("Max saves to return (1-50, default 20)"),
      },
    },
    async ({ source, limit }) => {
      const saves = await recentSaves(env, { source, limit: limit ?? 20 });
      return json(saves);
    },
  );

  return server;
}
