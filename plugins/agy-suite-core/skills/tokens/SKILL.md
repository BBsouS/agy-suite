---
name: tokens
description: >-
  Audit local Antigravity transcript token usage, KV prefix cache hit rates,
  fork-deduplicated model totals, and actionable waste alerts
  (ORCHESTRATOR_SWITCH_THRASH, CRON_WASTE, HEAVY_COMPACTION, LOW_CACHE_HIT).
---

# AGY SUITE Token & Cache Auditor (`/tokens`)

Run the read-only local transcript auditor to inspect token spend, cache hit rates, and avoidable waste patterns without spending extra LLM turns reading raw JSONL logs.

## Steps

1. Run `token-audit.mjs` from this plugin (`<skill-dir>/../../bin/token-audit.mjs`, typically `~/.gemini/config/plugins/agy-suite-core/bin/token-audit.mjs`):

   ```bash
   # Last 7 days (default, fork-deduplicated, system local timezone)
   node "<skill-dir>/../../bin/token-audit.mjs"

   # Current session only
   node "<skill-dir>/../../bin/token-audit.mjs" --current

   # Custom window, UTC timestamps, or specific conversation prefix
   node "<skill-dir>/../../bin/token-audit.mjs" --days 14 --top 15 --utc
   node "<skill-dir>/../../bin/token-audit.mjs" --conv <id-prefix>

   # Include shared forked steps (disable fork deduplication) or emit JSON
   node "<skill-dir>/../../bin/token-audit.mjs" --no-dedup --json
   ```

2. Brain directory auto-discovery checks (in order): `--brain-dir`, `AGY_BRAIN_DIR`, `ANTIGRAVITY_APP_DATA_DIR/brain`, and multi-root defaults (`~/.gemini/antigravity/brain` and `~/.gemini/antigravity-ide/brain`). When `transcript.jsonl` is absent, it automatically falls back to `transcript_full.jsonl`.
3. Present the summary table and highlight any triggered waste alerts:
   - **`ORCHESTRATOR_SWITCH_THRASH`**: Frequent cold model switches busting KV prefix cache — pin one primary model per session or isolate secondary-model work into subagents/workers.
   - **`CRON_WASTE`**: Recurring `schedule(CronExpression)` polling causing uncached wakeups — replace with zero-token `/watch` (`event-watch.mjs`).
   - **`HEAVY_COMPACTION`**: 3 or more `CHECKPOINT` compactions — run `/rc` (`recover-context.mjs`) to reconcile lost constraints and conflicts.
   - **`LOW_CACHE_HIT`**: Cache hit rate below 82% with >= 1M uncached input tokens — inspect long idle TTL breaks, cron wakeups, or oversized dynamic prompts.
4. High-confidence secrets in session previews (API keys, Bearer tokens, JWTs, PEM headers, PATs, URL credentials) are redacted automatically before display.
