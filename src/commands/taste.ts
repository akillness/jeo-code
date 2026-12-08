/**
 * `jeo taste` — Manage `.jeo/taste.md`, rejection/decision logs, implicit rule extraction,
 * and no-rewrite two-stage Editor Critic review.
 */

import * as fs from "node:fs/promises";
import chalk from "chalk";
import {
  extractHiddenRules,
  initTasteFile,
  loadDecisionEvents,
  loadTasteFile,
  recordDecisionEvent,
  runTwoStageTasteGate,
  tasteFilePath,
} from "../agent/self-improve";

function printTasteHelp(): void {
  console.log(`
${chalk.bold("jeo taste")} — Taste Criteria, Rejection Log & Editor Critic

${chalk.bold("USAGE:")}
  jeo taste init [--overwrite] [--json]
  jeo taste show [--json]
  jeo taste log <approve|reject|modify> "<reason>" [--quote "<text>"] [--rule "<rule>"] [--skill <name>] [--json]
  jeo taste extract [--limit 20] [--json]
  jeo taste review (--file <path> | --text "<text>") [--task "<task>"] [--force-llm] [--json]
`);
}

function getFlag(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag && args[i + 1]) return args[i + 1];
    if (a.startsWith(flag + "=")) return a.slice(flag.length + 1);
  }
  return undefined;
}

export async function runTasteCommand(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    printTasteHelp();
    return;
  }

  const isJson = args.includes("--json");
  const cwd = process.cwd();
  const sub = args[0]!;

  if (sub === "init") {
    const res = await initTasteFile(cwd, { overwrite: args.includes("--overwrite") });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        res.created
          ? `Created ${res.filePath}`
          : `Already exists: ${res.filePath} (pass --overwrite to replace)`,
      );
    }
    return;
  }

  if (sub === "show") {
    const [taste, decisions] = await Promise.all([
      loadTasteFile(cwd),
      loadDecisionEvents(cwd, 20),
    ]);
    if (isJson) {
      console.log(JSON.stringify({ path: tasteFilePath(cwd), taste, recentDecisions: decisions }, null, 2));
    } else {
      console.log(taste ?? `(No ${tasteFilePath(cwd)} yet. Run 'jeo taste init'.)`);
      if (decisions.length > 0) {
        console.log(`\nRecent decisions (${decisions.length}):`);
        for (const d of decisions.slice(-5)) {
          console.log(`  - [${d.decision}] ${d.reason} (${d.timestamp})`);
        }
      }
    }
    return;
  }

  if (sub === "log") {
    const dec = args[1];
    const reason = args[2];
    if ((dec !== "approve" && dec !== "reject" && dec !== "modify") || !reason) {
      console.error("Usage: jeo taste log <approve|reject|modify> \"<reason>\"");
      process.exitCode = 1;
      return;
    }
    const entry = await recordDecisionEvent(cwd, {
      decision: dec,
      source: "cli",
      reason,
      quote: getFlag(args, "--quote"),
      violatedRule: getFlag(args, "--rule"),
      skill: getFlag(args, "--skill"),
    });
    if (isJson) console.log(JSON.stringify(entry, null, 2));
    else console.log(`Logged ${entry.decision} (${entry.id}): ${entry.reason}`);
    return;
  }

  if (sub === "extract") {
    const limitRaw = Number.parseInt(getFlag(args, "--limit") ?? "20", 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 20;
    const res = await extractHiddenRules(cwd, { limit });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Analyzed ${res.decisionsAnalyzed} decision(s); extracted ${res.rules.length} rule(s):`);
      for (const r of res.rules) {
        console.log(`  - [${r.category}] ${r.rule} (evidence: ${r.evidenceIds.join(", ")})`);
      }
    }
    return;
  }

  if (sub === "review") {
    const fileArg = getFlag(args, "--file");
    const textArg = getFlag(args, "--text");
    let output = textArg ?? "";
    if (!output && fileArg) {
      output = await fs.readFile(fileArg, "utf-8");
    }
    if (!output.trim()) {
      console.error("Usage: jeo taste review (--file <path> | --text \"<text>\")");
      process.exitCode = 1;
      return;
    }
    const res = await runTwoStageTasteGate({
      cwd,
      output,
      task: getFlag(args, "--task"),
      forceLlmEditor: args.includes("--force-llm"),
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Verdict: ${res.verdict} (stage=${res.stage}, judge=${res.judgeModel})`);
      console.log(`Summary: ${res.summary}`);
      for (const v of res.violations) {
        console.log(`  - Rule: ${v.rule}\n    Quote: "${v.quote}"\n    Reason: ${v.reason}`);
      }
    }
    return;
  }

  printTasteHelp();
  process.exitCode = 1;
}
