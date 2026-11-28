export type ProbeStatus = "PASS" | "WARN" | "FAIL" | "SKIP";

export type ProbeId =
  | "endpoint"
  | "prefix-cache"
  | "tool-choice-none-cache"
  | "tool-calling"
  | "thinking-budget"
  | "parallel-slots";

export interface ProbeConfig {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  timeoutMs: number;
  concurrency: number;
  prefixTokens: number;
  probes: ProbeId[];
}

export interface ProbeResult {
  id: ProbeId;
  title: string;
  status: ProbeStatus;
  durationMs: number;
  summary: string;
  recommendation?: string;
  metrics: Record<string, string | number | boolean | null>;
}

export interface SeatReport {
  schemaVersion: 1;
  vendor: "Sentiri Labs";
  tool: "sentiri-seatcheck";
  createdAt: string;
  baseUrl: string;
  model: string;
  overallStatus: ProbeStatus;
  results: ProbeResult[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
}

export interface NormalizedCompletion {
  status: number;
  latencyMs: number;
  content: string;
  reasoningContent: string;
  finishReason: string | null;
  toolCalls: ToolCall[];
  promptTokens: number | null;
  completionTokens: number | null;
  /** Prefix/KV cache hits reported via OpenAI prompt_tokens_details.cached_tokens or llama.cpp timings.cache_n. */
  cachedTokens: number | null;
  /** Prompt evaluation time if reported by llama.cpp timings.prompt_ms. */
  promptMs: number | null;
  /** Decode speed in tokens/sec (from timings.predicted_per_second or estimated from completionTokens/latency). */
  decodeTokPerSec: number | null;
  raw?: unknown;
}
