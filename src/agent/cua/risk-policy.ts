/**
 * Tiered Computer Use risk policy, rolling line-buffer anti-smuggling,
 * destructive hotkey denylist, secure-input probe, and audit-log secret redaction.
 */
import * as crypto from "node:crypto";
import * as os from "node:os";

export type RiskTier = 0 | 1 | 2;

export const HIGH_RISK_APPS: ReadonlySet<string> = new Set([
  "terminal",
  "iterm2",
  "iterm",
  "ghostty",
  "wezterm",
  "warp",
  "alacritty",
  "kitty",
  "hyper",
  "securityagent",
  "keychain access",
  "1password",
  "bitwarden",
  "keepassxc",
  "coreservicesuiagent",
  "system settings",
  "system preferences",
]);

export const SECURITY_CREDENTIAL_APPS: ReadonlySet<string> = new Set([
  "securityagent",
  "keychain access",
  "1password",
  "bitwarden",
  "keepassxc",
  "coreservicesuiagent",
]);

const TERMINAL_APPS: ReadonlySet<string> = new Set([
  "terminal",
  "iterm2",
  "iterm",
  "ghostty",
  "wezterm",
  "warp",
  "alacritty",
  "kitty",
  "hyper",
]);

export const DESTRUCTIVE_HOTKEYS: ReadonlySet<string> = new Set([
  "cmd+q",
  "cmd+shift+delete",
  "cmd+option+esc",
  "cmd+alt+esc",
  "cmd+shift+q",
  "ctrl+alt+del",
  "ctrl+alt+delete",
  "alt+f4",
  "super+q",
].map(normalizeChord));

const DANGEROUS_TEXT_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i,
  /\bsudo\s+/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=/i,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da)?sh\b/i,
  /\b(?:ba|z|da)?sh\s*<\(\s*(?:curl|wget)\b/i,
  /\bchmod\s+777\b/i,
  /^\s*javascript:/i,
];

const SUBMIT_CHORDS: ReadonlySet<string> = new Set([
  "return",
  "enter",
  "cmd+return",
  "shift+return",
  "ctrl+m",
  "ctrl+j",
]);

const MAX_LINE_BUFFER_CHARS = 512;

export function normalizeChord(rawKey: string): string {
  const parts = rawKey
    .trim()
    .toLowerCase()
    .split("+")
    .map(p => p.trim())
    .filter(Boolean);
  if (rawKey.endsWith("++") || (rawKey.includes("++") && rawKey.trim().toLowerCase() !== "++")) {
    parts.push("+");
  }
  const key = parts.pop() ?? "";
  const modAlias: Record<string, string> = {
    command: "cmd",
    meta: "cmd",
    super: "super",
    win: "super",
    control: "ctrl",
    option: "alt",
    opt: "alt",
  };
  const keyAlias: Record<string, string> = {
    escape: "esc",
    enter: "return",
    backspace: "delete",
    del: "delete",
  };
  const mods = Array.from(new Set(parts.map(m => modAlias[m] ?? m))).sort();
  const normKey = keyAlias[key] ?? key;
  return mods.length ? `${mods.join("+")}+${normKey}` : normKey;
}

export interface RiskDecision {
  allowed: boolean;
  tier: RiskTier;
  reason?: string;
}

export interface RiskContext {
  activeApp?: string;
  windowKey?: string;
  secureInputEnabled?: boolean;
}

function classifyBaseTier(actionName: string): RiskTier {
  if (actionName === "screenshot" || actionName === "wait" || actionName === "screen_info" || actionName === "move" || actionName === "scroll") {
    return 0;
  }
  return 1;
}

function matchesDangerousPayload(text: string): string | null {
  for (const re of DANGEROUS_TEXT_PATTERNS) {
    if (re.test(text)) return `Dangerous command/URL pattern matched (${re.source}).`;
  }
  return null;
}

export class CuaRiskPolicy {
  #recentTypedByWindow = new Map<string, string>();

  clear(): void {
    this.#recentTypedByWindow.clear();
  }

