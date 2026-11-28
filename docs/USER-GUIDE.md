# Sentiri SeatCheck — User Guide

**Sentiri SeatCheck** is a 60-second diagnostic CLI for local OpenAI-compatible inference servers (`llama-server`, `vLLM`, `Ollama`, `LM Studio`, or remote OpenAI-compatible gateways). Run it before trusting a new server flag, model checkpoint, or quantization with a multi-turn coding agent.

---

## 1. Installation

### Run without installing (`npx`)
```bash
npx @sentirilabs/seatcheck --url http://localhost:8080/v1
```

### Install globally
```bash
npm install -g @sentirilabs/seatcheck
sentiri-seatcheck --version   # or: seatcheck --version
```

### Run directly from source (Node 22.6+ / 24 / 26)
```bash
git clone https://github.com/sentirilabs/seatcheck.git
cd seatcheck
node src/cli.ts --url http://localhost:8080/v1
node --test test/*.test.ts
```

For Node 20 or publishing builds:
```bash
npm install
npm run build
node dist/cli.js --url http://localhost:8080/v1
```

---

## 2. Backend Quick Recipes

### `llama.cpp` (`llama-server`)
```bash
seatcheck --url http://localhost:8080/v1 --concurrency 4
```
`llama-server` exposes `/v1/models` and `timings.cache_n` + `timings.predicted_per_second`, so `seatcheck` auto-detects the loaded model and reads exact KV-cache hits directly.

### `vLLM`
```bash
seatcheck --url http://localhost:8000/v1 --concurrency 4 --prefix-tokens 3000
```
Make sure `vLLM` is started with `--enable-prefix-caching` and an appropriate `--tool-call-parser` for your model family.

### `Ollama`
```bash
seatcheck --url http://localhost:11434/v1 --model qwen3-coder:30b --concurrency 2
```
Specify `--model` explicitly if multiple models are pulled. Set `--concurrency` to match `OLLAMA_NUM_PARALLEL`.

### `LM Studio`
```bash
seatcheck --url http://localhost:1234/v1 --concurrency 2
```

### Authenticated OpenAI-compatible endpoints
```bash
seatcheck --url https://your-gateway.example/v1 \
  --model your-model-id \
  --api-key "$MY_API_KEY"
```
You can also set `SEATCHECK_URL` (or `OPENAI_BASE_URL`) and `SEATCHECK_API_KEY` (or `OPENAI_API_KEY`) in your environment.

---

## 3. CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--url <url>` | `$SEATCHECK_URL` / `$OPENAI_BASE_URL` / `http://localhost:8080/v1` | OpenAI-compatible `/v1` base URL |
| `--model <id>` | Auto-detected from `/v1/models` | Target model ID |
| `--api-key <key>` | `$SEATCHECK_API_KEY` / `$OPENAI_API_KEY` | Optional Bearer token |
| `--probes <csv>` | All 6 probes | Run a subset, e.g. `--probes prefix-cache,tool-calling` |
| `--concurrency <n>` | `4` | Concurrent requests fired in `parallel-slots` |
| `--prefix-tokens <n>` | `2000` | Approximate synthetic digest size for KV-cache probes |
| `--timeout <sec>` | `120` | Per-request timeout in seconds |
| `--json <path>` | — | Write structured JSON report (`schemaVersion: 1`) |
| `--markdown <path>` | — | Write Markdown scorecard |
| `--list-probes` | `false` | Print probe IDs and exit |
| `--quiet` | `false` | Suppress progress lines on stderr |

---

## 4. Interpreting Results & Exit Codes

* **`PASS`** — Probe met expectations; safe for multi-turn agent loops.
* **`WARN`** — Usable with caveats (e.g., server hides cache telemetry, serial slot scaling at `N`x, duplicate in-turn tool calls, or reasoning starvation under tight caps). Check the **Recommendations** section.
* **`FAIL`** — Contract break that will cause silent loops, broken tool parsing, or request failures in production agents.

**Exit codes:**
* `0` — Overall status is `PASS` or `WARN`.
* `1` — One or more probes returned `FAIL` (or CLI argument/network error).

---

## 5. Troubleshooting

* **`prefix-cache` says `WARN: Server did not report cached_tokens/cache_n`:**
  Some OpenAI-compatible proxies strip `usage.prompt_tokens_details` and `timings`. Try increasing `--prefix-tokens 6000` so the latency drop between Turn 1 and Turn 2 becomes unmistakable, or inspect server logs directly (`VLLM_LOGGING_LEVEL=DEBUG` or `llama-server` slot logs).
* **`tool-calling` fails with `markupLeak=true`:**
  The model emitted `<tool_call>` or `<|tool_call|>` in plain `message.content` instead of structured `tool_calls`. On `llama-server`, check `--jinja` and the GGUF chat template; on `vLLM`, check `--enable-auto-tool-choice` and `--tool-call-parser`.
* **`parallel-slots` warns on serial scaling:**
  Your server has fewer active slots than `--concurrency`. Either raise `--parallel N` / `OLLAMA_NUM_PARALLEL` (if VRAM allows) or clamp your coding agent's sub-agent fan-out to match.

---

_Sentiri SeatCheck · [Sentiri Labs](https://sentirilabs.com) · [tools@sentirilabs.com](mailto:tools@sentirilabs.com)_
