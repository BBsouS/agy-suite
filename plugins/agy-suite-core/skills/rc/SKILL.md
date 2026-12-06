---
name: rc
description: Recovers lost constraints, resolves conflicting directives, separates unverified inferences, and clears context drift after compactions using zero-token transcript extraction (Neon High+ default, optional /rc opus cross-vendor audit). Trigger on /rc, /rc opus, 'recover context', or '리커버 컨텍스트'.
---

# Context Recovery (`/rc`)

Reconcile the active session against its uncompressed local `transcript.jsonl` without polluting the main context window.

## Steps

1. **Zero-Token One-Shot Extraction (Required)**:
   - Never read a large `transcript_full.jsonl` directly in the main session.
   - Locate [recover-context.mjs](./scripts/recover-context.mjs) inside this skill's `scripts/` directory (works identically whether installed via `~/.gemini/config/plugins/agy-suite-core/skills/rc/`, global `~/.gemini/config/skills/rc/`, or workspace `.agents/skills/rc/`).
   - Run a single extraction command with `--out auto` so the extract is written to `<brain>/<conversation-id>/scratch/rc_extract.md` and only a 1-line JSON summary (`ok`, `conversationId`, `out`, `chars`, `checkpoints`, `turns`) is printed to stdout:
     ```bash
     node "<skill-dir>/scripts/recover-context.mjs" --out auto
     ```

2. **Size-Gated Zero-Pollution Cross-Audit (Model Floor & Optional `/rc opus`)**:
   - **If `chars <= 12000`**: Read the `out` file directly with `read_file` and compare it against your current active context and workspace state.
   - **If `chars > 12000` (Default — `Neon High` or stronger)**:
     - Do **not** read the `out` file in the main session. Delegate cross-auditing to a read-only `research` subagent with `Model: "inherit"` (passing the `out` file path plus a concise summary of your current working assumptions) and collect only the structured 5-part diff.
     - **Do NOT delegate `/rc` auditing to lightweight models (`flash`, `flash_lite`, or `Hydrogen`)**: lightweight auditors miss subtle early constraints and filename/count mismatches, and frequently hallucinate inferred completion claims as verified facts.
     - **Built-in `Orchestrator` mode note**: If your client runs in built-in `Orchestrator` mode where `research` subagents downgrade to `Hydrogen`, prefer running a headless `agy` CLI audit on `Neon High` or stronger (`agy models` to check exact slugs):
       ```bash
       agy --model <neon-model> --effort high --disable-slash-commands --print-timeout 180s -p "Read <out> and cross-audit against the current working summary below into 5 sections (Loss, Conflict, Contamination, Unverified, Active Consensus). Never mark inferred or commit-only statuses as verified complete."
       ```
     - If neither `invoke_subagent` nor `agy` CLI is available, inspect only Sections 1 and 2 of `out` selectively.
   - **Optional High-Precision Cross-Vendor Escalation (`/rc opus`, Opt-In)**:
     - For very long multi-compaction sessions (e.g., 25+ turns) or whenever the user explicitly invokes `/rc opus`, you may leverage Antigravity's separate Claude quota pool for an independent **`Opus 5.5 High`** cross-audit via headless `agy` CLI (`agy models` to confirm the exact Opus slug; expect ~45–60s extra latency in exchange for stronger contradiction detection and zero same-family bias):
       ```bash
       agy --model <opus-model> --effort high --disable-slash-commands --print-timeout 180s -p "Read <out> and cross-audit against the current working summary below into 5 sections (Loss, Conflict, Contamination, Unverified, Active Consensus). Strictly separate verified evidence in the extract from unverified inferences."
       ```
     - Keep `/rc opus` strictly opt-in (do not auto-spend Claude quota unless requested or pre-approved by the user).

3. **5-Part Alignment Report (Strict Fact-vs-Inference Discipline)**:
   - Always respond in the user's conversation language using these 5 sections:
     1. **Lost Early Constraints (손실된 초기 제약)** — prohibitions, path separations, cost/quota limits, invariants, or requirements dropped during compactions.
     2. **Conflicting Directives & Final Source of Truth (과거·현재 지시 상충 및 최종 기준)** — contradictions between earlier and later turns, count/filename mismatches, and document authority precedence resolved by latest user intent.
     3. **Contamination & Obsolete Context to Drop (제거할 오염·폐기 맥락)** — rejected hypotheses, stale hashes, superseded versions, or stray files (preserve explicit user-approval gates before deleting any stray file).
     4. **Unverified / Inferred Claims (미확인·추정 항목 — 착수 전 확인 필수)** — **HARD RULE**: never assert that a review, test, build, or deployment passed unless direct evidence appears in `rc_extract.md`. Isolate commit-only or inferred completions here as mandatory pre-flight checks.
     5. **Active Consensus Checklist (현재 유효한 최종 합의 체크리스트)** — directly verified milestones and the exact remaining next steps.

4. **Resume Cleanly**:
   - Verify any items in Section 4 (`Unverified`) first, do not re-run already verified work, and proceed from Section 5 (`Active Consensus Checklist`).

## Credits

Concept inspired by **뉘신지 (`shift6035`)** on DCInside AI Utilize Gallery ([original post](https://gall.dcinside.com/ai_utilize/218689)), shared with permission and re-engineered for Antigravity with zero-token `transcript.jsonl` extraction and subagent isolation.
