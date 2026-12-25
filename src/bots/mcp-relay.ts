/**
 * Stage 4: Credential-isolated loopback HTTP relay for per-bot MCP servers.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` port `0`.
 * - Rejects any request carrying a browser `Origin` header (`403 Forbidden`, CSRF guard).
 * - Requires ephemeral per-grant bearer token validated with `crypto.timingSafeEqual`.
 * - Resolves upstream auth headers ONLY from `<botsHome>/<slug>/secrets/`.
 * - Uses `redirect: "manual"` and rejects `3xx` redirects (`502`) so credentials never leak cross-origin.
 * - `revoke()` immediately aborts in-flight requests and shuts down the server.
 */

import * as crypto from "node:crypto";
import { assertCleanMcpUrl, readBotSecret } from "./mcp-schema";

export interface McpRelayGrant {
  relayUrl: string;
  bearerToken: string;
  revoke: () => Promise<void>;
}

function constantTimeBearerMatch(headerValue: string | null, expectedToken: string): boolean {
  if (!headerValue || !headerValue.startsWith("Bearer ")) return false;
  const got = Buffer.from(headerValue.slice("Bearer ".length), "utf8");
  const want = Buffer.from(expectedToken, "utf8");
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

export async function createMcpLoopbackRelay(opts: {
  botsHome: string;
  slug: string;
  upstreamUrl: string;
  headerSecretRefs?: Record<string, string>;
  timeoutMs?: number;
}): Promise<McpRelayGrant> {
  const cleanUpstream = assertCleanMcpUrl(opts.upstreamUrl);
  const bearerToken = crypto.randomBytes(24).toString("hex");
  const resolvedHeaders: Record<string, string> = {};
  if (opts.headerSecretRefs) {
    for (const [headerName, credId] of Object.entries(opts.headerSecretRefs)) {
      resolvedHeaders[headerName] = await readBotSecret(opts.botsHome, opts.slug, credId);
    }
  }

  let revoked = false;
  let lastSessionId: string | undefined;
  const inFlight = new Set<AbortController>();
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (revoked) {
        return new Response(JSON.stringify({ error: "relay_revoked" }), { status: 401 });
      }
      if (req.headers.has("origin")) {
        return new Response(JSON.stringify({ error: "browser_origin_forbidden" }), { status: 403 });
      }
      if (!constantTimeBearerMatch(req.headers.get("authorization"), bearerToken)) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("MCP relay upstream timeout")), timeoutMs);
      inFlight.add(ac);
      try {
        const fwdHeaders = new Headers();
        const contentType = req.headers.get("content-type");
        if (contentType) fwdHeaders.set("content-type", contentType);
        const accept = req.headers.get("accept");
        if (accept) fwdHeaders.set("accept", accept);
        const incomingSession = req.headers.get("mcp-session-id") ?? lastSessionId;
        if (incomingSession) fwdHeaders.set("mcp-session-id", incomingSession);
        for (const [k, v] of Object.entries(resolvedHeaders)) {
          fwdHeaders.set(k, v);
        }

        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        const upstreamRes = await fetch(cleanUpstream, {
          method: req.method,
          headers: fwdHeaders,
          body,
          redirect: "manual",
          signal: ac.signal,
        });

        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          return new Response(
            JSON.stringify({ error: "upstream_redirect_refused", status: upstreamRes.status }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }

        const respSession = upstreamRes.headers.get("mcp-session-id");
        if (respSession) lastSessionId = respSession;

        const resHeaders = new Headers();
        const resCt = upstreamRes.headers.get("content-type");
        if (resCt) resHeaders.set("content-type", resCt);
        if (respSession) resHeaders.set("mcp-session-id", respSession);

        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          headers: resHeaders,
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ error: "upstream_error", message: err instanceof Error ? err.message : String(err) }),
          { status: 502, headers: { "content-type": "application/json" } },
        );
      } finally {
        clearTimeout(timer);
        inFlight.delete(ac);
      }
    },
  });

  const relayUrl = `http://127.0.0.1:${server.port}/mcp`;
  return {
    relayUrl,
    bearerToken,
    revoke: async () => {
      if (revoked) return;
      revoked = true;
      for (const ac of inFlight) ac.abort(new Error("MCP relay revoked"));
      inFlight.clear();
      server.stop(true);
    },
  };
}
