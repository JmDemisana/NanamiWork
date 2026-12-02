import { expect, test } from "bun:test";
import {
  createProviderStallGuardFetch,
  isGuardedProviderInferenceRequest,
} from "../src/provider-stall-guard.js";
import * as gatewayQuotaPlugin from "../src/opencode-plugins/openwork-gateway-quota.js";

test("openwork-gateway-quota exports only the plugin factory", () => {
  expect(Object.keys(gatewayQuotaPlugin)).toEqual(["OpenWorkGatewayQuota"]);
  expect(typeof gatewayQuotaPlugin.OpenWorkGatewayQuota).toBe("function");
});

test("guards only upstream LLM inference POST requests", () => {
  expect(
    isGuardedProviderInferenceRequest(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      { method: "POST" },
    ),
  ).toBe(true);
  expect(
    isGuardedProviderInferenceRequest(
      "https://chatgpt.com/backend-api/codex/responses",
      { method: "POST" },
    ),
  ).toBe(true);
  expect(
    isGuardedProviderInferenceRequest(
      "https://api.githubcopilot.com/chat/completions",
      { method: "POST" },
    ),
  ).toBe(true);
  expect(
    isGuardedProviderInferenceRequest(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      { method: "POST" },
    ),
  ).toBe(false);
  expect(
    isGuardedProviderInferenceRequest(
      "http://127.0.0.1:8788/event",
      { method: "GET" },
    ),
  ).toBe(false);
});

test("aborts hung response headers with TimeoutError", async () => {
  const hangingFetch = Object.assign(
    (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("Aborted")),
          { once: true },
        );
      }),
    globalThis.fetch,
  );
  const guarded = createProviderStallGuardFetch(hangingFetch, {
    headerTimeoutMs: 40,
    streamIdleTimeoutMs: 80,
  });

  let caught: unknown = null;
  try {
    await guarded(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      { method: "POST", body: "{}" },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).name).toBe("TimeoutError");
  expect((caught as Error).message).toMatch(/response headers timed out/i);
});

test("errors stalled SSE streams with TimeoutError while allowing healthy streams", async () => {
  const encoder = new TextEncoder();
  let mode: "stall" | "healthy" = "stall";
  const mockFetch = Object.assign(
    async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
          if (mode === "healthy") {
            setTimeout(() => {
              controller.enqueue(encoder.encode("data: second\n\n"));
              controller.close();
            }, 25);
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
    globalThis.fetch,
  );
  const guarded = createProviderStallGuardFetch(mockFetch, {
    headerTimeoutMs: 200,
    streamIdleTimeoutMs: 60,
  });

  mode = "healthy";
  const okRes = await guarded(
    "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    { method: "POST", body: "{}" },
  );
  expect(await okRes.text()).toBe("data: first\n\ndata: second\n\n");

  mode = "stall";
  const stalledRes = await guarded(
    "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    { method: "POST", body: "{}" },
  );
  let streamError: unknown = null;
  try {
    await stalledRes.text();
  } catch (error) {
    streamError = error;
  }
  expect(streamError).toBeInstanceOf(Error);
  expect((streamError as Error).name).toBe("TimeoutError");
  expect((streamError as Error).message).toMatch(/stream stalled/i);
});
