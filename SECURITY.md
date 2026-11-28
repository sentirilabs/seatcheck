# Security Policy

## Reporting a Vulnerability

If you discover a security issue in **Sentiri SeatCheck** (for example, accidental credential leakage in reports/logs), please report it privately to:

- Email: `tools@sentirilabs.com`
- Subject: `[Security] Sentiri SeatCheck`

We will acknowledge reports within 72 hours.

## Privacy & Credentials

- `seatcheck` only communicates with the `--url` endpoint you explicitly provide.
- `--api-key` / `SEATCHECK_API_KEY` / `OPENAI_API_KEY` are sent exclusively in the HTTP `Authorization: Bearer` header and are never written to `--json` or `--markdown` reports.
