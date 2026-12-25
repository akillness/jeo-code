/**
 * Tiered Computer Use risk policy, rolling line-buffer anti-smuggling,
 * destructive hotkey denylist, bundle-ID matching, secure-input probe,
 * and per-session HMAC audit-log secret redaction.
 */
import * as crypto from "node:crypto";
import * as os from "node:os";

export type RiskTier = 0 | 1 | 2;

export const DEFAULT_SECURITY_PROBE_TIMEOUT_MS = 2_000;
const SESSION_AUDIT_HMAC_KEY = crypto.randomBytes(32);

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
  "passwords",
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
  "passwords",
  "1password",
  "bitwarden",
  "keepassxc",
  "coreservicesuiagent",
]);

export const SECURITY_CREDENTIAL_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.securityagent",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.apple.coreservices.uiagent",
  "com.agilebits.onepassword7",
  "com.1password.1password",
  "com.bitwarden.desktop",
  "org.keepassxc.keepassxc",
]);

export const TERMINAL_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "com.mitchellh.ghostty",
  "com.github.wez.wezterm",
  "dev.warp.warp-stable",
  "dev.warp.warp-preview",
  "org.alacritty",
  "io.alacritty",
  "net.kovidgoyal.kitty",
  "co.zeit.hyper",
]);

export const HIGH_RISK_SETTINGS_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.systempreferences",
  "com.apple.systemsettings",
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

const RAW_DESTRUCTIVE_HOTKEYS = [
  "cmd+q",
  "ctrl+cmd+q",
  "cmd+shift+delete",
  "cmd+option+esc",
  "cmd+alt+esc",
  "cmd+shift+q",
  "ctrl+alt+del",
  "ctrl+alt+delete",
  "alt+f4",
  "super+q",
  "super+shift+q",
  "super+alt+esc",
  "super+shift+delete",
] as const;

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

const MAX_LINE_BUFFER_CHARS = 512;

export function normalizeChord(rawKey: string, platform: NodeJS.Platform = os.platform()): string {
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
    super: platform === "darwin" ? "cmd" : "super",
    win: platform === "darwin" ? "cmd" : "super",
    control: "ctrl",
    option: "alt",
    opt: "alt",
  };
  const keyAlias: Record<string, string> = {
    escape: "esc",
    enter: "return",
    "num-enter": "return",
    "kp-enter": "return",
    kp_enter: "return",
    numpadenter: "return",
    backspace: "delete",
    del: "delete",
  };
  const mods = Array.from(
    new Set(
      parts
        .map(m => modAlias[m] ?? m)
        .filter(m => m !== "fn"),
    ),
  ).sort();
  const normKey = keyAlias[key] ?? key;
  return mods.length ? `${mods.join("+")}+${normKey}` : normKey;
}

export const DESTRUCTIVE_HOTKEYS: ReadonlySet<string> = new Set([
  ...RAW_DESTRUCTIVE_HOTKEYS.map(k => normalizeChord(k, "darwin")),
  ...RAW_DESTRUCTIVE_HOTKEYS.map(k => normalizeChord(k, "linux")),
]);

export function isDestructiveChord(chord: string): boolean {
  if (DESTRUCTIVE_HOTKEYS.has(chord)) return true;
  // Block ANY chord containing `cmd` whose key is `q` (e.g. cmd+alt+q, cmd+alt+shift+q instant logout).
  if (chord.endsWith("+q")) {
    const mods = chord.slice(0, -2).split("+");
    if (mods.includes("cmd")) return true;
  }
  return false;
}

export function isSubmitChord(chord: string): boolean {
  if (chord === "ctrl+m" || chord === "ctrl+j") return true;
  if (chord.endsWith("++")) return false;
  const lastPlus = chord.lastIndexOf("+");
  const finalKey = lastPlus >= 0 ? chord.slice(lastPlus + 1) : chord;
  return finalKey === "return";
}

function printableKeypressChar(rawKey: string, platform: NodeJS.Platform): string | null {
  if (rawKey === " ") return " ";
  const lower = rawKey.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "space") return " ";
  if (lower === "+") return "+";
  const parts = lower.split("+").map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  if (lower.endsWith("++")) {
    const mods = parts.slice(0, -1).map(m => (platform === "darwin" && (m === "super" || m === "win") ? "cmd" : m)).filter(m => m !== "fn");
    return mods.every(m => m === "shift") ? "+" : null;
  }
  const key = parts.pop()!;
  const mods = parts.filter(m => m !== "fn");
  if (mods.some(m => m !== "shift")) return null;
  if (key === "space") return " ";
  if (key.length === 1) return key;
  return null;
}

export interface RiskDecision {
  allowed: boolean;
  tier: RiskTier;
  reason?: string;
}

export interface RiskContext {
  activeApp?: string;
  bundleId?: string;
  windowKey?: string;
  secureInputEnabled?: boolean;
  probeFailed?: boolean;
  probeError?: string;
  platform?: NodeJS.Platform;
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

    // Fail closed for keyboard input when the macOS security probe timed out or errored.
    if (ctx.probeFailed === true && (action.action === "type" || action.action === "keypress")) {
      return {
        allowed: false,
        tier: 2,
        reason: `Blocked by risk policy: OS security probe failed or timed out${ctx.probeError ? ` (${ctx.probeError})` : ""} (failing closed for keyboard input).`,
      };
    }

