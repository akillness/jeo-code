import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createBot } from "../src/bots";
import { buildBotChildEnv } from "../src/bots/runner";
import { assertCleanMcpUrl, BotToolsFileSchema, readBotSecret, saveBotToolsFile, writeBotSecret } from "../src/bots/mcp-schema";
import { createMcpLoopbackRelay } from "../src/bots/mcp-relay";
import { BotMcpManager } from "../src/bots/mcp-client";
import { buildToolProtocol } from "../src/commands/launch/flags";

let tmpRoot: string;
let botsHome: string;
let workspaceDir: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-bots-s4-"));
  botsHome = path.join(tmpRoot, "bots");
  workspaceDir = path.join(tmpRoot, "repo");
  await fs.mkdir(workspaceDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Stage 4: Per-bot MCP client, loopback relay, and secret isolation", () => {
  test("schema rejects inline URL credentials, query tokens, and built-in tool collisions", () => {
    expect(() => assertCleanMcpUrl("https://user:pass@mcp.example.com/v1")).toThrow(/userinfo/);
    expect(() => assertCleanMcpUrl("https://mcp.example.com/v1?token=abc")).toThrow(/credential query/);
    expect(() =>
      BotToolsFileSchema.parse({
        version: 1,
        servers: { bash: { enabled: true, transport: "stdio", command: "echo", args: [] } },
      }),
    ).toThrow(/collides/);
  });

  test("loopback relay blocks wrong bearer (401), browser Origin (403), 3xx redirects (502), and injects isolated secret", async () => {
    const botA = await createBot(botsHome, { name: "Bot A", workspacePath: workspaceDir });
    const botB = await createBot(botsHome, { name: "Bot B", workspacePath: workspaceDir });
    await writeBotSecret(botsHome, botA.slug, "upstream-token", "top-secret-alpha");

    // Bot B cannot read Bot A's secret
    await expect(readBotSecret(botsHome, botB.slug, "upstream-token")).rejects.toThrow();
    expect(await readBotSecret(botsHome, botA.slug, "upstream-token")).toBe("top-secret-alpha");
    expect(buildBotChildEnv({ PATH: "/usr/bin", MCP_SECRET: "top-secret-alpha" }).MCP_SECRET).toBeUndefined();

    let sawAuth = "";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/redirect") {
          return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
        }
        sawAuth = req.headers.get("authorization") ?? "";
        return Response.json({ ok: true, sawAuth });
      },
    });
    try {
      const relay = await createMcpLoopbackRelay({
        botsHome,
        slug: botA.slug,
        upstreamUrl: `http://127.0.0.1:${upstream.port}/mcp`,
        headerSecretRefs: { authorization: "upstream-token" },
      });
      try {
        const unauth = await fetch(relay.relayUrl, { method: "POST" });
        expect(unauth.status).toBe(401);

        const csrf = await fetch(relay.relayUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${relay.bearerToken}`, origin: "https://evil.example" },
        });
        expect(csrf.status).toBe(403);

        const ok = await fetch(relay.relayUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${relay.bearerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ping: true }),
        });
        expect(ok.status).toBe(200);
        expect(sawAuth).toBe("top-secret-alpha");
      } finally {
        await relay.revoke();
      }

      const redirectRelay = await createMcpLoopbackRelay({
        botsHome,
        slug: botA.slug,
        upstreamUrl: `http://127.0.0.1:${upstream.port}/redirect`,
        headerSecretRefs: { authorization: "upstream-token" },
      });
      try {
        const red = await fetch(redirectRelay.relayUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${redirectRelay.bearerToken}` },
        });
        expect(red.status).toBe(502);
      } finally {
        await redirectRelay.revoke();
      }
    } finally {
      upstream.stop(true);
    }
  });

  test("BotMcpManager connects mock stdio + HTTP MCP servers and namespaces tools", async () => {
    const bot = await createBot(botsHome, { name: "Tools Bot", workspacePath: workspaceDir });
    await writeBotSecret(botsHome, bot.slug, "http-key", "Bearer http-secret-1");

    const stdioScript = path.join(tmpRoot, "mock-mcp.js");
    await fs.writeFile(
      stdioScript,
      `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo text' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + (msg.params.arguments.text || '') + ':' + (process.env.TEST_MCP_SECRET || '') }] } }) + '\\n');
  }
});
`,
    );
    await writeBotSecret(botsHome, bot.slug, "stdio-key", "stdio-secret-42");

    const httpUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string; params?: { arguments?: { msg?: string } } };
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {} } },
            { headers: { "mcp-session-id": "sess-http-1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "ping", description: "Ping HTTP server" }] },
          });
        }
        if (body.method === "tools/call") {
          const auth = req.headers.get("authorization");
          const sid = req.headers.get("mcp-session-id");
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `pong:${auth}:${sid}:${body.params?.arguments?.msg ?? ""}` }] },
          });
        }
        return new Response("unknown", { status: 400 });
      },
    });

    try {
      await saveBotToolsFile(botsHome, bot.slug, {
        version: 1,
        servers: {
          local: {
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: [stdioScript],
            secretRefs: { TEST_MCP_SECRET: "stdio-key" },
          },
          remote: {
            enabled: true,
            transport: "http",
            url: `http://127.0.0.1:${httpUpstream.port}/mcp`,
            headerSecretRefs: { authorization: "http-key" },
          },
        },
      });

      const mgr = await BotMcpManager.connectFromConfig({ botsHome, slug: bot.slug });
      try {
        expect(mgr.descriptors.map(d => d.name).sort()).toEqual(["mcp__local__echo", "mcp__remote__ping"]);
        const r1 = await mgr.handlers["mcp__local__echo"]!({ text: "hello" });
        expect(r1.success).toBe(true);
        expect(r1.output).toBe("echo:hello:stdio-secret-42");

        const r2 = await mgr.handlers["mcp__remote__ping"]!({ msg: "hi" });
        expect(r2.success).toBe(true);
        expect(r2.output).toBe("pong:Bearer http-secret-1:sess-http-1:hi");

        const baseProto = buildToolProtocol(new Set(["read", "search"]));
        const sameProto = buildToolProtocol(new Set(["read", "search"]), []);
        expect(sameProto).toBe(baseProto);
        const extProto = buildToolProtocol(new Set(["read", "search"]), mgr.descriptors);
        expect(extProto).toContain("mcp__local__echo");
        expect(extProto).toContain("mcp__remote__ping");
      } finally {
        await mgr.closeAll();
      }
    } finally {
      httpUpstream.stop(true);
    }
  });
});
