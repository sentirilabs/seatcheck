#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { ALL_PROBES, runAllProbes } from "./probes.ts";
import { computeOverallStatus, renderMarkdownReport } from "./report.ts";
import type { ProbeId, SeatReport } from "./types.ts";

const require = createRequire(import.meta.url);
const { version: VERSION } = require("../package.json") as { version: string };

const HELP = `Sentiri SeatCheck v${VERSION} — Sentiri Labs (https://sentirilabs.com)
60-second diagnostic probe for local LLM servers (llama.cpp, vLLM, Ollama).
Tests the harness <-> server contract that actually breaks multi-turn agent loops.

USAGE
  sentiri-seatcheck --url <base-url> [--model <id>] [options]
  (alias: seatcheck)

OPTIONS
  --url <url>            OpenAI-compatible /v1 base URL
                         (default: $SEATCHECK_URL || $OPENAI_BASE_URL || http://localhost:8080/v1)
  --model <id>           Model ID (auto-detected from GET /v1/models if omitted)
  --api-key <key>        Optional Bearer token ($SEATCHECK_API_KEY || $OPENAI_API_KEY)
  --probes <csv>         Comma-separated subset of probes (default: all)
  --concurrency <n>      Concurrent requests for parallel-slots probe (default: 4)
  --prefix-tokens <n>    Approx prefix size in tokens for KV-cache probes (default: 2000)
  --timeout <sec>        Per-request timeout in seconds (default: 120)
  --json <path>          Write machine-readable JSON report
  --markdown <path>      Write Markdown scorecard report
  --list-probes          Print available probe IDs and exit
  --quiet                Suppress progress output

PROBES
  endpoint               Connectivity, /v1/models discovery
  prefix-cache           Turn 1 -> Turn 2 KV/prefix cache retention
  tool-choice-none-cache Wrap-up salvage: tools + tool_choice="none" vs stripping tools
  tool-calling           JSON args, schema adherence, raw markup leaks, duplicate-in-turn calls
  thinking-budget        Reasoning-budget starvation + SSE early-abort partial salvage
  parallel-slots         1x vs Nx concurrent sub-agent latency & tok/s degradation

EXAMPLES
  seatcheck --url http://localhost:8080/v1
  seatcheck --url http://localhost:11434/v1 --model qwen3-coder:30b --concurrency 2
  seatcheck --url http://localhost:8000/v1 --json seat-report.json --markdown seat-report.md

DOCS
  User Guide:  https://github.com/sentirilabs/seatcheck/blob/main/docs/USER-GUIDE.md
  Field Notes: https://github.com/sentirilabs/seatcheck/blob/main/docs/FIELD-NOTES.md
  Sentiri:     https://sentirilabs.com
  Contact:     tools@sentirilabs.com
`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      url: { type: "string" },
      model: { type: "string" },
      "api-key": { type: "string" },
      probes: { type: "string" },
      concurrency: { type: "string", default: "4" },
      "prefix-tokens": { type: "string", default: "2000" },
      timeout: { type: "string", default: "120" },
      json: { type: "string" },
      markdown: { type: "string" },
      "list-probes": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (values.version) {
    console.log(`sentiri-seatcheck ${VERSION}`);
    return;
  }
  if (values["list-probes"]) {
    for (const id of ALL_PROBES) console.log(id);
    return;
  }

  const baseUrl =
    values.url ||
    process.env.SEATCHECK_URL ||
    process.env.OPENAI_BASE_URL ||
    "http://localhost:8080/v1";
  const apiKey =
    values["api-key"] || process.env.SEATCHECK_API_KEY || process.env.OPENAI_API_KEY;

  let probes: ProbeId[] = [...ALL_PROBES];
  if (values.probes) {
    const requested = values.probes
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const valid = new Set<string>(ALL_PROBES);
    for (const r of requested) {
      if (!valid.has(r)) {
        throw new Error(`Unknown probe '${r}'. Valid probes: ${ALL_PROBES.join(", ")}`);
      }
    }
    probes = requested as ProbeId[];
  }

  const { model, results } = await runAllProbes(
    {
      baseUrl,
      model: values.model,
      apiKey,
      timeoutMs: Number.parseInt(values.timeout!, 10) * 1000,
      concurrency: Number.parseInt(values.concurrency!, 10),
      prefixTokens: Number.parseInt(values["prefix-tokens"]!, 10),
      probes,
    },
    values.quiet ? undefined : (msg) => console.error(msg),
  );

  const report: SeatReport = {
    schemaVersion: 1,
    vendor: "Sentiri Labs",
    tool: "sentiri-seatcheck",
    createdAt: new Date().toISOString(),
    baseUrl,
    model,
    overallStatus: computeOverallStatus(results),
    results,
  };

  const md = renderMarkdownReport(report);
  console.log(md);

  if (values.json) {
    mkdirSync(path.dirname(path.resolve(values.json)), { recursive: true });
    writeFileSync(values.json, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (values.markdown) {
    mkdirSync(path.dirname(path.resolve(values.markdown)), { recursive: true });
    writeFileSync(values.markdown, md, "utf8");
  }

  if (report.overallStatus === "FAIL") {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
