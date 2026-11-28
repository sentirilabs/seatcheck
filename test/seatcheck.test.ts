import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { parseCompletionBody, splitInlineThinkBlocks } from "../src/client.ts";
import {
  ALL_PROBES,
  findDuplicateToolCalls,
  hasRawToolMarkupLeak,
  runAllProbes,
} from "../src/probes.ts";
import { computeOverallStatus, renderMarkdownReport } from "../src/report.ts";
import type { ChatRequest, SeatReport } from "../src/types.ts";

interface MockMode {
  cacheHit: boolean;
  leakToolMarkup: boolean;
  starveThinking: boolean;
  duplicateToolCalls: boolean;
}

function startMockServer(mode: MockMode): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mock-local-32b" }] }));
        return;
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;

          if (body.stream) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
            });
            let sent = 0;
            const interval = setInterval(() => {
              sent++;
              res.write(
                `data: ${JSON.stringify({ choices: [{ delta: { content: `${sent}\n` } }] })}\n\n`,
              );
              if (sent >= 20) {
                clearInterval(interval);
                res.write("data: [DONE]\n\n");
                res.end();
              }
            }, 5);
            res.on("close", () => clearInterval(interval));
            return;
          }

          const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
          const userMsg = body.messages[body.messages.length - 1]?.content ?? "";

          // Tool-calling probe
          if (hasTools && userMsg.includes("Read src/config.ts")) {
            if (mode.leakToolMarkup) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  choices: [
                    {
                      finish_reason: "stop",
                      message: {
                        role: "assistant",
                        content: '<tool_call>{"name":"read_file","arguments":{"path":"src/config.ts"}}</tool_call>',
                      },
                    },
                  ],
                  usage: { prompt_tokens: 120, completion_tokens: 20 },
                }),
              );
              return;
            }

            const call = {
              id: "call_1",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "src/config.ts", start_line: 1 }),
              },
            };
            const toolCalls = mode.duplicateToolCalls ? [call, { ...call, id: "call_2" }] : [call];
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: { role: "assistant", content: null, tool_calls: toolCalls },
                  },
                ],
                usage: { prompt_tokens: 120, completion_tokens: 18 },
              }),
            );
            return;
          }

          // Thinking-budget probe
          if (userMsg.includes("debugging a flaky unit test")) {
            res.writeHead(200, { "content-type": "application/json" });
            if (mode.starveThinking) {
              res.end(
                JSON.stringify({
                  choices: [
                    {
                      finish_reason: "length",
                      message: {
                        role: "assistant",
                        content: "",
                        reasoning_content: "Let me think carefully about every possible cause...",
                      },
                    },
                  ],
                  usage: { prompt_tokens: 40, completion_tokens: 160 },
                }),
              );
              return;
            }
            res.end(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      content: "- Isolate shared state\n- Run 20x\n- Check timing assumptions",
                      reasoning_content: "Short reasoning.",
                    },
                  },
                ],
                usage: { prompt_tokens: 40, completion_tokens: 30 },
              }),
            );
            return;
          }

          // Prefix cache + tool_choice="none" + parallel slots
          const isMultiTurn = body.messages.length > 2;
          const promptTokens = 2100;
          // Simulate realistic llama-server behavior: keeping tools preserves cache; stripping tools misses cache.
          const cachedTokens =
            mode.cacheHit && isMultiTurn && hasTools ? 2000 : 0;

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: "READY. module_001.ts belongs to core-team-1.",
                  },
                },
              ],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: 24,
                prompt_tokens_details: { cached_tokens: cachedTokens },
              },
              timings: {
                cache_n: cachedTokens,
                predicted_per_second: 52.4,
              },
            }),
          );
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe("seatcheck unit helpers", () => {
  it("splits closed and unclosed <think> blocks", () => {
    const closed = splitInlineThinkBlocks("<think>reasoning</think>Final answer.");
    assert.equal(closed.inlineReasoning, "reasoning");
    assert.equal(closed.cleanContent, "Final answer.");

    const starved = splitInlineThinkBlocks("<think>still thinking forever...");
    assert.equal(starved.cleanContent, "");
    assert.match(starved.inlineReasoning, /still thinking/);
  });

  it("detects duplicate in-turn tool calls and raw tool markup leaks", () => {
    const dupCount = findDuplicateToolCalls([
      { id: "1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
      { id: "2", type: "function", function: { name: "read_file", arguments: '{ "path" : "a.ts" }' } },
    ]);
    assert.equal(dupCount, 1);
    assert.equal(hasRawToolMarkupLeak("<|tool_call|>foo</|tool_call|>"), true);
    assert.equal(hasRawToolMarkupLeak("Normal answer text."), false);
  });

  it("extracts llama.cpp timings.cache_n when prompt_tokens_details is absent", () => {
    const parsed = parseCompletionBody(
      {
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 1000, completion_tokens: 10 },
        timings: { cache_n: 900, predicted_per_second: 48.2 },
      },
      200,
      250,
    );
    assert.equal(parsed.cachedTokens, 900);
    assert.equal(parsed.decodeTokPerSec, 48.2);
  });
});

