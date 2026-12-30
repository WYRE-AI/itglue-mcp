/**
 * Cloudflare Workers entry point for the IT Glue MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * IT Glue is called directly over the global `fetch` API (no vendor SDK), so
 * the server runs natively on the Workers runtime.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * IT Glue credentials are resolved per request according to AUTH_MODE:
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-ITGlue-API-Key (or X-API-Key)
 *    - X-ITGlue-JWT
 *    - X-ITGlue-Region  (optional; us, eu, au)
 *    - X-ITGlue-Base-URL (optional)
 * 2. Worker secrets / vars (env mode):
 *    - ITGLUE_API_KEY / X_API_KEY
 *    - ITGLUE_JWT
 *    - ITGLUE_REGION (optional)
 *    - ITGLUE_BASE_URL (optional)
 *
 * In env mode, `tools/list` and `initialize` work without IT Glue credentials.
 * Gateway mode requires IT Glue credentials on every signed MCP request.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  type GatewayCredentials,
  type ITGlueRegion,
} from "./mcp-server.js";
import { S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";
import { runWithServerRef } from "./utils/server-ref.js";

export interface Env {
  ITGLUE_API_KEY?: string;
  X_API_KEY?: string;
  ITGLUE_JWT?: string;
  ITGLUE_REGION?: string;
  ITGLUE_BASE_URL?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

// Match the Node HTTP entry in src/index.ts.
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-a-real-secret",
  "your-s2s-secret",
  "your-secret",
  "changeme",
  "change-me",
  "placeholder",
  "secret",
  "example",
  "replace-me",
  "s2s-secret",
]);

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-ITGlue-API-Key, X-API-Key, X-ITGlue-JWT, X-ITGlue-Region, X-ITGlue-Base-URL",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  if (
    env.CORS_ALLOWED_ORIGINS &&
    !headers.get("Vary")?.split(",").some((name) => name.trim().toLowerCase() === "origin")
  ) {
    headers.append("Vary", "Origin");
  }
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    env.CORS_ALLOWED_ORIGINS?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503
      );
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    let credOverrides: GatewayCredentials | undefined;
    if (authMode === "gateway") {
      const h = (name: string) => request.headers.get(name) ?? undefined;
      const apiKey = h("x-itglue-api-key") || h("x-api-key");
      const jwt = h("x-itglue-jwt");

      if (!apiKey && !jwt) {
        return json(
          {
            error: "Missing credentials",
            message:
              "Gateway mode requires X-ITGlue-API-Key or X-ITGlue-JWT header",
            required: ["X-ITGlue-API-Key OR X-ITGlue-JWT"],
            optional: ["X-ITGlue-Region", "X-ITGlue-Base-URL"],
          },
          401
        );
      }

      credOverrides = {
        apiKey,
        jwt,
        region: (h("x-itglue-region") || "us") as ITGlueRegion,
        baseUrl: h("x-itglue-base-url"),
      };
    } else {
      // env mode: build credentials from Worker secrets if present.
      // (Absent creds are fine — tools/list still works, tools/call errors.)
      const apiKey = env.ITGLUE_API_KEY || env.X_API_KEY;
      const jwt = env.ITGLUE_JWT;
      if (apiKey || jwt) {
        credOverrides = {
          apiKey,
          jwt,
          region: (env.ITGLUE_REGION || "us") as ITGlueRegion,
          baseUrl: env.ITGLUE_BASE_URL,
        };
      }
    }

    // Fresh server + transport per request (stateless). The server is
    // bound to the per-request async context (not a module-level
    // global) so elicitation helpers resolve *this* request's server
    // even after await gaps, and never a concurrent request's — see
    // utils/server-ref.ts.
    const server = createMcpServer(credOverrides);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    return runWithServerRef(server, async () => {
      await server.connect(transport);

      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    });
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
