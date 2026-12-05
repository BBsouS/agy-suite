---
name: rc
description: Recovers lost constraints, resolves conflicting directives, and clears context drift after compactions using zero-token transcript extraction. Trigger on /rc, 'recover context', or '리커버 컨텍스트'.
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
2. **Size-Gated Zero-Pollution Cross-Audit**:
   - **If `chars <= 12000`**: Read the `out` file directly with `read_file` and compare it against your current active context and workspace state.
   - **If `chars > 12000`**: Do **not** read the `out` file in the main session. Delegate cross-auditing to a read-only `research` subagent (passing the `out` file path plus a concise summary of your current working assumptions) and collect only the structured 4-part diff. If `invoke_subagent` is unavailable in the current client, inspect only Sections 1 and 2 of `out` selectively.
3. **4-Part Alignment Report (Respond in the User's Language)**:
   - Always respond in the user's conversation language using these 4 sections:
     1. **Lost Early Constraints (손실된 초기 제약)** — prohibitions, invariants, or requirements dropped during compactions.
     2. **Conflicting Directives & Final Source of Truth (과거·현재 지시 상충 및 최종 기준)** — contradictions between earlier and later turns, resolved by latest user intent.
     3. **Contamination & Obsolete Context to Drop (제거할 오염·폐기 맥락)** — rejected hypotheses, superseded versions, or unrelated noise.
     4. **Active Consensus Checklist (현재 유효한 최종 합의 체크리스트)** — verified milestones and the exact remaining next steps.
4. **Resume Cleanly**:
   - Do not re-run already completed and verified work; proceed from the Active Consensus Checklist.

## Credits

Concept inspired by **뉘신지 (`shift6035`)** on DCInside AI Utilize Gallery ([original post](https://gall.dcinside.com/ai_utilize/218689)), shared with permission and re-engineered for Antigravity with zero-token `transcript.jsonl` extraction and subagent isolation.
