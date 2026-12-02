import { test, expect, mock } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { trimToolResultsInPlace, historyTokens } from "../src/agent/compaction";
import type { Message } from "../src/agent/loop";

test("repeat bounce: a 2nd identical write is SKIPPED with a corrective prompt; done after correction succeeds", async () => {
  let llmCalls = 0;
  await mock.module("../src/agent/loop", () => ({
    callLlm: async (history: Message[]) => {
      llmCalls++;
      // Steps 1+2: the model stubbornly repeats the same write. Step 3 runs only
      // if the engine bounced a correction instead of killing the turn.
      if (llmCalls <= 2) return JSON.stringify({ tool: "write", arguments: { filePath: "a.txt", content: "x" } });
      // Step 3: satisfy the done-verification gate (the write above mutated files)
      // so the final `done` below passes on its first attempt.
      if (llmCalls === 3) return JSON.stringify({ tool: "bash", arguments: { command: "bun test" } });
      const corrected = history.some(m => m.role === "user" && m.content.includes("repeated the EXACT same"));
      return JSON.stringify({ tool: "done", arguments: { reason: corrected ? "finished after correction" : "no correction seen" } });
    },
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  let writeRuns = 0;
  const history: Message[] = [{ role: "system", content: "sys" }];
  const result = await runAgentLoop(history, {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: {
      write: async () => { writeRuns++; return { success: true, output: "ok" }; },
      bash: async () => ({ success: true, output: "1 pass 0 fail" }),
    },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("finished after correction");
  expect(writeRuns).toBe(1); // the duplicate was skipped, not re-executed
});

test("refusal reset: an elided read result permits exactly one identical replay, then the repeat guard resumes", async () => {
  let llmCalls = 0;
  await mock.module("../src/agent/loop", () => ({
    callLlm: async () => {
      llmCalls++;
      if (llmCalls === 1 || llmCalls === 4 || llmCalls === 5) {
        return JSON.stringify({ tool: "read", arguments: { filePath: "notes.txt" } });
      }
      if (llmCalls === 2 || llmCalls === 3) {
        throw new Error("Anthropic returned no content (stop_reason=refusal).");
      }
      return JSON.stringify({ tool: "done", arguments: { reason: "read recovery completed" } });
    },
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  let readRuns = 0;
  const history: Message[] = [{ role: "system", content: "sys" }];
  const result = await runAgentLoop(history, {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: {
      read: async () => {
        readRuns++;
        return { success: true, output: `read run ${readRuns}: ${"source ".repeat(80)}` };
      },
    },
  });

  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("read recovery completed");
  expect(llmCalls).toBe(6);
  // The reset explicitly removed the only prior read result before authorizing its replay.
  expect(history.some(m => m.role === "user" && m.content.includes("older tool outputs were elided"))).toBe(true);
  expect(history.some(m => m.role === "user" && m.content.includes("Tool [read] result (ok): [elided mid-turn"))).toBe(true);
  // Calls 1, 4, and 5 ask for the same read. Only the post-reset call may run.
  expect(readRuns).toBe(2);
  const corrections = history.filter(m => m.role === "user" && m.content.includes("repeated the EXACT same 'read' call"));
  expect(corrections).toHaveLength(1);
  expect(corrections[0]!.content).toContain("NOT re-executed");
});

test("refusal reset: an identical write remains skipped after its result is elided", async () => {
  let llmCalls = 0;
  await mock.module("../src/agent/loop", () => ({
    callLlm: async () => {
      llmCalls++;
      if (llmCalls === 1 || llmCalls === 4) {
        return JSON.stringify({ tool: "write", arguments: { filePath: "notes.txt", content: "replacement" } });
      }
      if (llmCalls === 2 || llmCalls === 3) {
        throw new Error("Anthropic returned no content (stop_reason=refusal).");
      }
      if (llmCalls === 5) return JSON.stringify({ tool: "bash", arguments: { command: "bun test" } });
      return JSON.stringify({ tool: "done", arguments: { reason: "write guard preserved" } });
    },
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  let writeRuns = 0;
  let verificationRuns = 0;
  const history: Message[] = [{ role: "system", content: "sys" }];
  const result = await runAgentLoop(history, {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: {
      write: async () => {
        writeRuns++;
        return { success: true, output: `write run ${writeRuns}: ${"changed ".repeat(80)}` };
      },
      bash: async () => {
        verificationRuns++;
        return { success: true, output: "1 pass 0 fail" };
      },
    },
  });

  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("write guard preserved");
  expect(llmCalls).toBe(6);
  expect(history.some(m => m.role === "user" && m.content.includes("older tool outputs were elided"))).toBe(true);
  expect(history.some(m => m.role === "user" && m.content.includes("Tool [write] result (ok): [elided mid-turn"))).toBe(true);
  // The refusal reset never opens a mutation replay path: the duplicate write is skipped.
  expect(writeRuns).toBe(1);
  expect(verificationRuns).toBe(1);
  const corrections = history.filter(m => m.role === "user" && m.content.includes("repeated the EXACT same 'write' call"));
  expect(corrections).toHaveLength(1);
  expect(corrections[0]!.content).toContain("NOT re-executed");
});

test("context-overflow elision: an identical read-only batch replays without a repeat correction", async () => {
  let llmCalls = 0;
  const batch = {
    tools: [
      { tool: "read", arguments: { filePath: "notes.txt" } },
      { tool: "read", arguments: { filePath: "notes.txt" } },
      { tool: "read", arguments: { filePath: "notes.txt" } },
    ],
  };
  await mock.module("../src/agent/loop", () => ({
    callLlm: async () => {
      llmCalls++;
      if (llmCalls === 1 || llmCalls === 3) return JSON.stringify(batch);
      if (llmCalls === 2) throw new Error("HTTP 400: context_length_exceeded");
      return JSON.stringify({ tool: "done", arguments: { reason: "overflow batch replay completed" } });
    },
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  const notices: string[] = [];
  let readRuns = 0;
  // A carried-over turn has older results. Keeping the newest two forces the
  // provider-directed trim to elide exactly one stale result while preserving the
  // just-run three-read batch as the replay candidate.
  const history: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: `Tool [search] result (ok):\n${"stale-a ".repeat(500)}` },
    { role: "user", content: `Tool [search] result (ok):\n${"stale-b ".repeat(500)}` },
  ];
  const result = await runAgentLoop(history, {
    cwd: process.cwd(),
    maxSteps: 10,
    maxHistoryTokens: 10_000,
    budget: { maxExtensions: 0 },
    events: { onNotice: notice => notices.push(notice) },
    tools: {
      read: async () => {
        readRuns++;
        const body = readRuns % 3 === 1 ? "oldest ".repeat(2_000) : "recent ".repeat(450);
        return { success: true, output: `read run ${readRuns}: ${body}` };
      },
    },
  });

  expect(result.done, result.doneReason).toBe(true);
  expect(result.doneReason).toBe("overflow batch replay completed");
  expect(llmCalls).toBe(4);
  // All three calls in the first batch replay once after the provider-directed trim.
  expect(readRuns).toBe(6);
  expect(notices.some(notice => notice.includes("provider reported context overflow — elided 1 older tool result"))).toBe(true);
  expect(history.some(m => m.role === "user" && m.content.includes("Tool [search] result (ok): [elided mid-turn"))).toBe(true);
  expect(history.some(m => m.role === "user" && m.content.includes("repeated the EXACT same tool batch"))).toBe(false);
});


test("repeat bounce: repeating THROUGH both corrections still stops the turn (anti-spin)", async () => {
  await mock.module("../src/agent/loop", () => ({
    // jsonMode:false is the consolidation salvage call — return a plain wrap-up so the
    // stop carries a useful answer; every tool-call step repeats the same write.
    callLlm: async (_h: Message[], options: { jsonMode?: boolean } = {}) =>
      options.jsonMode === false
        ? "wrap-up: I kept retrying the same write."
        : JSON.stringify({ tool: "write", arguments: { filePath: "a.txt", content: "x" } }),
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  let writeRuns = 0;
  const result = await runAgentLoop([{ role: "system", content: "sys" }], {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: { write: async () => { writeRuns++; return { success: true, output: "ok" }; } },
  });
  expect(result.done).toBe(false);
  expect(result.doneReason).toContain("repeated the same 'write' call");
  expect(result.doneReason).toContain("even after explicit corrections");
  expect(result.doneReason).toContain("wrap-up:"); // consolidated salvage answer, not a cold stop
  expect(writeRuns).toBe(1); // executed once; both bounces and the stop never re-ran it
});

test("repeat spin: two escalating result-aware corrections, then a consolidated salvage answer", async () => {
  await mock.module("../src/agent/loop", () => ({
    callLlm: async (_h: Message[], options: { jsonMode?: boolean } = {}) =>
      options.jsonMode === false
        ? "What I found: nothing matched 'zzz' — the symbol likely does not exist in this repo."
        : JSON.stringify({ tool: "search", arguments: { pattern: "zzz", paths: ["."] } }),
  }));
  const { runAgentLoop } = await import("../src/agent/engine");
  const history: Message[] = [{ role: "system", content: "sys" }];
  const result = await runAgentLoop(history, {
    cwd: process.cwd(),
    maxSteps: 20,
    budget: { maxExtensions: 0 },
    tools: { search: async () => ({ success: true, output: "no matches" }) },
  });
  expect(result.done).toBe(false);
  // C — consolidated salvage answer is returned instead of a bare stop.
  expect(result.doneReason).toContain("What I found:");
  expect(result.doneReason).toContain("repeated the same 'search' call");
  // B — exactly two escalating corrections were pushed before the stop.
  const corrections = history.filter(m => m.role === "user" && m.content.includes("repeated the EXACT same"));
  expect(corrections.length).toBe(2);
  // A — result-aware hint tells the model to broaden an empty search.
  expect(corrections[0]!.content).toContain("BROADEN");
  // B — the second correction warns it is the last attempt.
  expect(corrections[1]!.content).toContain("LAST attempt");
});

test("trimToolResultsInPlace: elides OLDEST tool results down to budget, keeps recent + non-tool messages", () => {
  const big = "line ".repeat(2000); // ~2.5k estimated tokens each
  const history: Message[] = [{ role: "system", content: "sys" }, { role: "user", content: "real prompt" }];
  for (let i = 0; i < 20; i++) {
    history.push({ role: "assistant", content: `{"tool":"read","arguments":{"i":${i}}}` });
    history.push({ role: "user", content: `Tool [read] result (ok):\n${big} #${i}` });
  }
  const before = historyTokens(history);
  const budget = Math.round(before / 3);
  const res = trimToolResultsInPlace(history, { budgetTokens: budget, keepRecent: 4 });
  expect(res.trimmed).toBeGreaterThan(0);
  expect(historyTokens(history)).toBeLessThanOrEqual(budget);
  // Newest 4 tool results intact; the oldest are stubs; everything else untouched.
  const toolResults = history.filter(m => m.role === "user" && m.content.startsWith("Tool ["));
  for (const recent of toolResults.slice(-4)) expect(recent.content).toContain("line line");
  expect(toolResults[0]!.content).toContain("[elided mid-turn");
  expect(history[0]!.content).toBe("sys");
  expect(history[1]!.content).toBe("real prompt");
  expect(history.filter(m => m.role === "assistant").every(m => m.content.includes('"tool"'))).toBe(true);
  // Under budget already → no-op.
  expect(trimToolResultsInPlace(history, { budgetTokens: before }).trimmed).toBe(0);
});
test("cross-step unchanged read deduplication: skips unchanged re-read and invalidates on write", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-read-dedup-"));
  try {
    const filePath = path.join(tmpDir, "note.txt");
    await fs.writeFile(filePath, "hello world\n", "utf-8");

    let readExecutions = 0;
    let stepIdx = 0;
    const responses = [
      JSON.stringify({ tool: "read", arguments: { filePath } }),
      JSON.stringify({ tool: "ls", arguments: { dirPath: tmpDir } }),
      JSON.stringify({ tool: "read", arguments: { filePath } }),
      JSON.stringify({ tool: "write", arguments: { filePath, content: "updated\n" } }),
      JSON.stringify({ tool: "read", arguments: { filePath } }),
      JSON.stringify({ tool: "bash", arguments: { command: "bun test" } }),
      JSON.stringify({ tool: "done", arguments: { reason: "verified" } }),
    ];

    await mock.module("../src/agent/loop", () => ({
      callLlm: async () => responses[stepIdx++] ?? JSON.stringify({ tool: "done", arguments: { reason: "fallback" } }),
    }));

    const { runAgentLoop } = await import("../src/agent/engine");
    const history: Message[] = [{ role: "system", content: "sys" }];
    const result = await runAgentLoop(history, {
      cwd: tmpDir,
      maxSteps: 10,
      budget: { maxExtensions: 0 },
      tools: {
        read: async (args) => {
          readExecutions++;
          const content = await fs.readFile(String(args.filePath), "utf-8");
          return { success: true, output: content };
        },
        ls: async () => ({ success: true, output: "note.txt" }),
        write: async (args) => {
          await fs.writeFile(String(args.filePath), String(args.content), "utf-8");
          return { success: true, output: "written", mutationMayHaveOccurred: true };
        },
        bash: async () => ({ success: true, output: "1 pass 0 fail" }),
      },
    });

    expect(result.done).toBe(true);
    expect(result.doneReason).toBe("verified");
    expect(readExecutions).toBe(2);
    const dedupStub = history.find(m => m.role === "user" && m.content.includes("[unchanged since step 1"));
    expect(dedupStub).toBeDefined();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});