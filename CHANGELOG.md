# Changelog

All notable changes to **Sentiri SeatCheck** are documented in this file.

## [0.1.1] - 2026-11-28

### Changed
- Read CLI `--version` and `--help` version string dynamically from `package.json`.
- Published via GitHub Actions OIDC Trusted Publishing with npm provenance.

## [0.1.0] - 2026-11-28

### Added
- Initial public release by **Sentiri Labs**.
- CLI binary (`sentiri-seatcheck` / `seatcheck`) with zero runtime dependencies.
- Six live OpenAI-compatible diagnostic probes: `endpoint`, `prefix-cache`, `tool-choice-none-cache`, `tool-calling`, `thinking-budget`, and `parallel-slots`.
- Cache telemetry normalization across OpenAI (`prompt_tokens_details.cached_tokens`), vLLM (`prompt_cache_hit_tokens`), and `llama.cpp` (`timings.cache_n`).
- Markdown scorecard and JSON report (`schemaVersion: 1`) output.
- User Guide, Probes Reference, and Sentiri Labs Field Notes on Local Agentic Loops.
