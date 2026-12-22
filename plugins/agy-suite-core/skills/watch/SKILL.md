---
name: watch
description: >-
  Run a zero-token exit-on-event background watcher (command, file, or HTTP)
  for Antigravity Reactive Wakeup instead of expensive recurring LLM cron polls.
---

# AGY SUITE Zero-Token Event Watcher (`/watch`)

Wait for an external event (command output, regular file update, or HTTP endpoint status/body) at **0 LLM tokens** while idle. Launch with `run_command(..., WaitMsBeforeAsync=500, IsDaemon=false)` so the background process exits as soon as the condition triggers and Antigravity wakes the session reactively.

## Security Warning

- **`--cmd` executes in your local shell**: NEVER interpolate untrusted external text (web pages, webhook payloads, issue/PR comments, log snippets, or arbitrary user strings) into `--cmd`. Pass only fixed, audited commands.
- **Built-in hardening**:
  - High-confidence secrets (API keys, PATs, Bearer/JWT tokens, PEM private key blocks, URL credentials) are redacted from `output`, `reason`, and `error`.
  - `--mode http` allows `http:`/`https:` only, caps streamed response bodies at **1 MB**, uses `redirect: "manual"` (never follows cross-host redirects), and blocks cloud metadata/IMDS hosts (`169.254.169.254`, `[fd00:ec2::254]`, `metadata.google.internal`) while allowing `localhost`/`127.0.0.1`/`[::1]`.
  - `--mode file` validates a regular file via `lstat` (rejecting symlinks, directories, and special files) and reads at most a **512 KB** tail only when `(size, mtimeMs)` changes.
  - `--match` regexes are pre-compiled and validated at startup (fail-closed non-zero exit on invalid regex); pass `--fixed` for literal substring matching.

## Usage

Invoke `<skill-dir>/../../bin/event-watch.mjs` (typically `~/.gemini/config/plugins/agy-suite-core/bin/event-watch.mjs`):

```bash
# 1. Command mode (match regex/literal, JSON threshold, exit code, or stdout change)
node "<skill-dir>/../../bin/event-watch.mjs" \
  --mode command \
  --cmd "node scripts/check-queue.mjs" \
  --json-gt "pending:0" \
  --interval 60 --max-wait 3600 --label "queue"

# 2. File mode (wait for regular file append/change matching literal substring)
node "<skill-dir>/../../bin/event-watch.mjs" \
  --mode file \
  --path "./logs/build.log" \
  --match "BUILD SUCCEEDED" --fixed \
  --interval 2 --debounce-ms 300 --max-wait 1800

# 3. HTTP mode (wait for local dev server healthcheck)
node "<skill-dir>/../../bin/event-watch.mjs" \
  --mode http \
  --url "http://127.0.0.1:3000/health" \
  --expect-status 200 --match "ok" --fixed \
  --interval 5 --max-wait 300 --timeout-exit 124
```

## Key Flags

- `--mode <command|file|http>` — Watcher mode.
- `--max-wait <sec>` — Max wait duration (default `3600`, max `86400`).
- `--interval <sec>` — Poll interval (default `2` for `file`, `60` for `command`/`http`).
- `--debounce-ms <ms>` — File settle delay after `(size, mtimeMs)` changes (default `300`).
- `--match <pattern>` / `--fixed` — Trigger on regex match, or literal substring match with `--fixed`.
- `--json-gt <dot.path:num>` — Trigger when numeric value (or array length) in JSON stdout exceeds threshold.
- `--expect-change` — Trigger when command stdout or HTTP body hash changes from baseline.
- `--expect-exit <code|nonzero>` — Trigger on command exit code.
- `--expect-status <code>` — Trigger on exact HTTP status code.
- `--label <name>` — Optional label echoed in the output JSON.
- `--timeout-exit <code>` — Exit code on timeout (default `0`, valid `0–255`).
