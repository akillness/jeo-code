/**
 * `jeo eval-suite` — Binary PASS/FAIL evaluation suites, blind A/B comparison,
 * and Karpathy-style single-file skill ratchet with holdout generalization.
 */

import * as fs from "node:fs/promises";
import chalk from "chalk";
import {
  addEvalCase,
  initEvalSuite,
  runBlindABComparison,
  runEvalSuite,
  runSkillEvalRatchet,
} from "../agent/self-improve";

function printEvalSuiteHelp(): void {
  console.log(`
${chalk.bold("jeo eval-suite")} — Binary PASS/FAIL Eval Suite & Karpathy Skill Ratchet

${chalk.bold("USAGE:")}
  jeo eval-suite init <skill> [--overwrite] [--json]
  jeo eval-suite add-case <skill> --id <caseId> --input "<text>" --great "<text>" [--notes "<text>"] [--holdout] [--json]
  jeo eval-suite run <skill> [--runs 3] [--holdout] [--json]
  jeo eval-suite ratchet <skill> [--max 20] [--target 0.95] [--runs 1] [--json]
  jeo eval-suite ab <skill> --a <fileA> --b <fileB> [--input "<task>"] [--json]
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

export async function runEvalSuiteCommand(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    printEvalSuiteHelp();
    return;
  }

  const isJson = args.includes("--json");
  const cwd = process.cwd();
  const sub = args[0]!;
  const skill = args[1];

  if (sub === "init") {
    if (!skill) {
      console.error("Usage: jeo eval-suite init <skill>");
      process.exitCode = 1;
      return;
    }
    const res = await initEvalSuite(cwd, skill, { overwriteGrader: args.includes("--overwrite") });
    if (isJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Initialized eval suite for '${skill}' at ${res.dir}`);
    return;
  }

  if (sub === "add-case") {
    const caseId = getFlag(args, "--id") ?? `case-${Date.now()}`;
    const input = getFlag(args, "--input") ?? "";
    const great = getFlag(args, "--great") ?? "";
    if (!skill || !input.trim()) {
      console.error("Usage: jeo eval-suite add-case <skill> --id <id> --input \"<text>\" --great \"<text>\"");
      process.exitCode = 1;
      return;
    }
    const res = await addEvalCase(cwd, skill, {
      caseId,
      input,
      great,
      notes: getFlag(args, "--notes"),
      holdout: args.includes("--holdout"),
    });
    if (isJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Added eval case '${caseId}' at ${res.dir}`);
    return;
  }

  if (sub === "run") {
    if (!skill) {
      console.error("Usage: jeo eval-suite run <skill>");
      process.exitCode = 1;
      return;
    }
    const runsRaw = Number.parseInt(getFlag(args, "--runs") ?? "3", 10);
    const res = await runEvalSuite(cwd, skill, {
      runsPerCase: Number.isFinite(runsRaw) && runsRaw > 0 ? runsRaw : 3,
      includeHoldout: args.includes("--holdout"),
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Eval '${skill}': ${(res.passRate * 100).toFixed(1)}% (${res.passedCases}/${res.totalCases} unanimous across ${res.runsPerCase}x runs; judge=${res.judge.judgeProvider}/${res.judge.model})`,
      );
      if (res.holdout) {
        console.log(
          `Holdout: ${(res.holdout.passRate * 100).toFixed(1)}% (${res.holdout.passedCases}/${res.holdout.totalCases})`,
        );
      }
    }
    return;
  }

  if (sub === "ratchet") {
    if (!skill) {
      console.error("Usage: jeo eval-suite ratchet <skill>");
      process.exitCode = 1;
      return;
    }
    const maxRaw = Number.parseInt(getFlag(args, "--max") ?? "20", 10);
    const targetRaw = Number.parseFloat(getFlag(args, "--target") ?? "0.95");
    const runsRaw = Number.parseInt(getFlag(args, "--runs") ?? "1", 10);
    const res = await runSkillEvalRatchet(cwd, skill, {
      maxIterations: Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 20,
      targetPassRate: Number.isFinite(targetRaw) ? targetRaw : 0.95,
      runsPerCase: Number.isFinite(runsRaw) && runsRaw > 0 ? runsRaw : 1,
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Ratchet '${skill}': ${(res.initialPassRate * 100).toFixed(1)}% -> ${(res.finalPassRate * 100).toFixed(1)}% in ${res.roundsRun} round(s); holdout=${res.holdoutPassRate !== null ? (res.holdoutPassRate * 100).toFixed(1) + "%" : "n/a"}`,
      );
      console.log(`Log: ${res.logPath}`);
    }
    return;
  }

  if (sub === "ab") {
    const fileA = getFlag(args, "--a");
    const fileB = getFlag(args, "--b");
    if (!fileA || !fileB) {
      console.error("Usage: jeo eval-suite ab <skill> --a <fileA> --b <fileB>");
      process.exitCode = 1;
      return;
    }
    const [outputA, outputB] = await Promise.all([
      fs.readFile(fileA, "utf-8"),
      fs.readFile(fileB, "utf-8"),
    ]);
    const res = await runBlindABComparison({
      input: getFlag(args, "--input") ?? `Blind A/B comparison for ${skill ?? "output"}`,
      outputA,
      outputB,
    });
    if (isJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Blind A/B winner: ${res.winner} — ${res.reason}`);
    return;
  }

  printEvalSuiteHelp();
  process.exitCode = 1;
}