describe("seatcheck end-to-end probes", () => {
  it("passes all 6 probes against a healthy mock server", async () => {
    const mock = await startMockServer({
      cacheHit: true,
      leakToolMarkup: false,
      starveThinking: false,
      duplicateToolCalls: false,
    });
    try {
      const { model, results } = await runAllProbes({
        baseUrl: mock.url,
        timeoutMs: 10_000,
        concurrency: 3,
        prefixTokens: 500,
        probes: ALL_PROBES,
      });

      assert.equal(model, "mock-local-32b");
      assert.equal(results.length, 6);
      for (const r of results) {
        assert.equal(r.status, "PASS", `Expected ${r.id} PASS, got ${r.status}: ${r.summary}`);
      }

      // Verify tool-choice-none-cache noticed stripping tools dropped cache
      const tc = results.find((r) => r.id === "tool-choice-none-cache")!;
      assert.equal(tc.metrics.keepToolsCachedTokens, 2000);
      assert.equal(tc.metrics.stripToolsCachedTokens, 0);
      assert.match(tc.recommendation ?? "", /Keep `tools`/);

      const report: SeatReport = {
        schemaVersion: 1,
        vendor: "Sentiri Labs",
        tool: "sentiri-seatcheck",
        createdAt: new Date().toISOString(),
        baseUrl: mock.url,
        model,
        overallStatus: computeOverallStatus(results),
        results,
      };
      const md = renderMarkdownReport(report);
      assert.match(md, /# Sentiri SeatCheck Report/);
      assert.match(md, /Sentiri Labs/);
      assert.match(md, /Overall:\*\* \*\*PASS\*\*/);
    } finally {
      await mock.close();
    }
  });

  it("flags cache misses, raw tool markup leaks, and thinking starvation", async () => {
    const mock = await startMockServer({
      cacheHit: false,
      leakToolMarkup: true,
      starveThinking: true,
      duplicateToolCalls: false,
    });
    try {
      const { results } = await runAllProbes({
        baseUrl: mock.url,
        timeoutMs: 10_000,
        concurrency: 2,
        prefixTokens: 400,
        probes: ["prefix-cache", "tool-calling", "thinking-budget"],
      });

      const cache = results.find((r) => r.id === "prefix-cache")!;
      const tools = results.find((r) => r.id === "tool-calling")!;
      const think = results.find((r) => r.id === "thinking-budget")!;

      assert.equal(cache.status, "FAIL");
      assert.equal(tools.status, "FAIL");
      assert.equal(tools.metrics.markupLeak, true);
      assert.equal(think.status, "WARN");
      assert.equal(think.metrics.starved, true);
    } finally {
      await mock.close();
    }
  });
});
