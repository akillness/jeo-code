/**
 * Stage 4: Lightweight per-bot JSON-RPC 2.0 MCP client (`stdio` + Streamable HTTP/SSE).
 *
 * Isolates MCP server env vars/secrets strictly inside each server process or
 * loopback credential relay — never exposing them to the LLM's `bash` tool.
 */

import type { NativeToolSchema } from "../ai/types";
import type { Config } from "../agent/state";
import { assertBotsEnabled } from "./gate";
import { createMcpLoopbackRelay, type McpRelayGrant } from "./mcp-relay";
import {
  assertCleanMcpUrl,
  botToolsFilePath,
  loadBotToolsFile,
  MCP_SERVER_NAME_RE,
  readBotSecret,
  saveBotToolsFile,
  type BotToolsFile,
  type McpServerEntry,
} from "./mcp-schema";
import { readBot } from "./store";
import type { BotsActionResult } from "../commands/bots";

const MCP_OUTPUT_CAP_BYTES = 32 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export interface McpToolDescriptor {
  server: string;
  remoteName: string;
  name: string; // mcp__<server>__<remoteName>
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  success: boolean;
  output: string;
  error?: string;
}

interface McpClientConn {
  initialize(): Promise<void>;
  listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

function truncateUtf8(text: string, maxBytes = MCP_OUTPUT_CAP_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8") + "\n...[truncated]";
}

function formatMcpContent(result: unknown): string {
  if (typeof result === "string") return truncateUtf8(result);
  if (result && typeof result === "object" && "content" in result && Array.isArray((result as { content: unknown[] }).content)) {
    const parts = (result as { content: Array<{ type?: string; text?: string }> }).content.map(item =>
      item?.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item),
    );
    return truncateUtf8(parts.join("\n"));
  }
  return truncateUtf8(JSON.stringify(result ?? ""));
}

