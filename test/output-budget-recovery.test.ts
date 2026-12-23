import { test, expect, spyOn, afterEach } from "bun:test";
import * as loop from "../src/agent/loop";
import { runAgentLoop } from "../src/agent/engine";
import { isOutputBudgetError } from "../src/util/provider-error";
import { resolveMaxOutputTokens } from "../src/ai/model-manager";
import { openaiRequest } from "../src/ai/providers/openai";
import type { Credential } from "../src/auth";

const activeSpies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (activeSpies.length) activeSpies.pop()!.mockRestore();
});

test("isOutputBudgetError detects length / max_tokens / max_output_tokens / MAX_TOKENS across all providers", () => {
  expect(isOutputBudgetError(new Error("OpenAI response incomplete (finish_reason=length) — output budget exhausted; raise maxTokens or lower reasoning effort."))).toBe(true);
  expect(isOutputBudgetError(new Error("OpenAI returned no content (finish_reason=length) — output budget exhausted before any text."))).toBe(true);
  expect(isOutputBudgetError(new Error("OpenAI Codex response incomplete (max_output_tokens) — output budget exhausted."))).toBe(true);
  expect(isOutputBudgetError(new Error("Anthropic response incomplete (stop_reason=max_tokens) — output budget exhausted."))).toBe(true);
  expect(isOutputBudgetError(new Error("Gemini response incomplete (finishReason=MAX_TOKENS)."))).toBe(true);
  expect(isOutputBudgetError(new Error("Ollama response incomplete (done_reason=length) — output budget exhausted."))).toBe(true);
  expect(isOutputBudgetError(new Error("Rate limited by OpenAI (HTTP 429)."))).toBe(false);
  expect(isOutputBudgetError(new Error("context_length_exceeded"))).toBe(false);
});

test("resolveMaxOutputTokens honors family-inferred models (e.g. gpt-6-*, gpt-5.*, claude-fable-5-1) instead of small legacy thinking table", () => {
  expect(resolveMaxOutputTokens("gpt-6-luna", "low")).toBe(64_000);
  expect(resolveMaxOutputTokens("openai/gpt-6.1-sol", "medium")).toBe(64_000);
  expect(resolveMaxOutputTokens("claude-fable-5-1", "low")).toBe(64_000);
  expect(resolveMaxOutputTokens("deepseek-reasoner", "low")).toBe(64_000);
  // Truly unknown model still falls back to thinkingMaxTokens.
  expect(resolveMaxOutputTokens("some-live-model", undefined)).toBe(16_000);
});

test("openaiRequest defaults cloud reasoning models to 32000 max_completion_tokens when maxTokens is omitted", () => {
  const cred: Credential = { kind: "api_key", provider: "openai", token: "sk-test" };
  const reasoningBody = JSON.parse(openaiRequest([{ role: "user", content: "hi" }], { model: "gpt-6-luna" }, cred, false).body);
  expect(reasoningBody.max_completion_tokens).toBe(32_000);
  const chatBody = JSON.parse(openaiRequest([{ role: "user", content: "hi" }], { model: "gpt-4o" }, cred, false).body);
  expect(chatBody.max_tokens).toBe(4_000);
});

test("runAgentLoop recovers from finish_reason=length by raising maxTokens and stepping down reasoningEffort", async () => {
  const seenOpts: Array<{ maxTokens?: number; reasoningEffort?: string }> = [];
  const notices: string[] = [];
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async (_history, opts) => {
    calls++;
    seenOpts.push({ maxTokens: opts.maxTokens, reasoningEffort: opts.reasoningEffort });
    if (calls === 1) {
      throw new Error("OpenAI response incomplete (finish_reason=length) — output budget exhausted; raise maxTokens or lower reasoning effort.");
    }
    return JSON.stringify({ tool: "done", arguments: { reason: "Recovered after raising budget." } });
  });
  activeSpies.push(spy);

  const result = await runAgentLoop([{ role: "user", content: "solve hard problem" }], {
    cwd: process.cwd(),
    model: "openai/gpt-6-luna",
    maxTokens: 64_000,
    reasoningEffort: "xhigh",
    maxSteps: 5,
    tools: {},
    events: { onNotice: m => notices.push(m) },
  });

  expect(result.done).toBe(true);
  expect(result.steps).toBe(1); // free retry does not consume extra steps
  expect(result.doneReason).toBe("Recovered after raising budget.");
  expect(seenOpts).toEqual([
    { maxTokens: 64_000, reasoningEffort: "xhigh" },
    { maxTokens: 128_000, reasoningEffort: "medium" },
  ]);
  expect(notices.some(n => n.includes("output budget exhausted") && n.includes("128000") && n.includes("medium"))).toBe(true);
});

test("runAgentLoop injects concise/incremental continuation hint when model is already at hard maxOutputTokens ceiling (e.g. gpt-4o 16384)", async () => {
  const seenPrompts: string[] = [];
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async (history, opts) => {
    calls++;
    expect(opts.maxTokens).toBe(16_384); // never exceeds gpt-4o wire ceiling
    seenPrompts.push(history.map(m => m.content).join("\n"));
    if (calls === 1) {
      throw new Error("OpenAI response incomplete (finish_reason=length) — output budget exhausted; raise maxTokens or lower reasoning effort.");
    }
    return JSON.stringify({ tool: "done", arguments: { reason: "Concise chunked reply." } });
  });
  activeSpies.push(spy);

  const result = await runAgentLoop([{ role: "user", content: "write huge file" }], {
    cwd: process.cwd(),
    model: "gpt-4o",
    maxTokens: 16_384,
    maxSteps: 5,
    tools: {},
  });

  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("Concise chunked reply.");
  expect(calls).toBe(2);
  expect(seenPrompts[1]).toContain("smaller incremental JSON tool calls");
});

test("runAgentLoop surfaces error cleanly if output budget stays exhausted past MAX_OUTPUT_BUDGET_RETRIES", async () => {
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    calls++;
    throw new Error("OpenAI response incomplete (finish_reason=length) — output budget exhausted; raise maxTokens or lower reasoning effort.");
  });
  activeSpies.push(spy);

  const result = await runAgentLoop([{ role: "user", content: "huge" }], {
    cwd: process.cwd(),
    model: "gpt-4o",
    maxTokens: 16_384,
    maxSteps: 5,
    tools: {},
  });

  expect(result.done).toBe(false);
  expect(calls).toBe(3); // initial + 2 retries
  expect(result.doneReason).toContain("finish_reason=length");
});
