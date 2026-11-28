import { chatCompletion, listModels, streamChatCompletion, type ClientOptions } from "./client.ts";
import type {
  ChatMessage,
  ProbeConfig,
  ProbeId,
  ProbeResult,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

export const ALL_PROBES: ProbeId[] = [
  "endpoint",
  "prefix-cache",
  "tool-choice-none-cache",
  "tool-calling",
  "thinking-budget",
  "parallel-slots",
];

const RAW_TOOL_MARKUP_RE =
  /<\|?tool_call\|?>|<\/\|?tool_call\|?>|<function=[a-z0-9_-]+>|\{"name"\s*:\s*"(read_file|search_code)"\s*,\s*"arguments"/i;

export const PROBE_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read lines from a repository source file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative file path" },
          start_line: { type: "integer", description: "1-based start line" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_code",
      description: "Search the repository for a literal symbol or text pattern.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Pattern to search for" },
        },
        required: ["query"],
      },
    },
  },
];

/** Builds a deterministic ~N-token synthetic codebase context to make KV prefix caching observable. */
export function buildSyntheticPrefix(approxTokens: number): string {
  const lines: string[] = [
    "You are a concise engineering assistant. Answer strictly from the provided repository digest.",
    "",
    "=== REPOSITORY DIGEST ===",
  ];
  const targetChars = Math.max(1200, approxTokens * 4);
  let i = 1;
  let total = lines.join("\n").length;
  while (total < targetChars) {
    const entry = `module_${String(i).padStart(3, "0")}.ts: export function computeMetric${i}(input: number, weight = ${(i % 7) + 1}): number { return input * weight + ${i}; } // owner: core-team-${i % 5}`;
    lines.push(entry);
    total += entry.length + 1;
    i++;
  }
  lines.push("=== END DIGEST ===");
  return lines.join("\n");
}

export function findDuplicateToolCalls(calls: ToolCall[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const call of calls) {
    let normalizedArgs = call.function.arguments.trim();
    try {
      normalizedArgs = JSON.stringify(JSON.parse(normalizedArgs));
    } catch {
      // Keep raw string if invalid JSON
    }
    const sig = `${call.function.name}::${normalizedArgs}`;
    if (seen.has(sig)) duplicates++;
    else seen.add(sig);
  }
  return duplicates;
}

export function hasRawToolMarkupLeak(content: string): boolean {
  return RAW_TOOL_MARKUP_RE.test(content);
}

