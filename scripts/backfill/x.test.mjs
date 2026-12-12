import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const script = new URL("./x.mjs", import.meta.url);
const TEST_TOKEN = "super-secret-mcp-token-value";

async function mcpFixture(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push({ path: request.url, authorization: request.headers.authorization, body: parsed });
    respond(response, parsed);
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
    env: { ...process.env, MAGPIE_URL: url, MAGPIE_MCP_TOKEN: TEST_TOKEN },
    timeout: 10_000,
  });
}

test("requires an explicit positive --limit within 1..800", async () => {
  for (const args of [[], ["--limit", "0"], ["--limit", "801"], ["--limit", "abc"]]) {
    const error = await run(args).then(
      () => null,
      (err) => err,
    );
    assert.equal(error?.code, 1);
    assert.match(error.stderr, /--limit/);
  }
});

test("invokes sync_now over MCP JSON and prints run_id and reused without leaking token", async (t) => {
  const service = await mcpFixture(t, (response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify({ run_id: "x-sync-123", reused: false, note: "async" }) }],
        },
      }),
    );
  });

  const result = await run(["--limit", "10"], service.url);
  assert.equal(service.requests.length, 1);
  assert.equal(service.requests[0].path, "/mcp");
  assert.equal(service.requests[0].authorization, `Bearer ${TEST_TOKEN}`);
  assert.deepEqual(service.requests[0].body.params, {
    name: "sync_now",
    arguments: { max_items: 10 },
  });
  assert.match(result.stdout, /run_id: x-sync-123/);
  assert.match(result.stdout, /reused: false/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(TEST_TOKEN));
});

test("parses SSE-framed MCP responses", async (t) => {
  const service = await mcpFixture(t, (response) => {
    response.setHeader("content-type", "text/event-stream");
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ run_id: "x-sync-sse", reused: true }) }],
      },
    });
    response.end(`event: message\ndata: ${payload}\n\n`);
  });

  const result = await run(["--limit", "20"], service.url);
  assert.match(result.stdout, /run_id: x-sync-sse/);
  assert.match(result.stdout, /reused: true/);
});

test("fails cleanly on non-200 HTTP responses and MCP isError payloads", async (t) => {
  const httpFail = await mcpFixture(t, (response) => {
    response.statusCode = 502;
    response.end("bad gateway");
  });
  const errHttp = await run(["--limit", "10"], httpFail.url).then(
    () => null,
    (err) => err,
  );
  assert.equal(errHttp?.code, 1);
  assert.match(errHttp.stderr, /HTTP 502/);

  const toolFail = await mcpFixture(t, (response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "daily budget exhausted" }],
        },
      }),
    );
  });
  const errTool = await run(["--limit", "10"], toolFail.url).then(
    () => null,
    (err) => err,
  );
  assert.equal(errTool?.code, 1);
  assert.match(errTool.stderr, /daily budget exhausted/);
});
