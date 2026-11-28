import type { ChatRequest, NormalizedCompletion, ToolCall } from "./types.ts";

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
}

export function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function buildHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }
  return headers;
}

export async function listModels(opts: ClientOptions): Promise<string[]> {
  const url = `${normalizeBaseUrl(opts.baseUrl)}/models`;
  const res = await fetch(url, {
    method: "GET",
    headers: buildHeaders(opts.apiKey),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`GET ${url} returned HTTP ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as { data?: Array<{ id?: string }> };
  return (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
}

export async function chatCompletion(
  opts: ClientOptions,
  req: ChatRequest,
): Promise<NormalizedCompletion> {
  const url = `${normalizeBaseUrl(opts.baseUrl)}/chat/completions`;
  const startedAt = performance.now();

  const res = await fetch(url, {
    method: "POST",
    headers: buildHeaders(opts.apiKey),
    body: JSON.stringify({ ...req, stream: false }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });

  const latencyMs = Math.round(performance.now() - startedAt);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`POST ${url} returned HTTP ${res.status}: ${errText.slice(0, 400)}`);
  }

  const body = (await res.json()) as Record<string, unknown>;
  return parseCompletionBody(body, res.status, latencyMs);
}

export interface StreamProbeResult {
  status: number;
  ttftMs: number | null;
  totalMs: number;
  chunksReceived: number;
  content: string;
  reasoningContent: string;
  abortedEarly: boolean;
}

export async function streamChatCompletion(
  opts: ClientOptions,
  req: ChatRequest,
  abortAfterChunks?: number,
): Promise<StreamProbeResult> {
  const url = `${normalizeBaseUrl(opts.baseUrl)}/chat/completions`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
  const startedAt = performance.now();

  let ttftMs: number | null = null;
  let chunksReceived = 0;
  let content = "";
  let reasoningContent = "";
  let abortedEarly = false;
  let status = 0;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildHeaders(opts.apiKey),
      body: JSON.stringify({ ...req, stream: true }),
      signal: controller.signal,
    });
    status = res.status;
    if (!res.ok || !res.body) {
      throw new Error(`Streaming POST ${url} failed with HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        try {
          const chunk = JSON.parse(payload) as {
            choices?: Array<{
              delta?: { content?: string; reasoning_content?: string; reasoning?: string };
            }>;
          };
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          const piece = delta.content ?? "";
          const think = delta.reasoning_content ?? delta.reasoning ?? "";
          if ((piece || think) && ttftMs === null) {
            ttftMs = Math.round(performance.now() - startedAt);
          }
          if (piece) content += piece;
          if (think) reasoningContent += think;
          chunksReceived++;

          if (abortAfterChunks && chunksReceived >= abortAfterChunks) {
            abortedEarly = true;
            controller.abort();
            await reader.cancel().catch(() => {});
            break;
          }
        } catch {
          // Ignore partial or non-JSON SSE keepalives
        }
      }

      if (abortedEarly) break;
    }
  } catch (err) {
    if (!abortedEarly) {
      throw err;
    }
  } finally {
    clearTimeout(timeout);
  }

  return {
    status,
    ttftMs,
    totalMs: Math.round(performance.now() - startedAt),
    chunksReceived,
    content,
    reasoningContent,
    abortedEarly,
  };
}

export function parseCompletionBody(
  body: Record<string, unknown>,
  status: number,
  latencyMs: number,
): NormalizedCompletion {
  const choices = Array.isArray(body.choices)
    ? (body.choices as Array<Record<string, unknown>>)
    : [];
  const first = choices[0] ?? {};
  const message = (first.message ?? {}) as Record<string, unknown>;

  const rawContent = typeof message.content === "string" ? message.content : "";
  const explicitReasoning =
    typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string"
        ? message.reasoning
        : "";

  const { cleanContent, inlineReasoning } = splitInlineThinkBlocks(rawContent);
  const reasoningContent = explicitReasoning || inlineReasoning;

  const toolCalls = Array.isArray(message.tool_calls)
    ? (message.tool_calls as ToolCall[])
    : [];

  const usage = (body.usage ?? {}) as Record<string, unknown>;
  const promptDetails = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const timings = (body.timings ?? {}) as Record<string, unknown>;

  const promptTokens = asNumber(usage.prompt_tokens) ?? asNumber(timings.prompt_n);
  const completionTokens = asNumber(usage.completion_tokens) ?? asNumber(timings.predicted_n);

  // Extract cache telemetry across OpenAI, vLLM, Anthropic-compat, and llama.cpp server formats
  const cachedTokens =
    asNumber(promptDetails.cached_tokens) ??
    asNumber(usage.prompt_cache_hit_tokens) ??
    asNumber(timings.cache_n);

  const promptMs = asNumber(timings.prompt_ms);

  let decodeTokPerSec = asNumber(timings.predicted_per_second);
  if (decodeTokPerSec === null && completionTokens !== null && latencyMs > 0) {
    const genMs = promptMs !== null && latencyMs > promptMs ? latencyMs - promptMs : latencyMs;
    decodeTokPerSec = genMs > 0 ? Number(((completionTokens / genMs) * 1000).toFixed(1)) : null;
  }

  return {
    status,
    latencyMs,
    content: cleanContent,
    reasoningContent,
    finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null,
    toolCalls,
    promptTokens,
    completionTokens,
    cachedTokens,
    promptMs,
    decodeTokPerSec,
    raw: body,
  };
}

export function splitInlineThinkBlocks(text: string): {
  cleanContent: string;
  inlineReasoning: string;
} {
  const thinkBlocks: string[] = [];
  const closed = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    thinkBlocks.push(inner.trim());
    return "";
  });

  // Detect unclosed <think> (classic reasoning-budget starvation)
  const unclosedIdx = closed.search(/<think>/i);
  if (unclosedIdx !== -1) {
    const inside = closed.slice(unclosedIdx + 7).trim();
    if (inside) thinkBlocks.push(inside);
    return {
      cleanContent: closed.slice(0, unclosedIdx).trim(),
      inlineReasoning: thinkBlocks.join("\n"),
    };
  }

  return {
    cleanContent: closed.trim(),
    inlineReasoning: thinkBlocks.join("\n"),
  };
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
