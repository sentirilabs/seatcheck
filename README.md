<p align="center">
  <img src="./assets/banner.svg" alt="Sentiri SeatCheck" width="100%" />
</p>

<p align="center">
  <strong>A <a href="https://sentirilabs.com">Sentiri Labs</a> open-source CLI</strong> ·
  Zero runtime dependencies · Node &ge; 20 · MIT License
</p>

---

Throughput benchmarks (`llama-bench`, `localperf`) tell you raw tok/s. Public leaderboards tell you one-shot trivia accuracy. Neither tells you why your local `llama-server`, `vLLM`, or `Ollama` seat silently stalls mid-run, cold-prefills 40k tokens on wrap-up turns, starves output inside `<think>`, or collapses when an agent spawns 4 parallel sub-agents.

**Sentiri SeatCheck** (`sentiri-seatcheck` / `seatcheck`) probes the **harness &harr; inference server contract** directly against any OpenAI-compatible `/v1` endpoint and prints a concrete `PASS / WARN / FAIL` scorecard with actionable recommendations.

## Quickstart

```bash
# Auto-detect the loaded model from /v1/models (llama-server default)
npx @sentirilabs/seatcheck --url http://localhost:8080/v1

# Ollama
npx @sentirilabs/seatcheck --url http://localhost:11434/v1 --model qwen3-coder:30b --concurrency 2

# vLLM with JSON + Markdown scorecard output
npx @sentirilabs/seatcheck --url http://localhost:8000/v1 \
  --json seat-report.json \
  --markdown seat-report.md
```

> **Install globally** to use `sentiri-seatcheck` or `seatcheck`:
> ```bash
> npm install -g @sentirilabs/seatcheck
> ```
>
> **Run directly from source on Node 22.6+ / 24 / 26:**
> ```bash
> node src/cli.ts --url http://localhost:8080/v1
> node --test test/*.test.ts
> ```

## What It Probes

| Probe | Failure mode in real agent loops | What `seatcheck` measures |
| --- | --- | --- |
| `endpoint` | Wrong path, unloaded weights, auth mismatch | `/v1/models` reachability and model auto-discovery |
| `prefix-cache` | Agent cold-prefills 40–100k tokens on every turn | Turn 1 &rarr; Turn 2 `cached_tokens` / `timings.cache_n` ratio and latency drop |
| `tool-choice-none-cache` | Forced final-answer wrap-up drops `tools`, busting KV cache | Compares `tools` + `tool_choice: "none"` vs. stripping `tools`, and verifies no tools or raw markup leak |
| `tool-calling` | Broken template/parser emits `<tool_call>` text, invalid JSON, or duplicate identical calls in one turn | Structured `tool_calls`, JSON validity, schema match, raw markup leaks, duplicate-in-turn count |
| `thinking-budget` | Model spends the entire `max_tokens` cap inside `<think>` with empty content; non-streaming timeouts lose all partial text | Reasoning starvation (`finish_reason: "length"` + empty content) and SSE early-abort partial salvage |
| `parallel-slots` | Spawning 6 sub-agents on a 1-slot or 4-slot server causes cascading timeouts | 1&times; baseline vs. N&times; concurrent wall-clock slowdown, per-slot tok/s, and error rate |

## Documentation

| Guide | What's inside |
| --- | --- |
| **[User Guide](./docs/USER-GUIDE.md)** | Installing, running against `llama-server` / `vLLM` / `Ollama` / `LM Studio`, tuning flags, reading JSON reports, troubleshooting |
| **[Probes Reference](./docs/PROBES-REFERENCE.md)** | Exact payloads, pass/warn/fail thresholds, and metrics for every probe |
| **[Field Notes: Local Agentic Loops](./docs/FIELD-NOTES.md)** | Hard-won operational lessons from running autonomous multi-step coding pipelines on local hardware, with concrete `llama-server` and `vLLM` configs |
| **[Changelog](./CHANGELOG.md)** | Release history |
| **[Contributing](./CONTRIBUTING.md)** | Local dev workflow and PR guidelines |

## Companion Tool

Once your local seat passes `seatcheck`, measure whether a new model, quant, or prompt actually improves real-world coding on *your own repo* with **[Sentiri CommitBench](https://github.com/sentirilabs/commitbench)**.

---

<p align="center">
  Built by <strong><a href="https://sentirilabs.com">Sentiri Labs</a></strong> ·
  <a href="https://x.com/SlipgateAU">@SlipgateAU</a> ·
  <a href="mailto:tools@sentirilabs.com">tools@sentirilabs.com</a> ·
  <a href="./LICENSE">MIT License</a>
</p>
