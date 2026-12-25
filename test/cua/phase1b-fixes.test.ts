import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as stateMod from "../../src/agent/state";
import * as loopMod from "../../src/agent/loop";
import { computerSupervisor } from "../../src/agent/computer-supervisor";
import {
  encodeImageToPareto,
  encodePngRgba,
  enforceResultImageBudget,
  saveExternalFrame,
  tmpFramesDir,
} from "../../src/agent/cua/capture";
import { smartSettleCapture } from "../../src/agent/cua/delta";
import { compactScreenshotHistory, historyImageBytes } from "../../src/agent/cua/image-compaction";
import {
  CuaRiskPolicy,
  normalizeChord,
  redactActionForAudit,
} from "../../src/agent/cua/risk-policy";
import { trimToolResultsInPlace } from "../../src/agent/compaction";
import { runAgentLoop } from "../../src/agent/engine";
import { runHandsWorker } from "../../src/agent/sandbox/hands-worker";
import { encodeHandsFrame, MAX_FRAME_BYTES } from "../../src/agent/sandbox/rpc";
import { appendMessages, createSession, loadSession } from "../../src/agent/session";
import { executeComputerAction, MAX_BATCH_ACTIONS, resetComputerRuntimeState } from "../../src/commands/computer";
import type { ImageAttachment, Message } from "../../src/ai/types";

const realState = { ...stateMod };
const realLoop = { ...loopMod };
let scriptedReplies: string[] = [];

mock.module("../../src/agent/state", () => ({
  ...realState,
  readGlobalConfig: async () => ({ computer: { enabled: true } }),
}));

mock.module("../../src/agent/loop", () => ({
  ...realLoop,
  callLlm: async () => scriptedReplies.shift() ?? JSON.stringify({ tool: "done", arguments: { reason: "done" } }),
}));

afterAll(() => {
  mock.module("../../src/agent/state", () => realState);
  mock.module("../../src/agent/loop", () => realLoop);
});

const tempDirs: string[] = [];
beforeEach(() => {
  resetComputerRuntimeState();
  computerSupervisor.stopHostHeartbeat();
  scriptedReplies = [];
});

