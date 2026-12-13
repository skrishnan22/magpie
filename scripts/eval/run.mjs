// Runs the golden set against the deployed `search` tool, at limit 8 (the default), 20, and 40 once the server allows it.
// Usage: node scripts/eval/run.mjs [--save-baseline] [--unjudged] [--mode keyword|vector] [--out results.json]
// Reads MAGPIE_URL and MAGPIE_MCP_TOKEN from the environment or worktree-root .dev.vars.
//
// Write your own golden.json next to this file. It is git-ignored because it lists what you saved:
//   { "queries": [{ "id": "q01", "type": "topic" | "known_item" | "negative", "query": "...",
//                   "expected": [{ "url": "..." }], "irrelevant": ["..."], "written_by": "user" }] }
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { scoreQuery, summarize } from "./score.mjs";

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    mode: { type: "string" },
    unjudged: { type: "boolean" },
    "save-baseline": { type: "boolean" },
  },
});
if (values.mode && !["keyword", "vector"].includes(values.mode)) throw new Error("--mode is keyword or vector");
if (values.mode && values["save-baseline"]) throw new Error("the baseline is for normal (hybrid) search only");
const devVars = new URL("../../.dev.vars", import.meta.url);
if (existsSync(devVars)) process.loadEnvFile(devVars);
const { MAGPIE_URL, MAGPIE_MCP_TOKEN } = process.env;
if (!MAGPIE_URL || !MAGPIE_MCP_TOKEN) throw new Error("set MAGPIE_URL and MAGPIE_MCP_TOKEN");

