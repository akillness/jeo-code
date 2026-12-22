/**
 * `/bot` slash command handler for the interactive `jeo` TUI.
 * Quote-aware argument parsing matching `src/commands/launch/orch-slash.ts`.
 */

import { executeBotAction } from "../bot";

export interface BotSlashResult {
  lines: string[];
}

export interface BotSlashOptions {
  stateDir?: string;
  cwd?: string;
  onAttach?: (opts: { botId?: string; acknowledgeFullControl: boolean }) => Promise<string[]>;
  onDetach?: () => Promise<string[]>;
}

export function splitBotSlashArgs(rest: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

export async function runBotSlash(
  input: string,
  opts: BotSlashOptions = {},
): Promise<BotSlashResult> {
  const rest = input.slice("/bot".length).trim();
  const args = splitBotSlashArgs(rest);
  const sub = (args[0] ?? "status").toLowerCase();

  // Never block the interactive TUI with foreground `serve`.
  if (sub === "serve") {
    return {
      lines: [
        "Foreground `serve` cannot run inside the interactive TUI.",
        "Use `/bot attach [<id>] --allow-full-control` to attach this live session, or run `jeo bot serve` in a dedicated terminal.",
      ],
    };
  }

  if (sub === "attach") {
    const tail = args.slice(1);
    const hasAck = tail.includes("--allow-full-control");
    const botId = tail.find(t => !t.startsWith("--"));
    if (!hasAck) {
      return {
        lines: [
          "Usage: /bot attach [<id>] --allow-full-control",
          "Attaching a remote bot grants allowlisted Discord users access to this active session's tools and approval policy.",
        ],
      };
    }
    if (!opts.onAttach) {
      return {
        lines: ["Bot live attach is only available inside an active interactive `jeo` session."],
      };
    }
    try {
      const lines = await opts.onAttach({ botId, acknowledgeFullControl: true });
      return { lines };
    } catch (err) {
      return { lines: [`Error: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }

  if (sub === "detach") {
    if (!opts.onDetach) {
      return { lines: ["No active bot bridge attached in this context."] };
    }
    try {
      const lines = await opts.onDetach();
      return { lines };
    } catch (err) {
      return { lines: [`Error: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }

  try {
    const res = await executeBotAction(args, {
      stateDir: opts.stateDir,
      cwd: opts.cwd,
      prefix: "/bot",
    });
    return { lines: res.lines };
  } catch (err) {
    return { lines: [`Error: ${err instanceof Error ? err.message : String(err)}`] };
  }
}
