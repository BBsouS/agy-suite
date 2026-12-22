#!/usr/bin/env node
/**
 * token-audit.mjs — Zero-token Antigravity session token, cache, and waste auditor.
 *
 * Scans local brain/<conv-id>/.system_generated/logs/transcript.jsonl (falling back
 * to transcript_full.jsonl) and reports:
 *   1. Model Totals (steps, uncached input, cache read, hit %, output, avg 1st-turn tokens)
 *   2. Top N High-Cost Sessions (sorted by unique billable equiv when dedup is enabled)
 *   3. Actionable Waste Alerts (ORCHESTRATOR_SWITCH_THRASH, CRON_WASTE, HEAVY_COMPACTION, LOW_CACHE_HIT)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SECRET_PATTERNS = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    regex: /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@?#]+:[^/\s@?#]*)(@)/g,
    replacement: '$1***$3',
  },
  {
    regex: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED]',
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    regex: /\b(?:sk|rk)[-_](?:proj|ant|live|test)[-_][A-Za-z0-9_-]{12,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    regex: /\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|auth[-_]?token|x-api-key|x-auth-token|secret[-_]?key|password|passwd)\s*[:=]\s*['"]?)([^\s'",;}{)\]]{8,})(['"]?)/gi,
    replacement: '$1[REDACTED]$3',
  },
];

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

export function redactSecrets(raw) {
  let text = String(raw ?? '');
  for (const { regex, replacement } of SECRET_PATTERNS) {
    text = text.replace(regex, replacement);
  }
  return text;
}

export function formatTimestampShort(ms, { utc = false } = {}) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n) => String(n).padStart(2, '0');
  const month = pad((utc ? d.getUTCMonth() : d.getMonth()) + 1);
  const day = pad(utc ? d.getUTCDate() : d.getDate());
  const hour = pad(utc ? d.getUTCHours() : d.getHours());
  const min = pad(utc ? d.getUTCMinutes() : d.getMinutes());
  return `${month}-${day} ${hour}:${min}`;
}

export function cleanPreview(raw) {
  let text = String(raw || '');
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  text = text.replace(/<\/?USER_REQUEST>/gi, '');
  text = redactSecrets(text);
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 72 ? text.slice(0, 69) + '...' : text;
}

export function resolveBrainDirs({ brainDir = '', env = process.env, homeDir = os.homedir() } = {}) {
  const candidates = [];

  if (Array.isArray(brainDir)) {
    for (const item of brainDir) {
      const trimmed = String(item || '').trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  } else if (typeof brainDir === 'string' && brainDir.trim()) {
    candidates.push(path.resolve(brainDir.trim()));
  } else if (env?.AGY_BRAIN_DIR && String(env.AGY_BRAIN_DIR).trim()) {
    for (const part of String(env.AGY_BRAIN_DIR).split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  } else if (env?.ANTIGRAVITY_APP_DATA_DIR && String(env.ANTIGRAVITY_APP_DATA_DIR).trim()) {
    const appDataDir = path.resolve(String(env.ANTIGRAVITY_APP_DATA_DIR).trim());
    const subBrain = path.join(appDataDir, 'brain');
    if (path.basename(appDataDir).toLowerCase() === 'brain' && !fs.existsSync(subBrain)) {
      candidates.push(appDataDir);
    } else {
      candidates.push(subBrain);
    }
  } else {
    candidates.push(
      path.join(homeDir, '.gemini', 'antigravity', 'brain'),
      path.join(homeDir, '.gemini', 'antigravity-ide', 'brain'),
    );
  }

  return Array.from(new Set(candidates));
}

function resolveTranscriptPath(convDir) {
  const logsDir = path.join(convDir, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (fs.existsSync(compactPath)) return compactPath;
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return fullPath;
  return null;
}

async function scanSingleTranscript(
  cid,
  transcriptPath,
  mtimeMs,
  { dedupEnabled = false, seenStepKeys = null, utc = false } = {},
) {
  const modelMap = new Map();
  const uniqueModelMap = new Map();
  let steps = 0;
  let uncachedIn = 0;
  let cacheRead = 0;
  let output = 0;
  let forkedSteps = 0;
  let duplicateUncachedIn = 0;
  let duplicateCacheRead = 0;
  let duplicateOutput = 0;
  let uniqueSteps = 0;
  let uniqueUncachedIn = 0;
  let uniqueCacheRead = 0;
  let uniqueOutput = 0;
  let firstIn = 0;
  let firstModel = '';
  let firstStepUnique = false;
  let checkpoints = 0;
  let uniqueCheckpoints = 0;
  let cronCalls = 0;
  let uniqueCronCalls = 0;
  let timerCalls = 0;
  let uniqueTimerCalls = 0;
  let preview = '';

  let prevModel = '';
  let prevStepHitPct = null;
  let sawCheckpointSincePrevModel = false;
  let switchCount = 0;
  let coldSwitchCount = 0;
  let switchUncachedIn = 0;
  let coldSwitchUncachedIn = 0;
  let uniqueSwitchCount = 0;
  let uniqueColdSwitchCount = 0;
  let uniqueSwitchUncachedIn = 0;
  let uniqueColdSwitchUncachedIn = 0;

  let lineNo = 0;
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    lineNo += 1;
    if (!line || !line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }

    const type = String(d.type || '');
    const createdAt = typeof d.created_at === 'string' ? d.created_at.trim() : '';
    const toolCalls = Array.isArray(d.tool_calls) ? d.tool_calls : [];

    if (type === 'USER_INPUT' && !preview) {
      preview = cleanPreview(d.content || '');
    } else if (!preview && type === 'SYSTEM_MESSAGE') {
      const c = cleanPreview(d.content || '');
      if (c) preview = `[SYS] ${c.slice(0, 64)}`;
    }

    if (type === 'CHECKPOINT') {
      checkpoints += 1;
      sawCheckpointSincePrevModel = true;

      const ckptKey = createdAt
        ? `${createdAt}|${d.step_index ?? ''}|CHECKPOINT`
        : `local|${cid}|${lineNo}|CHECKPOINT`;
      let isCkptDup = false;
      if (dedupEnabled && seenStepKeys) {
        if (seenStepKeys.has(ckptKey)) {
          isCkptDup = true;
        } else {
          seenStepKeys.add(ckptKey);
        }
      }
      if (!isCkptDup) {
        uniqueCheckpoints += 1;
      }
    }

    for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx += 1) {
      const tc = toolCalls[tcIdx];
      if (tc?.name === 'schedule') {
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        const isCron = args.CronExpression !== undefined;
        if (isCron) cronCalls += 1;
        else timerCalls += 1;

        const schedKind = isCron ? 'cron' : 'timer';
        const schedExpr = isCron ? String(args.CronExpression ?? '') : String(args.DurationSeconds ?? '');
        const schedKey = createdAt
          ? `${createdAt}|${d.step_index ?? ''}|SCHEDULE|${tcIdx}|${schedKind}|${schedExpr}`
          : `local|${cid}|${lineNo}|SCHEDULE|${tcIdx}|${schedKind}`;
        let isSchedDup = false;
        if (dedupEnabled && seenStepKeys) {
          if (seenStepKeys.has(schedKey)) {
            isSchedDup = true;
          } else {
            seenStepKeys.add(schedKey);
          }
        }
        if (!isSchedDup) {
          if (isCron) uniqueCronCalls += 1;
          else uniqueTimerCalls += 1;
        }
      }
    }

    if (type !== 'CHECKPOINT' && d.model) {
      const m = String(d.model);
      const inp = Number(d.input_tokens || 0);
      const cac = Number(d.cache_read_tokens || 0);
      const out = Number(d.output_tokens || 0);
      const stepTotalIn = inp + cac;
      const stepHitPct = stepTotalIn > 0 ? (100 * cac) / stepTotalIn : 0;

      const toolSig = toolCalls.map((tc) => String(tc?.name || '')).join(',');
      const stepKey = createdAt
        ? `${createdAt}|${d.step_index ?? ''}|${m}|${inp}|${cac}|${out}|${toolSig}`
        : `local|${cid}|${lineNo}`;

      let isDuplicate = false;
      if (dedupEnabled && seenStepKeys) {
        if (seenStepKeys.has(stepKey)) {
          isDuplicate = true;
        } else {
          seenStepKeys.add(stepKey);
        }
      }

      if (steps === 0) {
        firstIn = stepTotalIn;
        firstModel = m;
        firstStepUnique = !isDuplicate;
      }

      steps += 1;
      uncachedIn += inp;
      cacheRead += cac;
      output += out;

      const cur = modelMap.get(m) || { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0 };
      cur.steps += 1;
      cur.uncachedIn += inp;
      cur.cacheRead += cac;
      cur.output += out;
      modelMap.set(m, cur);

      if (isDuplicate) {
        forkedSteps += 1;
        duplicateUncachedIn += inp;
        duplicateCacheRead += cac;
        duplicateOutput += out;
      } else {
        uniqueSteps += 1;
        uniqueUncachedIn += inp;
        uniqueCacheRead += cac;
        uniqueOutput += out;

        const uCur = uniqueModelMap.get(m) || { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0 };
        uCur.steps += 1;
        uCur.uncachedIn += inp;
        uCur.cacheRead += cac;
        uCur.output += out;
        uniqueModelMap.set(m, uCur);
      }

      if (prevModel && m !== prevModel) {
        switchCount += 1;
        switchUncachedIn += inp;
        if (!isDuplicate) {
          uniqueSwitchCount += 1;
          uniqueSwitchUncachedIn += inp;
        }

        const isColdSwitch = !sawCheckpointSincePrevModel && (
          (cac === 0 && inp > 0)
          || (prevStepHitPct !== null && prevStepHitPct >= 50 && (prevStepHitPct - stepHitPct) >= 35)
          || (stepTotalIn >= 20_000 && stepHitPct < 20)
        );
        if (isColdSwitch) {
          coldSwitchCount += 1;
          coldSwitchUncachedIn += inp;
          if (!isDuplicate) {
            uniqueColdSwitchCount += 1;
            uniqueColdSwitchUncachedIn += inp;
          }
        }
      }

      prevModel = m;
      prevStepHitPct = stepTotalIn > 0 ? stepHitPct : null;
      sawCheckpointSincePrevModel = false;
    }
  }

  let topModel = '-';
  let topScore = -1;
  for (const [m, st] of modelMap.entries()) {
    const score = st.uncachedIn + st.output;
    if (score > topScore) {
      topScore = score;
      topModel = m;
    }
  }

  let uniqueTopModel = '';
  let uniqueTopScore = -1;
  for (const [m, st] of uniqueModelMap.entries()) {
    const score = st.uncachedIn + st.output;
    if (score > uniqueTopScore) {
      uniqueTopScore = score;
      uniqueTopModel = m;
    }
  }
  if (!uniqueTopModel) uniqueTopModel = topModel;

  const uniqueDistinctModels = Array.from(uniqueModelMap.entries())
    .sort((a, b) => (b[1].uncachedIn + b[1].output) - (a[1].uncachedIn + a[1].output))
    .map(([m]) => m);

  const totalIn = uncachedIn + cacheRead;
  const hitPct = totalIn > 0 ? Number(((100 * cacheRead) / totalIn).toFixed(1)) : 0;
  const uniqueTotalIn = uniqueUncachedIn + uniqueCacheRead;
  const uniqueHitPct = uniqueTotalIn > 0 ? Number(((100 * uniqueCacheRead) / uniqueTotalIn).toFixed(1)) : 0;
  const basePreview = preview || '(no preview)';
  const finalPreview = forkedSteps > 0 ? `${basePreview} [fork -${forkedSteps}]` : basePreview;

  return {
    conversationId: cid,
    shortId: cid.slice(0, 8),
    mtimeMs,
    mtimeFormatted: formatTimestampShort(mtimeMs, { utc }),
    mtimeIso: new Date(mtimeMs).toISOString(),
    topModel,
    uniqueTopModel,
    uniqueDistinctModels,
    firstModel,
    firstIn,
    firstStepUnique,
    steps,
    uncachedIn,
    cacheRead,
    hitPct,
    output,
    billEquiv: uncachedIn + output,
    forkedSteps,
    duplicateUncachedIn,
    duplicateCacheRead,
    duplicateOutput,
    uniqueSteps,
    uniqueUncachedIn,
    uniqueCacheRead,
    uniqueHitPct,
    uniqueOutput,
    uniqueBillEquiv: uniqueUncachedIn + uniqueOutput,
    switchCount,
    coldSwitchCount,
    switchUncachedIn,
    coldSwitchUncachedIn,
    uniqueSwitchCount,
    uniqueColdSwitchCount,
    uniqueSwitchUncachedIn,
    uniqueColdSwitchUncachedIn,
    checkpoints,
    uniqueCheckpoints,
    cronCalls,
    uniqueCronCalls,
    timerCalls,
    uniqueTimerCalls,
    preview: finalPreview,
    perModel: Object.fromEntries(modelMap.entries()),
    uniquePerModel: Object.fromEntries(uniqueModelMap.entries()),
  };
}

export async function auditBrainSessions(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const candidateBrainDirs = resolveBrainDirs({
    brainDir: options.brainDir,
    env,
    homeDir,
  });
  const existingBrainDirs = candidateBrainDirs.filter((dir) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });

  if (existingBrainDirs.length === 0) {
    throw new Error(`Brain directory not found (checked: ${candidateBrainDirs.join(', ')})`);
  }

  const rawDays = options.days;
  const parsedDays = rawDays === undefined || rawDays === null || rawDays === '' ? Number.NaN : Number(rawDays);
  const days = Number.isFinite(parsedDays) && parsedDays >= 0 ? parsedDays : 7;
  const rawTop = options.top;
  const parsedTop = rawTop === undefined || rawTop === null || rawTop === '' ? Number.NaN : Number(rawTop);
  const top = Number.isFinite(parsedTop) && parsedTop >= 1 ? Math.floor(parsedTop) : 10;
  const explicitConv = String(options.conv || '').trim();
  const currentConvId = (explicitConv || env?.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const currentOnly = Boolean(options.current || explicitConv);
  const dedupEnabled = options.dedup !== false && !currentOnly;
  const utc = Boolean(options.utc);
  const nowMs = Number(options.nowMs ?? Date.now());
  const cutoffMs = nowMs - days * 86_400_000;

  // Discover all transcripts across resolved brain roots, deduplicating by conversation ID.
  const discoveredById = new Map();
  for (const brainDir of existingBrainDirs) {
    let entries;
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = resolveTranscriptPath(path.join(brainDir, ent.name));
      if (!tPath) continue;
      let st;
      try {
        st = fs.statSync(tPath);
      } catch {
        continue;
      }
      const birthtimeMs = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      const prev = discoveredById.get(ent.name);
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        discoveredById.set(ent.name, { cid: ent.name, tPath, birthtimeMs, mtimeMs: st.mtimeMs });
      }
    }
  }

  const allTranscripts = Array.from(discoveredById.values());
  const totalTranscripts = allTranscripts.length;
  const targets = [];

  for (const item of allTranscripts) {
    if (currentOnly) {
      if (currentConvId && item.cid.toLowerCase().startsWith(currentConvId.toLowerCase())) {
        targets.push(item);
      }
      continue;
    }
    if (item.mtimeMs >= cutoffMs) {
      targets.push(item);
    }
  }

  if (currentOnly && !explicitConv && !currentConvId && targets.length === 0) {
    // Fallback to most recently modified transcript if ANTIGRAVITY_CONVERSATION_ID is unset.
    let latest = null;
    for (const item of allTranscripts) {
      if (!latest || item.mtimeMs > latest.mtimeMs) {
        latest = item;
      }
    }
    if (latest) targets.push(latest);
  }

  targets.sort(
    (a, b) => (a.birthtimeMs - b.birthtimeMs)
      || (a.mtimeMs - b.mtimeMs)
      || (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0),
  );

  const sessions = [];
  const modelTotals = new Map();
  const seenStepKeys = dedupEnabled ? new Set() : null;
  const rawTotals = { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0, hitPct: 0 };
  const dedup = {
    enabled: dedupEnabled,
    duplicateSteps: 0,
    duplicateUncachedIn: 0,
    duplicateCacheRead: 0,
    duplicateOutput: 0,
    forkedSessions: 0,
  };

  for (const target of targets) {
    const s = await scanSingleTranscript(target.cid, target.tPath, target.mtimeMs, {
      dedupEnabled,
      seenStepKeys,
      utc,
    });
    sessions.push(s);

    rawTotals.steps += s.steps;
    rawTotals.uncachedIn += s.uncachedIn;
    rawTotals.cacheRead += s.cacheRead;
    rawTotals.output += s.output;

    if (s.forkedSteps > 0) {
      dedup.forkedSessions += 1;
      dedup.duplicateSteps += s.forkedSteps;
      dedup.duplicateUncachedIn += s.duplicateUncachedIn;
      dedup.duplicateCacheRead += s.duplicateCacheRead;
      dedup.duplicateOutput += s.duplicateOutput;
    }

    const perModelSource = dedupEnabled ? s.uniquePerModel : s.perModel;
    for (const [m, st] of Object.entries(perModelSource)) {
      const agg = modelTotals.get(m) || { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0, firstIns: [] };
      agg.steps += st.steps;
      agg.uncachedIn += st.uncachedIn;
      agg.cacheRead += st.cacheRead;
      agg.output += st.output;
      if ((!dedupEnabled || s.firstStepUnique) && s.firstModel === m && s.firstIn > 0) {
        agg.firstIns.push(s.firstIn);
      }
      modelTotals.set(m, agg);
    }
  }

  const rawGrandIn = rawTotals.uncachedIn + rawTotals.cacheRead;
  rawTotals.hitPct = rawGrandIn > 0 ? Number(((100 * rawTotals.cacheRead) / rawGrandIn).toFixed(1)) : 0;

  const models = Array.from(modelTotals.entries())
    .map(([model, agg]) => {
      const totIn = agg.uncachedIn + agg.cacheRead;
      const avgFirst = agg.firstIns.length
        ? Math.round(agg.firstIns.reduce((a, b) => a + b, 0) / agg.firstIns.length)
        : 0;
      return {
        model,
        steps: agg.steps,
        uncachedIn: agg.uncachedIn,
        cacheRead: agg.cacheRead,
        hitPct: totIn > 0 ? Number(((100 * agg.cacheRead) / totIn).toFixed(1)) : 0,
        output: agg.output,
        avgFirstIn: avgFirst,
      };
    })
    .sort((a, b) => (b.uncachedIn + b.output) - (a.uncachedIn + a.output));

  const sortedSessions = [...sessions].sort((a, b) => (
    dedupEnabled
      ? (b.uniqueBillEquiv - a.uniqueBillEquiv) || (b.billEquiv - a.billEquiv)
      : (b.billEquiv - a.billEquiv)
  ));
  const topSessions = sortedSessions.slice(0, Math.max(1, top));

  const alerts = {
    ORCHESTRATOR_SWITCH_THRASH: [],
    CRON_WASTE: [],
    HEAVY_COMPACTION: [],
    LOW_CACHE_HIT: [],
  };

  for (const s of sortedSessions) {
    const effSteps = dedupEnabled ? s.uniqueSteps : s.steps;
    const effUncachedIn = dedupEnabled ? s.uniqueUncachedIn : s.uncachedIn;
    const effHitPct = dedupEnabled ? s.uniqueHitPct : s.hitPct;
    const effTopModel = dedupEnabled ? s.uniqueTopModel : s.topModel;
    const effCheckpoints = dedupEnabled ? s.uniqueCheckpoints : s.checkpoints;
    const effCronCalls = dedupEnabled ? s.uniqueCronCalls : s.cronCalls;
    const uSwitchCount = dedupEnabled ? s.uniqueSwitchCount : s.switchCount;
    const uColdSwitchCount = dedupEnabled ? s.uniqueColdSwitchCount : s.coldSwitchCount;
    const uSwitchUncachedIn = dedupEnabled ? s.uniqueSwitchUncachedIn : s.switchUncachedIn;
    const uColdSwitchUncachedIn = dedupEnabled ? s.uniqueColdSwitchUncachedIn : s.coldSwitchUncachedIn;

    if (
      (uColdSwitchCount >= 3 && uColdSwitchUncachedIn >= 300_000)
      || (uSwitchCount >= 4 && uSwitchUncachedIn >= 500_000)
    ) {
      const switchSharePct = effUncachedIn > 0
        ? Number(((100 * uSwitchUncachedIn) / effUncachedIn).toFixed(1))
        : 0;
      const sessionModels = dedupEnabled && s.uniqueDistinctModels.length > 0
        ? [...s.uniqueDistinctModels]
        : Object.entries(s.perModel)
          .sort((a, b) => (b[1].uncachedIn + b[1].output) - (a[1].uncachedIn + a[1].output))
          .map(([m]) => m);

      alerts.ORCHESTRATOR_SWITCH_THRASH.push({
        shortId: s.shortId,
        model: effTopModel,
        models: sessionModels,
        switchCount: uSwitchCount,
        coldSwitchCount: uColdSwitchCount,
        switchUncachedIn: uSwitchUncachedIn,
        coldSwitchUncachedIn: uColdSwitchUncachedIn,
        switchSharePct,
        uncachedIn: effUncachedIn,
        hitPct: effHitPct,
        preview: s.preview,
        recommendation: 'Pin one primary model per session or isolate secondary-model tasks into subagents/swarm workers to avoid cache-busting model switches.',
      });
    }

    if (effCronCalls >= 1 && (effUncachedIn >= 1_000_000 || effHitPct < 90)) {
      alerts.CRON_WASTE.push({
        shortId: s.shortId,
        model: effTopModel,
        cronCalls: effCronCalls,
        uncachedIn: effUncachedIn,
        hitPct: effHitPct,
        preview: s.preview,
        recommendation: 'Replace recurring schedule(CronExpression) polling with 0-token event-watch.mjs (/watch).',
      });
    }
    if (effCheckpoints >= 3) {
      alerts.HEAVY_COMPACTION.push({
        shortId: s.shortId,
        model: effTopModel,
        checkpoints: effCheckpoints,
        steps: effSteps,
        preview: s.preview,
        recommendation: 'Run /rc (recover-context.mjs) to reconcile lost constraints and conflicts.',
      });
    }
    if (effUncachedIn >= 1_000_000 && effHitPct < 82) {
      alerts.LOW_CACHE_HIT.push({
        shortId: s.shortId,
        model: effTopModel,
        uncachedIn: effUncachedIn,
        hitPct: effHitPct,
        steps: effSteps,
        preview: s.preview,
        recommendation: 'Check cache TTL breaks (long idle gaps, cron wakeups, or oversized dynamic prompts).',
      });
    }
  }

  alerts.ORCHESTRATOR_SWITCH_THRASH.sort(
    (a, b) => (b.switchUncachedIn - a.switchUncachedIn)
      || (b.coldSwitchUncachedIn - a.coldSwitchUncachedIn),
  );

  const totals = models.reduce(
    (acc, m) => {
      acc.steps += m.steps;
      acc.uncachedIn += m.uncachedIn;
      acc.cacheRead += m.cacheRead;
      acc.output += m.output;
      return acc;
    },
    { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0 },
  );
  const grandIn = totals.uncachedIn + totals.cacheRead;
  totals.hitPct = grandIn > 0 ? Number(((100 * totals.cacheRead) / grandIn).toFixed(1)) : 0;

  return {
    windowDays: currentOnly ? 0 : days,
    currentOnly,
    utc,
    timezone: utc ? 'UTC' : 'Local',
    brainDirs: existingBrainDirs,
    totalTranscripts,
    activeSessions: sessions.length,
    totals,
    rawTotals,
    dedup,
    models,
    topSessions,
    alerts,
  };
}

export function formatAuditReport(report) {
  const lines = [];
  const scope = report.currentOnly ? 'Current Session' : `Last ${report.windowDays} Days`;
  const useDedup = Boolean(report.dedup?.enabled);
  const tzLabel = report.utc ? 'UTC' : 'Local';
  lines.push(`# Antigravity Token Audit (${scope})`);
  lines.push(
    `- Scanned: ${report.activeSessions} / ${report.totalTranscripts} sessions | Total steps: ${report.totals.steps.toLocaleString('en-US')} | Uncached In: ${report.totals.uncachedIn.toLocaleString('en-US')} | Cache Read: ${report.totals.cacheRead.toLocaleString('en-US')} (${report.totals.hitPct}%) | Output: ${report.totals.output.toLocaleString('en-US')}`,
  );
  if (useDedup && report.dedup.duplicateSteps > 0) {
    lines.push(
      `- Dedup: skipped ${report.dedup.duplicateSteps.toLocaleString('en-US')} shared steps across ${report.dedup.forkedSessions} forked sessions (raw steps=${report.rawTotals.steps.toLocaleString('en-US')}, raw uncached=${report.rawTotals.uncachedIn.toLocaleString('en-US')})`,
    );
  }
  lines.push('');

  lines.push('## 1. Model Totals');
  if (report.models.length === 0) {
    lines.push('- No model usage recorded in window.');
  } else {
    lines.push('| Model | Steps | Uncached In | Cache Read | Hit % | Output | Avg 1st In |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const m of report.models) {
      lines.push(
        `| \`${m.model}\` | ${m.steps.toLocaleString('en-US')} | ${m.uncachedIn.toLocaleString('en-US')} | ${m.cacheRead.toLocaleString('en-US')} | ${m.hitPct}% | ${m.output.toLocaleString('en-US')} | ${m.avgFirstIn.toLocaleString('en-US')} |`,
      );
    }
  }

  lines.push('');
  lines.push(`## 2. Top ${report.topSessions.length} High-Cost Sessions`);
  if (report.topSessions.length === 0) {
    lines.push('- No sessions found.');
  } else {
    lines.push(`| ID | Updated (${tzLabel}) | Model | Steps | Uncached In | Cache Read | Hit % | Output | Ckpt | Sw | Cron | Preview |`);
    lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
    for (const s of report.topSessions) {
      const safePreview = s.preview.replace(/\|/g, '/');
      const dispModel = useDedup && s.uniqueTopModel !== undefined ? s.uniqueTopModel : s.topModel;
      const dispSteps = useDedup && s.uniqueSteps !== undefined ? s.uniqueSteps : s.steps;
      const dispUncachedIn = useDedup && s.uniqueUncachedIn !== undefined ? s.uniqueUncachedIn : s.uncachedIn;
      const dispCacheRead = useDedup && s.uniqueCacheRead !== undefined ? s.uniqueCacheRead : s.cacheRead;
      const dispOutput = useDedup && s.uniqueOutput !== undefined ? s.uniqueOutput : s.output;
      const dispTotalIn = dispUncachedIn + dispCacheRead;
      const dispHitPct = useDedup && s.uniqueHitPct !== undefined
        ? s.uniqueHitPct
        : (useDedup && s.uniqueSteps !== undefined
          ? (dispTotalIn > 0 ? Number(((100 * dispCacheRead) / dispTotalIn).toFixed(1)) : 0)
          : s.hitPct);
      const dispCheckpoints = useDedup && s.uniqueCheckpoints !== undefined ? s.uniqueCheckpoints : s.checkpoints;
      const dispCronCalls = useDedup && s.uniqueCronCalls !== undefined ? s.uniqueCronCalls : s.cronCalls;
      const swCount = useDedup && s.uniqueSwitchCount !== undefined ? s.uniqueSwitchCount : (s.switchCount ?? 0);
      const coldSwCount = useDedup && s.uniqueColdSwitchCount !== undefined ? s.uniqueColdSwitchCount : (s.coldSwitchCount ?? 0);
      const swCell = coldSwCount > 0 ? `${swCount}(${coldSwCount}c)` : `${swCount}`;
      const dispTime = s.mtimeFormatted || formatTimestampShort(s.mtimeMs, { utc: Boolean(report.utc) });
      lines.push(
        `| \`${s.shortId}\` | ${dispTime} | \`${dispModel}\` | ${dispSteps} | ${dispUncachedIn.toLocaleString('en-US')} | ${dispCacheRead.toLocaleString('en-US')} | ${dispHitPct}% | ${dispOutput.toLocaleString('en-US')} | ${dispCheckpoints} | ${swCell} | ${dispCronCalls} | ${safePreview} |`,
      );
    }
  }

  lines.push('');
  lines.push('## 3. Actionable Waste Alerts');
  const swList = [...(report.alerts.ORCHESTRATOR_SWITCH_THRASH || [])].sort(
    (a, b) => (b.switchUncachedIn - a.switchUncachedIn)
      || (b.coldSwitchUncachedIn - a.coldSwitchUncachedIn),
  );
  const cronList = report.alerts.CRON_WASTE;
  const cmpList = report.alerts.HEAVY_COMPACTION;
  const lowList = report.alerts.LOW_CACHE_HIT;

  lines.push(`- **ORCHESTRATOR_SWITCH_THRASH** (${swList.length} sessions):`);
  if (swList.length === 0) {
    lines.push('  - None');
  } else {
    for (const a of swList.slice(0, 8)) {
      lines.push(
        `  - \`${a.shortId}\` (${a.model}, switches=${a.switchCount}, cold=${a.coldSwitchCount}, switchUncached=${a.switchUncachedIn.toLocaleString('en-US')}, share=${a.switchSharePct}%, hit=${a.hitPct}%): ${a.preview}`,
      );
    }
  }

  lines.push(`- **CRON_WASTE** (${cronList.length} sessions):`);
  if (cronList.length === 0) {
    lines.push('  - None');
  } else {
    for (const a of cronList.slice(0, 8)) {
      lines.push(`  - \`${a.shortId}\` (${a.model}, cron=${a.cronCalls}, uncached=${a.uncachedIn.toLocaleString('en-US')}, hit=${a.hitPct}%): ${a.preview}`);
    }
  }

  lines.push(`- **HEAVY_COMPACTION (CHECKPOINT >= 3)** (${cmpList.length} sessions):`);
  if (cmpList.length === 0) {
    lines.push('  - None');
  } else {
    for (const a of cmpList.slice(0, 8)) {
      lines.push(`  - \`${a.shortId}\` (${a.model}, checkpoints=${a.checkpoints}, steps=${a.steps}): ${a.preview}`);
    }
  }

  lines.push(`- **LOW_CACHE_HIT (< 82% & uncached >= 1M)** (${lowList.length} sessions):`);
  if (lowList.length === 0) {
    lines.push('  - None');
  } else {
    for (const a of lowList.slice(0, 8)) {
      lines.push(`  - \`${a.shortId}\` (${a.model}, uncached=${a.uncachedIn.toLocaleString('en-US')}, hit=${a.hitPct}%, steps=${a.steps}): ${a.preview}`);
    }
  }

  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const opts = {
    days: 7,
    top: 10,
    current: false,
    dedup: true,
    conv: '',
    brainDir: '',
    utc: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--days' && argv[i + 1]) opts.days = Number(argv[++i]);
    else if (a.startsWith('--days=')) {
      const raw = a.slice('--days='.length);
      opts.days = raw === '' ? Number.NaN : Number(raw);
    }
    else if (a === '--top' && argv[i + 1]) opts.top = Number(argv[++i]);
    else if (a.startsWith('--top=')) {
      const raw = a.slice('--top='.length);
      opts.top = raw === '' ? Number.NaN : Number(raw);
    }
    else if (a === '--current') opts.current = true;
    else if (a === '--no-dedup') opts.dedup = false;
    else if (a === '--dedup') opts.dedup = true;
    else if (a === '--utc') opts.utc = true;
    else if (a === '--conv' && argv[i + 1]) opts.conv = argv[++i];
    else if (a.startsWith('--conv=')) opts.conv = a.slice('--conv='.length);
    else if (a === '--brain-dir' && argv[i + 1]) opts.brainDir = argv[++i];
    else if (a.startsWith('--brain-dir=')) opts.brainDir = a.slice('--brain-dir='.length);
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node token-audit.mjs [--days <n>] [--top <n>] [--current] [--no-dedup] [--conv <id>] [--utc] [--brain-dir <dir>] [--json]\n',
    );
    return;
  }
  const report = await auditBrainSessions(opts);
  process.stdout.write(opts.json ? JSON.stringify(report, null, 2) + '\n' : formatAuditReport(report));
}

if (isMainModule()) {
  main().catch((err) => {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`token-audit error: ${msg}\n`);
    process.exit(1);
  });
}