class StdioMcpClient implements McpClientConn {
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private reading = false;

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: Record<string, string>,
    private readonly timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ) {}

  private async ensureSpawned(): Promise<void> {
    if (this.proc) return;
    // Use stderr: "ignore" so chatty MCP servers can never deadlock on a full unread pipe (M10).
    this.proc = Bun.spawn([this.command, ...this.args], {
      env: this.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (!this.reading) {
      this.reading = true;
      void this.readLoop(this.proc.stdout);
    }
  }

  private async readLoop(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        if (this.buffer.length > 4 * 1024 * 1024) {
          this.failAll(new Error("MCP stdio buffer exceeded 4 MiB"));
          break;
        }
        let nl = this.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (line) this.handleLine(line);
          nl = this.buffer.indexOf("\n");
        }
      }
    } catch (err) {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    } finally {
      reader.releaseLock();
      this.failAll(new Error("MCP stdio server closed"));
    }
  }

  private handleLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { message?: string; code?: number } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || `MCP error ${msg.error.code ?? -1}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    await this.ensureSpawned();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(payload);
        this.proc!.stdin.flush();
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} }) + "\n");
      this.proc.stdin.flush();
    } catch {
      /* ignore */
    }
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "jeo-bots", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
  }

  async listTools() {
    const res = (await this.request("tools/list")) as { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    try {
      const res = (await this.request("tools/call", { name, arguments: args })) as { isError?: boolean };
      const output = formatMcpContent(res);
      if (res?.isError) return { success: false, output, error: output };
      return { success: true, output };
    } catch (err) {
      return { success: false, output: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async close(): Promise<void> {
    this.failAll(new Error("MCP stdio client closed"));
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    try {
      p.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      p.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    await Promise.race([p.exited, new Promise(resolve => setTimeout(resolve, 1_000))]);
    try {
      p.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

class HttpMcpClient implements McpClientConn {
  private nextId = 1;
  private sessionId?: string;

  constructor(
    private readonly relay: McpRelayGrant,
    private readonly timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ) {}

  private async request(method: string, params?: Record<string, unknown>, isNotification = false): Promise<unknown> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`MCP HTTP '${method}' timed out`)), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.relay.bearerToken}`,
      };
      if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
      const body = isNotification
        ? { jsonrpc: "2.0", method, params: params ?? {} }
        : { jsonrpc: "2.0", id: this.nextId++, method, params: params ?? {} };
      const res = await fetch(this.relay.relayUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      if (!res.ok) {
        throw new Error(`MCP HTTP ${method} failed (${res.status}): ${await res.text()}`);
      }
      if (isNotification || res.status === 202) return undefined;
      const ct = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      const jsonText = ct.includes("text/event-stream")
        ? raw
            .split(/\r?\n/)
            .filter(l => l.startsWith("data:"))
            .map(l => l.slice(5).trim())
            .filter(Boolean)
            .at(-1) ?? "{}"
        : raw;
      const parsed = JSON.parse(jsonText) as { result?: unknown; error?: { message?: string; code?: number } };
      if (parsed.error) {
        throw new Error(parsed.error.message || `MCP HTTP error ${parsed.error.code ?? -1}`);
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "jeo-bots", version: "1.0.0" },
    });
    await this.request("notifications/initialized", {}, true).catch(() => undefined);
  }

  async listTools() {
    const res = (await this.request("tools/list")) as { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    try {
      const res = (await this.request("tools/call", { name, arguments: args })) as { isError?: boolean };
      const output = formatMcpContent(res);
      if (res?.isError) return { success: false, output, error: output };
      return { success: true, output };
    } catch (err) {
      return { success: false, output: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async close(): Promise<void> {
    await this.relay.revoke();
  }
}

export class BotMcpManager {
  private readonly connections: McpClientConn[] = [];
  readonly descriptors: McpToolDescriptor[] = [];
  readonly nativeSchemas: NativeToolSchema[] = [];
  readonly handlers: Record<string, (args: Record<string, unknown>) => Promise<McpToolCallResult>> = {};

  static async connectFromConfig(opts: {
    botsHome: string;
    slug: string;
    config?: BotToolsFile;
    env?: Record<string, string | undefined>;
    scopedEnvRefs?: Record<string, Record<string, string>>;
    timeoutMs?: number;
  }): Promise<BotMcpManager> {
    const mgr = new BotMcpManager();
    const cfg = opts.config ?? (await loadBotToolsFile(opts.botsHome, opts.slug));
    const baseEnv = opts.env ?? process.env;

    try {
      for (const [serverName, entry] of Object.entries(cfg.servers)) {
        if (!entry.enabled) continue;
        let conn: McpClientConn;
        if (entry.transport === "stdio") {
          const scopedEnv: Record<string, string> = {};
          for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "TERM"]) {
            if (baseEnv[k] !== undefined) scopedEnv[k] = baseEnv[k]!;
          }
          if (entry.envRefs) {
            const transferred = opts.scopedEnvRefs?.[serverName];
            for (const [destKey, srcVar] of Object.entries(entry.envRefs)) {
              if (transferred && transferred[destKey] !== undefined) {
                scopedEnv[destKey] = transferred[destKey]!;
              } else if (baseEnv[srcVar] !== undefined) {
                scopedEnv[destKey] = baseEnv[srcVar]!;
              }
            }
          }
          if (entry.secretRefs) {
            for (const [destKey, credId] of Object.entries(entry.secretRefs)) {
              scopedEnv[destKey] = await readBotSecret(opts.botsHome, opts.slug, credId);
            }
          }
          conn = new StdioMcpClient(entry.command, entry.args, scopedEnv, opts.timeoutMs);
        } else {
          const relay = await createMcpLoopbackRelay({
            botsHome: opts.botsHome,
            slug: opts.slug,
            upstreamUrl: entry.url,
            headerSecretRefs: entry.headerSecretRefs,
            timeoutMs: opts.timeoutMs,
          });
          conn = new HttpMcpClient(relay, opts.timeoutMs);
        }

        try {
          await conn.initialize();
          const remoteTools = await conn.listTools();
          mgr.connections.push(conn);
          for (const t of remoteTools) {
            const safeRemote = t.name.replace(/[^a-zA-Z0-9_-]/g, "_");
            const fullName = `mcp__${serverName}__${safeRemote}`;
            const inputProps =
              t.inputSchema && typeof t.inputSchema === "object" && t.inputSchema.properties && typeof t.inputSchema.properties === "object"
                ? (t.inputSchema.properties as Record<string, unknown>)
                : {};
            const required =
              t.inputSchema && typeof t.inputSchema === "object" && Array.isArray(t.inputSchema.required)
                ? (t.inputSchema.required as string[]).filter(r => typeof r === "string")
                : [];
            const argHint = Object.keys(inputProps).length > 0 ? `{${Object.keys(inputProps).join(", ")}}` : "{}";
            const desc = t.description ?? `MCP tool ${t.name} on ${serverName}`;
            mgr.descriptors.push({
              server: serverName,
              remoteName: t.name,
              name: fullName,
              description: `${fullName} ${argHint} — ${desc}`,
              inputSchema: t.inputSchema,
            });
            mgr.nativeSchemas.push({
              name: fullName,
              description: desc,
              parameters: {
                type: "object",
                properties: inputProps,
                ...(required.length > 0 ? { required } : {}),
              },
            });
            mgr.handlers[fullName] = args => conn.callTool(t.name, args);
          }
        } catch (err) {
          await conn.close().catch(() => undefined);
          throw new Error(`Failed to connect MCP server '${serverName}' for bot '${opts.slug}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return mgr;
    } catch (err) {
      await mgr.closeAll();
      throw err;
    }
  }

  async closeAll(): Promise<void> {
    const list = this.connections.splice(0);
    await Promise.all(list.map(c => c.close().catch(() => undefined)));
  }
}

/**
 * Connect per-bot MCP servers safely for a verified bot turn:
 * - Enforces global `bots.enabled === true` (prevents repo `.env` RCE bypass, H1).
 * - Loads strictly via `loadBotToolsFile(botsHome, slug)` (Zod + secret checks).
 * - Blocks MCP on `readonly` bots unless `allowMcpInReadonly === true` (M8).
 */
export async function connectBotMcpForSlug(opts: {
  cfg: Config;
  botsHome: string;
  slug: string;
  env?: Record<string, string | undefined>;
  scopedEnvRefs?: Record<string, Record<string, string>>;
}): Promise<BotMcpManager | null> {
  await assertBotsEnabled(opts.cfg);
  const bot = await readBot(opts.botsHome, opts.slug);
  if (bot.paused) return null;
  if (bot.accessMode === "readonly" && bot.allowMcpInReadonly !== true) {
    return null;
  }
  const toolsCfg = await loadBotToolsFile(opts.botsHome, opts.slug);
  if (Object.values(toolsCfg.servers).every(s => !s.enabled)) {
    return null;
  }
  return BotMcpManager.connectFromConfig({
    botsHome: opts.botsHome,
    slug: opts.slug,
    config: toolsCfg,
    env: opts.env,
    scopedEnvRefs: opts.scopedEnvRefs,
  });
}

export async function runToolsCommand(
  args: string[],
  opts: { botsHome: string; prefix: string; env: Record<string, string | undefined> },
): Promise<BotsActionResult> {
  const slug = args[0];
  const action = (args[1] ?? "list").toLowerCase();
  if (!slug) throw new Error(`Usage: ${opts.prefix} tools <slug> [list|add|rm|test]`);
  await readBot(opts.botsHome, slug);

  if (action === "list" || action === "ls") {
    const cfg = await loadBotToolsFile(opts.botsHome, slug);
    const entries = Object.entries(cfg.servers);
    if (entries.length === 0) {
      return { lines: [`No MCP tool servers configured for '${slug}' (${botToolsFilePath(opts.botsHome, slug)}).`], json: { servers: {} } };
    }
    return {
      lines: entries.map(([name, s]) =>
        s.transport === "stdio"
          ? `${name}\tstdio\t${s.enabled ? "on" : "off"}\t${s.command} ${s.args.join(" ")}`
          : `${name}\thttp\t${s.enabled ? "on" : "off"}\t${s.url}`,
      ),
      json: cfg,
    };
  }

  if (action === "add") {
    const name = args[2];
    if (!name || !MCP_SERVER_NAME_RE.test(name)) {
      throw new Error(`Usage: ${opts.prefix} tools ${slug} add <name> --stdio <cmd> [--arg <a>]... | --url <https://...>`);
    }
    let command: string | undefined;
    const cmdArgs: string[] = [];
    let url: string | undefined;
    for (let i = 3; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--stdio") command = args[++i];
      else if (a === "--arg") cmdArgs.push(args[++i] ?? "");
      else if (a === "--url") url = args[++i];
    }
    const cfg = await loadBotToolsFile(opts.botsHome, slug);
    let entry: McpServerEntry;
    if (command) {
      entry = { enabled: true, transport: "stdio", command, args: cmdArgs };
    } else if (url) {
      assertCleanMcpUrl(url);
      entry = { enabled: true, transport: "http", url };
    } else {
      throw new Error("Specify either --stdio <cmd> or --url <http(s)://...>");
    }
    cfg.servers[name] = entry;
    await saveBotToolsFile(opts.botsHome, slug, cfg);
    return { lines: [`Added MCP server '${name}' (${entry.transport}) to bot '${slug}'.`], json: { ok: true, name, entry } };
  }

  if (action === "rm" || action === "remove") {
    const name = args[2];
    if (!name) throw new Error(`Usage: ${opts.prefix} tools ${slug} rm <name>`);
    const cfg = await loadBotToolsFile(opts.botsHome, slug);
    const existed = name in cfg.servers;
    delete cfg.servers[name];
    await saveBotToolsFile(opts.botsHome, slug, cfg);
    return { lines: [existed ? `Removed MCP server '${name}' from '${slug}'.` : `MCP server '${name}' not found.`], json: { ok: existed } };
  }

  if (action === "test") {
    const mgr = await BotMcpManager.connectFromConfig({ botsHome: opts.botsHome, slug, env: opts.env });
    try {
      const lines =
        mgr.descriptors.length > 0
          ? mgr.descriptors.map(d => `[OK] ${d.name} (${d.server})`)
          : ["Connected cleanly; 0 remote tools advertised."];
      return { lines, json: { ok: true, tools: mgr.descriptors } };
    } finally {
      await mgr.closeAll();
    }
  }

  throw new Error(`Unknown tools action '${action}'. Expected list | add | rm | test.`);
}