afterEach(async () => {
  computerSupervisor.stopHostHeartbeat();
  for (const d of tempDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function mkTemp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    rgba[p] = rgb[0];
    rgba[p + 1] = rgb[1];
    rgba[p + 2] = rgb[2];
    rgba[p + 3] = 255;
  }
  return encodePngRgba({ width, height, rgba }, 1);
}

describe("Phase 1b regression fixes (H1-H6, M1-M7, L2-L7)", () => {
  test("H1: session persistence never strips user-pasted images and rehydrates screenshot refs gracefully", async () => {
    const dir = await mkTemp("jeo-h1-session-");
    const prevSess = process.env.JEO_SESSION_DIR;
    const prevCfg = process.env.JEO_CONFIG_DIR;
    const prevPersist = process.env.JEO_PERSIST_SCREENSHOTS;
    process.env.JEO_SESSION_DIR = dir;
    process.env.JEO_CONFIG_DIR = dir;
    delete process.env.JEO_PERSIST_SCREENSHOTS;

    try {
      const userData = "USER_MOCKUP_BYTES_".repeat(40);
      const shotRaw = Buffer.from("REAL_SCREENSHOT_JPEG_BYTES");
      const shotRef = await saveExternalFrame(shotRaw, "image/jpeg", { JEO_CONFIG_DIR: dir });
      expect(shotRef).toBeDefined();

      const { id, path: sessFile } = await createSession(dir, "h1-sess", "test-model", dir);
      const msgs: Message[] = [
        {
          role: "user",
          content: "pasted mockup",
          images: [{ mediaType: "image/png", data: userData }],
        },
        {
          role: "user",
          content: "mixed user + screenshot",
          images: [
            { mediaType: "image/png", data: userData, source: "user" },
            { mediaType: "image/jpeg", data: shotRaw.toString("base64"), source: "screenshot", ref: shotRef, width: 1184, height: 768, hash: "1234567890abcdef" },
          ],
        },
        {
          role: "user",
          content: "missing ref screenshot",
          images: [
            { mediaType: "image/jpeg", data: "GONE", source: "screenshot", ref: "does-not-exist.jpg", width: 1184, height: 768 },
          ],
        },
      ];
      await appendMessages(id, msgs, dir);

      const disk = await fs.readFile(sessFile, "utf8");
      expect(disk).toContain(userData);
      expect(disk).not.toContain(shotRaw.toString("base64"));

      const loaded = await loadSession(id, dir);
      expect(loaded.messages[0]!.images).toEqual([{ mediaType: "image/png", data: userData }]);
      expect(loaded.messages[1]!.images).toHaveLength(2);
      expect(loaded.messages[1]!.images![0]!.data).toBe(userData);
      expect(loaded.messages[1]!.images![1]).toMatchObject({
        source: "screenshot",
        ref: shotRef,
        data: shotRaw.toString("base64"),
        width: 1184,
        height: 768,
      });
      // Missing external frame degrades gracefully without throwing or inventing broken image.
      expect(loaded.messages[2]!.images).toBeUndefined();
    } finally {
      if (prevSess === undefined) delete process.env.JEO_SESSION_DIR; else process.env.JEO_SESSION_DIR = prevSess;
      if (prevCfg === undefined) delete process.env.JEO_CONFIG_DIR; else process.env.JEO_CONFIG_DIR = prevCfg;
      if (prevPersist === undefined) delete process.env.JEO_PERSIST_SCREENSHOTS; else process.env.JEO_PERSIST_SCREENSHOTS = prevPersist;
    }
  });

  test("H2: compactScreenshotHistory never downscales or deletes user-pasted images", async () => {
    const userMockup: ImageAttachment = {
      mediaType: "image/png",
      data: "U".repeat(200_000),
      width: 1600,
      height: 1000,
    };
    const tenUserHistory: Message[] = Array.from({ length: 10 }, (_, i) => ({
      role: "user",
      content: `user image ${i}`,
      images: [{ ...userMockup, data: "U".repeat(50_000 + i) }],
    }));
    const noCuaRes = await compactScreenshotHistory(tenUserHistory, { epochSize: 8, keepFull: 2, keepThumb: 4 });
    expect(noCuaRes.compacted).toBe(false);
    expect(noCuaRes.downscaled).toBe(0);
    expect(noCuaRes.collapsed).toBe(0);

    const mixedHistory: Message[] = [{ role: "user", content: "mockup", images: [userMockup] }];
    for (let i = 0; i < 30; i++) {
      mixedHistory.push({
        role: "user",
        content: `Tool [computer] result (ok): shot ${i}`,
        images: [{
          mediaType: "image/jpeg",
          data: "S".repeat(60_000),
          source: "screenshot",
          width: 1184,
          height: 768,
          detail: "high",
        }],
      });
    }
    const mixedRes = await compactScreenshotHistory(mixedHistory, {
      epochSize: 8,
      keepFull: 2,
      keepThumb: 4,
      maxHistoryImageBytes: 500_000,
      downscaleImage: (img, epoch) => ({
        ...img,
        data: "T".repeat(4_000),
        width: 448,
        height: 288,
        detail: "low",
        epoch,
      }),
    });
    expect(mixedRes.compacted).toBe(true);
    expect(mixedHistory[0]!.images).toEqual([userMockup]);
  });

  test("H3: repeat guard exempts screenshot/wait, advances epoch on >0% diff, and warns before hard-stopping", async () => {
    const cwd = await mkTemp("jeo-h3-loop-");

    // (a) 5 identical clicks with 0.3% diff all execute.
    let clickCalls = 0;
    scriptedReplies = [
      ...Array.from({ length: 5 }, () => JSON.stringify({ tool: "computer", arguments: { action: "click", x: 100, y: 100 } })),
      JSON.stringify({ tool: "done", arguments: { reason: "clicked 5 times" } }),
    ];
    const clickRes = await runAgentLoop([{ role: "user", content: "click counter 5x" }], {
      cwd,
      maxSteps: 10,
      tools: {
        computer: async () => {
          clickCalls++;
          return { success: true, output: `click ${clickCalls}`, diffPct: 0.3, hash: clickCalls.toString(16).padStart(16, "0") } as any;
        },
      },
    });
    expect(clickRes.done).toBe(true);
    expect(clickCalls).toBe(5);

    // (b) 4 identical screenshots with 0% diff all execute without fabricated "result has not changed".
    let shotCalls = 0;
    const shotHistory: Message[] = [{ role: "user", content: "poll screen" }];
    scriptedReplies = [
      ...Array.from({ length: 4 }, () => JSON.stringify({ tool: "computer", arguments: { action: "screenshot" } })),
      JSON.stringify({ tool: "done", arguments: { reason: "polled" } }),
    ];
    const shotRes = await runAgentLoop(shotHistory, {
      cwd,
      maxSteps: 10,
      tools: {
        computer: async () => {
          shotCalls++;
          return { success: true, output: `shot ${shotCalls}`, diffPct: 0, hash: "0000000000000000" } as any;
        },
      },
    });
    expect(shotRes.done).toBe(true);
    expect(shotCalls).toBe(4);
    expect(shotHistory.some(m => m.content.includes("result has not changed"))).toBe(false);

    // (c) Over MAX_CUA_SAME_CLICK (5) sends a corrective warning first so model can recover to done.
    let warnClickCalls = 0;
    const warnHistory: Message[] = [{ role: "user", content: "click too many" }];
    scriptedReplies = [
      ...Array.from({ length: 6 }, () => JSON.stringify({ tool: "computer", arguments: { action: "click", x: 50, y: 50 } })),
      JSON.stringify({ tool: "done", arguments: { reason: "recovered after warning" } }),
    ];
    const warnRes = await runAgentLoop(warnHistory, {
      cwd,
      maxSteps: 12,
      tools: {
        computer: async () => {
          warnClickCalls++;
          return { success: true, output: `click ${warnClickCalls}`, diffPct: 0.2, hash: warnClickCalls.toString(16).padStart(16, "0") } as any;
        },
      },
    });
    expect(warnRes.done).toBe(true);
    expect(warnClickCalls).toBe(5);
    expect(warnHistory.some(m => m.content.includes("Warning: you have issued the same computer 'click' call"))).toBe(true);

    // (d) Repeating again after warning hard-stops.
    let stopClickCalls = 0;
    scriptedReplies = Array.from({ length: 9 }, () => JSON.stringify({ tool: "computer", arguments: { action: "click", x: 50, y: 50 } }));
    const stopRes = await runAgentLoop([{ role: "user", content: "spin click" }], {
      cwd,
      maxSteps: 12,
      tools: {
        computer: async () => {
          stopClickCalls++;
          return { success: true, output: `click ${stopClickCalls}`, diffPct: 10, hash: stopClickCalls.toString(16).padStart(16, "0") } as any;
        },
      },
    });
    expect(stopRes.done).toBe(false);
    expect(stopClickCalls).toBe(5);
  });

  test("H4: hands-worker __computer keeps heartbeat alive past 2s and still honors triggerStop()", async () => {
    const cwd = await mkTemp("jeo-h4-hb-");
    // Ensure a prior test's triggerStop() in the shared process does not leak into this fresh guest run.
    computerSupervisor.reset();
    computerSupervisor.stopHostHeartbeat();
    const frames: string[] = [];
    const req = JSON.stringify({
      id: "hb-1",
      type: "tool",
      tool: "__computer",
      args: {
        enabled: true,
        action: {
          action: "batch",
          captureAfter: false,
          actions: [
            { action: "wait", duration: 2.2 },
            { action: "click" }, // missing coords — safe probe that checks supervisor passed
          ],
        },
      },
    }) + "\n";
    await runHandsWorker({ input: new Blob([req]).stream(), output: line => { frames.push(line); }, cwd });
    const resp = JSON.parse(frames[0]!);
    expect(resp.result.success).toBe(false);
    expect(resp.result.error).toContain("Missing coordinates");
    expect(resp.result.error).not.toContain("heartbeat");

    // Verify triggerStop() is still strictly honored (never cleared by __computer).
    computerSupervisor.triggerStop();
    const stopFrames: string[] = [];
    await runHandsWorker({ input: new Blob([req]).stream(), output: line => { stopFrames.push(line); }, cwd });
    const stopResp = JSON.parse(stopFrames[0]!);
    expect(stopResp.result.success).toBe(false);
    expect(stopResp.result.error).toContain("fail-closed supervisor");
  }, 10_000);

  test("H5 & L6: bundleIdentifier blocks localized Korean credential/terminal/settings apps", () => {
    const policy = new CuaRiskPolicy();
    expect(policy.evaluate({ action: "click", x: 10, y: 10 }, { activeApp: "키체인 접근", bundleId: "com.apple.keychainaccess" }).allowed).toBe(false);
    expect(policy.evaluate({ action: "click", x: 10, y: 10 }, { activeApp: "암호", bundleId: "com.apple.Passwords" }).allowed).toBe(false);
    expect(policy.evaluate({ action: "type", text: "sudo id" }, { activeApp: "터미널", bundleId: "com.apple.Terminal" }).allowed).toBe(false);
    // L6: System Settings (localized Korean or English) blocks mutating actions while allowing screenshot.
    expect(policy.evaluate({ action: "click", x: 10, y: 10 }, { activeApp: "시스템 설정", bundleId: "com.apple.systempreferences" }).allowed).toBe(false);
    expect(policy.evaluate({ action: "screenshot" }, { activeApp: "시스템 설정", bundleId: "com.apple.systempreferences" }).allowed).toBe(true);
  });

  test("H6: macOS scroll uses non-variadic CGEventCreateScrollWheelEvent2(null, 1, 2, dy, dx, 0)", async () => {
    if (process.platform !== "darwin") return;
    const cwd = await mkTemp("jeo-h6-scroll-");
    const origSpawn = Bun.spawn;
    let cmd: string[] = [];
    Bun.spawn = ((argv: string[]) => {
      cmd = argv;
      return {
        exited: Promise.resolve(0),
        exitCode: 0,
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
      };
    }) as any;
    try {
      computerSupervisor.startHostHeartbeat(500);
      const res = await executeComputerAction({ action: "scroll", deltaX: 6, deltaY: 4, captureAfter: false }, { cwd, secureInputEnabled: false });
      expect(res.success).toBe(true);
      expect(cmd.at(-1)).toContain("CGEventCreateScrollWheelEvent2(null, 1, 2, 4, 6, 0)");
    } finally {
      Bun.spawn = origSpawn;
    }
  });

  test("M1: smartSettleCapture takes >=2 polls even when capture exceeds maxSettleMs and returns settled:false on single-frame/abort", async () => {
    const pxA = { width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(10) };
    const pxB = { width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(200) };

    // Slow capture (> maxSettleMs) still executes >= 2 frames to confirm stability.
    const seq = [pxB, pxB];
    let i = 0;
    const slow = await smartSettleCapture(
      async () => {
        await Bun.sleep(40);
        return { pixels: seq[Math.min(i++, seq.length - 1)]! };
      },
      { prevFrame: pxA, settleMs: 0, maxSettleMs: 10, pollIntervalMs: 10 },
    );
    expect(slow.polls).toBeGreaterThanOrEqual(2);
    expect(slow.settled).toBe(true);

    // Abort during capture returns settled: false.
    const ctrl = new AbortController();
    const aborted = await smartSettleCapture(
      async () => {
        ctrl.abort();
        return { pixels: pxB };
      },
      { prevFrame: pxA, settleMs: 0, maxSettleMs: 200, signal: ctrl.signal },
    );
    expect(aborted.settled).toBe(false);

    // Missing pixels (single frame cannot prove stability) returns settled: false.
    const noPx = await smartSettleCapture(async () => ({}), { prevFrame: pxA, settleMs: 0, maxSettleMs: 200 });
    expect(noPx.polls).toBe(1);
    expect(noPx.settled).toBe(false);
  });

  test("M2: enforceResultImageBudget caps multi-screenshot batch under MAX_FRAME_BYTES and preserves newest", async () => {
    const bigPng = makeSolidPng(640, 480, [40, 120, 200]);
    const bigImg: ImageAttachment = {
      mediaType: "image/png",
      data: "A".repeat(250_000),
      source: "screenshot",
      width: 1184,
      height: 768,
    };
    const sixSynthetic: ImageAttachment[] = Array.from({ length: 6 }, (_, i) => ({
      ...bigImg,
      data: String.fromCharCode(65 + i).repeat(250_000),
      hash: `h${i}`,
    }));
    const budgeted = await enforceResultImageBudget(sixSynthetic, { preferPureTs: true });
    const frame = encodeHandsFrame({
      id: "batch-6",
      type: "result",
      result: { success: true, output: "ok", images: budgeted.images },
    });
    expect(Buffer.byteLength(frame, "utf8")).toBeLessThan(MAX_FRAME_BYTES);
    expect(budgeted.images.length).toBeGreaterThan(0);
    expect(budgeted.images.at(-1)!.hash).toBe("h5");
    expect(budgeted.dropped).toBeGreaterThan(0);

    // Also verify real PNG downscaling in enforceResultImageBudget.
    const realSix = Array.from({ length: 6 }, (_, i) => ({
      mediaType: "image/png",
      data: bigPng.toString("base64"),
      source: "screenshot" as const,
      hash: `r${i}`,
    }));
    const realBudgeted = await enforceResultImageBudget(realSix, { maxTotalBase64Bytes: bigPng.toString("base64").length * 2, preferPureTs: true });
    expect(realBudgeted.images.reduce((s, x) => s + x.data.length, 0)).toBeLessThanOrEqual(bigPng.toString("base64").length * 2);
  });

  test("M3: normalizes super->cmd on macOS, strips fn, blocks ctrl+cmd+q, all return variants, and single-char keypress smuggling", () => {
    const policy = new CuaRiskPolicy();
    for (const key of ["super+shift+q", "super+alt+escape", "super+shift+delete", "fn+cmd+q", "ctrl+cmd+q"]) {
      expect(policy.evaluate({ action: "keypress", key }, { platform: "darwin" }).allowed).toBe(false);
    }
    expect(normalizeChord("super+shift+q", "darwin")).toBe("cmd+shift+q");
    expect(normalizeChord("fn+cmd+q", "darwin")).toBe("cmd+q");

    for (const submitKey of ["num-enter", "ctrl+return", "alt+return", "super+return", "fn+return"]) {
      policy.clear();
      expect(policy.evaluate({ action: "type", text: "rm -rf ~/x" }, { windowKey: "w", platform: "darwin" }).allowed).toBe(true);
      const blocked = policy.evaluate({ action: "keypress", key: submitKey }, { windowKey: "w", platform: "darwin" });
      expect(blocked.allowed).toBe(false);
    }

    // Typing "sudo id" one keypress at a time in Terminal is blocked.
    policy.clear();
    const keys = ["s", "u", "d", "o", "space", "i", "d"];
    let sawBlock = false;
    for (const k of keys) {
      const dec = policy.evaluate({ action: "keypress", key: k }, { bundleId: "com.apple.Terminal", platform: "darwin" });
      if (!dec.allowed) {
        sawBlock = true;
        break;
      }
    }
    expect(sawBlock).toBe(true);
  });

  test("M4: probeFailed fails closed for type/keypress while allowing screenshot", () => {
    const policy = new CuaRiskPolicy();
    expect(policy.evaluate({ action: "type", text: "hello" }, { probeFailed: true, probeError: "timeout" }).allowed).toBe(false);
    expect(policy.evaluate({ action: "keypress", key: "a" }, { probeFailed: true, probeError: "timeout" }).allowed).toBe(false);
    expect(policy.evaluate({ action: "screenshot" }, { probeFailed: true, probeError: "timeout" }).allowed).toBe(true);
  });

  test("M5: trimToolResultsInPlace never elides text-only tool results because of a huge user-pasted image", () => {
    const history: Message[] = [
      {
        role: "user",
        content: "here is a huge mockup",
        images: [{ mediaType: "image/png", data: "M".repeat(15 * 1024 * 1024) }],
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: "user" as const,
        content: `Tool [read] result (ok): file ${i} contents ${"x".repeat(200)}`,
      })),
    ];
    const res = trimToolResultsInPlace(history, { budgetTokens: 100_000, keepRecent: 8, maxHistoryImageBytes: 12 * 1024 * 1024 });
    expect(res.trimmed).toBe(0);
    expect(historyImageBytes(history)).toBe(15 * 1024 * 1024);

    // When an old tool result DOES carry an image, only the image-bearing tool result is trimmed.
    const mixed: Message[] = [
      { role: "user", content: "mockup", images: [{ mediaType: "image/png", data: "M".repeat(13 * 1024 * 1024) }] },
      { role: "user", content: "Tool [read] result (ok): text only " + "t".repeat(200) },
      { role: "user", content: "Tool [computer] result (ok): shot", images: [{ mediaType: "image/jpeg", data: "S".repeat(100_000), source: "screenshot" }] },
      ...Array.from({ length: 8 }, (_, i) => ({ role: "user" as const, content: `Tool [read] result (ok): recent ${i}` })),
    ];
    const mixedRes = trimToolResultsInPlace(mixed, { budgetTokens: 100_000, keepRecent: 8, maxHistoryImageBytes: 12 * 1024 * 1024 });
    expect(mixedRes.trimmed).toBe(1);
    expect(mixed[1]!.content).toContain("text only");
    expect(mixed[2]!.images).toBeUndefined();
  });

  test("M6 & M7: captureAfter failure returns success+warning+mutationMayHaveOccurred; cliclick AX warning fails closed", async () => {
    const cwd = await mkTemp("jeo-m6-m7-");
    const origSpawn = Bun.spawn;
    let captureShouldFail = true;
    let emitAxWarning = false;
    Bun.spawn = ((argv: string[]) => {
      const isCapture = argv[0] === "screencapture" || argv[0] === "scrot";
      const stderrText = !isCapture && emitAxWarning
        ? "WARNING: Accessibility privileges not enabled. Many actions may fail.\n"
        : isCapture && captureShouldFail
          ? "screencapture failed\n"
          : "";
      const exitCode = isCapture && captureShouldFail ? 1 : 0;
      return {
        exited: Promise.resolve(exitCode),
        exitCode,
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({
          start(c) {
            if (stderrText) c.enqueue(new TextEncoder().encode(stderrText));
            c.close();
          },
        }),
      };
    }) as any;
    try {
      computerSupervisor.startHostHeartbeat(500);
      const m6 = await executeComputerAction(
        { action: "click", x: 10, y: 20, captureAfter: true, settleMs: 0, maxSettleMs: 0 },
        { cwd, secureInputEnabled: false },
      );
      expect(m6.success).toBe(true);
      expect(m6.mutationMayHaveOccurred).toBe(true);
      expect(m6.output).toContain("post-action screenshot capture failed");

      if (process.platform === "darwin") {
        captureShouldFail = false;
        emitAxWarning = true;
        const m7 = await executeComputerAction(
          { action: "move", x: 10, y: 20, captureAfter: false },
          { cwd, secureInputEnabled: false },
        );
        expect(m7.success).toBe(false);
        expect(m7.error).toContain("Accessibility privileges are not enabled");
      }
    } finally {
      Bun.spawn = origSpawn;
    }
  });

  test("L2: encodeImageToPareto aborts promptly when AbortSignal is aborted", async () => {
    const png = makeSolidPng(320, 240, [10, 20, 30]);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(encodeImageToPareto(png, { signal: ctrl.signal })).rejects.toThrow(/aborted/i);
  });

  test("L3: macOS capture failure mentions Screen Recording permission", async () => {
    if (process.platform !== "darwin") return;
    const cwd = await mkTemp("jeo-l3-sr-");
    const origSpawn = Bun.spawn;
    Bun.spawn = (() => ({
      exited: Promise.resolve(1),
      exitCode: 1,
      stdout: new ReadableStream({ start(c) { c.close(); } }),
      stderr: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("could not create image")); c.close(); } }),
    })) as any;
    try {
      const res = await executeComputerAction({ action: "screenshot" }, { cwd });
      expect(res.success).toBe(false);
      expect(res.error).toContain("Screen Recording");
    } finally {
      Bun.spawn = origSpawn;
    }
  });

  test("L4: previous frame diff is tracked independently per display ID", async () => {
    const cwd = await mkTemp("jeo-l4-disp-");
    const redPng = makeSolidPng(128, 128, [220, 20, 20]);
    const bluePng = makeSolidPng(128, 128, [20, 20, 220]);
    const origSpawn = Bun.spawn;
    let nextPng = redPng;
    Bun.spawn = ((argv: string[]) => {
      if (argv[0] === "screencapture" || argv[0] === "scrot") {
        const outFile = argv.at(-1)!;
        require("node:fs").writeFileSync(outFile, nextPng);
        return {
          exited: Promise.resolve(0),
          exitCode: 0,
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
        };
      }
      if (argv[0] === "/usr/bin/osascript") {
        const out = JSON.stringify([
          { x: 0, y: 0, w: 128, h: 128, scale: 1 },
          { x: 128, y: 0, w: 128, h: 128, scale: 1 },
        ]);
        return {
          exited: Promise.resolve(0),
          exitCode: 0,
          stdout: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(out)); c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
        };
      }
      return {
        exited: Promise.resolve(0),
        exitCode: 0,
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
      };
    }) as any;
    try {
      nextPng = redPng;
      await executeComputerAction({ action: "screenshot", display: 1 }, { cwd });
      nextPng = bluePng;
      await executeComputerAction({ action: "screenshot", display: 2 }, { cwd });
      // Re-capturing display 1 with redPng must compare against display 1's redPng (0% diff), NOT display 2's bluePng!
      nextPng = redPng;
      const d1Repeat = await executeComputerAction({ action: "screenshot", display: 1 }, { cwd });
      expect(d1Repeat.success).toBe(true);
      expect(d1Repeat.diffPct).toBe(0);
    } finally {
      Bun.spawn = origSpawn;
    }
  });

  test("L5: redactActionForAudit uses a per-session HMAC key (not unsalted sha256)", () => {
    const secret = "short-pin-1234";
    const unsalted = crypto.createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12);
    const redacted = redactActionForAudit({ action: "type", text: secret }, {}) as any;
    expect(redacted.text.redacted).toBe(true);
    expect(redacted.text.hmac).toBe(true);
    expect(redacted.text.sha256Prefix).not.toBe(unsalted);
  });

  test("L7: batch rejects > MAX_BATCH_ACTIONS (30) before running step 0", async () => {
    const cwd = await mkTemp("jeo-l7-batch-");
    computerSupervisor.startHostHeartbeat(500);
    const actions = Array.from({ length: MAX_BATCH_ACTIONS + 1 }, () => ({ action: "wait" as const, duration: 0 }));
    const res = await executeComputerAction({ action: "batch", actions }, { cwd, secureInputEnabled: false });
    expect(res.success).toBe(false);
    expect(res.error).toContain(`maximum allowed length of ${MAX_BATCH_ACTIONS}`);
  });

  test("N1: smartSettleCapture returns early on 2 matching static frames and bounds slow animating polls by maxSettleMs", async () => {
    const pxA = { width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(10) };
    const pxB = { width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(200) };

    // Static unchanged screen: 2 matching frames return early with settled: true even though diff vs prevFrame is 0%.
    const staticRes = await smartSettleCapture(
      async () => ({ pixels: pxA }),
      { prevFrame: pxA, settleMs: 0, maxSettleMs: 800, pollIntervalMs: 10 },
    );
    expect(staticRes.polls).toBe(2);
    expect(staticRes.settled).toBe(true);
    expect(staticRes.diffPct).toBe(0);

    // Continuously animating slow capture: takes exactly 2 frames, stops once elapsed >= maxSettleMs, returns settled: false.
    let animIdx = 0;
    const animRes = await smartSettleCapture(
      async () => {
        await Bun.sleep(50);
        return { pixels: animIdx++ % 2 === 0 ? pxA : pxB };
      },
      { prevFrame: pxA, settleMs: 0, maxSettleMs: 80, pollIntervalMs: 10 },
    );
    expect(animRes.polls).toBe(2);
    expect(animRes.settled).toBe(false);
  });

  test("N2: mutating computer action with no diffPct/hash (captureAfter: false) still advances screen epoch", async () => {
    const cwd = await mkTemp("jeo-n2-epoch-");
    let clicks = 0;
    const history: Message[] = [{ role: "user", content: "click 5x with captureAfter:false" }];
    scriptedReplies = [
      ...Array.from({ length: 5 }, () => JSON.stringify({ tool: "computer", arguments: { action: "click", x: 10, y: 20, captureAfter: false } })),
      JSON.stringify({ tool: "done", arguments: { reason: "done" } }),
    ];
    const res = await runAgentLoop(history, {
      cwd,
      maxSteps: 10,
      tools: {
        computer: async () => {
          clicks++;
          return { success: true, output: `Clicked ${clicks}` };
        },
      },
    });
    expect(res.done).toBe(true);
    expect(clicks).toBe(5);
    expect(history.some(m => m.content.includes("result has not changed"))).toBe(false);
  });

  test("N3: blocks ANY cmd+...+q chord (including cmd+alt+shift+q and cmd+alt+q) while allowing non-cmd q chords", () => {
    const policy = new CuaRiskPolicy();
    for (const key of ["cmd+alt+shift+q", "cmd+alt+q", "super+option+shift+q", "Command+Option+Control+Q"]) {
      expect(policy.evaluate({ action: "keypress", key }, { platform: "darwin" }).allowed).toBe(false);
    }
    expect(policy.evaluate({ action: "keypress", key: "shift+q" }, { platform: "darwin" }).allowed).toBe(true);
    expect(policy.evaluate({ action: "keypress", key: "ctrl+q" }, { platform: "darwin" }).allowed).toBe(true);
  });

  test("N4: post-action settle captures save only the final settled frame to tmpFramesDir", async () => {
    const cwd = await mkTemp("jeo-n4-frames-");
    const prevCfg = process.env.JEO_CONFIG_DIR;
    process.env.JEO_CONFIG_DIR = cwd;
    const png1 = makeSolidPng(128, 128, [10, 10, 10]);
    const png2 = makeSolidPng(128, 128, [200, 10, 10]);
    const png3 = makeSolidPng(128, 128, [10, 200, 10]);
    const seq = [png1, png2, png3, png3];
    let capIdx = 0;
    const origSpawn = Bun.spawn;
    Bun.spawn = ((argv: string[]) => {
      if (argv[0] === "screencapture" || argv[0] === "scrot") {
        const outFile = argv.at(-1)!;
        const buf = seq[Math.min(capIdx++, seq.length - 1)]!;
        require("node:fs").writeFileSync(outFile, buf);
      }
      return {
        exited: Promise.resolve(0),
        exitCode: 0,
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
      };
    }) as any;
    try {
      computerSupervisor.startHostHeartbeat(500);
      const res = await executeComputerAction(
        { action: "click", x: 10, y: 20, captureAfter: true, settleMs: 0, maxSettleMs: 500 },
        { cwd, secureInputEnabled: false },
      );
      expect(res.success).toBe(true);
      expect(capIdx).toBeGreaterThanOrEqual(2);
      expect(res.images?.[0]?.ref).toBeDefined();
      const savedFiles = await fs.readdir(tmpFramesDir({ JEO_CONFIG_DIR: cwd }));
      expect(savedFiles).toEqual([res.images![0]!.ref!]);
    } finally {
      Bun.spawn = origSpawn;
      if (prevCfg === undefined) delete process.env.JEO_CONFIG_DIR;
      else process.env.JEO_CONFIG_DIR = prevCfg;
    }
  });

  test("N6: Screen Recording hint is omitted on abort and invalid display errors", async () => {
    if (process.platform !== "darwin") return;
    const cwd = await mkTemp("jeo-n6-hint-");
    const origSpawn = Bun.spawn;
    Bun.spawn = (() => ({
      exited: Promise.resolve(1),
      exitCode: 1,
      stdout: new ReadableStream({ start(c) { c.close(); } }),
      stderr: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("Invalid display specified. Only 1 display available."));
          c.close();
        },
      }),
    })) as any;
    try {
      const invalidDisp = await executeComputerAction({ action: "screenshot", display: 9 }, { cwd });
      expect(invalidDisp.success).toBe(false);
      expect(invalidDisp.error).not.toContain("Screen Recording");

      const ctrl = new AbortController();
      Bun.spawn = (() => {
        ctrl.abort();
        return {
          exited: Promise.resolve(1),
          exitCode: 1,
          kill: () => {},
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
        };
      }) as any;
      const aborted = await executeComputerAction({ action: "screenshot" }, { cwd, signal: ctrl.signal });
      expect(aborted.success).toBe(false);
      expect(aborted.error).not.toContain("Screen Recording");
    } finally {
      Bun.spawn = origSpawn;
    }
  });
});