  evaluate(
    action: { action: string; text?: string; key?: string },
    ctx: RiskContext = {},
  ): RiskDecision {
    const baseTier = classifyBaseTier(action.action);
    const isReadOnly = action.action === "screenshot" || action.action === "wait" || action.action === "screen_info";
    if (isReadOnly) return { allowed: true, tier: 0 };

    if (ctx.secureInputEnabled === true) {
      return {
        allowed: false,
        tier: 2,
        reason: "Blocked by risk policy: OS Secure Input (password/credential prompt) is active.",
      };
    }

    const app = (ctx.activeApp ?? "").trim().toLowerCase();
    const windowKey = ctx.windowKey || app || "__default__";

    if (app && SECURITY_CREDENTIAL_APPS.has(app)) {
      return {
        allowed: false,
        tier: 2,
        reason: `Blocked by risk policy: '${ctx.activeApp}' is a protected credential/security application.`,
      };
    }

    if (action.action === "keypress" && typeof action.key === "string") {
      const chord = normalizeChord(action.key);
      if (DESTRUCTIVE_HOTKEYS.has(chord)) {
        return {
          allowed: false,
          tier: 2,
          reason: `Blocked by risk policy: destructive hotkey '${action.key}' (${chord}).`,
        };
      }
      if (SUBMIT_CHORDS.has(chord)) {
        const pending = this.#recentTypedByWindow.get(windowKey) ?? "";
        const dangerous = matchesDangerousPayload(pending);
        if (dangerous) {
          this.#recentTypedByWindow.delete(windowKey);
          return {
            allowed: false,
            tier: 2,
            reason: `Blocked by risk policy (split-payload anti-smuggling): ${dangerous}`,
          };
        }
        this.#recentTypedByWindow.delete(windowKey);
      }
    }

    if (action.action === "type" && typeof action.text === "string") {
      const prev = this.#recentTypedByWindow.get(windowKey) ?? "";
      const combined = prev + action.text;
      const submitsLine = action.text.includes("\n") || action.text.includes("\r");
      const inTerminal = app !== "" && TERMINAL_APPS.has(app);
      const isUrlScheme = /^\s*javascript:/i.test(combined);
      const dangerous = matchesDangerousPayload(combined);

      if (isUrlScheme || (dangerous && (submitsLine || inTerminal))) {
        return {
          allowed: false,
          tier: 2,
          reason: `Blocked by risk policy: ${dangerous ?? "javascript: URL injection blocked."}`,
        };
      }

      if (submitsLine) {
        this.#recentTypedByWindow.delete(windowKey);
      } else {
        this.#recentTypedByWindow.set(windowKey, combined.slice(-MAX_LINE_BUFFER_CHARS));
      }
    }

    return { allowed: true, tier: baseTier };
  }
}

export const cuaRiskPolicy = new CuaRiskPolicy();

export interface SecurityProbeResult {
  secureInputEnabled: boolean;
  activeApp?: string;
  windowKey?: string;
}

/**
 * Best-effort macOS security probe (Secure Input + frontmost app/window PID) in ONE JXA call.
 * Fails open as `{ secureInputEnabled: false }` if unavailable or timed out.
 */
export async function probeMacSecurityContext(platform: NodeJS.Platform = os.platform()): Promise<SecurityProbeResult> {
  if (platform !== "darwin") return { secureInputEnabled: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn(
      [
        "/usr/bin/osascript",
        "-l",
        "JavaScript",
        "-e",
        [
          "ObjC.import('Carbon'); ObjC.import('AppKit');",
          "var sec = Boolean($.IsSecureEventInputEnabled());",
          "var app = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
          "var name = app ? ObjC.unwrap(app.localizedName) : '';",
          "var pid = app ? String(app.processIdentifier) : '';",
          "JSON.stringify({ sec: sec, app: name || '', pid: pid });",
        ].join(" "),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([stdout, , code]) => (code === 0 ? stdout.trim() : ""),
    );
    done.catch(() => {});
    const out = await Promise.race([
      done,
      new Promise<string>(resolve => {
        timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
          resolve("");
        }, 750);
      }),
    ]);
    if (!out) return { secureInputEnabled: false };
    const parsed = JSON.parse(out) as { sec?: boolean; app?: string; pid?: string };
    return {
      secureInputEnabled: parsed.sec === true,
      ...(parsed.app ? { activeApp: parsed.app } : {}),
      ...(parsed.pid ? { windowKey: `${parsed.app ?? "app"}#${parsed.pid}` } : {}),
    };
  } catch {
    return { secureInputEnabled: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probeMacSecureInput(platform: NodeJS.Platform = os.platform()): Promise<boolean> {
  return (await probeMacSecurityContext(platform)).secureInputEnabled;
}

/**
 * Scrub any plaintext `text` values (from `action` or nested `batch.actions[]`) out of an error
 * string before writing audit/ops logs, unless `JEO_COMPUTER_AUDIT_PLAINTEXT=1`.
 */
export function scrubSecretsFromError(
  error: string | undefined,
  action: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!error || env.JEO_COMPUTER_AUDIT_PLAINTEXT === "1") return error;
  const secrets: string[] = [];
  const collect = (node: unknown) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text.length >= 4) secrets.push(rec.text);
    if (Array.isArray(rec.actions)) rec.actions.forEach(collect);
  };
  collect(action);
  let out = error;
  for (const s of secrets) {
    if (out.includes(s)) out = out.replaceAll(s, "[redacted]");
  }
  return out;
}

/**
 * Redact `text` fields recursively in computer actions (including `batch.actions[]`)
 * before writing `.jeo/computer-audit.jsonl`, unless `JEO_COMPUTER_AUDIT_PLAINTEXT=1`.
 */
export function redactActionForAudit(
  action: unknown,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  if (env.JEO_COMPUTER_AUDIT_PLAINTEXT === "1") return action;
  if (!action || typeof action !== "object" || Array.isArray(action)) return action;

  const src = action as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (typeof src.text === "string") {
    out.text = {
      redacted: true,
      textLen: src.text.length,
      sha256Prefix: crypto.createHash("sha256").update(src.text, "utf8").digest("hex").slice(0, 12),
    };
  }
  if (Array.isArray(src.actions)) {
    out.actions = src.actions.map(sub => redactActionForAudit(sub, env));
  }
  return out;
}
