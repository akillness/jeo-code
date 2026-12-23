import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { callLlm, type Message } from "../agent/loop";
import {
  readWorkflowState,
  writeWorkflowState,
  readGlobalConfig,
  getLocalJeoDir,
  computeContractId,
  computeSourceBoundHash,
  type WorkflowState,
} from "../agent/state";
import { parseSeedAcceptanceCriteria } from "../agent/seed";
import { PlanSchema, normalizePlanShape, parseYaml } from "../agent/plan";
import {
  getSubagentRole,
  subagentSystemPrompt,
  subagentToolset,
  validateSubagentDoneReason,
  resolveSubagentModel,
  resolveSubagentMaxSteps,
} from "../agent/subagents";
import { runAgentLoop } from "../agent/engine";
import { inferTierForModel, tierModelPool, credentialScopeFor, selectFromPool } from "../agent/prompt-router";
import { isRateLimitError } from "../util/retry";
import { MAX_SUBAGENT_REROUTES } from "../agent/task-tool";

/** Round-11 (architect ref 8-Round10Planning #1): the REAL consensus gate. A
 *  read-only critic SUBAGENT (repo access via read/search/find) reviews the
 *  candidate plan and must return an explicit verdict — unlike the drafting
 *  passes, this one can actually BLOCK. Fail-closed: anything but a clean
 *  [OKAY] contract is non-approval. */
export async function runConsensusCriticGate(args: {
  cwd: string;
  seedContent: string;
  plan: string;
  signal?: AbortSignal;
}): Promise<{ verdict: "okay" | "iterate" | "reject" | "unverified"; detail: string }> {
  const role = getSubagentRole("critic")!;
  const config = await readGlobalConfig();
  const initialModel = resolveSubagentModel(role.id, config);
  const maxSteps = resolveSubagentMaxSteps(role.id, config);
  const history: Message[] = [
    { role: "system", content: subagentSystemPrompt(role) },
    {
      role: "user",
      content:
        `Review this implementation plan BEFORE it can be approved for execution.\n\n` +
        `Crystallized spec (seed.yaml):\n${args.seedContent}\n\n` +
        `Proposed plan (YAML — 'jeo team' executes the steps strictly top-to-bottom):\n${args.plan}\n\n` +
        `Verify against the ACTUAL repository (use read/search/find/ls): file targets exist or are sensibly placed, ` +
        `steps are ordered and independently verifiable, and the acceptance criteria are covered. ` +
        `Then call done — your reason MUST start with [OKAY], [ITERATE], or [REJECT] and include a 'Justification:' section.`,
    },
  ];
  // Rate-limit fast fallback (see task-tool.ts's `runSubagentOnce` for the full
  // design doc — same pattern, single-call variant: no fan-out here, so no
  // batch-shared excludedCredentialScopes need apply). A bail-only predicate with
  // no real reroute-and-retry loop around it is a net regression (02b7e59) — this
  // gate pairs `rateLimitFallbackAvailable` with the actual switch-and-retry below.
  const tier = inferTierForModel(initialModel);
  const attemptedModels = new Set<string>([initialModel]);
  const excludedCredentialScopes = new Set<string>();
  const fallbackCandidates = (): string[] => {
    const currentScope = credentialScopeFor(activeModel, config);
    return tierModelPool(tier, config)
      .filter(m => !attemptedModels.has(m))
      .filter(m => {
        const scope = credentialScopeFor(m, config);
        if (!scope) return true; // API-key-served (or keyless) — independent budget
        if (currentScope && scope.key === currentScope.key) return false; // same exhausted subscription
        return !excludedCredentialScopes.has(scope.key);
      });
  };
  const failoverEnabled = config.routing?.enabled === true;
  const rateLimitFallbackAvailable = (): boolean => failoverEnabled && fallbackCandidates().length > 0;

  let activeModel = initialModel;
  // Evidence tracking (mirrors task-tool.ts's runSubagentOnce readOnlyEvidenceCalls
  // + team.ts's evaluateSubagentResult gate): this consensus gate is the OTHER
  // independent-verifier code path in jeo (team.ts's per-step gate is the first) —
  // it does NOT go through runSubagentOnce, so it needs its own tracking. A verdict
  // is gated the SAME way: zero observed read/search/find/ast_grep/lsp calls means
  // the [OKAY]/[ITERATE]/[REJECT] text is unevidenced regardless of what it claims.
  let evidenceCalls = 0;
  let contractCorrections = 0;
  const runOnce = () => runAgentLoop(history, {
    cwd: args.cwd,
    model: activeModel,
    maxSteps,
    budget: { maxExtensions: 1 },
    signal: args.signal,
    tools: subagentToolset(role),
    ...(failoverEnabled ? { rateLimitFallbackAvailable } : {}),
    events: {
      onBeforeDone: reason => {
        if (evidenceCalls === 0 || contractCorrections >= 1) return null;
        const check = validateSubagentDoneReason(role, reason);
        if (!check.ok) {
          contractCorrections++;
          return (
            `Your critic report is missing required section(s): ${check.missing?.join(", ")}. ` +
            `Call done again starting with [OKAY], [ITERATE], or [REJECT] and include a non-empty 'Justification:' section.`
          );
        }
        return null;
      },
      onToolResult: (tool, success) => {
        if (success && (tool === "read" || tool === "search" || tool === "find" || tool === "ast_grep" || tool === "lsp")) evidenceCalls++;
      },
    },
  });
  let result = await runOnce();
  for (let attempt = 0; failoverEnabled && attempt < MAX_SUBAGENT_REROUTES; attempt++) {
    if (result.done || !isRateLimitError(new Error(result.doneReason ?? ""))) break;
    const failedScope = credentialScopeFor(activeModel, config);
    if (failedScope) excludedCredentialScopes.add(failedScope.key);
    const candidates = fallbackCandidates();
    if (candidates.length === 0) break;
    activeModel = selectFromPool(candidates, undefined);
    attemptedModels.add(activeModel);
    result = await runOnce();
  }
  const reason = result.doneReason?.trim() ?? "";
  if (!result.done) return { verdict: "unverified", detail: reason || `critic did not converge within ${result.steps} steps` };
  const contract = validateSubagentDoneReason(role, reason);
  if (!contract.ok) return { verdict: "unverified", detail: `critic report incomplete (missing ${contract.missing?.join(", ")}): ${reason.slice(0, 300)}` };
  if (evidenceCalls === 0) {
    return { verdict: "unverified", detail: `critic returned a verdict with ZERO observed read/search/find/ast_grep/lsp calls — unevidenced, regardless of the verdict text: ${reason.slice(0, 300)}` };
  }
  const firstLine = reason.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const verdict = firstLine === "[OKAY]" ? "okay" : firstLine === "[ITERATE]" ? "iterate" : firstLine === "[REJECT]" ? "reject" : "unverified";
  return { verdict, detail: reason };
}

