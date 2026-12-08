import { describe, expect, test } from "bun:test";
import { messengerLimitReply, messengerUsageFallback } from "../src/messenger/model-policy";
import { friendlyProviderError } from "../src/util/provider-error";
import { parseMessengerConfig } from "../src/messenger/config";

const failure = (doneReason: string) => ({ done: false, steps: 1, doneReason });

describe("messenger model policy", () => {
  test("switches only for persistent usage limits, including ones reached mid-turn", () => {
    for (const reason of ["quota exceeded", "Error: Gemini usage/quota limit reached — auto-retry was skipped.", "usage limit reached"]) {
      expect(messengerUsageFallback("terra", "gemini", failure(reason))).toBe("terra");
    }
    for (const reason of ["429 rate limit", "HTTP 500", "credential rejected", "safety refusal", "payment required", "resource exhausted"]) {
      expect(messengerUsageFallback("terra", "gemini", failure(reason))).toBeUndefined();
    }
    // A limit reached after several completed steps must still switch models: the rerun resumes the
    // shared history, and without it the worker dies and the user sees the generic failure reply.
    for (const steps of [2, 7, 40]) {
      expect(messengerUsageFallback("terra", "gemini", { ...failure("usage/quota limit reached"), steps })).toBe("terra");
      expect(messengerUsageFallback("terra", "gemini", { ...failure("429 rate limit"), steps })).toBeUndefined();
    }
    expect(messengerUsageFallback("terra", "gemini", { ...failure("quota exceeded"), stopClass: "guard" })).toBeUndefined();
    expect(messengerUsageFallback("terra", "gemini", { ...failure("quota exceeded"), done: true })).toBeUndefined();
    expect(messengerUsageFallback("gemini", "gemini", failure("quota exceeded"))).toBeUndefined();
  });
  test("explains a provider limit to the chat user instead of failing generically", () => {
    // The engine's stop reason is `Error: ${friendlyProviderError(err)}`; build it the same way.
    const stopped = (err: unknown) => failure(`Error: ${friendlyProviderError(err)}`);
    const quota = stopped(Object.assign(new Error("antigravity request failed: quota exceeded for this model"), { status: 429 }));
    const withoutFallback = messengerLimitReply(quota, false);
    expect(withoutFallback).toContain("usage limit was reached");
    expect(withoutFallback).toContain("Try again once the limit resets.");
    expect(withoutFallback).toContain("usageFallbackModel");
    // With a fallback configured the limit hit both models; the setup hint would be wrong advice.
    const withFallback = messengerLimitReply(quota, true);
    expect(withFallback).toContain("usage limit was reached");
    expect(withFallback).not.toContain("usageFallbackModel");

    const rateLimited = messengerLimitReply(stopped(Object.assign(new Error("openai request failed: too many requests"), { status: 429 })), false);
    expect(rateLimited).toBe("The model provider is rate limiting requests, so this request stopped before it finished. Try again in a moment.");
    const timed = messengerLimitReply(failure("Error: Rate limited by OpenAI (HTTP 429). Server requested retry after 2m 5s. Auto-retry cannot clear this window right now."), false);
    expect(timed).toBe("The model provider is rate limiting requests, so this request stopped before it finished. Try again in 2m 5s.");

    // CLI-only advice from the provider error never reaches the chat channel.
    for (const reply of [withoutFallback, withFallback, rateLimited, timed]) {
      expect(reply).not.toContain("/model");
      expect(reply).not.toContain("ollama");
    }

    // Every other stop keeps its existing handling.
    for (const reason of ["Error: OpenAI rejected the credential (HTTP 401).", "HTTP 500", "Stopped: step budget exhausted", ""]) {
      expect(messengerLimitReply(failure(reason), false)).toBeUndefined();
    }
    expect(messengerLimitReply({ done: false, steps: 1 }, false)).toBeUndefined();
    expect(messengerLimitReply({ ...quota, done: true }, false)).toBeUndefined();
    expect(messengerLimitReply({ ...quota, stopClass: "repeat" }, false)).toBeUndefined();
    expect(messengerLimitReply({ ...quota, completionRejected: true }, false)).toBeUndefined();
  });
  test("treats a provider account-verification block like a limit instead of a dead worker", () => {
    const raw = `Antigravity request failed (HTTP 403): {"error":{"code":403,"message":"Verify your account to continue.","status":"PERMISSION_DENIED","details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/v3/signin/continue?plt=abc\\u0026sarp=1"}}]}}`;
    const friendly = friendlyProviderError(new Error(raw));
    for (const reason of [raw, friendly]) {
      expect(messengerUsageFallback("flash", "pro", failure(reason))).toBe("flash");
      expect(messengerUsageFallback("pro", "pro", failure(reason))).toBeUndefined();
      expect(messengerUsageFallback(undefined, "pro", failure(reason))).toBeUndefined();
    }
    const reply = messengerLimitReply(failure(friendly), false)!;
    expect(reply).toContain("https://accounts.google.com/v3/signin/continue?plt=abc&sarp=1");
    expect(reply).toContain("usageFallbackModel");
    expect(reply).not.toContain("jeo auth");
    expect(messengerLimitReply(failure(friendly), true)).not.toContain("usageFallbackModel");
    expect(messengerLimitReply(failure("Verify your account to continue."), true)).toContain("account verification");
    // A plain credential rejection is still not a verification block.
    expect(messengerUsageFallback("flash", "pro", failure("Error: OpenAI rejected the credential (HTTP 403)."))).toBeUndefined();
    expect(messengerLimitReply(failure("Error: OpenAI rejected the credential (HTTP 403)."), true)).toBeUndefined();
  });
  test("accepts model policy only on Discord and requires a primary model", () => {
    const discord = { allowedUserIds: ["1"], model: "gemini", usageFallbackModel: "terra" };
    expect(parseMessengerConfig({ platforms: { discord } }, ".").platforms.discord?.usageFallbackModel).toBe("terra");
    expect(() => parseMessengerConfig({ platforms: { telegram: discord } }, ".")).toThrow();
    expect(() => parseMessengerConfig({ platforms: { discord: { allowedUserIds: ["1"], usageFallbackModel: "terra" } } }, ".")).toThrow("requires discord.model");
  });
  test("rejects obsolete sandbox configuration on messenger configs", () => {
    expect(() => parseMessengerConfig({ cwd: "workspace", sessionDir: "sessions", sandbox: { backend: "native" }, platforms: { discord: { allowedUserIds: ["1"], model: "gemini" } } }, ".")).toThrow("unknown setting");
  });
});
