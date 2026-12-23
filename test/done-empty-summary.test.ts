import { test, expect, spyOn, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as loop from "../src/agent/loop";
import { runAgentLoop, resolveDoneReason, TOOL_PROTOCOL, READONLY_TOOL_PROTOCOL } from "../src/agent/engine";
import { buildToolProtocol } from "../src/commands/launch/flags";
import { anthropicAdapter } from "../src/ai/providers/anthropic";
import { openaiAdapter } from "../src/ai/providers/openai";
import { codexResponsesCall, codexResponsesStream } from "../src/ai/providers/openai-responses";
import { geminiAdapter } from "../src/ai/providers/gemini";
import { antigravityAdapter } from "../src/ai/providers/antigravity";
import type { Credential } from "../src/auth";

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(e));
      c.close();
    },
  });
}

const activeSpies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (activeSpies.length) activeSpies.pop()!.mockRestore();
});

test("protocols advertise done with required reason (no optional {reason?})", () => {
  const interactive = buildToolProtocol(new Set(["read", "write"]));
  for (const proto of [TOOL_PROTOCOL, READONLY_TOOL_PROTOCOL, interactive]) {
    expect(proto).not.toContain("{reason?}");
    expect(proto).toContain("done   {reason}");
    expect(proto).toContain("REQUIRED");
  }
});

test("resolveDoneReason handles top-level reason, synonyms, surrounding prose, and excludes reasoning/mid-task prose", () => {
  expect(
    resolveDoneReason({ reasoning: "internal plan", tool: "done", reason: "실제 요약" }, { tool: "done", arguments: {} }),
  ).toBe("실제 요약");
  expect(
    resolveDoneReason({ tool: "done", arguments: { summary: "from summary" } }, { tool: "done", arguments: { summary: "from summary" } }),
  ).toBe("from summary");
  expect(
    resolveDoneReason({ tool: "done", arguments: { message: "from message" } }, { tool: "done", arguments: { message: "from message" } }),
  ).toBe("from message");
  expect(
    resolveDoneReason({ tool: "done", summary: "top summary" }, { tool: "done", arguments: {} }),
  ).toBe("top summary");
  expect(
    resolveDoneReason({ tool: "done", arguments: {} }, { tool: "done", arguments: {} }, "작업이 완료되었습니다."),
  ).toBe("작업이 완료되었습니다.");
  expect(
    resolveDoneReason({ tool: "done", arguments: {} }, { tool: "done", arguments: {} }, "이제 파일을 수정하겠습니다."),
  ).toBe("");
  expect(
    resolveDoneReason({ reasoning: "internal only", tool: "done", arguments: {} }, { tool: "done", arguments: {} }),
  ).toBe("");
});

test("runAgentLoop recovers top-level reason and ignores internal reasoning field (ef266355)", async () => {
  const spy = spyOn(loop, "callLlm").mockImplementation(async () =>
    JSON.stringify({ reasoning: "I will inform the user", tool: "done", reason: "로그인 후 다시 요청해 주세요." }),
  );
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "status?" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("로그인 후 다시 요청해 주세요.");
});

test("runAgentLoop recovers surrounding prose emitted alongside empty done call", async () => {
  const spy = spyOn(loop, "callLlm").mockImplementation(async () =>
    '모든 점검을 마쳤습니다.\n{"tool":"done","arguments":{}}',
  );
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "check" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("모든 점검을 마쳤습니다.");
});

test("runAgentLoop recovers bounced plain-text answer followed by empty done (792973cc)", async () => {
  let step = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    step++;
    if (step === 1) return JSON.stringify({ tool: "read", arguments: { filePath: "a.ts" } });
    if (step === 2) return "원문 링크가 없어서 아직 시작하지 못했습니다. URL을 보내 주세요.";
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "translate" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: { read: async () => ({ success: true, output: "ok" }) },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("원문 링크가 없어서 아직 시작하지 못했습니다. URL을 보내 주세요.");
  expect(step).toBe(3);
});

test("runAgentLoop clears bounced prose once another tool executes", async () => {
  let step = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    step++;
    if (step === 1) return JSON.stringify({ tool: "read", arguments: { filePath: "a.ts" } });
    if (step === 2) return "stale answer";
    if (step === 3) return JSON.stringify({ tool: "read", arguments: { filePath: "b.ts" } });
    if (step === 4) return JSON.stringify({ tool: "done", arguments: {} });
    return JSON.stringify({ tool: "done", arguments: { reason: "fresh final summary" } });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "check" }], {
    cwd: process.cwd(),
    maxSteps: 6,
    tools: { read: async () => ({ success: true, output: "ok" }) },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("fresh final summary");
  expect(step).toBe(5);
});