export interface RalplanEngineOptions {
  cwd?: string;
  signal?: AbortSignal;
  onProgress?: (e: { skill: string; phase: string; detail?: string }) => void;
  io?: {
    output?: (line: string) => void;
  };
}

export async function runRalplanEngine(opts: RalplanEngineOptions = {}): Promise<{ ok: boolean; reason?: string }> {
  const cwd = opts.cwd ?? process.cwd();

  const log = (msg?: any) => {
    const str = msg !== undefined ? String(msg) : "";
    if (opts.io?.output) {
      const lines = str.split("\n");
      for (const line of lines) {
        opts.io.output(line);
      }
    } else {
      console.log(str);
    }
  };

  if (opts.onProgress) {
    opts.onProgress({ skill: "ralplan", phase: "start" });
  }

  if (opts.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  // Read deep-interview state
  const interviewState = await readWorkflowState("deep-interview", cwd);
  if (!interviewState || interviewState.current_phase !== "complete" || !interviewState.seed_path) {
    log(
      `[ERROR] No crystallized requirements found. Please run 'jeo deep-interview' to crystallize requirements first.`
    );
    return { ok: false, reason: "No crystallized requirements found" };
  }

  const seedPath = interviewState.seed_path;
  log(`\n=== Starting Ralplan Planning Stage ===`);
  log(`Reading requirements seed from: ${seedPath}`);

  let seedContent = "";
  try {
    seedContent = await fs.readFile(seedPath, "utf-8");
  } catch (err: any) {
    log(`[ERROR] Failed to read seed file: ${err.message}`);
    return { ok: false, reason: err.message };
  }

  if (opts.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  // Initialize ralplan state
  const ralplanState: WorkflowState = {
    active: true,
    current_phase: "planning",
    skill: "ralplan" as const,
    slug: interviewState.slug,
    seed_path: seedPath,
    contract_id: interviewState.contract_id ?? computeContractId({ interviewId: interviewState.interview_id, slug: interviewState.slug, seedContent }),
    accepted_scope: interviewState.accepted_scope,
    non_goals: interviewState.non_goals,
    unresolved_criteria: interviewState.unresolved_criteria ?? parseSeedAcceptanceCriteria(seedContent),
    next_action: "jeo ralplan",
  };
  await writeWorkflowState("ralplan", ralplanState, cwd);

  log("Running Planner → Architect drafting passes + a repo-grounded Critic consensus gate…");

  // Shared output contract (the exact shape `team` consumes) included in every pass.
  const SCHEMA_SPEC =
    `Output the plan as YAML with EXACTLY this shape (no prose, no markdown, no code fences):\n` +
    `name: "<short plan name>"\n` +
    `steps:\n` +
    `  - name: "<imperative task, e.g. Implement reverse() in src/reverse.ts>"\n` +
    `    role: executor   # one of: executor | planner | architect | critic\n` +
    `    target: "<primary file path>"\n` +
    `    parallel_group: "<optional short id, e.g. g1>"\n` +
    `Provide 3-8 concrete, ordered steps. Output ONLY the YAML.\n\n` +
    `parallel_group is OPTIONAL and OFF by default — omit it unless you are certain. ` +
    `'jeo team' executes steps strictly in array order, EXCEPT a contiguous (adjacent, ` +
    `no other step in between) run of steps sharing the SAME non-empty parallel_group value, ` +
    `which it runs CONCURRENTLY in isolated git worktrees and merges back. Only mark steps ` +
    `parallel_group when they are TRULY independent: each touches DISJOINT files with no step ` +
    `reading or building on another's output. Never mark two steps parallel if one depends on, ` +
    `reads, or extends a file another writes. When unsure, leave parallel_group out — a plain ` +
    `serial step is always correct; a wrongly-parallel step risks a merge conflict that halts ` +
    `execution.\n\n` +
    `MANDATORY: if ANY step mutates (role: executor, or role omitted — omitted defaults to ` +
    `executor), the plan MUST end with a DEDICATED role: architect or role: critic step AFTER ` +
    `the last mutating step (never inside the same parallel_group as a mutating step — concurrent ` +
    `steps cannot verify each other). A plan of executor-only steps with no trailing verifier is ` +
    `REJECTED. This is the independent verifier that inspects what was actually built before the ` +
    `plan counts as done — a read-only-only plan (planner/architect/critic steps with no executor ` +
    `at all) needs no verifier, since nothing mutated.`;

  const KARPATHY_PLAN_RULES =
    `Planning discipline: keep steps minimal, surgical, and traced strictly to the crystallized spec — ` +
    `no unasked features, speculative abstractions, or unnecessary layers; prefer the simplest direct ` +
    `design; preserve any unresolved or contested spec trade-offs inside step names/targets instead of ` +
    `silently picking one; do not add a new role, skill, rule, or harness component unless the spec ` +
    `shows a concrete failure/gap that existing components cannot cover, and attach an explicit ` +
    `probe/verification step for every change.`;

  const PLANNER = `You are the PLANNER. From the crystallized spec, sequence the work into a logical, outcome-based progression of concrete, ordered tasks.\n${KARPATHY_PLAN_RULES}\n` + SCHEMA_SPEC;
  const ARCHITECT = `You are the ARCHITECT. Review the Planner's draft for technical feasibility, simplest direct design, correct file targets, directory structure, and any missing setup/wiring/test steps — push back on speculative abstractions or over-engineering. Return an improved plan (same shape).\n${KARPATHY_PLAN_RULES}\n` + SCHEMA_SPEC;
  const CRITIC = `You are the CRITIC. Finalize the plan: remove vague, redundant, or over-engineered steps, make each step minimal, actionable, and independently verifiable, preserve any unresolved disagreement as an explicit decision/verification step, and ensure the acceptance criteria are covered. Return the final plan (same shape).\n${KARPATHY_PLAN_RULES}\n` + SCHEMA_SPEC;

  // Drafting passes honor the SAME per-role model config the rest of jeo uses
  // (resolveSubagentModel → config.subagents[role].model, else defaultModel).
  // Previously every pass ran on the default/primary model, ignoring a user's
  // configured planner/architect tiers; routing each pass to its role's model
  // lets a cheaper/faster draft tier cut planning latency with NO default change
  // (unset roles still resolve to defaultModel). The repo-grounded consensus gate
  // (runConsensusCriticGate) resolves critic's model independently and is untouched.
  const config = await readGlobalConfig();
  const PLANNER_MODEL = resolveSubagentModel("planner", config);
  const ARCHITECT_MODEL = resolveSubagentModel("architect", config);
  const CRITIC_MODEL = resolveSubagentModel("critic", config);

  try {
    const callRole = async (systemPrompt: string, userContent: string, model?: string): Promise<string> => {
      const raw = await callLlm([{ role: "user" as const, content: userContent }], { systemPrompt, model });
      return raw.replace(/```yaml|```/g, "").trim();
    };
    /** Validates `yaml` against `PlanSchema` + role-name legality, returning the
     *  FIRST concrete reason it's invalid (zod issue message, or an unknown-role
     *  name) — or `undefined` when valid. Feeding the actual reason back into the
     *  repair prompt (instead of a generic "didn't match the schema") lets the
     *  Critic's one repair attempt fix the REAL problem (e.g. a missing trailing
     *  verifier step) instead of guessing. */
    const planValidationError = (yaml: string): string | undefined => {
      try {
        const parsed = PlanSchema.safeParse(normalizePlanShape(parseYaml(yaml)));
        if (!parsed.success) {
          return parsed.error.issues[0]?.message ?? "plan did not match the required schema";
        }
        // Round-10 #2 (architect ref 8-Round10Planning): write-time parity with
        // team's execution gate — an unknown role (e.g. "developer") used to pass
        // here and abort only at `jeo team`, after the planning model was gone.
        const badRole = parsed.data.steps.find(s => s.role?.trim() && !getSubagentRole(s.role));
        if (badRole) return `step "${badRole.name}" declares unknown role "${badRole.role}" (must be executor|planner|architect|critic)`;
        return undefined;
      } catch (e) {
        return e instanceof Error ? e.message : "plan YAML failed to parse";
      }
    };

    if (opts.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    // Three chained role passes, each consuming the prior output.
    log("  [1/3] Planner drafting the task sequence…");
    if (opts.onProgress) {
      opts.onProgress({ skill: "ralplan", phase: "planning", detail: "Planner drafting" });
    }
    const draft = await callRole(PLANNER, `Crystallized spec (seed.yaml):\n\n${seedContent}`, PLANNER_MODEL);

    if (opts.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    log("  [2/3] Architect reviewing feasibility & structure…");
    if (opts.onProgress) {
      opts.onProgress({ skill: "ralplan", phase: "planning", detail: "Architect reviewing" });
    }
    const reviewed = await callRole(ARCHITECT, `Crystallized spec (seed.yaml):\n\n${seedContent}\n\nPlanner's draft plan:\n\n${draft}\n\nReturn the improved plan.`, ARCHITECT_MODEL);

    if (opts.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    log("  [3/3] Critic finalizing (tightening + verifiability)…");
    if (opts.onProgress) {
      opts.onProgress({ skill: "ralplan", phase: "planning", detail: "Critic finalizing" });
    }
    let cleanPlan = await callRole(CRITIC, `Crystallized spec (seed.yaml):\n\n${seedContent}\n\nArchitect's plan:\n\n${reviewed}\n\nReturn the final, critiqued plan.`, CRITIC_MODEL);

    if (opts.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    // Self-validate the Critic's output against team's schema (incl. role names);
    // repair once, else fall back to the best valid earlier pass. When NO pass is
    // valid, the plan is saved for inspection but the workflow is NOT marked
    // complete (round-10 #2) — failing here, while the model is still in the loop,
    // beats failing later at `jeo team` with the same plan.
    let planValid = true;
    const firstError = planValidationError(cleanPlan);
    if (firstError) {
      log(`[ralplan] Final plan did not match the required shape (${firstError}); requesting a corrected plan…`);
      cleanPlan = await callRole(CRITIC, `Your previous output was invalid: ${firstError}\n\n${SCHEMA_SPEC}\n\nPlan to fix:\n\n${cleanPlan}`, CRITIC_MODEL);
      if (planValidationError(cleanPlan)) {
        const fallback = [reviewed, draft].find(p => !planValidationError(p));
        if (fallback) {
          cleanPlan = fallback;
          log("[ralplan] Using an earlier valid pass output (Critic output was unparseable).");
        } else {
          planValid = false;
        }
      }
    }

    const planDir = path.join(getLocalJeoDir(cwd), "plans");
    await fs.mkdir(planDir, { recursive: true });
    const planPath = path.join(planDir, `plan-${interviewState.slug}.yaml`);

    await fs.writeFile(planPath, cleanPlan, "utf-8");

    if (!planValid) {
      ralplanState.plan_path = planPath; // saved for inspection — but NOT complete
      ralplanState.approved = false;
      ralplanState.next_action = "jeo ralplan";
      await writeWorkflowState("ralplan", ralplanState, cwd);
      log(
        `[ERROR] No pass produced a schema/role-valid plan. The last output was saved to ${planPath} for review, ` +
        `but the workflow was NOT marked complete — edit the plan to match the schema (roles: executor|planner|architect|critic) ` +
        `and re-run 'jeo ralplan', or retry with a stronger model.`,
      );
      return { ok: false, reason: "no schema-valid plan produced" };
    }

    // Round-11: REAL consensus gate — a read-only critic subagent with repo
    // access must return [OKAY] before this plan can be marked complete. One
    // [ITERATE] revision round is honored; anything else fails closed.
    log("  [gate] Consensus critic (read-only subagent) reviewing the plan against the repo…");
    if (opts.onProgress) {
      opts.onProgress({ skill: "ralplan", phase: "planning", detail: "Critic gate reviewing" });
    }
    let gate = await runConsensusCriticGate({ cwd, seedContent, plan: cleanPlan, signal: opts.signal });
    if (gate.verdict === "iterate") {
      log(`[ralplan] Critic returned [ITERATE] — revising the plan once to address the justification…`);
      const revised = await callRole(
        CRITIC,
        `The consensus critic returned [ITERATE] on the plan with this justification:\n\n${gate.detail}\n\n` +
        `Revise the plan to address every point.\n\n${SCHEMA_SPEC}\n\nCurrent plan:\n\n${cleanPlan}`,
        CRITIC_MODEL,
      );
      if (!planValidationError(revised)) {
        cleanPlan = revised;
        await fs.writeFile(planPath, cleanPlan, "utf-8");
        gate = await runConsensusCriticGate({ cwd, seedContent, plan: cleanPlan, signal: opts.signal });
      } else {
        // The revision did not parse as a schema/role-valid plan, so it cannot be
        // re-gated — the original [ITERATE] verdict stands. Report this explicitly
        // instead of silently discarding the revision attempt (which otherwise
        // surfaces only as the unchanged "verdict: ITERATE" failure below).
        log(`[ralplan] The revised plan was not schema/role-valid — discarding the revision; the [ITERATE] verdict stands.`);
      }
    }
    ralplanState.plan_path = planPath;
    ralplanState.consensus = gate.verdict;
    ralplanState.consensus_detail = gate.detail.slice(0, 600);
    if (gate.verdict === "okay") {
      ralplanState.consensus_hash = createHash("sha256").update(cleanPlan).digest("hex");
      ralplanState.contract_id = computeContractId({
        interviewId: interviewState.interview_id,
        slug: interviewState.slug,
        seedContent,
        planHash: ralplanState.consensus_hash,
      });
      try {
        const parsedPlan = PlanSchema.safeParse(normalizePlanShape(parseYaml(cleanPlan)));
        if (parsedPlan.success) {
          const targets = parsedPlan.data.steps.map(s => typeof s.target === "string" ? s.target.trim() : undefined).filter((t): t is string => !!t);
          const sourceBound = await computeSourceBoundHash(cwd, targets);
          ralplanState.source_hash = sourceBound.hash;
          ralplanState.source_paths = sourceBound.paths;
          ralplanState.accepted_scope = [...new Set([...(interviewState.accepted_scope ?? []), ...parsedPlan.data.steps.map(s => s.name)])];
        }
      } catch {}
    }
    if (gate.verdict !== "okay") {
      ralplanState.approved = false;
      ralplanState.next_action = "jeo ralplan";
      await writeWorkflowState("ralplan", ralplanState, cwd);
      log(
        `[ERROR] Consensus critic did NOT approve the plan (verdict: ${gate.verdict.toUpperCase()}).\n` +
        `  Justification:\n${gate.detail.slice(0, 800)}\n` +
        `  The plan was saved to ${planPath} but the workflow was NOT marked complete — address the justification and re-run 'jeo ralplan'.`,
      );
      return { ok: false, reason: `critic verdict: ${gate.verdict}` };
    }
    log(`  [gate] Critic verdict: [OKAY] — consensus recorded.`);

    log(`\n[SUCCESS] Plan successfully created and saved to: ${planPath}`);

    ralplanState.current_phase = "complete";
    ralplanState.approved = false;
    ralplanState.next_action = `jeo approve "${planPath}"`;
    await writeWorkflowState("ralplan", ralplanState, cwd);

    log("\nPlan preview:");
    log("-----------------------------------------");
    log(cleanPlan);
    log("-----------------------------------------");
    log(`\n[Handoff Ready] The blueprint is prepared but NOT yet approved.`);
    log(`  1) Review it, then approve:  jeo approve "${planPath}"`);
    log(`  2) Execute the plan:         jeo team`);

    if (opts.onProgress) {
      opts.onProgress({ skill: "ralplan", phase: "complete" });
    }
    return { ok: true };

  } catch (error: any) {
    log(`[ERROR calling LLM during Planning]: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

export async function runRalplanCommand(): Promise<void> {
  const result = await runRalplanEngine();
  if (!result.ok) process.exitCode = 1;
}
