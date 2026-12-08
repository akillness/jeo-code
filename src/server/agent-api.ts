/**
 * GoalFlow Inbound HTTP Agent Server for jeo-code
 *
 * Provides:
 *  1. OpenAI-compatible Chat Completion API (`POST /v1/chat/completions`)
 *     with streaming SSE (`OpenAIDataAdapter`) and non-streaming JSON responses.
 *  2. Native GoalFlow Workflow Run API (`POST /v1/workflows/run`)
 *     with event streaming (`GoalFlowDataAdapter`) and HITL interrupt support.
 *  3. Human-In-The-Loop Workflow Resume API (`POST /v1/workflows/resume`).
 *  4. Models endpoint (`GET /v1/models`) and healthcheck (`GET /health`, `GET /`).
 *
 * Pure TypeScript, zero native dependencies, Bun.serve native.
 */

import * as crypto from "node:crypto";
import {
  createJeoWorkflow,
  createInitialJeoWorkflowState,
  type JeoWorkflowState,
  type JeoWorkflowMode,
  type JeoWorkflowRunners,
  type CreateJeoWorkflowOptions,
  type SelfImproveWorkflowDeps,
  type CompiledWorkflow,
  type TracePayload,
  StreamProcessor,
  OpenAIDataAdapter,
  GoalFlowDataAdapter,
  MemoryCheckpointer,
  type Checkpointer,
} from "../agent/goalflow";
import type { ToolHandler } from "../agent/engine";
import {
  decideProposal,
  loadProposals,
  loadTrustState,
  parseBrief,
  recordDecisionEvent,
  runDreamReview,
  runEvalSuite,
  runSkillEvalRatchet,
  runTwoStageTasteGate,
  type CaseAggregateResult,
  type EvalCase,
} from "../agent/self-improve";
import pkg from "../../package.json";

export interface AgentServerOptions {
  port?: number;
  hostname?: string;
  defaultModel?: string;
  defaultWorkflow?: JeoWorkflowMode;
  autoApprove?: boolean;
  cwd?: string;
  checkpointer?: Checkpointer<JeoWorkflowState>;
  workflowRunners?: JeoWorkflowRunners;
  workflowFactory?: (opts?: CreateJeoWorkflowOptions) => CompiledWorkflow<JeoWorkflowState>;
  qevUrl?: string;
  jevGuard?: boolean;
  contextWindow?: number;
  maxSteps?: number;
  onTrace?: (trace: TracePayload) => void;
  tools?: Record<string, ToolHandler>;
  traceEnabled?: boolean;
  briefGate?: boolean;
  tasteReview?: boolean;
  enableLearning?: boolean;
  selfImproveDeps?: SelfImproveWorkflowDeps & {
    executeCase?: (evalCase: EvalCase, skillText: string, runIndex: number) => Promise<{ output: string; tokens?: number; durationMs?: number }>;
    proposeEdit?: (args: {
      round: number;
      currentSkillText: string;
      failingCases: CaseAggregateResult[];
    }) => Promise<{ updatedSkillText: string; summary: string }>;
  };
}

export interface AgentServerInstance {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  hostname: string;
  url: string;
  checkpointer: Checkpointer<JeoWorkflowState>;
  close: () => Promise<void> | void;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          part &&
          typeof part === "object" &&
          "text" in part &&
          typeof (part as { text: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function asyncIterableToStream(iterable: AsyncIterable<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(encoder.encode(value));
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      if (typeof iterator.return === "function") {
        await iterator.return();
      }
    },
  });
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, X-Requested-With",
};

