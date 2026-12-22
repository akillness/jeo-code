/**
 * Unix-domain-socket RPC & event client for the Rust `jeo-botd` daemon,
 * plus binary resolution, detached startup, and PID-verified shutdown.
 */

import { execFileSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { resolveBotPaths, type BotPaths } from "./fleet";
import {
  encodeJsonCommand,
  formatRpcError,
  FrameDecoder,
  HelloResultSchema,
  KIND_CMD_JSON,
  KIND_EVT_DATA,
  KIND_EVT_JSON,
  parseEventEnvelope,
  parseRpcResponse,
  PROTOCOL_VERSION,
  type BotdStatus,
  type EventEnvelope,
  type HelloResult,
} from "./protocol";

export interface ResolvedBotdBinary {
  path: string;
  source: "env" | "dist" | "sibling" | "cargo-release" | "path";
}

export function resolveBotdBinary(opts: {
  repoRoot?: string;
  env?: Record<string, string | undefined>;
} = {}): ResolvedBotdBinary | null {
  const env = opts.env ?? process.env;
  const ext = process.platform === "win32" ? ".exe" : "";
  const binName = `jeo-botd${ext}`;
  const repoRoot = opts.repoRoot ?? path.resolve(import.meta.dir, "../..");
  const execDir = process.execPath ? path.dirname(path.resolve(process.execPath)) : "";

  const envPath = env.JEO_BOTD_PATH?.trim();
  if (envPath && fsSync.existsSync(envPath)) {
    return { path: path.resolve(envPath), source: "env" };
  }

  // Prefer sibling binary when running from a compiled `dist/jeo` executable
  // (where `import.meta.dir` resolves inside Bun's virtual `/$bunfs` filesystem).
  if (execDir && !opts.repoRoot) {
    const sibling = path.join(execDir, binName);
    if (fsSync.existsSync(sibling)) {
      return { path: sibling, source: "sibling" };
    }
  }

  const distCandidate = path.join(repoRoot, "dist", binName);
  if (fsSync.existsSync(distCandidate)) {
    return { path: distCandidate, source: "dist" };
  }

  const releaseCandidate = path.join(repoRoot, "native", "jeo-botd", "target", "release", binName);
  if (fsSync.existsSync(releaseCandidate)) {
    return { path: releaseCandidate, source: "cargo-release" };
  }

  if (execDir && !opts.repoRoot) {
    const parentRelease = path.resolve(execDir, "..", "native", "jeo-botd", "target", "release", binName);
    if (fsSync.existsSync(parentRelease)) {
      return { path: parentRelease, source: "cargo-release" };
    }
  }

  const onPath = Bun.which(binName);
  if (onPath) {
    return { path: onPath, source: "path" };
  }

  return null;
}

export interface BotdConnectOptions {
  socketPath?: string;
  tokenFile?: string;
  stateDir?: string;
  client?: string;
  claimController?: boolean;
  handoverId?: string;
  subscribe?: boolean;
  resumeSeq?: number;
  connectTimeoutMs?: number;
  /** Optional listener registered before the `hello` handshake so immediate replay events are never missed. */
  onEvent?: (evt: EventEnvelope) => void;
  /** Optional listener for binary `KIND_EVT_DATA` frames. */
  onData?: (payload: Buffer) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class BotdClient {
  private socket: net.Socket | null = null;
  private decoder = new FrameDecoder();
  private pending = new Map<string, PendingRpc>();
  private eventHandlers = new Set<(evt: EventEnvelope) => void>();
  private dataHandlers = new Set<(payload: Buffer) => void>();
  private closeHandlers = new Set<(err?: Error) => void>();
  private nextId = 1;
  private closed = false;
  private _hello: HelloResult | undefined;

  get connected(): boolean {
    return this.socket !== null && !this.closed && !this.socket.destroyed;
  }

  get hello(): HelloResult | undefined {
    return this._hello;
  }

  onEvent(handler: (evt: EventEnvelope) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onData(handler: (payload: Buffer) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onClose(handler: (err?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  static async connect(opts: BotdConnectOptions = {}): Promise<BotdClient> {
    const client = new BotdClient();
    await client.open(opts);
    return client;
  }

  private async open(opts: BotdConnectOptions): Promise<void> {
    if (opts.onEvent) this.eventHandlers.add(opts.onEvent);
    if (opts.onData) this.dataHandlers.add(opts.onData);
    const paths = resolveBotPaths(opts.stateDir);
    const socketPath = opts.socketPath ?? paths.socketPath;
    const tokenFile = opts.tokenFile ?? paths.tokenFile;
    const timeoutMs = opts.connectTimeoutMs ?? 5_000;

    let token: string;
    try {
      token = (await fs.readFile(tokenFile, "utf8")).trim();
    } catch {
      throw new Error(`Unable to read jeo-botd token file at ${tokenFile}`);
    }
    if (!token) {
      throw new Error(`jeo-botd token file is empty at ${tokenFile}`);
    }

    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to jeo-botd socket ${socketPath}`));
      }, timeoutMs);
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once("error", err => {
        clearTimeout(timer);
        reject(new Error(`Failed to connect to jeo-botd socket ${socketPath}: ${err.message}`));
      });
    });

    this.socket = socket;
    this.closed = false;

    socket.on("data", (chunk: Buffer) => {
      try {
        const frames = this.decoder.push(chunk);
        for (const frame of frames) {
          if (frame.kind === KIND_EVT_DATA) {
            for (const handler of this.dataHandlers) {
              try {
                handler(frame.payload);
              } catch {
                /* data handler errors must not break framing */
              }
            }
            continue;
          }
          if (frame.kind === KIND_CMD_JSON || frame.kind === KIND_EVT_JSON) {
            const rawText = frame.payload.toString("utf8");
            const parsed = JSON.parse(rawText) as Record<string, unknown>;
            // jeo-botd's SharedWriter sends both RPC responses and async events using KIND_EVT_JSON.
            if (parsed && typeof parsed === "object" && (parsed.type === "response" || (typeof parsed.ok === "boolean" && parsed.id !== undefined))) {
              const resp = parseRpcResponse(rawText);
              const entry = this.pending.get(resp.id);
              if (!entry) continue;
              this.pending.delete(resp.id);
              clearTimeout(entry.timer);
              if (resp.ok) entry.resolve(resp.result);
              else entry.reject(new Error(formatRpcError(resp.error)));
            } else {
              const evt = parseEventEnvelope(rawText);
              for (const handler of this.eventHandlers) {
                try {
                  handler(evt);
                } catch {
                  /* event handler errors must not break framing */
                }
              }
            }
          }
        }
      } catch (err) {
        this.failAll(err instanceof Error ? err : new Error(String(err)));
        socket.destroy();
      }
    });

    socket.on("error", err => {
      this.failAll(err);
    });

    socket.on("close", () => {
      this.closed = true;
      this.socket = null;
      this.failAll(new Error("jeo-botd socket closed"));
      for (const handler of this.closeHandlers) {
        try {
          handler();
        } catch {
          /* ignore */
        }
      }
    });

    const helloParams: Record<string, unknown> = {
      protocol: PROTOCOL_VERSION,
      token,
      client: opts.client ?? `jeo-ts:${process.pid}`,
      ...(opts.claimController !== undefined ? { claimController: opts.claimController } : {}),
      ...(opts.handoverId !== undefined ? { handoverId: opts.handoverId } : {}),
      ...(opts.subscribe !== undefined ? { subscribe: opts.subscribe } : {}),
      ...(opts.resumeSeq !== undefined ? { resumeSeq: opts.resumeSeq } : {}),
    };

    try {
      const rawHello = await this.call("hello", helloParams, timeoutMs);
      this._hello = HelloResultSchema.parse(rawHello);
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (!this.socket || this.closed || this.socket.destroyed) {
      return Promise.reject(new Error("jeo-botd client is not connected"));
    }
    const id = `r${this.nextId++}`;
    const frame = encodeJsonCommand(params ? { id, method, params } : { id, method });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`jeo-botd RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
      this.socket!.write(frame, err => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error(`Failed to write RPC '${method}': ${err.message}`));
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sock = this.socket;
    this.socket = null;
    this.failAll(new Error("jeo-botd client closed"));
    if (!sock || sock.destroyed) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        sock.destroy();
        resolve();
      }, 500);
      sock.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      sock.end();
    });
  }
}

export async function readPidFile(pidFile: string): Promise<{ pid: number; startIdentity?: string } | null> {
  let raw: string;
  try {
    raw = (await fs.readFile(pidFile, "utf8")).trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const pid = Number.parseInt(raw, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid } : null;
  }
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; startIdentity?: unknown };
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        ...(typeof parsed.startIdentity === "string" ? { startIdentity: parsed.startIdentity } : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify a PID actually belongs to `jeo-botd` before signaling it,
 * preventing accidental termination of a reused PID.
 */
export function verifyPidIsBotd(pid: number, expectedStartIdentity?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) return false;
  if (process.platform === "win32") return false;
  try {
    const comm = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const base = path.basename(comm);
    if (base !== "jeo-botd") return false;
    if (expectedStartIdentity && process.platform === "linux" && !expectedStartIdentity.includes(":")) {
      const stat = fsSync.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return false;
      const startTime = stat.slice(closeParen + 1).trim().split(/\s+/)[19];
      if (!startTime || startTime !== expectedStartIdentity) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function probeBotd(
  stateDir?: string,
  timeoutMs = 2_000,
  opts: { repoRoot?: string; env?: Record<string, string | undefined> } = {},
): Promise<{
  running: boolean;
  paths: BotPaths;
  binary: ResolvedBotdBinary | null;
  pid?: number;
  hello?: HelloResult;
  status?: BotdStatus;
  error?: string;
}> {
  const paths = resolveBotPaths(stateDir);
  const binary = resolveBotdBinary({ repoRoot: opts.repoRoot, env: opts.env });
  if (!fsSync.existsSync(paths.socketPath) || !fsSync.existsSync(paths.tokenFile)) {
    const pidInfo = await readPidFile(paths.pidFile);
    return {
      running: false,
      paths,
      binary,
      ...(pidInfo && isPidAlive(pidInfo.pid) ? { pid: pidInfo.pid } : {}),
    };
  }
  let client: BotdClient | undefined;
  try {
    client = await BotdClient.connect({
      stateDir: paths.stateDir,
      client: `jeo-probe:${process.pid}`,
      connectTimeoutMs: timeoutMs,
    });
    const status = await client.call<BotdStatus>("status", undefined, timeoutMs);
    return {
      running: true,
      paths,
      binary,
      pid: client.hello?.pid ?? status.pid,
      hello: client.hello,
      status,
    };
  } catch (err) {
    return {
      running: false,
      paths,
      binary,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await client?.close();
  }
}

export interface EnsureBotdResult {
  running: boolean;
  runtime: "rust-botd" | "ts-fallback";
  reused?: boolean;
  binary: ResolvedBotdBinary | null;
  paths: BotPaths;
  pid?: number;
  status?: BotdStatus;
  reason?: string;
}

export async function ensureBotdRunning(opts: {
  stateDir?: string;
  timeoutMs?: number;
  repoRoot?: string;
  env?: Record<string, string | undefined>;
} = {}): Promise<EnsureBotdResult> {
  const paths = resolveBotPaths(opts.stateDir);
  const binary = resolveBotdBinary({ repoRoot: opts.repoRoot, env: opts.env });

  const existing = await probeBotd(paths.stateDir, 1_500, { repoRoot: opts.repoRoot, env: opts.env });
  if (existing.running) {
    return {
      running: true,
      runtime: "rust-botd",
      reused: true,
      binary,
      paths,
      pid: existing.pid,
      status: existing.status,
    };
  }

  if (!binary) {
    return {
      running: false,
      runtime: "ts-fallback",
      binary: null,
      paths,
      reason: "jeo-botd binary not found (run `jeo bot build` or set JEO_BOTD_PATH)",
    };
  }

  await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 });

  const logFd = fsSync.openSync(paths.logFile, "a", 0o600);
  try {
    const args = [
      "--socket",
      paths.socketPath,
      "--token-file",
      paths.tokenFile,
      "--pid-file",
      paths.pidFile,
      "--state-dir",
      paths.stateDir,
      "--fleet",
      paths.fleetFile,
    ];
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.env ?? process.env)) {
      if (v !== undefined) childEnv[k] = v;
    }
    const child = Bun.spawn([binary.path, ...args], {
      env: childEnv,
      stdin: "ignore",
      stdout: logFd,
      stderr: logFd,
      detached: true,
    });
    child.unref();
  } finally {
    fsSync.closeSync(logFd);
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 8_000);
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const check = await probeBotd(paths.stateDir, 1_000, { repoRoot: opts.repoRoot, env: opts.env });
    if (check.running) {
      return {
        running: true,
        runtime: "rust-botd",
        reused: false,
        binary,
        paths,
        pid: check.pid,
        status: check.status,
      };
    }
    lastError = check.error;
  }

  return {
    running: false,
    runtime: "rust-botd",
    binary,
    paths,
    reason: lastError ?? `Timed out waiting for jeo-botd readiness (see ${paths.logFile})`,
  };
}

export async function stopBotd(opts: {
  stateDir?: string;
  graceMs?: number;
} = {}): Promise<{ stopped: boolean; method: "rpc" | "sigterm" | "sigkill" | "not-running"; detail: string }> {
  const paths = resolveBotPaths(opts.stateDir);
  const graceMs = opts.graceMs ?? 3_000;
  let knownPid: number | undefined;

  let client: BotdClient | undefined;
  try {
    client = await BotdClient.connect({
      stateDir: paths.stateDir,
      client: `jeo-stop:${process.pid}`,
      connectTimeoutMs: 1_500,
    });
    knownPid = client.hello?.pid;
    await client.call("shutdown", undefined, 2_000).catch(() => undefined);
  } catch {
    /* daemon may not accept RPC; try PID-verified fallback below */
  } finally {
    await client?.close();
  }

  const pidInfo = await readPidFile(paths.pidFile);
  const pid = knownPid ?? pidInfo?.pid;

  if (pid && !isPidAlive(pid)) {
    return { stopped: true, method: knownPid ? "rpc" : "not-running", detail: `jeo-botd (pid=${pid}) exited` };
  }

  if (knownPid) {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && isPidAlive(knownPid)) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!isPidAlive(knownPid)) {
      return { stopped: true, method: "rpc", detail: `jeo-botd (pid=${knownPid}) shut down cleanly via RPC` };
    }
  }

  if (!pid || !isPidAlive(pid)) {
    return { stopped: true, method: "not-running", detail: "jeo-botd is not running" };
  }

  if (!verifyPidIsBotd(pid, pidInfo?.startIdentity)) {
    return {
      stopped: false,
      method: "not-running",
      detail: `Refusing to signal pid=${pid}: process command does not verify as jeo-botd`,
    };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { stopped: true, method: "sigterm", detail: `jeo-botd (pid=${pid}) already exited` };
  }

  const termDeadline = Date.now() + 2_000;
  while (Date.now() < termDeadline && isPidAlive(pid)) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!isPidAlive(pid)) {
    return { stopped: true, method: "sigterm", detail: `jeo-botd (pid=${pid}) stopped via SIGTERM` };
  }

  if (verifyPidIsBotd(pid, pidInfo?.startIdentity)) {
    try {
      process.kill(pid, "SIGKILL");
      return { stopped: true, method: "sigkill", detail: `jeo-botd (pid=${pid}) killed via SIGKILL` };
    } catch {
      return { stopped: true, method: "sigkill", detail: `jeo-botd (pid=${pid}) already exited` };
    }
  }

  return { stopped: false, method: "not-running", detail: `PID ${pid} changed identity before SIGKILL` };
}