export async function runAllProbes(
  config: ProbeConfig,
  onProgress?: (msg: string) => void,
): Promise<{ model: string; results: ProbeResult[] }> {
  const client: ClientOptions = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs,
  };

  let resolvedModel = config.model ?? "";
  const results: ProbeResult[] = [];
  const enabled = new Set(config.probes);

  // Always resolve model first (and emit endpoint probe if enabled)
  const endpointStart = performance.now();
  try {
    onProgress?.("▸ Probing endpoint (/v1/models)...");
    const models = await listModels(client);
    if (!resolvedModel) {
      resolvedModel = models[0] ?? "";
    }
    if (!resolvedModel) {
      throw new Error("No model specified via --model and /v1/models returned an empty list.");
    }
    if (enabled.has("endpoint")) {
      results.push({
        id: "endpoint",
        title: "Endpoint & Model Discovery",
        status: "PASS",
        durationMs: Math.round(performance.now() - endpointStart),
        summary: `Connected; using model '${resolvedModel}' (${models.length} model(s) listed).`,
        metrics: { model: resolvedModel, listedModels: models.length },
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({
      id: "endpoint",
      title: "Endpoint & Model Discovery",
      status: "FAIL",
      durationMs: Math.round(performance.now() - endpointStart),
      summary: msg,
      recommendation: "Verify --url points at an OpenAI-compatible /v1 endpoint and the model is loaded.",
      metrics: { model: resolvedModel || null },
    });
    if (!resolvedModel) {
      return { model: resolvedModel || "(unresolved)", results };
    }
  }

  // Shared synthetic prefix so prefix-cache and tool-choice-none-cache can build on a warm prefix
  const systemPrefix = buildSyntheticPrefix(config.prefixTokens);
  const warmMessages: ChatMessage[] = [
    { role: "system", content: systemPrefix },
    { role: "user", content: "Reply with the single word READY." },
  ];

  let turn1PromptTokens: number | null = null;
  let turn1LatencyMs = 0;

  if (enabled.has("prefix-cache") || enabled.has("tool-choice-none-cache")) {
    onProgress?.("▸ Probing multi-turn prefix / KV cache retention...");
    const start = performance.now();
    try {
      const turn1 = await chatCompletion(client, {
        model: resolvedModel,
        messages: warmMessages,
        tools: PROBE_TOOLS,
        tool_choice: "auto",
        temperature: 0,
        max_tokens: 32,
      });
      turn1PromptTokens = turn1.promptTokens;
      turn1LatencyMs = turn1.latencyMs;

      const turn2Messages: ChatMessage[] = [
        ...warmMessages,
        { role: "assistant", content: turn1.content || "READY" },
        { role: "user", content: "What is the owner of module_001.ts? Reply in <= 5 words." },
      ];
      const turn2 = await chatCompletion(client, {
        model: resolvedModel,
        messages: turn2Messages,
        tools: PROBE_TOOLS,
        tool_choice: "auto",
        temperature: 0,
        max_tokens: 32,
      });

      if (enabled.has("prefix-cache")) {
        const hitRatio =
          turn2.cachedTokens !== null && turn2.promptTokens && turn2.promptTokens > 0
            ? turn2.cachedTokens / turn2.promptTokens
            : null;

        let status: ProbeResult["status"];
        let summary: string;
        let recommendation: string | undefined;

        if (hitRatio !== null) {
          const pct = Math.round(hitRatio * 100);
          if (hitRatio >= 0.5) {
            status = "PASS";
            summary = `Prefix cache hit ${pct}% (${turn2.cachedTokens}/${turn2.promptTokens} tokens; T1 ${turn1.latencyMs}ms → T2 ${turn2.latencyMs}ms).`;
          } else {
            status = "FAIL";
            summary = `Prefix cache missed: only ${pct}% cached (${turn2.cachedTokens}/${turn2.promptTokens} tokens).`;
            recommendation =
              "Enable --cache-prompt (llama-server) or --enable-prefix-caching (vLLM) and keep system prompt + tool schemas byte-identical across turns.";
          }
        } else {
          // Fallback heuristic when backend omits cached_tokens / cache_n
          const faster = turn2.latencyMs < turn1.latencyMs * 0.75;
          status = faster ? "PASS" : "WARN";
          summary = `Server did not report cached_tokens/cache_n; T1 ${turn1.latencyMs}ms → T2 ${turn2.latencyMs}ms.`;
          recommendation = faster
            ? undefined
            : "Backend hides cache telemetry and Turn 2 was not significantly faster than Turn 1 — check server logs for prefix cache misses.";
        }

        results.push({
          id: "prefix-cache",
          title: "Multi-Turn Prefix / KV Cache Retention",
          status,
          durationMs: Math.round(performance.now() - start),
          summary,
          recommendation,
          metrics: {
            turn1LatencyMs: turn1.latencyMs,
            turn2LatencyMs: turn2.latencyMs,
            turn1PromptTokens: turn1.promptTokens,
            turn2PromptTokens: turn2.promptTokens,
            turn2CachedTokens: turn2.cachedTokens,
            cacheHitRatio: hitRatio !== null ? Number(hitRatio.toFixed(3)) : null,
          },
        });
      }

      if (enabled.has("tool-choice-none-cache")) {
        onProgress?.("▸ Probing tool_choice='none' wrap-up cache preservation...");
        const tcStart = performance.now();
        const wrapMessages: ChatMessage[] = [
          ...turn2Messages,
          { role: "assistant", content: turn2.content || "core-team-1" },
          {
            role: "user",
            content:
              "Time limit reached. Do NOT call any tools. Summarize module_001.ts in one sentence.",
          },
        ];

        const keepTools = await chatCompletion(client, {
          model: resolvedModel,
          messages: wrapMessages,
          tools: PROBE_TOOLS,
          tool_choice: "none",
          temperature: 0,
          max_tokens: 64,
        });

        const stripTools = await chatCompletion(client, {
          model: resolvedModel,
          messages: wrapMessages,
          temperature: 0,
          max_tokens: 64,
        });

        const honoredNone =
          keepTools.toolCalls.length === 0 && !hasRawToolMarkupLeak(keepTools.content);
        const keepHitRatio =
          keepTools.cachedTokens !== null && keepTools.promptTokens && keepTools.promptTokens > 0
            ? keepTools.cachedTokens / keepTools.promptTokens
            : null;
        const stripHitRatio =
          stripTools.cachedTokens !== null &&
          stripTools.promptTokens &&
          stripTools.promptTokens > 0
            ? stripTools.cachedTokens / stripTools.promptTokens
            : null;

        let status: ProbeResult["status"] = "PASS";
        let recommendation: string | undefined;

        if (!honoredNone) {
          status = "FAIL";
          recommendation =
            "Server ignored tool_choice='none' or leaked raw tool markup. Add a regex stripper and explicit final-answer stop instruction in your harness.";
        } else if (keepHitRatio !== null && keepHitRatio < 0.5) {
          status = "WARN";
          recommendation =
            "tool_choice='none' worked but did not preserve prefix cache. Check your server's chat template for tool_choice handling.";
        } else if (keepHitRatio !== null && stripHitRatio !== null && stripHitRatio < keepHitRatio - 0.3) {
          recommendation =
            "Keep `tools` in the request with `tool_choice: 'none'` during forced wrap-up turns — stripping `tools` causes a cold re-prefill on this server.";
        }

        const keepDesc =
          keepHitRatio !== null
            ? `${Math.round(keepHitRatio * 100)}% cached (${keepTools.latencyMs}ms)`
            : `${keepTools.latencyMs}ms`;
        const stripDesc =
          stripHitRatio !== null
            ? `${Math.round(stripHitRatio * 100)}% cached (${stripTools.latencyMs}ms)`
            : `${stripTools.latencyMs}ms`;

        results.push({
          id: "tool-choice-none-cache",
          title: "Wrap-Up Salvage (tool_choice='none' vs Stripping Tools)",
          status,
          durationMs: Math.round(performance.now() - tcStart),
          summary: `Honored none=${honoredNone}; keep-tools+none: ${keepDesc}; strip-tools: ${stripDesc}.`,
          recommendation,
          metrics: {
            honoredNone,
            keepToolsCachedTokens: keepTools.cachedTokens,
            keepToolsLatencyMs: keepTools.latencyMs,
            stripToolsCachedTokens: stripTools.cachedTokens,
            stripToolsLatencyMs: stripTools.latencyMs,
            baselinePromptTokens: turn1PromptTokens,
            baselineLatencyMs: turn1LatencyMs,
          },
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (enabled.has("prefix-cache")) {
        results.push({
          id: "prefix-cache",
          title: "Multi-Turn Prefix / KV Cache Retention",
          status: "FAIL",
          durationMs: Math.round(performance.now() - start),
          summary: msg,
          metrics: {},
        });
      }
    }
  }

  if (enabled.has("tool-calling")) {
    onProgress?.("▸ Probing tool-call parser fidelity & duplicate-call behavior...");
    const start = performance.now();
    try {
      const res = await chatCompletion(client, {
        model: resolvedModel,
        messages: [
          {
            role: "system",
            content:
              "You are a coding assistant. Call the read_file tool once to inspect src/config.ts starting at line 1.",
          },
          { role: "user", content: "Read src/config.ts starting at line 1." },
        ],
        tools: PROBE_TOOLS,
        tool_choice: "auto",
        temperature: 0,
        max_tokens: 256,
      });

      const markupLeak = hasRawToolMarkupLeak(res.content);
      const duplicateCalls = findDuplicateToolCalls(res.toolCalls);
      let validJsonArgs = true;
      let validSchema = false;

      for (const tc of res.toolCalls) {
        try {
          const parsed = JSON.parse(tc.function.arguments) as Record<string, unknown>;
          if (tc.function.name === "read_file" && typeof parsed.path === "string") {
            validSchema = true;
          }
        } catch {
          validJsonArgs = false;
        }
      }

      let status: ProbeResult["status"] = "PASS";
      let recommendation: string | undefined;
      if (markupLeak || !validJsonArgs || (res.toolCalls.length === 0 && !validSchema)) {
        status = "FAIL";
        recommendation =
          "Check your server's tool-call parser flag (--jinja on llama-server, --tool-call-parser on vLLM) and model chat template.";
      } else if (duplicateCalls > 0) {
        status = "WARN";
        recommendation =
          "Model emitted duplicate identical tool calls in one turn. Deduplicate identical calls per turn in your harness before incrementing loop guards.";
      }

      results.push({
        id: "tool-calling",
        title: "Tool-Call Parser Fidelity & Deduplication",
        status,
        durationMs: Math.round(performance.now() - start),
        summary: `calls=${res.toolCalls.length}, validJson=${validJsonArgs}, schemaMatch=${validSchema}, duplicateInTurn=${duplicateCalls}, markupLeak=${markupLeak}.`,
        recommendation,
        metrics: {
          toolCallCount: res.toolCalls.length,
          validJsonArgs,
          validSchema,
          duplicateInTurn: duplicateCalls,
          markupLeak,
        },
      });
    } catch (err) {
      results.push({
        id: "tool-calling",
        title: "Tool-Call Parser Fidelity & Deduplication",
        status: "FAIL",
        durationMs: Math.round(performance.now() - start),
        summary: err instanceof Error ? err.message : String(err),
        metrics: {},
      });
    }
  }

  if (enabled.has("thinking-budget")) {
    onProgress?.("▸ Probing thinking-budget starvation & streaming salvage...");
    const start = performance.now();
    try {
      const tight = await chatCompletion(client, {
        model: resolvedModel,
        messages: [
          {
            role: "user",
            content:
              "Give a short 3-bullet checklist for debugging a flaky unit test. Be concise.",
          },
        ],
        temperature: 0.2,
        max_tokens: 160,
      });

      const starved =
        tight.finishReason === "length" &&
        tight.content.trim().length === 0 &&
        tight.reasoningContent.length > 0;

      // Also test SSE streaming + early-abort partial salvage
      const streamRes = await streamChatCompletion(
        client,
        {
          model: resolvedModel,
          messages: [
            {
              role: "user",
              content: "Count from 1 to 40, one number per line.",
            },
          ],
          temperature: 0,
          max_tokens: 200,
        },
        6,
      );

      const keptPartial = (streamRes.content + streamRes.reasoningContent).length > 0;

      let status: ProbeResult["status"] = "PASS";
      let recommendation: string | undefined;
      if (starved) {
        status = "WARN";
        recommendation =
          "Model spent the entire max_tokens budget on reasoning with 0 final content. Raise max_tokens, lower reasoning effort (e.g. high instead of max), or set a per-turn thinking cap.";
      } else if (!keptPartial) {
        status = "FAIL";
        recommendation =
          "Streaming SSE did not yield incremental tokens before abort — deadline salvage will lose partial answers.";
      }

      results.push({
        id: "thinking-budget",
        title: "Thinking-Budget Starvation & Streaming Salvage",
        status,
        durationMs: Math.round(performance.now() - start),
        summary: `starved=${starved} (finish=${tight.finishReason}, contentChars=${tight.content.length}, reasoningChars=${tight.reasoningContent.length}); streamSalvage=${keptPartial} (ttft=${streamRes.ttftMs ?? "?"}ms).`,
        recommendation,
        metrics: {
          starved,
          finishReason: tight.finishReason,
          contentChars: tight.content.length,
          reasoningChars: tight.reasoningContent.length,
          streamTtftMs: streamRes.ttftMs,
          streamSalvageOk: keptPartial,
        },
      });
    } catch (err) {
      results.push({
        id: "thinking-budget",
        title: "Thinking-Budget Starvation & Streaming Salvage",
        status: "FAIL",
        durationMs: Math.round(performance.now() - start),
        summary: err instanceof Error ? err.message : String(err),
        metrics: {},
      });
    }
  }

  if (enabled.has("parallel-slots")) {
    const n = Math.max(2, config.concurrency);
    onProgress?.(`▸ Probing parallel slot scaling (1x vs ${n}x concurrent)...`);
    const start = performance.now();
    try {
      const makeReq = (idx: number) =>
        chatCompletion(client, {
          model: resolvedModel,
          messages: [
            {
              role: "user",
              content: `Write exactly 25 words describing test isolation pattern #${idx}.`,
            },
          ],
          temperature: 0.2,
          max_tokens: 80,
        });

      const single = await makeReq(0);
      const batchStart = performance.now();
      const settled = await Promise.allSettled(
        Array.from({ length: n }, (_, i) => makeReq(i + 1)),
      );
      const batchWallMs = Math.round(performance.now() - batchStart);

      const ok = settled
        .filter((s): s is PromiseFulfilledResult<Awaited<ReturnType<typeof makeReq>>> => s.status === "fulfilled")
        .map((s) => s.value);
      const failures = settled.length - ok.length;
      const slowdown =
        single.latencyMs > 0 ? Number((batchWallMs / single.latencyMs).toFixed(2)) : 1;

      const singleTokS = single.decodeTokPerSec;
      const avgConcurrentTokS =
        ok.length > 0 && ok.every((r) => r.decodeTokPerSec !== null)
          ? Number(
              (ok.reduce((s, r) => s + (r.decodeTokPerSec ?? 0), 0) / ok.length).toFixed(1),
            )
          : null;

      let status: ProbeResult["status"] = "PASS";
      let recommendation: string | undefined;
      if (failures > 0) {
        status = "FAIL";
        recommendation = `${failures}/${n} concurrent requests failed. Clamp parallel sub-agent fan-out below ${n} or increase server --parallel slots.`;
      } else if (slowdown >= n * 0.85) {
        status = "WARN";
        recommendation = `${n}x concurrent calls scaled nearly serially (${slowdown}x wall time). Your server likely has only 1 active slot — clamp fan-out width in your agent harness.`;
      }

      results.push({
        id: "parallel-slots",
        title: `Parallel Slot Scaling (1x vs ${n}x)`,
        status,
        durationMs: Math.round(performance.now() - start),
        summary: `1x=${single.latencyMs}ms (${singleTokS ?? "?"} tok/s), ${n}x wall=${batchWallMs}ms (${slowdown}x slowdown, per-slot=${avgConcurrentTokS ?? "?"} tok/s, failures=${failures}).`,
        recommendation,
        metrics: {
          concurrency: n,
          singleLatencyMs: single.latencyMs,
          batchWallMs,
          slowdownFactor: slowdown,
          singleTokPerSec: singleTokS,
          concurrentAvgTokPerSec: avgConcurrentTokS,
          failures,
        },
      });
    } catch (err) {
      results.push({
        id: "parallel-slots",
        title: `Parallel Slot Scaling (1x vs ${n}x)`,
        status: "FAIL",
        durationMs: Math.round(performance.now() - start),
        summary: err instanceof Error ? err.message : String(err),
        metrics: {},
      });
    }
  }

  return { model: resolvedModel, results };
}
