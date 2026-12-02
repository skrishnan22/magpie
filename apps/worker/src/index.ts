import { createMcpHandler } from "agents/mcp/server";
import { hasBearer } from "./auth";
import { handleIngest } from "./ingest";
import { createServer } from "./mcp";
import { startXSync } from "./x-sync";

export { IngestWorkflow } from "./workflow";
export { XSyncWorkflow } from "./x-sync";

const unauthorized = () =>
  new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="magpie"' } });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/health") return Response.json({ ok: true });

    if (pathname === "/ingest") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      if (!(await hasBearer(request, env.INGEST_TOKEN))) return unauthorized();
      return handleIngest(request, env);
    }

    if (pathname === "/mcp") {
      if (!(await hasBearer(request, env.MCP_TOKEN))) return unauthorized();
      return createMcpHandler(() => createServer(env))(request, env, ctx);
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(startXSync(env, { maxItems: 20 }));
  },
} satisfies ExportedHandler<Env>;
