/**
 * Strict schema for per-bot MCP tool servers (`<botsHome>/<slug>/tools.json`).
 *
 * Inline secrets, URL userinfo, and credential query params are strictly rejected.
 * Secrets are stored ONLY in `<botsHome>/<slug>/secrets/<credId>` (mode 0600) or
 * passed as environment variable names (`envRefs`).
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { isEnoent } from "../messenger/types";
import { botDir, botSecretsDir, writePrivateFileAtomic } from "./store";
import { redactBotText } from "./redact";
import { assertNoRawBotSecrets } from "./types";

export const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CRED_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const RESERVED_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "find",
  "search",
  "ls",
  "jeox",
  "done",
  "task",
  "eval",
  "todo",
  "subagent",
  "job",
  "monitor",
  "irc",
  "goal",
  "approve",
  "computer",
  "sandbox_request",
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "access_token",
  "auth",
  "authorization",
]);

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function assertCleanMcpUrl(rawUrl: string, opts: { hasSecretHeaders?: boolean } = {}): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`MCP HTTP URL must use http:// or https:// (got ${parsed.protocol}).`);
  }
  if (opts.hasSecretHeaders && parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`MCP HTTP URL with headerSecretRefs must use https:// for non-loopback host '${parsed.hostname}'.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("MCP HTTP URL must not contain embedded userinfo credentials.");
  }
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      throw new Error(`MCP HTTP URL must not contain credential query parameter '${key}'. Use headerSecretRefs instead.`);
    }
  }
  return parsed.toString();
}

export const StdioMcpServerSchema = z
  .object({
    enabled: z.boolean().default(true),
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    envRefs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).optional(),
    secretRefs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(CRED_ID_RE)).optional(),
  })
  .strict();

export const HttpMcpServerSchema = z
  .object({
    enabled: z.boolean().default(true),
    transport: z.literal("http"),
    url: z.string().url().refine(u => {
      assertCleanMcpUrl(u);
      return true;
    }),
    headerSecretRefs: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().regex(CRED_ID_RE)).optional(),
  })
  .strict();

export const McpServerEntrySchema = z.discriminatedUnion("transport", [
  StdioMcpServerSchema,
  HttpMcpServerSchema,
]);

export type McpServerEntry = z.infer<typeof McpServerEntrySchema>;

export const BotToolsFileSchema = z
  .object({
    version: z.literal(1).default(1),
    servers: z.record(z.string(), McpServerEntrySchema).default({}),
  })
  .strict()
  .superRefine((data, ctx) => {
    for (const [name, entry] of Object.entries(data.servers)) {
      if (!MCP_SERVER_NAME_RE.test(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid MCP server name '${name}' (expected /^[a-z0-9][a-z0-9_-]{0,31}$/).`,
        });
      }
      if (RESERVED_TOOL_NAMES.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `MCP server name '${name}' collides with a built-in jeo tool.`,
        });
      }
      if (entry.transport === "http" && entry.headerSecretRefs && Object.keys(entry.headerSecretRefs).length > 0) {
        try {
          assertCleanMcpUrl(entry.url, { hasSecretHeaders: true });
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  });

export type BotToolsFile = z.infer<typeof BotToolsFileSchema>;

export function botToolsFilePath(botsHome: string, slug: string): string {
  return path.join(botDir(botsHome, slug), "tools.json");
}

const REF_MAP_KEYS = new Set(["envRefs", "secretRefs", "headerSecretRefs"]);

function assertNoRawToolsSecrets(value: unknown, where: string): void {
  if (!value || typeof value !== "object") return;
  const root = value as Record<string, unknown>;
  if (root.servers && typeof root.servers === "object" && !Array.isArray(root.servers)) {
    const sanitizedServers: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(root.servers as Record<string, unknown>)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
          if (REF_MAP_KEYS.has(k)) {
            if (v && typeof v === "object" && !Array.isArray(v)) {
              for (const [rk, rv] of Object.entries(v as Record<string, unknown>)) {
                if (typeof rv !== "string" || !CRED_ID_RE.test(rv)) {
                  throw new Error(`Refusing non-reference value in ${where} servers.${name}.${k}.${rk}; pass a secret file id or env var name only.`);
                }
              }
            }
            continue;
          }
          if (k === "args" && Array.isArray(v)) {
            const joined = v.map(String).join(" ");
            const red = redactBotText(joined);
            if (red.redactedLines > 0 || red.droppedKeyBlocks > 0 || red.scrubbedUrls > 0) {
              throw new Error(`Refusing potential inline secret inside ${where} servers.${name}.args; use secretRefs or envRefs instead.`);
            }
          }
          copy[k] = v;
        }
        sanitizedServers[name] = copy;
      } else {
        sanitizedServers[name] = entry;
      }
    }
    assertNoRawBotSecrets({ ...root, servers: sanitizedServers }, where);
    return;
  }
  assertNoRawBotSecrets(value, where);
}

export async function loadBotToolsFile(botsHome: string, slug: string): Promise<BotToolsFile> {
  const filePath = botToolsFilePath(botsHome, slug);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return { version: 1, servers: {} };
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  assertNoRawToolsSecrets(parsed, filePath);
  return BotToolsFileSchema.parse(parsed);
}

export async function saveBotToolsFile(botsHome: string, slug: string, config: BotToolsFile): Promise<string> {
  assertNoRawToolsSecrets(config, "tools.json");
  const validated = BotToolsFileSchema.parse(config);
  const filePath = botToolsFilePath(botsHome, slug);
  await writePrivateFileAtomic(filePath, JSON.stringify(validated, null, 2) + "\n");
  return filePath;
}

export async function writeBotSecret(botsHome: string, slug: string, credId: string, value: string): Promise<string> {
  if (!CRED_ID_RE.test(credId)) throw new Error(`Invalid secret reference id '${credId}'.`);
  const dir = botSecretsDir(botsHome, slug);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, credId);
  await writePrivateFileAtomic(target, value);
  return target;
}

/**
 * Strictly resolve a per-bot secret file, preventing path traversal or symlinks
 * from escaping `<botsHome>/<slug>/secrets/`.
 */
export async function readBotSecret(botsHome: string, slug: string, credId: string): Promise<string> {
  if (!CRED_ID_RE.test(credId)) {
    throw new Error(`Invalid secret reference id '${credId}'.`);
  }
  const root = botSecretsDir(botsHome, slug);
  const rootReal = fsSync.realpathSync(root);
  const candidate = path.join(rootReal, credId);
  const candidateReal = fsSync.realpathSync(candidate);
  const rel = path.relative(rootReal, candidateReal);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Secret reference '${credId}' escapes bot '${slug}' secrets directory.`);
  }
  return (await fs.readFile(candidateReal, "utf8")).trim();
}
