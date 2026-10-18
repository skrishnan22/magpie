import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const script = new URL("./chrome.mjs", import.meta.url);

async function fixture(t, count = 52) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-chrome-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "Bookmarks");
  await writeFile(
    file,
    JSON.stringify({
      roots: {
        bookmark_bar: {
          type: "folder",
          name: "Bookmarks bar",
          children: [
            {
              type: "folder",
              name: "Read later",
              children: Array.from({ length: count }, (_, i) => ({
                type: "url",
                id: String(i),
                ...(i === 0 ? { guid: "stable-guid", date_added: "11644473600000000" } : {}),
                name: `Article ${i}`,
                url: `https://example.com/${i}`,
              })),
            },
          ],
        },
      },
    }),
  );
  return file;
}

async function endpoint(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const items = JSON.parse(body).items;
    requests.push({ path: request.url, authorization: request.headers.authorization, items });
    respond(response, items, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

function run(args, url = "http://127.0.0.1:1") {
  return exec(process.execPath, [script.pathname, ...args], {
    env: { ...process.env, MAGPIE_URL: url, MAGPIE_INGEST_TOKEN: "test-backfill-token" },
    timeout: 10_000,
  });
}

test("dry-run reads Chrome folders without making network requests; limit selects one bookmark", async (t) => {
  const file = await fixture(t);
  const dry = await run([file, "--dry-run", "--limit", "1"]);
  assert.match(dry.stdout, /found 52 bookmarks; selected 1/);
  assert.match(dry.stdout, /dry run/i);
  const invalid = await run([file, "--limit", "0"]).then(
    () => null,
    (error) => error,
  );
  assert.equal(invalid?.code, 1);
  assert.match(invalid.stderr, /limit/);
});

test("uploads batches of 50 preserving source IDs, timestamps, and folders", async (t) => {
  const file = await fixture(t);
  const service = await endpoint(t, (response, items) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({ saves: items.length, new_documents: items.length, failed_to_start: [], skipped: [] }),
    );
  });
  const result = await run([file], service.url);
  assert.deepEqual(
    service.requests.map(({ items }) => items.length),
    [50, 2],
  );
  assert.equal(service.requests[0].path, "/ingest");
  assert.equal(service.requests[0].authorization, "Bearer test-backfill-token");
  assert.deepEqual(service.requests[0].items[0], {
    source: "chrome",
    source_id: "stable-guid",
    title: "Article 0",
    url: "https://example.com/0",
    folder: "Bookmarks bar / Read later",
    saved_at: "1970-01-01T00:00:00.000Z",
  });
  assert.equal(service.requests[0].items[1].source_id, "1");
  assert.match(result.stdout, /saves: 52, new documents: 52/);
});

test("reports skipped items and returns failure for workflow dispatch failures", async (t) => {
  const file = await fixture(t, 1);
  const service = await endpoint(t, (response) =>
    response.end(
      JSON.stringify({
        saves: 1,
        new_documents: 1,
        failed_to_start: ["document-1"],
        skipped: [{ source_id: "other", url: "chrome://settings", reason: "unsupported URL" }],
      }),
    ),
  );
  const error = await run([file], service.url).then(
    () => null,
    (error) => error,
  );
  assert.equal(error?.code, 1);
  assert.match(error.stdout, /document-1/);
  assert.match(error.stdout, /chrome:\/\/settings.*unsupported URL/);
  assert.match(error.stdout, /rerun/i);
});

for (const [name, status, body, expected] of [
  ["an HTTP error", 503, "unavailable", /HTTP 503/],
  ["an invalid response", 200, "{}", /invalid \/ingest response/],
])
  test(`stops on ${name} without sending later batches`, async (t) => {
    const file = await fixture(t);
    const service = await endpoint(t, (response) => {
      response.statusCode = status;
      response.end(body);
    });
    const error = await run([file], service.url).then(
      () => null,
      (error) => error,
    );
    assert.equal(error?.code, 1);
    assert.match(error.stderr, expected);
    assert.equal(service.requests.length, 1);
  });