async function rpc(method, params) {
  const response = await fetch(new URL("/mcp", MAGPIE_URL), {
    method: "POST",
    headers: {
      authorization: `Bearer ${MAGPIE_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from /mcp`);
  const raw = (await response.text()).trim();
  const payload = raw.startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).at(-1).slice(5);
  const { result, error } = JSON.parse(payload);
  if (error || result.isError) throw new Error(`${method} failed: ${error?.message ?? result.content[0]?.text}`);
  return result;
}

async function search(query, limit) {
  const args = { query, limit, ...(values.mode && { mode: values.mode }) };
  const result = await rpc("tools/call", { name: "search", arguments: args });
  return JSON.parse(result.content[0].text);
}

const { tools } = await rpc("tools/list", {});
const accepted = tools.find((t) => t.name === "search").inputSchema.properties;
// A server without `mode` silently ignores it, which would label hybrid results as one leg's.
if (values.mode && !accepted.mode) throw new Error("the deployed search tool has no `mode` yet");
const wide = accepted.limit.maximum >= 40;

const golden = JSON.parse(readFileSync(new URL("golden.json", import.meta.url), "utf8"));
const results = {}; // query id -> the URLs returned at each limit
const titles = {};
for (const { id, query } of golden.queries) {
  const [at8, at20] = [await search(query, 8), await search(query, 20)];
  const at40 = wide ? await search(query, 40) : [];
  results[id] = { at8: at8.map((h) => h.url), at20: at20.map((h) => h.url), ...(wide && { at40: at40.map((h) => h.url) }) };
  for (const h of [...at8, ...at20, ...at40]) titles[h.url] = (h.title ?? "").slice(0, 70);
}

const score = (run) =>
  golden.queries
    .filter((q) => run[q.id])
    .map((q) => ({
      ...q,
      ...scoreQuery(q, run[q.id].at8, 8),
      deep: scoreQuery(q, run[q.id].at20, 20),
      wide: run[q.id].at40 ? scoreQuery(q, run[q.id].at40, 40) : null,
    }));

const pct = (x) => `${Math.round(x * 100)}%`;
const groups = [
  ["known item", (r) => r.type === "known_item" && r.tag !== "link_only", "single"],
  ["topic", (r) => r.type === "topic" && r.written_by !== "user", "many"],
  ["your queries", (r) => r.written_by === "user", "many"],
  ["link-only post", (r) => r.tag === "link_only", "single"],
];
const metrics = (rows, kind) => {
  const s = summarize(rows);
  if (kind === "single") return { "MRR": s.mrr, "hit@1": s.hit1, "hit@5": s.hit5 };
  return {
    "P@8": s.precision,
    "recall@8": s.recall,
    "recall@20": summarize(rows.map((r) => r.deep)).recall,
    ...(rows.every((r) => r.wide) && { "recall@40": summarize(rows.map((r) => r.wide)).recall }),
  };
};
const short = (rows) => ({
  at8: rows.filter((r) => r.returned < 8).length,
  at20: rows.filter((r) => r.deep.returned < 20).length,
});

const rows = score(results);
const baselineUrl = new URL("baseline.json", import.meta.url);
const baseline = existsSync(baselineUrl) ? JSON.parse(readFileSync(baselineUrl, "utf8")) : null;
// Old results are re-scored against today's answer key, so new judgments move both sides equally.
const before = baseline ? score(baseline.results) : null;
const delta = (now, then) => {
  const points = Math.round((now - then) * 100);
  return points ? ` (${points > 0 ? "+" : ""}${points})` : "";
};

console.log(`search mode: ${values.mode ?? "hybrid"}${before ? `; changes are against ${baseline.savedAt}` : ""}`);
for (const [label, pick, kind] of groups) {
  const subset = rows.filter(pick);
  if (!subset.length) continue;
  const old = before && metrics(before.filter(pick), kind);
  const cells = Object.entries(metrics(subset, kind)).map(
    ([name, v]) => `${name} ${name === "MRR" ? v.toFixed(2) : pct(v)}${old?.[name] === undefined ? "" : delta(v, old[name])}`,
  );
  console.log(`${label.padEnd(16)} n=${String(subset.length).padEnd(3)} ${cells.join("   ")}`);
}
const s = short(rows);
const oldShort = before && short(before);
console.log(
  `queries with fewer results than asked: ${s.at8} at limit 8, ${s.at20} at limit 20` +
    (oldShort ? ` (baseline: ${oldShort.at8}, ${oldShort.at20})` : ""),
);

console.log("\nYour queries:");
for (const r of rows.filter((r) => r.written_by === "user")) {
  const found = r.deep.recall * r.expected.length;
  console.log(`  ${r.id} P@8 ${pct(r.precision).padEnd(5)} found ${Math.round(found)}/${r.expected.length} in top 20  ${r.query}`);
}

console.log("\nMisses (known item not at rank 1; topic with under 60% of the possible top 8):");
for (const r of rows.filter((r) => r.written_by !== "user")) {
  const best = Math.min(8, r.expected.length);
  const bad = r.type === "known_item" ? r.rank !== 1 : r.type === "topic" && (r.precision * 8) / best < 0.6;
  if (!bad) continue;
  console.log(`  ${r.id} ${r.query}  [first right answer: ${r.rank || "none"}]`);
}

console.log("\nNegative queries (nothing relevant exists):");
for (const r of rows.filter((r) => r.type === "negative")) {
  console.log(`  ${r.query}: ${r.returned} results, first "${titles[results[r.id].at8[0]] ?? ""}"`);
}

// Known items have a single target, so their other results need no verdict.
const widest = (r) => r.wide ?? r.deep;
const open = rows.filter((r) => r.type === "topic" && widest(r).unjudged.length);
const count = open.reduce((n, r) => n + widest(r).unjudged.length, 0);
console.log(`\nunjudged results (scored as wrong): ${count} across ${open.length} queries${values.unjudged ? "" : "; --unjudged lists them"}`);
if (values.unjudged) {
  for (const r of open) {
    console.log(`  ${r.id} ${r.query}`);
    for (const url of widest(r).unjudged) console.log(`      ${url}  ${titles[url]}`);
  }
}

if (values["save-baseline"]) {
  writeFileSync(baselineUrl, `${JSON.stringify({ savedAt: new Date().toISOString(), results }, null, 2)}\n`);
  console.log("saved baseline.json");
}
if (values.out) writeFileSync(values.out, JSON.stringify(rows, null, 2));
