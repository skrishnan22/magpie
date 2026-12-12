// Usage: node scripts/backfill/chrome.mjs [path/to/Bookmarks] [--dry-run] [--limit N]
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const BATCH_SIZE = 50;
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;

function* walk(node, folders) {
  if (node.type === "url") {
    const sourceId = node.guid ?? node.id;
    if (!sourceId || typeof node.url !== "string") throw new Error("bookmark is missing its ID or URL");
    yield {
      source: "chrome",
      source_id: String(sourceId),
      url: node.url,
      ...(node.name && { title: node.name }),
      ...(node.date_added && {
        saved_at: new Date(Number(BigInt(node.date_added) / 1000n) - CHROME_EPOCH_OFFSET_MS).toISOString(),
      }),
      ...(folders.length && { folder: folders.join(" / ") }),
    };
    return;
  }
  for (const child of node.children ?? []) {
    yield* walk(child, node.name ? [...folders, node.name] : folders);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "dry-run": { type: "boolean" }, limit: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log("Usage: node scripts/backfill/chrome.mjs [path/to/Bookmarks] [--dry-run] [--limit N]");
    console.log("Reads MAGPIE_URL and MAGPIE_INGEST_TOKEN from the environment or repo-root .dev.vars.");
    return;
  }
  if (positionals.length > 1) throw new Error("expected at most one Bookmarks file path");
  const limit = values.limit === undefined ? Infinity : Number(values.limit);
  if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error("--limit must be a positive integer");
  }
  const file = positionals[0] ?? join(homedir(), "Library/Application Support/Google/Chrome/Default/Bookmarks");
  const { roots } = JSON.parse(readFileSync(file, "utf8"));
  if (!roots || typeof roots !== "object" || Array.isArray(roots)) {
    throw new Error("expected a Chrome Bookmarks JSON file with a roots object");
  }
  const items = Object.values(roots)
    .filter((root) => root && typeof root === "object" && Array.isArray(root.children))
    .flatMap((root) => [...walk(root, [])]);
  const selected = items.slice(0, limit);
  console.log(`found ${items.length} bookmarks; selected ${selected.length}`);
  if (values["dry-run"]) {
    console.log("dry run: no requests sent");
    console.log(JSON.stringify({ items: selected }, null, 2));
    return;
  }
  if (!selected.length) return;

  const devVars = new URL("../../.dev.vars", import.meta.url);
  if (existsSync(devVars)) process.loadEnvFile(devVars);
  const { MAGPIE_URL, MAGPIE_INGEST_TOKEN } = process.env;
  if (!MAGPIE_URL || !MAGPIE_INGEST_TOKEN) {
    throw new Error("set MAGPIE_URL and MAGPIE_INGEST_TOKEN in the environment or repo-root .dev.vars");
  }
  const endpoint = new URL("/ingest", MAGPIE_URL);
  if (!["http:", "https:"].includes(endpoint.protocol)) throw new Error("MAGPIE_URL must use HTTP or HTTPS");
  const totals = { saves: 0, new_documents: 0, failed_to_start: 0, skipped: 0 };
  for (let offset = 0; offset < selected.length; offset += BATCH_SIZE) {
    const batch = offset / BATCH_SIZE + 1;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${MAGPIE_INGEST_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ items: selected.slice(offset, offset + BATCH_SIZE) }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`batch ${batch}: HTTP ${response.status}`);
    const result = await response.json();
    if (
      !result ||
      !Number.isSafeInteger(result.saves) ||
      result.saves < 0 ||
      !Number.isSafeInteger(result.new_documents) ||
      result.new_documents < 0 ||
      !Array.isArray(result.failed_to_start) ||
      !result.failed_to_start.every((id) => typeof id === "string") ||
      !Array.isArray(result.skipped) ||
      !result.skipped.every((item) => item && typeof item.url === "string" && typeof item.reason === "string")
    )
      throw new Error(`batch ${batch}: invalid /ingest response`);
    totals.saves += result.saves;
    totals.new_documents += result.new_documents;
    totals.failed_to_start += result.failed_to_start.length;
    totals.skipped += result.skipped.length;
    console.log(
      `batch ${batch}/${Math.ceil(selected.length / BATCH_SIZE)}: ${result.saves} new saves, ${result.new_documents} new documents`,
    );
    for (const item of result.skipped) console.log(`skipped ${item.url}: ${item.reason}`);
    for (const id of result.failed_to_start) console.log(`workflow failed to start: ${id}`);
  }
  console.log(
    `saves: ${totals.saves}, new documents: ${totals.new_documents}, skipped: ${totals.skipped}, failed to start: ${totals.failed_to_start}`,
  );
  if (totals.failed_to_start) {
    console.log("Rerun the same command to retry workflow dispatch; existing saves are deduplicated.");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Backfill failed: ${error.message}`);
  console.error("After fixing the error, rerun the same command; existing saves are deduplicated.");
  process.exitCode = 1;
});