    if (ctx.secureInputEnabled === true) {
      return {
        allowed: false,
        tier: 2,
        reason: "Blocked by risk policy: OS Secure Input (password/credential prompt) is active.",
      };
    }

    const platform = ctx.platform ?? os.platform();
    const app = (ctx.activeApp ?? "").trim().toLowerCase();
    const bid = (ctx.bundleId ?? "").trim().toLowerCase();
    const windowKey = ctx.windowKey || bid || app || "__default__";

    if ((app && SECURITY_CREDENTIAL_APPS.has(app)) || (bid && SECURITY_CREDENTIAL_BUNDLE_IDS.has(bid))) {
      return {
        allowed: false,
        tier: 2,
        reason: `Blocked by risk policy: '${ctx.bundleId || ctx.activeApp}' is a protected credential/security application.`,
      };
    }

    const inTerminal = (app !== "" && TERMINAL_APPS.has(app)) || (bid !== "" && TERMINAL_BUNDLE_IDS.has(bid));
    const isHighRiskSettings =
      !inTerminal &&
      ((app !== "" && HIGH_RISK_APPS.has(app)) || (bid !== "" && HIGH_RISK_SETTINGS_BUNDLE_IDS.has(bid)));
    if (isHighRiskSettings && baseTier >= 1) {
      return {
        allowed: false,
        tier: 2,
        reason: `Blocked by risk policy: '${ctx.bundleId || ctx.activeApp}' is a protected high-risk system application.`,
      };
    }

    if (action.action === "keypress" && typeof action.key === "string") {
      const chord = normalizeChord(action.key, platform);
      if (isDestructiveChord(chord)) {
        return {
          allowed: false,
          tier: 2,
          reason: `Blocked by risk policy: destructive hotkey '${action.key}' (${chord}).`,
        };
      }
      if (isSubmitChord(chord)) {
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
      } else {
        const ch = printableKeypressChar(action.key, platform);
        if (ch !== null) {
          const prev = this.#recentTypedByWindow.get(windowKey) ?? "";
          const combined = prev + ch;
          const isUrlScheme = /^\s*javascript:/i.test(combined);
          const dangerous = matchesDangerousPayload(combined);
          if (isUrlScheme || (dangerous && inTerminal)) {
            return {
              allowed: false,
              tier: 2,
              reason: `Blocked by risk policy: ${dangerous ?? "javascript: URL injection blocked."}`,
            };
          }
          this.#recentTypedByWindow.set(windowKey, combined.slice(-MAX_LINE_BUFFER_CHARS));
        }
      }
    }

    if (action.action === "type" && typeof action.text === "string") {
      const prev = this.#recentTypedByWindow.get(windowKey) ?? "";
      const combined = prev + action.text;
      const submitsLine = action.text.includes("\n") || action.text.includes("\r");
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
  bundleId?: string;
  windowKey?: string;
  probeFailed?: boolean;
  probeError?: string;
}

/**
 * macOS security probe (Secure Input + frontmost app localizedName, bundleIdentifier, PID)
 * in ONE JXA call. Reports `probeFailed: true` on timeout/error so callers fail closed for keyboard input.
 */
export async function probeMacSecurityContext(
  platform: NodeJS.Platform = os.platform(),
  opts?: { timeoutMs?: number },
): Promise<SecurityProbeResult> {
  if (platform !== "darwin") return { secureInputEnabled: false };
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SECURITY_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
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
          "var bid = app && app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : '';",
          "var pid = app ? String(app.processIdentifier) : '';",
          "JSON.stringify({ sec: sec, app: name || '', bundleId: bid || '', pid: pid });",
        ].join(" "),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([stdout, stderr, code]) => ({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() }),
    );
    done.catch(() => {});
    const res = await Promise.race([
      done,
      new Promise<{ ok: false; stdout: ""; stderr: string }>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
          resolve({ ok: false, stdout: "", stderr: `timed out after ${timeoutMs}ms` });
        }, timeoutMs);
      }),
    ]);
    if (!res.ok || !res.stdout) {
      return {
        secureInputEnabled: false,
        probeFailed: true,
        probeError: res.stderr || (timedOut ? `timed out after ${timeoutMs}ms` : "empty probe output"),
      };
    }
    const parsed = JSON.parse(res.stdout) as { sec?: boolean; app?: string; bundleId?: string; pid?: string };
    return {
      secureInputEnabled: parsed.sec === true,
      ...(parsed.app ? { activeApp: parsed.app } : {}),
      ...(parsed.bundleId ? { bundleId: parsed.bundleId } : {}),
      ...(parsed.pid ? { windowKey: `${parsed.bundleId || parsed.app || "app"}#${parsed.pid}` } : {}),
    };
  } catch (err) {
    return {
      secureInputEnabled: false,
      probeFailed: true,
      probeError: err instanceof Error ? err.message : String(err),
    };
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
 * using a per-session random HMAC-SHA256 key before writing `.jeo/computer-audit.jsonl`,
 * unless `JEO_COMPUTER_AUDIT_PLAINTEXT=1`.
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
      hmac: true,
      textLen: src.text.length,
      sha256Prefix: crypto.createHmac("sha256", SESSION_AUDIT_HMAC_KEY).update(src.text, "utf8").digest("hex").slice(0, 12),
    };
  }
  if (Array.isArray(src.actions)) {
    out.actions = src.actions.map(sub => redactActionForAudit(sub, env));
  }
  return out;
}
