const DEFAULT_HEADER_TIMEOUT_MS = 45_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

type FetchFn = typeof globalThis.fetch;

export type ProviderStallGuardOptions = {
  headerTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
};

function requestUrlAndMethod(
  input: Parameters<FetchFn>[0],
  init?: RequestInit,
): { url: URL | null; method: string } {
  const method = (
    init?.method ??
    (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  try {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return { url: new URL(raw), method };
  } catch {
    return { url: null, method };
  }
}

export function isGuardedProviderInferenceRequest(
  input: Parameters<FetchFn>[0],
  init?: RequestInit,
): boolean {
  const { url, method } = requestUrlAndMethod(input, init);
  if (!url || method !== "POST") return false;
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname;
  if (
    host === "daily-cloudcode-pa.googleapis.com" ||
    host === "cloudcode-pa.googleapis.com"
  ) {
    return (
      pathname.includes(":streamGenerateContent") ||
      pathname.includes(":generateContent")
    );
  }
  if (host === "chatgpt.com") {
    return pathname.startsWith("/backend-api/codex/");
  }
  if (host === "api.openai.com") {
    return (
      pathname.startsWith("/v1/responses") ||
      pathname.startsWith("/v1/chat/completions")
    );
  }
  if (host === "api.githubcopilot.com") {
    return (
      pathname.startsWith("/chat/completions") ||
      pathname.startsWith("/responses")
    );
  }
  return false;
}

function wrapStreamingBodyWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  externalSignal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const clearTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const cleanup = () => {
    closed = true;
    clearTimer();
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const fail = (error: unknown) => {
    if (closed) return;
    cleanup();
    void reader.cancel(error).catch(() => undefined);
    try {
      controllerRef?.error(error);
    } catch {}
  };

  const onExternalAbort = () => {
    fail(
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      void reader.cancel().catch(() => undefined);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(
            externalSignal.reason instanceof Error
              ? externalSignal.reason
              : new DOMException("The operation was aborted.", "AbortError"),
          );
        },
      });
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    async pull(controller) {
      if (closed) return;
      clearTimer();
      const timeoutError = new DOMException(
        `Provider stream stalled with no data for ${Math.round(idleTimeoutMs / 1000)}s.`,
        "TimeoutError",
      );
      idleTimer = setTimeout(() => fail(timeoutError), idleTimeoutMs);
      try {
        const result = await reader.read();
        clearTimer();
        if (closed) return;
        if (result.done) {
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (error) {
        fail(error);
      }
    },
    cancel(reason) {
      cleanup();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function createProviderStallGuardFetch(
  baseFetch: FetchFn,
  options?: ProviderStallGuardOptions,
): FetchFn {
  const headerTimeoutMs = options?.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
  const streamIdleTimeoutMs =
    options?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

  const guarded = async (
    input: Parameters<FetchFn>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (!isGuardedProviderInferenceRequest(input, init)) {
      return baseFetch(input, init);
    }

    const externalSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const headerController = new AbortController();
    const headerTimeoutError = new DOMException(
      `Provider response headers timed out after ${Math.round(headerTimeoutMs / 1000)}s.`,
      "TimeoutError",
    );
    const headerTimer = setTimeout(
      () => headerController.abort(headerTimeoutError),
      headerTimeoutMs,
    );
    const combinedSignal = externalSignal
      ? AbortSignal.any([externalSignal, headerController.signal])
      : headerController.signal;

    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal: combinedSignal });
    } catch (error) {
      if (headerController.signal.aborted && !externalSignal?.aborted) {
        throw headerTimeoutError;
      }
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (
      response.ok &&
      response.body &&
      contentType.includes("text/event-stream")
    ) {
      const guardedBody = wrapStreamingBodyWithIdleTimeout(
        response.body,
        streamIdleTimeoutMs,
        externalSignal,
      );
      return new Response(guardedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    return response;
  };

  return Object.assign(guarded, baseFetch);
}

let installed = false;

export function installProviderStallGuard(
  options?: ProviderStallGuardOptions,
): void {
  if (installed) return;
  installed = true;
  globalThis.fetch = createProviderStallGuardFetch(globalThis.fetch, options);
}
