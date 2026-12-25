import { describe, expect, test } from "bun:test";
import "../../src/ai/model-manager";
import { anthropicPayload } from "../../src/ai/providers/anthropic";
import { openaiRequest } from "../../src/ai/providers/openai";
import { codexResponsesRequest } from "../../src/ai/providers/openai-responses";
import { geminiRequest } from "../../src/ai/providers/gemini";
import { antigravityRequest } from "../../src/ai/providers/antigravity";
import { ollamaRequest } from "../../src/ai/providers/ollama";
import type { ImageAttachment, Message } from "../../src/ai/types";

const SHOT_LOW: ImageAttachment = {
  mediaType: "image/jpeg",
  data: "LOWDATA",
  width: 448,
  height: 288,
  detail: "low",
  epoch: 1,
};

const SHOT_HIGH: ImageAttachment = {
  mediaType: "image/jpeg",
  data: "HIGHDATA",
  width: 1184,
  height: 768,
  detail: "high",
};

const SHOT_PLAIN: ImageAttachment = {
  mediaType: "image/png",
  data: "PLAINDATA",
};

function toolTurnHistory(model: string, provider: string, image: ImageAttachment): Message[] {
  return [
    { role: "system", content: "sys" },
    { role: "user", content: "click button" },
    {
      role: "assistant",
      content: '{"tool":"computer","arguments":{"action":"screenshot"}}',
      toolUse: [{ id: "call_1", tool: "computer", arguments: { action: "screenshot" } }],
      reasoningArtifacts: [
        provider === "anthropic"
          ? { provider: "anthropic", model, text: "think", signature: "sig-1" }
          : provider === "openai"
            ? { provider: "openai", model, itemId: "rs_1", encrypted: "enc_1" }
            : { provider: provider as any, model, thoughtSignature: "ts_1" },
      ],
    },
    {
      role: "user",
      content: "Screenshot captured.",
      images: [image],
      toolResults: [{ id: "call_1", output: "Screenshot captured.", isError: false }],
    },
  ];
}

describe("Provider multimodal native tool-result matrix", () => {
  test("gemini: preserves images as inlineData with thinking ON (native functionResponse) AND OFF", () => {
    const cred = { kind: "api_key" as const, provider: "gemini" as const, token: "k" };
    const model = "gemini-2.5-flash";
    const history = toolTurnHistory(model, "gemini", SHOT_HIGH);

    const withThinking = JSON.parse(
      geminiRequest(history, { model, reasoningEffort: "low" } as any, cred, "generateContent", false).body,
    );
    const fnTurnParts = withThinking.contents[2].parts;
    expect(fnTurnParts.some((p: any) => p.functionResponse?.name === "computer")).toBe(true);
    expect(fnTurnParts.some((p: any) => p.inlineData?.data === "HIGHDATA" && p.inlineData?.mimeType === "image/jpeg")).toBe(true);

    const withoutThinking = JSON.parse(
      geminiRequest(history, { model, reasoningEffort: "none" } as any, cred, "generateContent", true).body,
    );
    const plainParts = withoutThinking.contents[2].parts;
    expect(plainParts.some((p: any) => p.inlineData?.data === "HIGHDATA")).toBe(true);
  });

  test("antigravity: preserves images as inlineData after functionResponse", () => {
    const cred = { kind: "oauth" as const, provider: "antigravity" as const, token: "t" };
    const model = "gemini-2.5-flash";
    const history = toolTurnHistory(model, "antigravity", SHOT_HIGH);
    const body = JSON.parse(antigravityRequest(history, { model, reasoningEffort: "low" } as any, cred, undefined, "test-project").body);
    const parts = body.request.contents[2].parts;
    expect(parts.some((p: any) => p.functionResponse?.name === "computer")).toBe(true);
    expect(parts.some((p: any) => p.inlineData?.data === "HIGHDATA")).toBe(true);
  });

  test("anthropic: keeps tool images on native replay and stamps 3rd cache_control breakpoint at archived epoch watermark", () => {
    const model = "claude-sonnet-4-5";
    const history: Message[] = [
      ...toolTurnHistory(model, "anthropic", SHOT_LOW),
      { role: "assistant", content: "next" },
      { role: "user", content: "latest", images: [SHOT_HIGH] },
    ];
    const payload = JSON.parse(
      anthropicPayload(history, { model, reasoningEffort: "low" } as any, false, true),
    );
    // Index 2 is the archived tool-result turn (epoch watermark < last index 4).
    const watermarkContent = payload.messages[2].content;
    expect(watermarkContent.some((b: any) => b.type === "image" && b.source.data === "LOWDATA")).toBe(true);
    expect(watermarkContent.at(-1).cache_control).toEqual({ type: "ephemeral" });
    // Last message still gets its tail breakpoint.
    expect(payload.messages[4].content.at(-1).cache_control).toEqual({ type: "ephemeral" });
  });

  test("openai chat: forwards detail when set and omits detail when absent", () => {
    const cred = { kind: "api_key" as const, provider: "openai" as const, token: "k" };
    const msgs: Message[] = [
      { role: "user", content: "compare", images: [SHOT_LOW, SHOT_HIGH, SHOT_PLAIN] },
    ];
    const body = JSON.parse(openaiRequest(msgs, { model: "gpt-4o" } as any, cred, false).body);
    const parts = body.messages[0].content.filter((p: any) => p.type === "image_url");
    expect(parts[0].image_url.detail).toBe("low");
    expect(parts[1].image_url.detail).toBe("high");
    expect("detail" in parts[2].image_url).toBe(false);
  });

  test("openai-responses: forwards detail on plain & native tool-result images and omits when absent", () => {
    const cred = { kind: "oauth" as const, provider: "openai" as const, token: "t" };
    const model = "gpt-5.5";
    const native = toolTurnHistory(model, "openai", SHOT_LOW);
    const nativeBody = JSON.parse(codexResponsesRequest(native, { model } as any, cred).body);
    const trailingImg = nativeBody.input.at(-1).content[0];
    expect(trailingImg).toEqual({
      type: "input_image",
      image_url: "data:image/jpeg;base64,LOWDATA",
      detail: "low",
    });

    const plainBody = JSON.parse(
      codexResponsesRequest([{ role: "user", content: "hi", images: [SHOT_PLAIN] }], { model } as any, cred).body,
    );
    expect(plainBody.input[0].content[1]).toEqual({
      type: "input_image",
      image_url: "data:image/png;base64,PLAINDATA",
    });
  });

  test("ollama: forwards raw base64 image array", () => {
    const msgs: Message[] = [{ role: "user", content: "inspect", images: [SHOT_HIGH] }];
    const body = JSON.parse(ollamaRequest(msgs, { model: "llava" } as any, false).body);
    expect(body.messages[0].images).toEqual(["HIGHDATA"]);
  });
});