test("runAgentLoop grants a grace step when empty done happens on exact maxSteps limit", async () => {
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    calls++;
    if (calls < 10) return JSON.stringify({ tool: "read", arguments: { filePath: `file-${calls}.ts` } });
    if (calls === 10) return JSON.stringify({ tool: "done", arguments: {} });
    return JSON.stringify({ tool: "done", arguments: { reason: "10단계 분석 완료 요약" } });
  });
  activeSpies.push(spy);
  const notices: string[] = [];
  const result = await runAgentLoop([{ role: "user", content: "analyze" }], {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: { read: async () => ({ success: true, output: "content" }) },
    events: { onNotice: m => notices.push(m) },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("10단계 분석 완료 요약");
  expect(calls).toBe(11);
  expect(notices.some(n => n.includes("empty summary"))).toBe(true);
});

test("runAgentLoop falls back to no-tools wrap-up when empty done repeats past MAX_EMPTY_DONE_CORRECTIONS", async () => {
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async (_h, opts) => {
    calls++;
    if (opts.jsonMode === false) {
      return "요약: 모든 요청을 처리했고 검증했습니다.";
    }
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "run" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("요약: 모든 요청을 처리했고 검증했습니다.");
  expect(calls).toBe(4); // 2 bounces + 3rd empty done + 1 wrap-up
});

test("runAgentLoop extracts reason if wrap-up still replies with a done JSON envelope", async () => {
  const spy = spyOn(loop, "callLlm").mockImplementation(async (_h, opts) => {
    if (opts.jsonMode === false) {
      return JSON.stringify({ tool: "done", arguments: { reason: "JSON 안의 최종 요약" } });
    }
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "run" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("JSON 안의 최종 요약");
});

test("runAgentLoop preserves wrap-up prose quoting an inline done JSON snippet", async () => {
  const prose = '원인은 빈 `{"tool":"done","arguments":{}}` 호출이었습니다.';
  const spy = spyOn(loop, "callLlm").mockImplementation(async (_h, opts) => {
    if (opts.jsonMode === false) return prose;
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "run" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe(prose);
});

test("runAgentLoop extracts reason from default_api:done wrap-up envelope", async () => {
  const spy = spyOn(loop, "callLlm").mockImplementation(async (_h, opts) => {
    if (opts.jsonMode === false) {
      return JSON.stringify({ tool: "default_api:done", arguments: { reason: "정규화된 요약" } });
    }
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "run" }], {
    cwd: process.cwd(),
    maxSteps: 5,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("정규화된 요약");
});

test("runAgentLoop accepts plain-text summary after empty-done bounce on exact step limit without overflowing budget", async () => {
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    calls++;
    if (calls < 10) return JSON.stringify({ tool: "read", arguments: { filePath: `file-${calls}.ts` } });
    if (calls === 10) return JSON.stringify({ tool: "done", arguments: {} });
    // Model replies with plain prose instead of JSON on the grace step
    return "총 9개 파일을 모두 확인했고 이상이 없습니다.";
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "check all" }], {
    cwd: process.cwd(),
    maxSteps: 10,
    budget: { maxExtensions: 0 },
    tools: { read: async () => ({ success: true, output: "ok" }) },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("총 9개 파일을 모두 확인했고 이상이 없습니다.");
  expect(calls).toBe(11);
});

test("runAgentLoop strips native toolUse/toolResults/reasoningArtifacts when calling no-tools wrap-up", async () => {
  let seenWrapUpMessages: loop.Message[] | undefined;
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async (messages, opts) => {
    calls++;
    if (opts.jsonMode === false) {
      seenWrapUpMessages = messages;
      return '{"summary":"wrap-up JSON summary"}';
    }
    if (calls === 1) return JSON.stringify({ tool: "read", arguments: { filePath: "a.ts" } });
    return JSON.stringify({ tool: "done", arguments: {} });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "check" }], {
    cwd: process.cwd(),
    maxSteps: 6,
    tools: { read: async () => ({ success: true, output: "file contents" }) },
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("wrap-up JSON summary");
  expect(seenWrapUpMessages).toBeDefined();
  for (const m of seenWrapUpMessages!) {
    expect(m.toolUse).toBeUndefined();
    expect(m.toolResults).toBeUndefined();
    expect(m.toolResultExtra).toBeUndefined();
    expect(m.reasoningArtifacts).toBeUndefined();
  }
});

test("resolveDoneReason handles stringified arguments, bare string arguments, arrays, and nested objects", () => {
  expect(
    resolveDoneReason({ tool: "done", arguments: '{"reason":"double encoded"}' }, { tool: "done", arguments: '{"reason":"double encoded"}' }),
  ).toBe("double encoded");
  expect(
    resolveDoneReason({ tool: "done", arguments: "직접 전달된 문자열 요약" }, { tool: "done", arguments: "직접 전달된 문자열 요약" }),
  ).toBe("직접 전달된 문자열 요약");
  expect(
    resolveDoneReason({ tool: "done", arguments: { reason: ["첫 번째 항목", "두 번째 항목"] } }, { tool: "done", arguments: { reason: ["첫 번째 항목", "두 번째 항목"] } }),
  ).toBe("첫 번째 항목\n두 번째 항목");
  expect(
    resolveDoneReason({ tool: "done", arguments: { result: { summary: "중첩 요약" } } }, { tool: "done", arguments: { result: { summary: "중첩 요약" } } }),
  ).toBe("중첩 요약");
});

test("runAgentLoop recovers double-encoded JSON arguments on done", async () => {
  const spy = spyOn(loop, "callLlm").mockImplementation(async () =>
    JSON.stringify({ tool: "done", arguments: '{"reason":"이중 인코딩 요약"}' }),
  );
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "status?" }], {
    cwd: process.cwd(),
    maxSteps: 4,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("이중 인코딩 요약");
});

test("runAgentLoop treats think-only done reason as empty and recovers", async () => {
  let calls = 0;
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    calls++;
    if (calls === 1) return JSON.stringify({ tool: "done", arguments: { reason: "<think>internal thought</think>" } });
    return JSON.stringify({ tool: "done", arguments: { reason: "실제 응답입니다." } });
  });
  activeSpies.push(spy);
  const result = await runAgentLoop([{ role: "user", content: "hi" }], {
    cwd: process.cwd(),
    maxSteps: 4,
    tools: {},
  });
  expect(result.done).toBe(true);
  expect(result.doneReason).toBe("실제 응답입니다.");
  expect(calls).toBe(2);
});

test("runAgentLoop keeps mutation/verification doneGate priority over empty-summary bounce", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-empty-done-gate-"));
  let calls = 0;
  const notices: string[] = [];
  const spy = spyOn(loop, "callLlm").mockImplementation(async () => {
    calls++;
    if (calls === 1) return JSON.stringify({ tool: "write", arguments: { filePath: "a.txt", content: "hello" } });
    if (calls === 2) return JSON.stringify({ tool: "done", arguments: {} });
    return JSON.stringify({ tool: "done", arguments: { reason: "done after verification note" } });
  });
  activeSpies.push(spy);
  try {
    const result = await runAgentLoop([{ role: "user", content: "edit" }], {
      cwd: dir,
      maxSteps: 6,
      budget: { maxExtensions: 0 },
      tools: {
        write: async (args, cwd) => {
          await fs.writeFile(path.join(cwd, String(args.filePath)), String(args.content));
          return { success: true, output: "wrote" };
        },
      },
      events: { onNotice: m => notices.push(m) },
    });
    expect(notices[0]).toContain("completion correction");
    expect(notices[0]).not.toContain("empty summary");
    expect(result.done).toBe(false);
    expect(result.completionRejected).toBe(true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("providers preserve accompanying prose when native done({}) is returned", async () => {
  const prevFetch = globalThis.fetch;
  try {
    // 1. Anthropic call + stream
    const anthropicCred: Credential = { kind: "api_key", provider: "anthropic", token: "k" };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        content: [
          { type: "text", text: "Anthropic summary." },
          { type: "tool_use", name: "done", input: {} },
        ],
        stop_reason: "tool_use",
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    expect(JSON.parse(await anthropicAdapter.call([{ role: "user", content: "hi" }], { model: "claude-sonnet-4" }, anthropicCred)))
      .toEqual({ tool: "done", arguments: { reason: "Anthropic summary." } });

    globalThis.fetch = (async () =>
      new Response(sseStream([
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Streamed "}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"anthropic."}}\n\n',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"done"}}\n\n',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const anthChunks: string[] = [];
    for await (const d of anthropicAdapter.stream!([{ role: "user", content: "hi" }], { model: "claude-sonnet-4" }, anthropicCred)) anthChunks.push(d);
    expect(JSON.parse(anthChunks.at(-1)!)).toEqual({ tool: "done", arguments: { reason: "Streamed anthropic." } });

    // 2. OpenAI chat completions call + stream
    const openaiCred: Credential = { kind: "api_key", provider: "openai", token: "k" };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        choices: [{
          message: {
            content: "OpenAI summary.",
            tool_calls: [{ function: { name: "done", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    expect(JSON.parse(await openaiAdapter.call([{ role: "user", content: "hi" }], { model: "gpt-4o" }, openaiCred)))
      .toEqual({ tool: "done", arguments: { reason: "OpenAI summary." } });

    globalThis.fetch = (async () =>
      new Response(sseStream([
        'data: {"choices":[{"delta":{"content":"OpenAI stream."}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"done","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      ]), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const oaiChunks: string[] = [];
    for await (const d of openaiAdapter.stream!([{ role: "user", content: "hi" }], { model: "gpt-4o" }, openaiCred)) oaiChunks.push(d);
    expect(JSON.parse(oaiChunks.at(-1)!)).toEqual({ tool: "done", arguments: { reason: "OpenAI stream." } });

    // 3. OpenAI Responses call + stream (.done args, no delta doubling, prose fallback)
    const oauthCred: Credential = { kind: "oauth", provider: "openai", token: "x.y.z" };
    globalThis.fetch = (async () =>
      new Response(sseStream([
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","name":"done"}}\n\n',
        'data: {"type":"response.function_call_arguments.done","output_index":0,"arguments":"{\\"reason\\":\\"from done event\\"}"}\n\n',
        'data: {"type":"response.completed"}\n\n',
      ]), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    expect(JSON.parse(await codexResponsesCall([{ role: "user", content: "hi" }], { model: "gpt-5.5" }, oauthCred)))
      .toEqual({ tool: "done", arguments: { reason: "from done event" } });

    globalThis.fetch = (async () =>
      new Response(sseStream([
        'data: {"type":"response.output_text.delta","delta":"Codex prose."}\n\n',
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","name":"done"}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"reason\\":\\"delta win\\"}"}\n\n',
        'data: {"type":"response.function_call_arguments.done","output_index":0,"arguments":"{\\"reason\\":\\"delta win\\"}"}\n\n',
        'data: {"type":"response.completed"}\n\n',
      ]), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const rspChunks: string[] = [];
    for await (const d of codexResponsesStream([{ role: "user", content: "hi" }], { model: "gpt-5.5" }, oauthCred)) rspChunks.push(d);
    expect(JSON.parse(rspChunks.at(-1)!)).toEqual({ tool: "done", arguments: { reason: "delta win" } });

    // 4. Gemini call + stream
    const geminiCred: Credential = { kind: "api_key", provider: "gemini", token: "k" };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { text: "Gemini summary." },
              { functionCall: { name: "done", args: {} } },
            ],
          },
          finishReason: "STOP",
        }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    expect(JSON.parse(await geminiAdapter.call([{ role: "user", content: "hi" }], { model: "gemini-2.5-flash" }, geminiCred)))
      .toEqual({ tool: "done", arguments: { reason: "Gemini summary." } });

    globalThis.fetch = (async () =>
      new Response(sseStream([
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini stream."}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"done","args":{}}}]},"finishReason":"STOP"}]}\n\n',
      ]), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const gemChunks: string[] = [];
    for await (const d of geminiAdapter.stream!([{ role: "user", content: "hi" }], { model: "gemini-2.5-flash" }, geminiCred)) gemChunks.push(d);
    expect(JSON.parse(gemChunks.at(-1)!)).toEqual({ tool: "done", arguments: { reason: "Gemini stream." } });

    // 5. Antigravity call + stream
    const agCred: Credential = { kind: "oauth", provider: "antigravity", token: "tok", projectId: "proj-1" };
    const makeAgStream = () => new Response(sseStream([
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Antigravity summary."}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"default_api:done","args":{}}}]},"finishReason":"STOP"}]}}\n\n',
    ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    globalThis.fetch = (async () => makeAgStream()) as typeof fetch;
    expect(JSON.parse(await antigravityAdapter.call([{ role: "user", content: "hi" }], { model: "antigravity/gemini-4-hydrogen-medium" }, agCred)))
      .toEqual({ tool: "done", arguments: { reason: "Antigravity summary." } });

    globalThis.fetch = (async () => makeAgStream()) as typeof fetch;
    const agChunks: string[] = [];
    for await (const d of antigravityAdapter.stream!([{ role: "user", content: "hi" }], { model: "antigravity/gemini-4-hydrogen-medium" }, agCred)) agChunks.push(d);
    expect(JSON.parse(agChunks.at(-1)!)).toEqual({ tool: "done", arguments: { reason: "Antigravity summary." } });
  } finally {
    globalThis.fetch = prevFetch;
  }
});
