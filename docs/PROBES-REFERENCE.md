# Probes Reference

Exact behavior, thresholds, and JSON metrics for every probe in **Sentiri SeatCheck**.

---

## 1. `endpoint` — Endpoint & Model Discovery

* **Request:** `GET /v1/models`
* **Checks:** HTTP 200 reachability and resolves `--model` (falling back to `data[0].id`).
* **FAIL:** Non-200 status, timeout, or empty model list with no `--model` provided.
* **Metrics:** `model`, `listedModels`.

---

## 2. `prefix-cache` — Multi-Turn Prefix / KV Cache Retention

* **Request:**
  * **Turn 1:** Deterministic synthetic repository digest (~`--prefix-tokens`, default 2000 tokens) + `PROBE_TOOLS` + short user prompt (`max_tokens: 32`, `temperature: 0`).
  * **Turn 2:** Exact same system prompt, `PROBE_TOOLS`, Turn 1 assistant reply, and a short follow-up question.
* **Cache telemetry extraction:** Reads `usage.prompt_tokens_details.cached_tokens`, `usage.prompt_cache_hit_tokens`, or llama.cpp `timings.cache_n`.
* **Verdict:**
  * If cache telemetry is present: `PASS` when `cachedTokens / promptTokens >= 0.50`, else `FAIL`.
  * If cache telemetry is absent: `PASS` when `turn2LatencyMs < turn1LatencyMs * 0.75`, else `WARN`.
* **Metrics:** `turn1LatencyMs`, `turn2LatencyMs`, `turn1PromptTokens`, `turn2PromptTokens`, `turn2CachedTokens`, `cacheHitRatio`.

---

## 3. `tool-choice-none-cache` — Wrap-Up Salvage (`tool_choice: "none"` vs Stripping Tools)

* **Request:** Builds on Turn 2 with a forced final-answer wrap-up turn:
  * **Variant A (`keepTools`):** Keeps `tools: PROBE_TOOLS` byte-identical and sets `tool_choice: "none"`.
  * **Variant B (`stripTools`):** Omits `tools` completely.
* **Verdict:**
  * `FAIL` if Variant A still emits `tool_calls` or leaks raw tool markup (`<tool_call>`, `<|tool_call|>`, `<function=...>`).
  * `WARN` if Variant A honors `none` but drops prefix cache below 50%.
  * `PASS` otherwise — and emits a recommendation when Variant B loses &ge; 30 percentage points of cache hit rate vs. Variant A.
* **Metrics:** `honoredNone`, `keepToolsCachedTokens`, `keepToolsLatencyMs`, `stripToolsCachedTokens`, `stripToolsLatencyMs`, `baselinePromptTokens`, `baselineLatencyMs`.

---

## 4. `tool-calling` — Tool-Call Parser Fidelity & Deduplication

* **Request:** Prompts the model to call `read_file` once on `src/config.ts` starting at line 1 with `tools: PROBE_TOOLS` and `tool_choice: "auto"`.
* **Checks:**
  * Structured `tool_calls` emitted
  * Arguments parse as valid JSON and match `read_file.path`
  * Zero raw tool markup leaked into `message.content`
  * Count of duplicate identical `(name, canonicalized arguments)` calls in the same turn
* **Verdict:**
  * `FAIL` on markup leak, malformed JSON args, or zero valid tool calls.
  * `WARN` if valid tool calls were emitted but `duplicateInTurn > 0`.
  * `PASS` otherwise.
* **Metrics:** `toolCallCount`, `validJsonArgs`, `validSchema`, `duplicateInTurn`, `markupLeak`.

---

## 5. `thinking-budget` — Reasoning Starvation & Streaming Salvage

* **Request A (Starvation):** Sends a concise checklist prompt with a tight `max_tokens: 160`. Flags `starved = true` when `finish_reason === "length"`, `content` is empty, and `reasoning_content` (or an unclosed `<think>` block) consumed the budget.
* **Request B (Streaming Salvage):** Sends a streaming SSE request (`stream: true`) and intentionally aborts via `AbortController` after 6 chunks to confirm partial tokens survive a hard deadline cut.
* **Verdict:**
  * `FAIL` if SSE streaming yields zero salvaged characters before abort.
  * `WARN` if Request A suffered reasoning starvation.
  * `PASS` otherwise.
* **Metrics:** `starved`, `finishReason`, `contentChars`, `reasoningChars`, `streamTtftMs`, `streamSalvageOk`.

---

## 6. `parallel-slots` — Parallel Slot Scaling (`1x` vs `Nx`)

* **Request:** Runs 1 baseline completion (`max_tokens: 80`), then `N` concurrent completions (`--concurrency`, default `4`) via `Promise.allSettled`.
* **Verdict:**
  * `FAIL` if any concurrent request fails.
  * `WARN` if wall-clock `slowdownFactor >= N * 0.85` (indicates near-serial queueing / 1 active slot).
  * `PASS` otherwise.
* **Metrics:** `concurrency`, `singleLatencyMs`, `batchWallMs`, `slowdownFactor`, `singleTokPerSec`, `concurrentAvgTokPerSec`, `failures`.

---

## JSON Report Schema (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "vendor": "Sentiri Labs",
  "tool": "sentiri-seatcheck",
  "createdAt": "2026-11-28T00:00:00.000Z",
  "baseUrl": "http://localhost:8080/v1",
  "model": "qwen3-coder-32b",
  "overallStatus": "PASS",
  "results": [
    {
      "id": "prefix-cache",
      "title": "Multi-Turn Prefix / KV Cache Retention",
      "status": "PASS",
      "durationMs": 640,
      "summary": "Prefix cache hit 95% (2000/2100 tokens; T1 480ms → T2 110ms).",
      "metrics": { "cacheHitRatio": 0.952 }
    }
  ]
}
```
