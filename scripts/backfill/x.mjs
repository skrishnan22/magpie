// Usage: node scripts/backfill/x.mjs --limit N
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

function parseMcpPayload(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error("empty MCP response");
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (!dataLines.length) throw new Error("invalid MCP SSE response");
  return JSON.parse(dataLines.at(-1));
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log("Usage: node scripts/backfill/x.mjs --limit N");
    console.log("Triggers Magpie's MCP sync_now tool with an explicit max_items limit (1-800).");
    console.log("Reads MAGPIE_URL and MAGPIE_MCP_TOKEN from the environment or worktree-root .dev.vars.");
    return;
  }

  if (positionals.length > 0) {
    throw new Error("unexpected positional arguments; pass --limit N");
  }
  if (values.limit === undefined || !/^\d+$/.test(values.limit)) {
    throw new Error("--limit is required and must be a positive integer between 1 and 800");
  }
  const limit = Number(values.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 800) {
    throw new Error("--limit must be an integer between 1 and 800");
  }

  const devVars = new URL("../../.dev.vars", import.meta.url);
  if (existsSync(devVars)) process.loadEnvFile(devVars);

  const { MAGPIE_URL, MAGPIE_MCP_TOKEN } = process.env;
  if (!MAGPIE_URL || !MAGPIE_MCP_TOKEN) {
    throw new Error("set MAGPIE_URL and MAGPIE_MCP_TOKEN in the environment or worktree-root .dev.vars");
  }

  const endpoint = new URL("/mcp", MAGPIE_URL);
  if (!["http:", "https:"].includes(endpoint.protocol)) {
    throw new Error("MAGPIE_URL must use HTTP or HTTPS");
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${MAGPIE_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "sync_now",
        arguments: { max_items: limit },
      },
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from /mcp`);
  }

  const rpc = parseMcpPayload(await response.text());
  if (rpc?.error) {
    throw new Error(`MCP error ${rpc.error.code ?? ""}: ${rpc.error.message ?? "unknown error"}`.trim());
  }

  const result = rpc?.result;
  if (!result || !Array.isArray(result.content)) {
    throw new Error("invalid MCP tools/call response");
  }
  const textBlock = result.content.find((entry) => entry?.type === "text" && typeof entry.text === "string");
  if (result.isError) {
    throw new Error(`sync_now failed: ${textBlock?.text ?? "tool returned isError"}`);
  }
  if (!textBlock) {
    throw new Error("sync_now response missing text payload");
  }

  const payload = JSON.parse(textBlock.text);
  if (typeof payload?.run_id !== "string" || typeof payload?.reused !== "boolean") {
    throw new Error("sync_now response missing run_id or reused flag");
  }

  console.log(`run_id: ${payload.run_id}`);
  console.log(`reused: ${payload.reused}`);
  if (typeof payload.note === "string") {
    console.log(payload.note);
  }
}

main().catch((error) => {
  console.error(`X sync failed: ${error.message}`);
  process.exitCode = 1;
});