export function createAgentServer(options: AgentServerOptions = {}): AgentServerInstance {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 8000;
  const defaultWorkflow: JeoWorkflowMode = options.defaultWorkflow ?? "coding";
  const defaultModel = options.defaultModel ?? "jeo-coding";
  const checkpointer = options.checkpointer ?? new MemoryCheckpointer<JeoWorkflowState>();

  const buildWorkflow = (): CompiledWorkflow<JeoWorkflowState> => {
    const wfOpts: CreateJeoWorkflowOptions = {
      runners: options.workflowRunners,
      middlewares: [],
      tools: options.tools,
      qevUrl: options.qevUrl,
      jevGuard: options.jevGuard,
      contextWindow: options.contextWindow,
      maxSteps: options.maxSteps,
      onTrace: options.onTrace,
      traceEnabled: options.traceEnabled,
      briefGate: options.briefGate,
      tasteReview: options.tasteReview,
      enableLearning: options.enableLearning,
      selfImproveDeps: options.selfImproveDeps,
    };
    if (options.workflowFactory) {
      return options.workflowFactory(wfOpts);
    }
    return createJeoWorkflow(wfOpts);
  };

  const server = Bun.serve({
    hostname,
    port,
    async fetch(req) {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      const url = new URL(req.url);
      const path = url.pathname;

      // 1. Healthcheck
      if ((path === "/health" || path === "/") && req.method === "GET") {
        return Response.json(
          {
            status: "ok",
            version: pkg.version,
            uptime: process.uptime(),
            server: "jeo-goalflow-server",
            defaultWorkflow,
            defaultModel,
            supportedWorkflows: ["coding", "spec-first"],
            backends: ["llama-cpp", "ollama", "lmstudio", "openai-compat"],
          },
          { headers: CORS_HEADERS },
        );
      }

      // 2. Models
      if (path === "/v1/models" && req.method === "GET") {
        const now = Math.floor(Date.now() / 1000);
        return Response.json(
          {
            object: "list",
            data: [
              {
                id: "jeo-coding",
                object: "model",
                created: now,
                owned_by: "jeo-code",
                permission: [],
                root: "jeo-coding",
                parent: null,
                description: "Direct Karpathy coding loop with Jev runtime guard and tool execution",
              },
              {
                id: "jeo-spec-first",
                object: "model",
                created: now,
                owned_by: "jeo-code",
                permission: [],
                root: "jeo-spec-first",
                parent: null,
                description:
                  "Full Spec-first workflow: deep-interview -> ralplan -> approve_gate -> team -> ultragoal",
              },
              {
                id: "llama-cpp",
                object: "model",
                created: now,
                owned_by: "llama-cpp",
                permission: [],
                root: "llama-cpp",
                parent: null,
                description: "Local llama.cpp server with 3-tier tool calling cascade",
              },
              {
                id: "ollama",
                object: "model",
                created: now,
                owned_by: "ollama",
                permission: [],
                root: "ollama",
                parent: null,
                description: "Local Ollama server (/api/chat, native/structured fallback)",
              },
            ],
          },
          { headers: CORS_HEADERS },
        );
      }

      // 3. OpenAI-compatible Chat Completions (POST /v1/chat/completions)
      if (path === "/v1/chat/completions" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        const messages = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];
        let prompt = "";
        if (typeof body.prompt === "string" && body.prompt.trim()) {
          prompt = body.prompt.trim();
        } else if (messages.length > 0) {
          const userMsgs = messages.filter(
            (m) => m && typeof m === "object" && (m as { role?: string }).role === "user",
          );
          if (userMsgs.length > 0) {
            const last = userMsgs[userMsgs.length - 1] as { content?: unknown };
            prompt = extractText(last.content);
          } else {
            prompt = messages
              .map((m) => {
                if (m && typeof m === "object") {
                  const role = (m as { role?: string }).role ?? "user";
                  const text = extractText((m as { content?: unknown }).content);
                  return `${role}: ${text}`;
                }
                return "";
              })
              .filter(Boolean)
              .join("\n");
          }
        }

        const parsedBrief = parseBrief(body.brief);
        if (!prompt && parsedBrief?.goal) {
          prompt = parsedBrief.goal.trim();
        }

        if (!prompt || !prompt.trim()) {
          return Response.json(
            { error: { message: "Prompt or messages cannot be empty", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        const reqWorkflow = typeof body.workflow === "string" ? body.workflow.trim().toLowerCase() : "";
        const reqModel = typeof body.model === "string" ? body.model.trim().toLowerCase() : "";
        let workflowMode: JeoWorkflowMode = defaultWorkflow;
        if (reqWorkflow === "spec-first" || reqWorkflow === "coding") {
          workflowMode = reqWorkflow as JeoWorkflowMode;
        } else if (reqModel.includes("spec-first")) {
          workflowMode = "spec-first";
        } else if (reqModel.includes("coding")) {
          workflowMode = "coding";
        }

        const autoApprove = Boolean(
          body.auto_approve ?? body.autoApprove ?? options.autoApprove ?? false,
        );
        const briefGate =
          typeof (body.brief_gate ?? body.briefGate) === "boolean"
            ? Boolean(body.brief_gate ?? body.briefGate)
            : options.briefGate;
        const tasteReview =
          typeof (body.taste_review ?? body.tasteReview) === "boolean"
            ? Boolean(body.taste_review ?? body.tasteReview)
            : options.tasteReview;

        const workflow = buildWorkflow();
        const initialState = createInitialJeoWorkflowState({
          prompt,
          cwd: typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd()),
          model: typeof body.model === "string" && body.model ? body.model : defaultModel,
          workflow: workflowMode,
          autoApprove,
          ...(parsedBrief ? { brief: parsedBrief } : {}),
          ...(briefGate !== undefined ? { briefGate } : {}),
          ...(tasteReview !== undefined ? { tasteReview } : {}),
        });

        const runId = crypto.randomUUID();
        const tupleStream = workflow.stream(initialState, {
          checkpointer,
          runId,
          signal: req.signal,
        });
        const processor = new StreamProcessor();
        const eventStream = processor.process(tupleStream);
        const adapter = new OpenAIDataAdapter({ model: initialState.model ?? defaultModel });

        if (body.stream === true) {
          const sseIterable = adapter.generate(eventStream);
          return new Response(asyncIterableToStream(sseIterable), {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              ...CORS_HEADERS,
            },
          });
        }

        const result = await adapter.execute(eventStream);
        return Response.json(result, { headers: CORS_HEADERS });
      }

      // 4. Native GoalFlow Run (POST /v1/workflows/run)
      if (path === "/v1/workflows/run" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        let prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt && Array.isArray(body.messages) && body.messages.length > 0) {
          const userMsgs = (body.messages as unknown[]).filter(
            (m) => m && typeof m === "object" && (m as { role?: string }).role === "user",
          );
          if (userMsgs.length > 0) {
            prompt = extractText((userMsgs[userMsgs.length - 1] as { content?: unknown }).content);
          }
        }

        const parsedBrief = parseBrief(body.brief);
        if (!prompt && parsedBrief?.goal) {
          prompt = parsedBrief.goal.trim();
        }

        if (!prompt) {
          return Response.json(
            { error: { message: "'prompt' is required", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        const reqWorkflow = typeof body.workflow === "string" ? body.workflow.trim().toLowerCase() : "";
        const workflowMode: JeoWorkflowMode =
          reqWorkflow === "coding" || reqWorkflow === "spec-first"
            ? (reqWorkflow as JeoWorkflowMode)
            : defaultWorkflow;

        const autoApprove = Boolean(
          body.auto_approve ?? body.autoApprove ?? options.autoApprove ?? false,
        );
        const briefGate =
          typeof (body.brief_gate ?? body.briefGate) === "boolean"
            ? Boolean(body.brief_gate ?? body.briefGate)
            : options.briefGate;
        const tasteReview =
          typeof (body.taste_review ?? body.tasteReview) === "boolean"
            ? Boolean(body.taste_review ?? body.tasteReview)
            : options.tasteReview;

        const workflow = buildWorkflow();
        const initialState = createInitialJeoWorkflowState({
          prompt,
          cwd: typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd()),
          model: typeof body.model === "string" && body.model ? body.model : defaultModel,
          workflow: workflowMode,
          autoApprove,
          ...(parsedBrief ? { brief: parsedBrief } : {}),
          ...(briefGate !== undefined ? { briefGate } : {}),
          ...(tasteReview !== undefined ? { tasteReview } : {}),
        });

        if (body.state && typeof body.state === "object") {
          Object.assign(initialState, body.state);
        }

        const runId = crypto.randomUUID();
        const tupleStream = workflow.stream(initialState, {
          checkpointer,
          runId,
          signal: req.signal,
        });
        const processor = new StreamProcessor();
        const eventStream = processor.process(tupleStream);
        const adapter = new GoalFlowDataAdapter();

        const shouldStream =
          body.stream === true ||
          (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");

        if (shouldStream) {
          const sseIterable = adapter.generate(eventStream);
          return new Response(asyncIterableToStream(sseIterable), {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              ...CORS_HEADERS,
            },
          });
        }

        const result = (await adapter.execute(eventStream)) as { status?: string };
        const status = result.status === "interrupted" ? 202 : 200;
        return Response.json(result, { status, headers: CORS_HEADERS });
      }

      // 5b. Self-Improvement REST Endpoints
      if (path === "/v1/self-improve/taste/review" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const output = typeof body.output === "string" ? body.output : "";
        if (!output.trim()) {
          return Response.json(
            { error: { message: "'output' is required", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const res = await runTwoStageTasteGate({
          cwd: targetCwd,
          output,
          task: typeof body.task === "string" ? body.task : undefined,
          workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
          judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
          forceLlmEditor: body.forceLlmEditor === true,
          qevUrl: options.selfImproveDeps?.qevUrl ?? options.qevUrl,
          fetchImpl: options.selfImproveDeps?.fetchImpl,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(res, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/taste/decision" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const dec = typeof body.decision === "string" ? body.decision.trim() : "";
        if (dec !== "approve" && dec !== "modify" && dec !== "reject") {
          return Response.json(
            { error: "decision must be 'approve', 'modify', or 'reject'." },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const entry = await recordDecisionEvent(targetCwd, {
          decision: dec,
          source: "api",
          reason: typeof body.reason === "string" ? body.reason : "",
          quote: typeof body.quote === "string" ? body.quote : undefined,
          violatedRule: typeof body.violatedRule === "string" ? body.violatedRule : undefined,
          taskPreview: typeof body.taskPreview === "string" ? body.taskPreview : undefined,
          skill: typeof body.skill === "string" ? body.skill : undefined,
        });
        return Response.json(entry, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/eval/run" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const skill = typeof body.skill === "string" ? body.skill.trim() : "";
        if (!skill) {
          return Response.json(
            { error: { message: "'skill' is required", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const runsPerCase = typeof body.runsPerCase === "number" ? body.runsPerCase : undefined;

        if (body.ratchet === true) {
          const ratchetRes = await runSkillEvalRatchet(targetCwd, skill, {
            runsPerCase,
            maxIterations: typeof body.maxIterations === "number" ? body.maxIterations : undefined,
            targetPassRate: typeof body.targetPassRate === "number" ? body.targetPassRate : undefined,
            workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
            judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
            executeCase: options.selfImproveDeps?.executeCase,
            proposeEdit: options.selfImproveDeps?.proposeEdit,
            llmCall: options.selfImproveDeps?.llmCall,
          });
          return Response.json(ratchetRes, { headers: CORS_HEADERS });
        }

        const evalRes = await runEvalSuite(targetCwd, skill, {
          runsPerCase,
          includeHoldout: body.includeHoldout === true,
          workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
          judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
          executeCase: options.selfImproveDeps?.executeCase,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(evalRes, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/dream" && req.method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          // allow empty POST body
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const res = await runDreamReview(targetCwd, {
          days: typeof body.days === "number" ? body.days : undefined,
          date: typeof body.date === "string" ? body.date : undefined,
          autoApplyTrusted: body.autoApplyTrusted === true,
          minBriefRepeats: typeof body.minBriefRepeats === "number" ? body.minBriefRepeats : undefined,
          minRejectionsForTaste:
            typeof body.minRejectionsForTaste === "number" ? body.minRejectionsForTaste : undefined,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(res, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/proposals" && req.method === "GET") {
        const targetCwd = url.searchParams.get("cwd") || options.cwd || process.cwd();
        const statusParam = url.searchParams.get("status");
        const statusFilter =
          statusParam === "pending" ||
          statusParam === "approved" ||
          statusParam === "rejected" ||
          statusParam === "auto_applied"
            ? statusParam
            : undefined;
        const [proposals, trustState] = await Promise.all([
          loadProposals(targetCwd, { status: statusFilter }),
          loadTrustState(targetCwd),
        ]);
        return Response.json(
          {
            proposals: proposals.map((p) => p.proposal),
            trustState,
          },
          { headers: CORS_HEADERS },
        );
      }

      if (path === "/v1/self-improve/proposals/decide" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const proposalId = typeof body.proposalId === "string" ? body.proposalId.trim() : "";
        const dec = typeof body.decision === "string" ? body.decision.trim() : "";
        if (!proposalId || (dec !== "approve" && dec !== "reject")) {
          return Response.json(
            { error: "Both 'proposalId' and 'decision' ('approve'|'reject') are required." },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        try {
          const decided = await decideProposal(targetCwd, {
            proposalId,
            decision: dec,
            edited: body.edited === true,
            feedback: typeof body.feedback === "string" ? body.feedback : undefined,
          });
          return Response.json(decided, { headers: CORS_HEADERS });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 404, headers: CORS_HEADERS },
          );
        }
      }

      // 5. Human-in-the-Loop Resume (POST /v1/workflows/resume)
      if (path === "/v1/workflows/resume" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        const runId = typeof body.runId === "string" ? body.runId.trim() : "";
        const decision = typeof body.decision === "string" ? body.decision.trim() : "";

        if (!runId || !decision) {
          return Response.json(
            { error: "Both 'runId' and 'decision' are required." },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        if (decision !== "approve" && decision !== "modify" && decision !== "reject") {
          return Response.json(
            { error: "decision must be 'approve', 'modify', or 'reject'." },
            { status: 400, headers: CORS_HEADERS },
          );
        }

        const checkpoint = await checkpointer.load(runId);
        if (!checkpoint || checkpoint.status !== "interrupted") {
          return Response.json(
            { error: `Workflow run '${runId}' not found or not in interrupted state.` },
            { status: 404, headers: CORS_HEADERS },
          );
        }

        const reasonText =
          typeof body.feedback === "string" && body.feedback.trim()
            ? body.feedback.trim()
            : typeof body.input === "string" && body.input.trim()
              ? body.input.trim()
              : "";
        if ((decision === "reject" || decision === "modify") && reasonText && checkpoint.state?.cwd) {
          await recordDecisionEvent(checkpoint.state.cwd, {
            decision,
            source: "api",
            reason: reasonText,
            runId,
            taskPreview: checkpoint.state.prompt,
            dedupeKey: `${runId}:${checkpoint.currentNodeId ?? "resume"}:${decision}`,
          }).catch(() => {});
        }

        const workflow = buildWorkflow();
        const tupleStream = workflow.resume(
          runId,
          {
            decision,
            input: typeof body.input === "string" ? body.input : undefined,
            feedback: typeof body.feedback === "string" ? body.feedback : undefined,
          },
          {
            checkpointer,
            signal: req.signal,
          },
        );


        const processor = new StreamProcessor();
        const eventStream = processor.process(tupleStream);
        const adapter = new GoalFlowDataAdapter();

        const shouldStream =
          body.stream === true ||
          (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");

        if (shouldStream) {
          const sseIterable = adapter.generate(eventStream);
          return new Response(asyncIterableToStream(sseIterable), {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              ...CORS_HEADERS,
            },
          });
        }

        const result = (await adapter.execute(eventStream)) as { status?: string };
        const status = result.status === "interrupted" ? 202 : 200;
        return Response.json(result, { status, headers: CORS_HEADERS });
      }

      // 5b. Self-Improvement REST Endpoints
      if (path === "/v1/self-improve/taste/review" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const output = typeof body.output === "string" ? body.output : "";
        if (!output.trim()) {
          return Response.json(
            { error: { message: "'output' is required", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const res = await runTwoStageTasteGate({
          cwd: targetCwd,
          output,
          task: typeof body.task === "string" ? body.task : undefined,
          workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
          judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
          forceLlmEditor: body.forceLlmEditor === true,
          qevUrl: options.selfImproveDeps?.qevUrl ?? options.qevUrl,
          fetchImpl: options.selfImproveDeps?.fetchImpl,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(res, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/taste/decision" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const dec = typeof body.decision === "string" ? body.decision.trim() : "";
        if (dec !== "approve" && dec !== "modify" && dec !== "reject") {
          return Response.json(
            { error: "decision must be 'approve', 'modify', or 'reject'." },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const entry = await recordDecisionEvent(targetCwd, {
          decision: dec,
          source: "api",
          reason: typeof body.reason === "string" ? body.reason : "",
          quote: typeof body.quote === "string" ? body.quote : undefined,
          violatedRule: typeof body.violatedRule === "string" ? body.violatedRule : undefined,
          taskPreview: typeof body.taskPreview === "string" ? body.taskPreview : undefined,
          skill: typeof body.skill === "string" ? body.skill : undefined,
        });
        return Response.json(entry, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/eval/run" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const skill = typeof body.skill === "string" ? body.skill.trim() : "";
        if (!skill) {
          return Response.json(
            { error: { message: "'skill' is required", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const runsPerCase = typeof body.runsPerCase === "number" ? body.runsPerCase : undefined;

        if (body.ratchet === true) {
          const ratchetRes = await runSkillEvalRatchet(targetCwd, skill, {
            runsPerCase,
            maxIterations: typeof body.maxIterations === "number" ? body.maxIterations : undefined,
            targetPassRate: typeof body.targetPassRate === "number" ? body.targetPassRate : undefined,
            workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
            judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
            executeCase: options.selfImproveDeps?.executeCase,
            proposeEdit: options.selfImproveDeps?.proposeEdit,
            llmCall: options.selfImproveDeps?.llmCall,
          });
          return Response.json(ratchetRes, { headers: CORS_HEADERS });
        }

        const evalRes = await runEvalSuite(targetCwd, skill, {
          runsPerCase,
          includeHoldout: body.includeHoldout === true,
          workerModel: typeof body.workerModel === "string" ? body.workerModel : undefined,
          judgeModel: typeof body.judgeModel === "string" ? body.judgeModel : undefined,
          executeCase: options.selfImproveDeps?.executeCase,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(evalRes, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/dream" && req.method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          // allow empty POST body
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        const res = await runDreamReview(targetCwd, {
          days: typeof body.days === "number" ? body.days : undefined,
          date: typeof body.date === "string" ? body.date : undefined,
          autoApplyTrusted: body.autoApplyTrusted === true,
          minBriefRepeats: typeof body.minBriefRepeats === "number" ? body.minBriefRepeats : undefined,
          minRejectionsForTaste:
            typeof body.minRejectionsForTaste === "number" ? body.minRejectionsForTaste : undefined,
          llmCall: options.selfImproveDeps?.llmCall,
        });
        return Response.json(res, { headers: CORS_HEADERS });
      }

      if (path === "/v1/self-improve/proposals" && req.method === "GET") {
        const targetCwd = url.searchParams.get("cwd") || options.cwd || process.cwd();
        const statusParam = url.searchParams.get("status");
        const statusFilter =
          statusParam === "pending" ||
          statusParam === "approved" ||
          statusParam === "rejected" ||
          statusParam === "auto_applied"
            ? statusParam
            : undefined;
        const [proposals, trustState] = await Promise.all([
          loadProposals(targetCwd, { status: statusFilter }),
          loadTrustState(targetCwd),
        ]);
        return Response.json(
          {
            proposals: proposals.map((p) => p.proposal),
            trustState,
          },
          { headers: CORS_HEADERS },
        );
      }

      if (path === "/v1/self-improve/proposals/decide" && req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const proposalId = typeof body.proposalId === "string" ? body.proposalId.trim() : "";
        const dec = typeof body.decision === "string" ? body.decision.trim() : "";
        if (!proposalId || (dec !== "approve" && dec !== "reject")) {
          return Response.json(
            { error: "Both 'proposalId' and 'decision' ('approve'|'reject') are required." },
            { status: 400, headers: CORS_HEADERS },
          );
        }
        const targetCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : (options.cwd ?? process.cwd());
        try {
          const decided = await decideProposal(targetCwd, {
            proposalId,
            decision: dec,
            edited: body.edited === true,
            feedback: typeof body.feedback === "string" ? body.feedback : undefined,
          });
          return Response.json(decided, { headers: CORS_HEADERS });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 404, headers: CORS_HEADERS },
          );
        }
      }

      // 6. 404 Not Found
      return Response.json(
        { error: `Not Found: ${req.method} ${path}` },
        { status: 404, headers: CORS_HEADERS },
      );
    },
  });

  const boundPort = server.port ?? port;
  const boundHost = server.hostname ?? hostname;
  const url = `http://${boundHost}:${boundPort}`;

  return {
    server,
    port: boundPort,
    hostname: boundHost,
    url,
    checkpointer,
    close: () => {
      server.stop(true);
    },
  };
}
