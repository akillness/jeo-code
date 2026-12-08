/**
 * `jeo dream` — Nightly Dream Review, Proposal Queue, Progressive Trust Promotion,
 * OKF Memory Health Audit & Recurring Schedule Generator.
 */

import chalk from "chalk";
import {
  auditMemoryHealth,
  decideProposal,
  generateDreamSchedule,
  loadProposals,
  loadTrustState,
  runDreamReview,
} from "../agent/self-improve";

function printDreamHelp(): void {
  console.log(`
${chalk.bold("jeo dream")} — Nightly Dream Review & Compounding Proposal Queue

${chalk.bold("USAGE:")}
  jeo dream run [--days 7] [--auto-apply-trusted] [--json]
  jeo dream list [--status pending|approved|rejected|auto_applied] [--json]
  jeo dream approve <proposalId> [--edited] [--note "<feedback>"] [--json]
  jeo dream reject <proposalId> ["<reason>"] [--json]
  jeo dream trust [--json]
  jeo dream audit [--stale-days 30] [--json]
  jeo dream schedule [--kind launchd|cron|github-actions] [--hour 23] [--minute 0] [--json]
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

export async function runDreamCommand(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    printDreamHelp();
    return;
  }

  const isJson = args.includes("--json");
  const cwd = process.cwd();
  const sub = args[0]!;

  if (sub === "run") {
    const daysRaw = Number.parseInt(getFlag(args, "--days") ?? "7", 10);
    const res = await runDreamReview(cwd, {
      days: Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : 7,
      autoApplyTrusted: args.includes("--auto-apply-trusted"),
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Dream Review (${res.report.date}): ${res.report.proposals.length} proposal(s) generated (pending=${res.pendingCount}, autoApplied=${res.autoAppliedCount})`,
      );
      console.log(`Review digest: ${res.markdownPath}`);
    }
    return;
  }

  if (sub === "list") {
    const statusArg = getFlag(args, "--status");
    const statusFilter =
      statusArg === "pending" ||
      statusArg === "approved" ||
      statusArg === "rejected" ||
      statusArg === "auto_applied"
        ? statusArg
        : undefined;
    const items = await loadProposals(cwd, { status: statusFilter });
    if (isJson) {
      console.log(JSON.stringify(items.map((x) => x.proposal), null, 2));
    } else if (items.length === 0) {
      console.log("No proposals found.");
    } else {
      for (const { proposal: p } of items) {
        console.log(`[${p.status.toUpperCase()}] ${p.id} (${p.category}) -> ${p.title}`);
      }
    }
    return;
  }

  if (sub === "approve" || sub === "reject") {
    const proposalId = args[1];
    if (!proposalId) {
      console.error(`Usage: jeo dream ${sub} <proposalId>`);
      process.exitCode = 1;
      return;
    }
    const feedback = sub === "reject" ? (args[2] && !args[2].startsWith("--") ? args[2] : getFlag(args, "--note")) : getFlag(args, "--note");
    const res = await decideProposal(cwd, {
      proposalId,
      decision: sub,
      edited: args.includes("--edited"),
      feedback,
    });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Proposal ${res.proposal.id} -> ${res.proposal.status} (trust ${res.trustEntry.key}: mode=${res.trustEntry.mode}, streak=${res.trustEntry.consecutiveUneditedApprovals})`,
      );
    }
    return;
  }

  if (sub === "trust") {
    const state = await loadTrustState(cwd);
    if (isJson) {
      console.log(JSON.stringify(state, null, 2));
    } else {
      const entries = Object.values(state);
      if (entries.length === 0) {
        console.log("No progressive trust records yet (all categories start in draft mode).");
      } else {
        for (const e of entries) {
          console.log(
            `${e.key}: mode=${e.mode}, streak=${e.consecutiveUneditedApprovals}/10, approvals=${e.totalApprovals}, rejections=${e.totalRejections}`,
          );
        }
      }
    }
    return;
  }

  if (sub === "audit") {
    const staleRaw = Number.parseInt(getFlag(args, "--stale-days") ?? "30", 10);
    const health = await auditMemoryHealth(cwd, {
      staleDays: Number.isFinite(staleRaw) && staleRaw > 0 ? staleRaw : 30,
    });
    if (isJson) {
      console.log(JSON.stringify(health, null, 2));
    } else {
      console.log(
        `Memory audit: ${health.totalConcepts} concept(s), ${health.stale.length} stale, ${health.oversized.length} oversized, ${health.lint.brokenLinks.length} broken link(s).`,
      );
    }
    return;
  }

  if (sub === "schedule") {
    const rawKind = getFlag(args, "--kind");
    const kind =
      rawKind === "cron" || rawKind === "github-actions" || rawKind === "launchd"
        ? rawKind
        : "launchd";
    const hourRaw = Number.parseInt(getFlag(args, "--hour") ?? "23", 10);
    const minRaw = Number.parseInt(getFlag(args, "--minute") ?? "0", 10);
    const sched = generateDreamSchedule(cwd, {
      kind,
      hour: Number.isFinite(hourRaw) ? hourRaw : 23,
      minute: Number.isFinite(minRaw) ? minRaw : 0,
      autoApplyTrusted: !args.includes("--draft-only"),
    });
    if (isJson) {
      console.log(JSON.stringify(sched, null, 2));
    } else {
      console.log(`# Target: ${sched.suggestedPath}\n${sched.content}`);
    }
    return;
  }

  printDreamHelp();
  process.exitCode = 1;
}
