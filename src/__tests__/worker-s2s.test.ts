import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as mcpServer from "../mcp-server.js";
import worker, { type Env } from "../worker.js";

const secret = "worker-test-signing-key-for-local-tests";
const configured = { CONDUIT_S2S_SECRET: secret };
const origin = "https://client.example";
const allowOrigin = "Access-Control-Allow-Origin";

function sign(key = secret, seconds = Math.floor(Date.now() / 1000)) {
  const timestamp = `t=${seconds}`;
  const signature = createHmac("sha256", key).update(timestamp).digest("hex");
  return `${timestamp},v1=${signature}`;
}

function post(env: Env, signature?: string, requestOrigin = origin) {
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    Origin: requestOrigin,
  });
  if (signature) headers.set("X-Gateway-S2S", signature);
  return worker.fetch(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    env
  );
}

describe("Worker gateway signing", () => {
  it.each([undefined, "env", "gateway"])(
    "refuses a missing secret before creating the server with AUTH_MODE=%s",
    async (mode) => {
      const create = vi.spyOn(mcpServer, "createMcpServer");
      try {
        const res = await post({ AUTH_MODE: mode });
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          error: expect.stringContaining("CONDUIT_S2S_SECRET"),
        });
        expect(create).not.toHaveBeenCalled();
      } finally {
        create.mockRestore();
      }
    }
  );

  it("allows an empty secret only with the local development flag", async () => {
    expect((await post({ MCP_ALLOW_INSECURE_DEV: "1" })).status).toBe(200);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: "true" })).status).toBe(503);
    const placeholder = await post({ CONDUIT_S2S_SECRET: "  ChangeMe ", MCP_ALLOW_INSECURE_DEV: "1" });
    expect(placeholder.status).toBe(503);
  });

  it.each([undefined, "1"])(
    "refuses a signed request with a 31-character secret and MCP_ALLOW_INSECURE_DEV=%s",
    async (MCP_ALLOW_INSECURE_DEV) => {
      const key = "a".repeat(31);
      const res = await post({ CONDUIT_S2S_SECRET: key, MCP_ALLOW_INSECURE_DEV }, sign(key));
      expect(res.status).toBe(503);
    }
  );

  it.each([undefined, "", "env"])(
    "serves a signed request with a 32-character secret and AUTH_MODE=%s",
    async (AUTH_MODE) => {
      const key = "a".repeat(32);
      const res = await post({ CONDUIT_S2S_SECRET: key, AUTH_MODE }, sign(key));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: 1, result: {} });
    }
  );

  it("rejects unknown AUTH_MODE only after checking S2S", async () => {
    const env = { AUTH_MODE: "gatway" };
    expect((await post(env)).status).toBe(503);
    expect((await post({ ...configured, ...env })).status).toBe(401);
    const res = await post({ ...configured, ...env }, sign());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' });
  });

  it.each(["GET", "DELETE"])("requires a signature on %s requests", async (method) => {
    const request = new Request("https://worker.local/mcp", { method });
    expect((await worker.fetch(request, configured)).status).toBe(401);
  });

  it.each([undefined, "env", "gateway"])("checks signing first with AUTH_MODE=%s", async (mode) => {
    const res = await post({ ...configured, AUTH_MODE: mode, MCP_ALLOW_INSECURE_DEV: "1" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
    });
  });

  it("refuses wrong and expired signatures", async () => {
    expect((await post(configured, sign("b".repeat(32)))).status).toBe(401);
    const expired = sign(secret, Math.floor(Date.now() / 1000) - 301);
    expect((await post(configured, expired)).status).toBe(401);
  });

  it("serves signed requests after trimming the secret", async () => {
    const res = await post({ CONDUIT_S2S_SECRET: `  ${secret}  ` }, sign());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 1, result: {} });
  });
});

describe("Worker CORS", () => {
  it.each([undefined, `https://other.example, ${origin}`])(
    "applies the origin policy to every route with allowlist %s",
    async (CORS_ALLOWED_ORIGINS) => {
      const env = { CORS_ALLOWED_ORIGINS };
      const request = (path: string, method = "GET") =>
        worker.fetch(new Request(`https://worker.local${path}`, { method, headers: { Origin: origin } }), env);
      const responses = [
        await request("/health"),
        await request("/healthz"),
        await request("/mcp", "OPTIONS"),
        await post({ ...env, ...configured }, sign()),
        await post({ ...env, ...configured }),
        await post(env),
        await request("/unknown"),
      ];
      expect(responses.map((res) => res.status)).toEqual([200, 200, 204, 200, 401, 503, 404]);
      for (const res of responses) {
        expect(res.headers.get(allowOrigin)).toBe(CORS_ALLOWED_ORIGINS ? origin : null);
        if (CORS_ALLOWED_ORIGINS) expect(res.headers.get("Vary")).toBe("Origin");
      }
    }
  );

  it("varies by Origin when the request omits Origin", async () => {
    const res = await worker.fetch(new Request("https://worker.local/health"), {
      CORS_ALLOWED_ORIGINS: origin,
    });
    expect(res.headers.get(allowOrigin)).toBeNull();
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it.each(["https://client.example.other", "*"])("does not echo %s", async (value) => {
    const res = await post({ CORS_ALLOWED_ORIGINS: `${origin}, *` }, undefined, value);
    expect(res.headers.get("Vary")).toBe("Origin");
    expect(res.headers.get(allowOrigin)).toBeNull();
  });
});
