# Field Notes: Surviving Local Agentic Loops

_Published by **Sentiri Labs** — distilled from running autonomous multi-step coding pipelines on local `llama-server` and `vLLM` hardware._

Running a local model for single-turn chat is forgiving. Running the same model inside a 40-turn coding loop with parallel sub-agents, compiler gates, and hard timeouts exposes a completely different class of failures. None of these show up on HumanEval or tok/s tables.

---

## 1. Never strip the `tools` array on forced wrap-up turns

**The trap:** When a sub-agent hits its turn limit or time budget, the obvious harness pattern is to send a final "summarize what you found" call with `tools: undefined` so the model can't call another tool.

**What actually happens:** On `llama-server` and `vLLM`, removing `tools` alters the rendered system prompt prefix at token 0. Your entire 40–60k cached KV prefix is invalidated, forcing a full cold re-prefill right when you are out of time — causing the wrap-up itself to time out and return nothing.

**The fix:** Keep `tools` byte-identical in the request payload and pass `tool_choice: "none"`. Verify your server preserves `cache_n` / `cached_tokens` using:

```bash
seatcheck --url http://localhost:8080/v1 --probes tool-choice-none-cache
```

---

## 2. Stream deadline-salvage turns and cut ~15s before the hard stop

**The trap:** Non-streaming HTTP requests are all-or-nothing. If a 4-way parallel survey runs at ~10 tok/s per slot and gets cancelled by a 300s hard timeout at 95% completion, your harness keeps zero bytes.

**The fix:** Trigger wrap-up at ~60–70% of the step budget, stream the wrap-up over SSE, and abort cleanly ~15 seconds before the hard deadline while keeping the accumulated text (marked partial).

---

## 3. Deduplicate identical tool calls within a single assistant turn

**The trap:** Under `llama.cpp` / quantized checkpoints, models occasionally emit 3–5 identical `read_file` calls in a single assistant turn. If your loop guard counts every duplicate as a separate repeated call, the harness trips its infinite-loop breaker on minute 1 of a healthy run.

**The fix:** Canonicalize `(tool_name, JSON.stringify(parsed_args))` within each assistant turn, execute each unique call once, and never charge duplicate-in-turn calls to your loop detector.

---

## 4. Set `presence_penalty: 0` on thinking/reasoning models

**The trap:** Classic sampling presets often include `presence_penalty: 0.1–0.5` to reduce prose repetition. On reasoning models emitting long `<think>` traces, a non-zero presence penalty actively destabilizes the chain of thought and triggers degenerate token loops.

**The fix:** Keep `presence_penalty: 0` whenever thinking mode is enabled; use modest temperature (`0.3–0.6`) instead as your anti-repetition lever.

---

## 5. `high` reasoning effort often ships more code than `max`

**The trap:** Setting reasoning effort to `max` (or leaving thinking uncapped) on an implementation turn with a 32k output limit causes the model to spend all 32k tokens inside `<think>` and hit `finish_reason: "length"` with **zero code written**.

**The fix:** Cap thinking budgets per role (or step down from `max` to `high` for coding turns), and detect `finish_reason === "length"` with empty `content` explicitly in your harness. Test for starvation with:

```bash
seatcheck --url http://localhost:8080/v1 --probes thinking-budget
```

---

## 6. Clamp sub-agent fan-out to actual server slots

**The trap:** Launching 6 parallel explorer sub-agents against a 4-slot `llama-server` queues 2 workers behind slow multi-slot decode, causing cascading timeouts across the whole batch.

**The fix:** Measure real concurrency degradation first (`seatcheck --probes parallel-slots --concurrency 4`) and clamp your harness's parallel step width to the seat's actual slot count.

---

## Baseline Server Flags

### `llama-server`
```bash
llama-server \
  -m ./model.gguf \
  -c 65536 \
  --parallel 4 \
  --cont-batching \
  --cache-prompt \
  --jinja \
  --port 8080
```

### `vLLM`
```bash
vllm serve Qwen/Qwen3-Coder-32B-Instruct \
  --max-model-len 65536 \
  --enable-prefix-caching \
  --enable-auto-tool-choice \
  --tool-call-parser hermes \
  --port 8000
```

---

_Sentiri SeatCheck · [Sentiri Labs](https://sentirilabs.com) · [tools@sentirilabs.com](mailto:tools@sentirilabs.com)_
