import { afterEach, describe, expect, it } from "bun:test";
import { routePrompt } from "../src/agent/prompt-router.ts";

describe("qev route-model", () => {
  const prevEnv = { ...process.env };

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  });

  it("escalates ambiguous prompts to local qev /v1/systemone before paid LLM classifier", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          model: "qev-0.8b-text-Q8_0",
          answers: {
            tier: {
              type: "choice",
              choice: "complex",
              probabilities: { trivial: 0.05, standard: 0.12, complex: 0.78, architectural: 0.05 },
            },
          },
        });
      },
    });
    try {
      process.env.JEO_QEV_URL = `http://127.0.0.1:${server.port}/v1/systemone`;
      const decision = await routePrompt("check this behavior", {
        defaultModel: "claude-sonnet-4-6",
        routing: { enabled: true, confidenceThreshold: 0.99 },
        roles: { complex: "claude-sonnet-4-6", architectural: "claude-opus-4-6" },
      } as any);
      expect(decision?.tier).toBe("complex");
      expect(decision?.source).toBe("llm");
    } finally {
      server.stop(true);
    }
  });
});
