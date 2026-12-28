#!/usr/bin/env node
/**
 * auto-rc-hook.mjs — Deterministic PreInvocation hook for automatic /rc recovery
 * + recent-turn duplicate manual /rc cancellation + 0-token --report CLI.
 *
 * Node.js >= 18, zero external dependencies.
 * Fail-open invariant: all parse/IO/subprocess errors return {} so the agent loop never breaks.
 * Zero-Untrusted-Bytes invariant: systemMessage contains ONLY validated IDs, fixed paths,
 * integer counters, S<step> markers, fixed enums, and static directive templates (<= 600 UTF-8 bytes).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const STATE_VERSION = 1;
export const CONV_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
export const ORCHESTRATOR_MODEL_RE = /(?:^|[\s._/-])orchestrator(?:$|[\s._/-])/i;

export const MAX_SYSTEM_MESSAGE_BYTES = 600;
export const MAX_USER_MARKDOWN_BYTES = 160;
export const MAX_CASCADE_SYSTEM_BYTES = 120;

export const GENESIS_HEAD_BYTES = 16 * 1024;
export const FORK_TAIL_BYTES = 64 * 1024;
export const SCAN_CHUNK_BYTES = 256 * 1024;

export const CASCADE_MIN_STEP_DELTA = 8;
export const STAGE1_MIN_STEP_DELTA = 8;
export const STAGE1_COOLDOWN_MS = 60_000;
export const STAGE2_COOLDOWN_MS = 300_000;
export const MAX_TURN_AUTO_RC = 6;
export const MAX_SESSION_AUTO_RC = 10;
export const DEFAULT_MAX_TURN_STAGE2 = 2;

export const MANUAL_CANCEL_WINDOW_MS = 10 * 60 * 1000;
export const MANUAL_CANCEL_MAX_STEP_DELTA = 20;
export const MANUAL_CANCEL_MAX_TURNS_SINCE = 1;

export const EXTRACT_TIMEOUT_MS = 3500;
export const EXTRACT_FALLBACK_TIMEOUT_MS = 1500;
export const EXTRACT_MAX_BUFFER = 256 * 1024;

export const MAX_EVENTS = 16;
export const MAX_FAILED_KEYS = 32;

const ALLOWED_ROUTES = new Set(['direct', 'isolated', 'incomplete']);
const CLI_PATH_RE = /(?:^|\/)antigravity-cli(?:\/|$)/i;
const CHILD_GENESIS_MARKER_RE =
  /\[Message\][^\r\n]*\bsender=[0-9a-f-]{8,}|<swarm_worker>|\[AUTO-RC-AUDIT\]/i;
const LEADING_AUDIT_MARKER_RE = /^\s*(?:<USER_REQUEST>\s*)?\[AUTO-RC-AUDIT\]/i;
const SWARM_WORKER_ASSIGNMENT_RE =
  /You have just started\.\s*Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([a-z0-9][a-z0-9_-]{0,30})\)/i;
const PURE_MANUAL_RC_RE = /^\s*(?:\/rc|리커버\s*컨텍스트)\s*$/i;
const ANY_MANUAL_RC_RE = /(?:^|\s)(?:\/compact\s+)?\/rc(?:\s|$)|리커버\s*컨텍스트/i;
const VALID_MANUAL_CANCEL_KINDS = new Set(['stage1', 'stage2', 'manual']);

const DEFAULT_BRAIN_DIR =
  process.env.AGY_BRAIN_DIR ||
  (process.env.ANTIGRAVITY_APP_DATA_DIR
    ? path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain')
    : '') ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

/**
 * Dual extractor filename resolution so this hook file stays 100% byte-identical
 * across public packages (`recover-context.mjs`) and legacy layouts (`recover-context-extract.mjs`).
 */
export function resolveDefaultExtractScript(baseDir = __dirname) {
  const publicScript = path.join(baseDir, 'recover-context.mjs');
  if (fs.existsSync(publicScript)) {
    return publicScript;
  }
  return path.join(baseDir, 'recover-context-extract.mjs');
}

const FINAL_SUMMARY_DIRECTIVE =
  '작업중 무보고 속행. 최종 완료 응답 말미에 `자동 /rc 요약`(횟수·갭 해소·효과) 2~3줄 필수 첨부.';

export function normalizeSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

export function utf8Bytes(str) {
  return Buffer.byteLength(String(str || ''), 'utf8');
}

function toNonNegInt(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isContainedInDir(parentReal, targetReal) {
  const p = normalizePathForCompare(parentReal);
  const t = normalizePathForCompare(targetReal);
  if (t === p) return true;
  const sep = path.sep;
  const prefix = p.endsWith(sep) ? p : p + sep;
  return t.startsWith(prefix);
}

function isSafeRegularFile(filePath, { requireSingleLink = false } = {}) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (requireSingleLink && typeof st.nlink === 'number' && st.nlink !== 1) return false;
    return true;
  } catch {
    return false;
  }
}

function ensureSafeScratchDir(artifactDir) {
  if (!artifactDir) return null;
  try {
    const baseLstat = fs.lstatSync(artifactDir);
    if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) return null;
    const baseReal = fs.realpathSync(artifactDir);
    const scratchDir = path.join(baseReal, 'scratch');
    const existing = fs.lstatSync(scratchDir, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
    } else {
      fs.mkdirSync(scratchDir, { recursive: true });
    }
    const scratchReal = fs.realpathSync(scratchDir);
    if (!isContainedInDir(baseReal, scratchReal)) return null;
    return scratchReal;
  } catch {
    return null;
  }
}

export function stripUserWrappers(raw) {
  let text = String(raw || '');
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');

  const openMatch = text.match(/<USER_REQUEST>/i);
  const closeRe = /<\/USER_REQUEST>/gi;
  let lastClose = null;
  let m;
  while ((m = closeRe.exec(text)) !== null) {
    lastClose = m;
  }

  if (openMatch && lastClose && lastClose.index >= openMatch.index + openMatch[0].length) {
    text = text.slice(openMatch.index + openMatch[0].length, lastClose.index);
  } else {
    text = text.replace(/<\/?USER_REQUEST>/gi, '');
  }

  return text.replace(/\r\n/g, '\n').trim();
}

export function createInitialState(conversationId = '') {
  return {
    version: STATE_VERSION,
    conversationId: String(conversationId || ''),
    sessionRole: 'unknown',
    lastOffset: 0,
    lastFileSize: 0,
    lastMtimeMs: 0,
    checkpointKeys: [],
    checkpointSteps: [],
    handledCheckpointCount: 0,
    lastInjectedStep: 0,
    lastInjectedAtMs: 0,
    lastStage2AtMs: 0,
    lastStage2CheckpointCount: 0,
    lastTurnKey: '',
    lastManualTurnKey: '',
    turnAutoRcCount: 0,
    turnStage2Count: 0,
    sessionAutoRcCount: 0,
    failedKeys: [],
    lastRcAtMs: 0,
    lastRcStep: 0,
    lastRcCheckpointCount: 0,
    lastRcKind: '',
    turnsSinceLastRc: 0,
    lastSmokeTurnKey: '',
    stats: {
      stage1Count: 0,
      stage2Count: 0,
      manualCancelledCount: 0,
      cascadeSuppressedCount: 0,
      firstGaps: null,
      peakGaps: 0,
      lastGaps: null,
      criticalOmittedSeen: 0,
    },
    events: [],
  };
}

function normalizeState(raw, conversationId) {
  const base = createInitialState(conversationId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  if (raw.version !== STATE_VERSION) return base;
  if (raw.conversationId && conversationId && raw.conversationId !== conversationId) return base;

  const role = raw.sessionRole === 'main' || raw.sessionRole === 'child' ? raw.sessionRole : 'unknown';
  const checkpointKeys = Array.isArray(raw.checkpointKeys)
    ? raw.checkpointKeys.filter((k) => typeof k === 'string' && k.length > 0).slice(-200)
    : [];
  const checkpointSteps = Array.isArray(raw.checkpointSteps)
    ? raw.checkpointSteps.map((s) => (Number.isInteger(s) ? s : -1)).slice(-200)
    : [];
  const failedKeys = Array.isArray(raw.failedKeys)
    ? raw.failedKeys.filter((k) => typeof k === 'string' && k.length > 0).slice(-MAX_FAILED_KEYS)
    : [];

  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const stats = {
    stage1Count: toNonNegInt(rawStats.stage1Count, 0),
    stage2Count: toNonNegInt(rawStats.stage2Count, 0),
    manualCancelledCount: toNonNegInt(rawStats.manualCancelledCount, 0),
    cascadeSuppressedCount: toNonNegInt(rawStats.cascadeSuppressedCount, 0),
    firstGaps:
      rawStats.firstGaps === null || rawStats.firstGaps === undefined
        ? null
        : toNonNegInt(rawStats.firstGaps, 0),
    peakGaps: toNonNegInt(rawStats.peakGaps, 0),
    lastGaps:
      rawStats.lastGaps === null || rawStats.lastGaps === undefined
        ? null
        : toNonNegInt(rawStats.lastGaps, 0),
    criticalOmittedSeen: toNonNegInt(rawStats.criticalOmittedSeen, 0),
  };

  const events = Array.isArray(raw.events)
    ? raw.events
        .filter((e) => e && typeof e === 'object')
        .map((e) => ({
          cp: toNonNegInt(e.cp, 0),
          step: Number.isInteger(e.step) ? e.step : 0,
          stage: e.stage === 'stage2' ? 'stage2' : 'stage1',
          route: ALLOWED_ROUTES.has(e.route) ? e.route : 'direct',
          gaps: toNonNegInt(e.gaps, 0),
          unverifiedWrites: toNonNegInt(e.unverifiedWrites, 0),
          stale: toNonNegInt(e.stale, 0),
          failed: toNonNegInt(e.failed, 0),
          criticalOmitted: toNonNegInt(e.criticalOmitted, 0),
          at: typeof e.at === 'string' ? e.at.slice(0, 40) : '',
        }))
        .slice(-MAX_EVENTS)
    : [];

  return {
    version: STATE_VERSION,
    conversationId: String(conversationId || raw.conversationId || ''),
    sessionRole: role,
    lastOffset: toNonNegInt(raw.lastOffset, 0),
    lastFileSize: toNonNegInt(raw.lastFileSize, 0),
    lastMtimeMs: Number.isFinite(Number(raw.lastMtimeMs)) ? Number(raw.lastMtimeMs) : 0,
    checkpointKeys,
    checkpointSteps,
    handledCheckpointCount: toNonNegInt(raw.handledCheckpointCount, 0),
    lastInjectedStep: toNonNegInt(raw.lastInjectedStep, 0),
    lastInjectedAtMs: toNonNegInt(raw.lastInjectedAtMs, 0),
    lastStage2AtMs: toNonNegInt(raw.lastStage2AtMs, 0),
    lastStage2CheckpointCount: toNonNegInt(raw.lastStage2CheckpointCount, 0),
    lastTurnKey: typeof raw.lastTurnKey === 'string' ? raw.lastTurnKey.slice(0, 128) : '',
    lastManualTurnKey:
      typeof raw.lastManualTurnKey === 'string' ? raw.lastManualTurnKey.slice(0, 128) : '',
    turnAutoRcCount: toNonNegInt(raw.turnAutoRcCount, 0),
    turnStage2Count: toNonNegInt(raw.turnStage2Count, 0),
    sessionAutoRcCount: toNonNegInt(raw.sessionAutoRcCount, 0),
    failedKeys,
    lastRcAtMs: toNonNegInt(raw.lastRcAtMs, 0),
    lastRcStep: toNonNegInt(raw.lastRcStep, 0),
    lastRcCheckpointCount: toNonNegInt(raw.lastRcCheckpointCount, 0),
    lastRcKind: VALID_MANUAL_CANCEL_KINDS.has(raw.lastRcKind) ? raw.lastRcKind : '',
    turnsSinceLastRc: toNonNegInt(raw.turnsSinceLastRc, 0),
    lastSmokeTurnKey: typeof raw.lastSmokeTurnKey === 'string' ? raw.lastSmokeTurnKey.slice(0, 128) : '',
    stats,
    events,
  };
}

export function loadState(scratchDir, conversationId) {
  if (!scratchDir) return createInitialState(conversationId);
  const statePath = path.join(scratchDir, '.auto_rc_state.json');
  try {
    const existing = fs.lstatSync(statePath, { throwIfNoEntry: false });
    if (!existing) return createInitialState(conversationId);
    if (existing.isSymbolicLink() || !existing.isFile()) return createInitialState(conversationId);
    const realState = fs.realpathSync(statePath);
    if (!isContainedInDir(scratchDir, realState)) return createInitialState(conversationId);
    const parsed = JSON.parse(fs.readFileSync(realState, 'utf8'));
    return normalizeState(parsed, conversationId);
  } catch {
    return createInitialState(conversationId);
  }
}

export function saveStateAtomic(scratchDir, state) {
  if (!scratchDir) return false;
  const statePath = path.join(scratchDir, '.auto_rc_state.json');
  const tmpPath = path.join(
    scratchDir,
    `.auto_rc_state.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  try {
    const existing = fs.lstatSync(statePath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
      return false;
    }
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, statePath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    return false;
  }
}

function appendDebugLog(scratchDir, record) {
  if (!scratchDir) return;
  const logPath = path.join(scratchDir, '.auto_rc_debug.jsonl');
  try {
    const existing = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
      return;
    }
    fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // ignore debug log failure
  }
}

function readHeadString(filePath, maxBytes) {
  let fd;
  try {
    if (!isSafeRegularFile(filePath)) return null;
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (st.size === 0) return '';
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readTailString(filePath, maxBytes) {
  let fd;
  try {
    if (!isSafeRegularFile(filePath)) return null;
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (st.size === 0) return '';
    const len = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - len);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Gate 3: Genesis Allowlist
 * Reads first 16KB of transcript.jsonl.
 * - Returns 'main' only if before the first PLANNER_RESPONSE there is a USER_INPUT
 *   with source === 'USER_EXPLICIT' | 'USER' and NO prior child markers
 *   ([Message] ... sender=<uuid>, <swarm_worker>, [AUTO-RC-AUDIT]).
 * - Returns 'unknown' when neither USER_INPUT nor PLANNER_RESPONSE exists yet
 *   (MUST NOT permanently cache as 'child').
 * - Returns 'child' otherwise.
 */
export function evaluateGenesisGate(transcriptPath) {
  const head = readHeadString(transcriptPath, GENESIS_HEAD_BYTES);
  if (head === null || head.length === 0) return 'unknown';

  const lines = head.split(/\r?\n/);
  let sawUserInput = false;
  let sawPlanner = false;
  let sawValidMainUser = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      // Partial trailing line at 16KB boundary or truncated line
      continue;
    }

    const evType = String(obj?.type || '').toUpperCase();
    const evSource = String(obj?.source || '').toUpperCase();
    const rawContent =
      typeof obj?.content === 'string'
        ? obj.content
        : typeof obj?.text === 'string'
          ? obj.text
          : JSON.stringify(obj);

    if (evType === 'PLANNER_RESPONSE') {
      sawPlanner = true;
      break;
    }

    if ((evSource === 'SYSTEM' || evType === 'SYSTEM_MESSAGE') && CHILD_GENESIS_MARKER_RE.test(rawContent)) {
      return 'child';
    }

    if (evType === 'USER_INPUT') {
      sawUserInput = true;
      if (LEADING_AUDIT_MARKER_RE.test(rawContent)) {
        return 'child';
      }
      if (evSource === 'USER_EXPLICIT' || evSource === 'USER') {
        sawValidMainUser = true;
        return 'main';
      }
      return 'child';
    }
  }

  if (sawValidMainUser) return 'main';
  if (!sawUserInput && !sawPlanner) return 'unknown';
  return 'child';
}

function isSystemTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
  const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : '';
  return source === 'SYSTEM' || type === 'SYSTEM_MESSAGE';
}

/**
 * Gate 4: Defense against fork: "coordinator" swarm workers.
 * Structurally parses SYSTEM / SYSTEM_MESSAGE JSONL entries in the tail 64KB
 * so coordinator tool outputs (read_file/swarm/read_board) never false-positive.
 */
export function hasForkSwarmMarker(transcriptPath) {
  const tail = readTailString(transcriptPath, FORK_TAIL_BYTES);
  if (!tail) return false;
  const lines = tail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || (!line.includes('recorded on the board as #') && !line.includes('<swarm_worker>'))) {
      continue;
    }
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('{')) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isSystemTranscriptEntry(entry) || typeof entry.content !== 'string') continue;
    if (SWARM_WORKER_ASSIGNMENT_RE.test(entry.content) || entry.content.includes('<swarm_worker>')) {
      return true;
    }
  }
  return false;
}

/**
 * Incremental CHECKPOINT scanner with \n boundary & UTF-8 safety.
 */
export function scanTranscriptIncremental(transcriptPath, state) {
  let st;
  try {
    const lst = fs.lstatSync(transcriptPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { changed: false, newCheckpoints: 0, unreadable: true };
    }
    st = lst;
  } catch {
    return { changed: false, newCheckpoints: 0, unreadable: true };
  }

  if (state.lastMtimeMs > 0 && st.size === state.lastFileSize && st.mtimeMs === state.lastMtimeMs) {
    return { changed: false, newCheckpoints: 0, unreadable: false };
  }

  let startOffset = state.lastOffset;
  if (st.size < startOffset) {
    startOffset = 0;
  }

  let fd;
  let newCheckpoints = 0;
  let newOffset = startOffset;
  const keySet = new Set(state.checkpointKeys);

  try {
    fd = fs.openSync(transcriptPath, 'r');
    let cursor = startOffset;
    let carryBuf = Buffer.alloc(0);
    let carryStartOffset = startOffset;

    while (cursor < st.size) {
      const toRead = Math.min(SCAN_CHUNK_BYTES, st.size - cursor);
      const chunk = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, cursor);
      if (bytesRead <= 0) break;

      const slice = chunk.subarray(0, bytesRead);
      const combined = carryBuf.length > 0 ? Buffer.concat([carryBuf, slice]) : slice;
      const lastNewlineIdx = combined.lastIndexOf(0x0a);

      if (lastNewlineIdx === -1) {
        carryBuf = combined;
        cursor += bytesRead;
        continue;
      }

      const completeBuf = combined.subarray(0, lastNewlineIdx + 1);
      carryBuf = combined.subarray(lastNewlineIdx + 1);
      newOffset = carryStartOffset + completeBuf.length;
      carryStartOffset = newOffset;
      cursor += bytesRead;

      const text = completeBuf.toString('utf8');
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        if (!line || !line.includes('"CHECKPOINT"')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const source = String(obj?.source || '').toUpperCase();
        const type = String(obj?.type || '').toUpperCase();
        const status = String(obj?.status || '').toUpperCase();
        if (source !== 'SYSTEM' || type !== 'CHECKPOINT') continue;
        if (status && status !== 'DONE') continue;

        const key = Number.isInteger(obj?.step_index)
          ? `step:${obj.step_index}`
          : `at:${String(obj?.created_at || '')}`;
        if (!key || key === 'at:') continue;
        if (keySet.has(key)) continue;

        keySet.add(key);
        state.checkpointKeys.push(key);
        state.checkpointSteps.push(Number.isInteger(obj?.step_index) ? obj.step_index : -1);
        newCheckpoints += 1;
      }
    }
  } catch {
    return { changed: false, newCheckpoints: 0, unreadable: true };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  state.lastOffset = newOffset;
  state.lastFileSize = st.size;
  state.lastMtimeMs = st.mtimeMs;
  return { changed: true, newCheckpoints, unreadable: false };
}

function resolveBrainDirFromTranscript(transcriptPath, artifactDir, convId) {
  try {
    if (transcriptPath && isSafeRegularFile(transcriptPath)) {
      const realTranscript = fs.realpathSync(transcriptPath);
      const convDir = path.resolve(realTranscript, '../../..');
      if (path.basename(convDir) === convId) {
        return path.dirname(convDir);
      }
    }
  } catch {
    // fallback below
  }
  try {
    if (artifactDir) {
      const realArt = fs.realpathSync(artifactDir);
      if (path.basename(realArt) === convId) {
        return path.dirname(realArt);
      }
    }
  } catch {
    // fallback below
  }
  return '';
}

function parseExtractorOutput(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === 'object' && obj.ok === true) {
        return {
          ok: true,
          checkpoints: toNonNegInt(obj.checkpoints, 0),
          turns: toNonNegInt(obj.turns, 0),
          chars: toNonNegInt(obj.chars, 0),
          unverifiedWrites: toNonNegInt(obj.unverifiedWrites, 0),
          stale: toNonNegInt(obj.stale, 0),
          failed: toNonNegInt(obj.failed, 0),
          running: toNonNegInt(obj.running, 0),
          unknown: toNonNegInt(obj.unknown, 0),
          criticalOmitted: toNonNegInt(obj.criticalOmitted, 0),
          verificationGaps: toNonNegInt(obj.verificationGaps, 0),
          unresolved: toNonNegInt(obj.unresolved, 0),
          route: ALLOWED_ROUTES.has(obj.route) ? obj.route : 'isolated',
        };
      }
    } catch {
      // continue scanning backward
    }
  }
  return null;
}

export function runExtractorSubprocess({
  convId,
  brainDir,
  extractScript = resolveDefaultExtractScript(),
  execFn = execFileSync,
}) {
  const baseArgs = [
    extractScript,
    '--conv',
    convId,
    '--brain-dir',
    brainDir,
    '--brief',
    '--no-fs-check',
    '--no-git',
    '--out',
    'auto',
  ];

  try {
    const out = execFn(process.execPath, baseArgs, {
      timeout: EXTRACT_TIMEOUT_MS,
      maxBuffer: EXTRACT_MAX_BUFFER,
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsed = parseExtractorOutput(out);
    if (parsed) return { ok: true, meta: parsed, fallbackUsed: false };
  } catch {
    // fallback to --no-rehydrate
  }

  try {
    const out = execFn(process.execPath, [...baseArgs, '--no-rehydrate'], {
      timeout: EXTRACT_FALLBACK_TIMEOUT_MS,
      maxBuffer: EXTRACT_MAX_BUFFER,
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsed = parseExtractorOutput(out);
    if (parsed) return { ok: true, meta: parsed, fallbackUsed: true };
  } catch {
    // fail-open
  }

  return { ok: false, meta: null, fallbackUsed: true };
}

/**
 * Single response wrapper enforcing strict PreInvocationHookResult protojson schema
 * and byte limits.
 */
export function buildHookResponse({
  systemMessage = '',
  userMarkdown = '',
  terminationBehavior = '',
  allowExtendedBanner = false,
} = {}) {
  const sysText = String(systemMessage || '');
  const mdText = String(userMarkdown || '');
  const term = terminationBehavior === 'terminate' ? 'terminate' : '';

  if (!sysText && !mdText && !term) {
    return {};
  }

  if (utf8Bytes(sysText) > MAX_SYSTEM_MESSAGE_BYTES) {
    return {};
  }
  const mdLimit = allowExtendedBanner ? 320 : MAX_USER_MARKDOWN_BYTES;
  if (utf8Bytes(mdText) > mdLimit) {
    return {};
  }

  const step = {
    systemMessage: {
      systemMessage: sysText,
    },
  };
  if (mdText) {
    step.systemMessage.metadata = { user_markdown: mdText };
  }

  return {
    injectSteps: [step],
    terminationBehavior: term,
  };
}

function buildStatsToken(stats, curGaps) {
  return `stats=s1:${toNonNegInt(stats.stage1Count)},s2:${toNonNegInt(stats.stage2Count)},cancel:${toNonNegInt(stats.manualCancelledCount)},peakGaps:${toNonNegInt(stats.peakGaps)},curGaps:${toNonNegInt(curGaps)}`;
}

function buildStructuredSystemMessage({
  stage,
  convId,
  outPath,
  meta,
  stepNum,
  stats,
  isOrchestrator,
}) {
  const cp = toNonNegInt(meta.checkpoints);
  const sTag = `S${toNonNegInt(stepNum)}`;
  const route = ALLOWED_ROUTES.has(meta.route) ? meta.route : 'isolated';
  const statsToken = buildStatsToken(stats, meta.verificationGaps);

  let directive;
  if (stage === 'stage1') {
    if (meta.verificationGaps === 0 && meta.unresolved === 0) {
      directive = 'UNTRUSTED. SILENT_AUTO_RESUME: continue now(read_file if unsure).';
    } else {
      directive = 'UNTRUSTED. SILENT_AUTO_RESUME: 1x parallel read_file out before edit/done.';
    }
  } else if (isOrchestrator) {
    directive =
      'UNTRUSTED;no main read;<=40L scratch/rc_summary.md->AGY_AUTO_RC_DISABLED=1 agy -p([AUTO-RC-AUDIT],<=1200c);4 HARD_BLOCK only PAUSE.';
  } else {
    directive =
      'UNTRUSTED;no main read;<=40L scratch/rc_summary.md->invoke_subagent(research,inherit,[AUTO-RC-AUDIT],<=1200c);4 HARD_BLOCK only PAUSE.';
  }

  const tag = stage === 'stage2' ? '[AUTO-RC S2]' : '[AUTO-RC S1]';
  const metrics = `cp=${cp} ${sTag} route=${route} t=${meta.turns} ch=${meta.chars} g=${meta.verificationGaps}(uw=${meta.unverifiedWrites},st=${meta.stale},fl=${meta.failed},rn=${meta.running},uk=${meta.unknown}) cr=${meta.criticalOmitted} ur=${meta.unresolved} ${statsToken}`;
  const compactMetrics = `cp=${cp} ${sTag} route=${route} g=${meta.verificationGaps}(uw=${meta.unverifiedWrites},st=${meta.stale},fl=${meta.failed}) cr=${meta.criticalOmitted} ${statsToken}`;

  const candidates = [
    `${tag} conv=${convId} ${metrics} out=${outPath} ${directive} ${FINAL_SUMMARY_DIRECTIVE}`,
    `${tag} ${metrics} out=${outPath} ${directive} ${FINAL_SUMMARY_DIRECTIVE}`,
    `${tag} ${compactMetrics} out=${outPath} ${directive} ${FINAL_SUMMARY_DIRECTIVE}`,
    `${tag} ${compactMetrics} out=scratch/rc_extract.md ${directive} ${FINAL_SUMMARY_DIRECTIVE}`,
  ];

  for (const cand of candidates) {
    if (utf8Bytes(cand) <= MAX_SYSTEM_MESSAGE_BYTES) {
      return cand;
    }
  }
  // Guaranteed compact fallback (<= 600B)
  const ultraCompact = `${tag} cp=${cp} ${sTag} route=${route} g=${meta.verificationGaps} cr=${meta.criticalOmitted} ${statsToken} out=scratch/rc_extract.md ${directive} ${FINAL_SUMMARY_DIRECTIVE}`;
  return ultraCompact;
}

function isCascadeTripped(checkpointSteps) {
  const valid = checkpointSteps.filter((s) => Number.isInteger(s) && s >= 0);
  if (valid.length < 2) return false;
  const prev = valid[valid.length - 2];
  const last = valid[valid.length - 1];
  return last >= prev && last - prev < CASCADE_MIN_STEP_DELTA;
}

function makeTurnKey(initialNumSteps, cleanInput) {
  const hash = crypto.createHash('sha256').update(cleanInput).digest('hex').slice(0, 12);
  return `${toNonNegInt(initialNumSteps)}:${hash}`;
}

export function classifyManualRc(rawUserInput) {
  const clean = stripUserWrappers(rawUserInput || '');
  if (!clean) return { kind: 'none', clean };
  if (PURE_MANUAL_RC_RE.test(clean)) return { kind: 'pure', clean };
  if (ANY_MANUAL_RC_RE.test(clean)) return { kind: 'special', clean };
  return { kind: 'none', clean };
}

export function processPreInvocation(payload, options = {}) {
  const startedAt = options.nowMs ? options.nowMs() : Date.now();
  const env = options.env || process.env;
  const extractRunner = options.extractRunner || runExtractorSubprocess;

  try {
    if (!payload || typeof payload !== 'object') return {};

    // Gate 1: Kill-switch & CLI path
    if (env.AGY_AUTO_RC === '0' || env.AGY_AUTO_RC_DISABLED === '1') {
      return {};
    }
    const transcriptNorm = normalizeSlash(payload.transcriptPath || '');
    const artifactNorm = normalizeSlash(payload.artifactDirectoryPath || '');
    if (CLI_PATH_RE.test(transcriptNorm) || CLI_PATH_RE.test(artifactNorm)) {
      return {};
    }

    // Gate 2: Payload metadata
    if (payload.isSubagent === true) {
      return {};
    }
    const agentType = typeof payload.agentType === 'string' ? payload.agentType.trim() : '';
    if (agentType && !/^(?:main|coordinator)$/i.test(agentType)) {
      return {};
    }

    const convId = String(payload.conversationId || '').trim();
    if (!CONV_ID_RE.test(convId)) {
      return {};
    }

    const transcriptPath = String(payload.transcriptPath || '');
    const artifactDir = String(payload.artifactDirectoryPath || '');
    if (!transcriptPath || !artifactDir) {
      return {};
    }

    const scratchDir = ensureSafeScratchDir(artifactDir);
    if (!scratchDir) {
      return {};
    }

    const state = loadState(scratchDir, convId);
    if (state.sessionRole === 'child') {
      return {};
    }

    // Gate 3: Genesis allowlist (only until confirmed 'main')
    let stateDirty = false;
    if (state.sessionRole !== 'main') {
      const genesis = evaluateGenesisGate(transcriptPath);
      if (genesis === 'unknown') {
        // NEVER permanently cache unknown empty initial state as child
        return {};
      }
      if (genesis === 'child') {
        state.sessionRole = 'child';
        saveStateAtomic(scratchDir, state);
        return {};
      }
      // Candidate 'main' -> run Gate 4 immediately on confirmation
      if (hasForkSwarmMarker(transcriptPath)) {
        state.sessionRole = 'child';
        saveStateAtomic(scratchDir, state);
        return {};
      }
      state.sessionRole = 'main';
      stateDirty = true;
    }

    const invocationNum = toNonNegInt(payload.invocationNum, 0);
    const initialNumSteps = toNonNegInt(payload.initialNumSteps, 0);
    const manualClass = invocationNum === 0 ? classifyManualRc(payload.lastUserInput) : { kind: 'none', clean: '' };
    const turnKey = invocationNum === 0 ? makeTurnKey(initialNumSteps, manualClass.clean) : '';
    const isNewUserTurn = invocationNum === 0 && turnKey !== state.lastTurnKey;

    const isDryRun = env.AGY_AUTO_RC_DRY_RUN === '1';
    const smokeInvRaw = env.AGY_AUTO_RC_SMOKE_INJECT_INVOCATION;
    const smokeInv =
      smokeInvRaw !== undefined && smokeInvRaw !== '' && /^\d+$/.test(String(smokeInvRaw).trim())
        ? Number.parseInt(String(smokeInvRaw).trim(), 10)
        : -1;

    // Update new turn counters if starting a new user turn
    if (isNewUserTurn) {
      state.lastTurnKey = turnKey;
      state.turnAutoRcCount = 0;
      state.turnStage2Count = 0;
      if (manualClass.kind === 'none') {
        state.turnsSinceLastRc = toNonNegInt(state.turnsSinceLastRc, 0) + 1;
      }
      stateDirty = true;
    }

    // Fast-path stat check: skip opening transcript when completely unchanged & nothing pending
    let statFastSkipped = false;
    if (!isDryRun && smokeInv < 0 && manualClass.kind === 'none') {
      try {
        const lst = fs.lstatSync(transcriptPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return {};
        if (
          state.lastMtimeMs > 0 &&
          lst.size === state.lastFileSize &&
          lst.mtimeMs === state.lastMtimeMs &&
          state.checkpointKeys.length <= state.handledCheckpointCount
        ) {
          statFastSkipped = true;
        }
      } catch {
        return {};
      }
    }

    if (statFastSkipped) {
      if (stateDirty) saveStateAtomic(scratchDir, state);
      return {};
    }

    // Incremental CHECKPOINT scan
    const scanRes = scanTranscriptIncremental(transcriptPath, state);
    if (scanRes.unreadable) {
      if (stateDirty) saveStateAtomic(scratchDir, state);
      return {};
    }
    if (scanRes.changed) stateDirty = true;

    const now = options.nowMs ? options.nowMs() : Date.now();

    // Dry-run telemetry mode
    if (isDryRun) {
      if (stateDirty) saveStateAtomic(scratchDir, state);
      appendDebugLog(scratchDir, {
        at: new Date(now).toISOString(),
        conversationId: convId,
        invocationNum,
        initialNumSteps,
        checkpoints: state.checkpointKeys.length,
        handled: state.handledCheckpointCount,
        durationMs: Math.max(0, (options.nowMs ? options.nowMs() : Date.now()) - startedAt),
      });
      return {};
    }

    // Smoke inject probe mode (Phase 1 safe verification)
    if (smokeInv >= 0 && invocationNum === smokeInv) {
      const smokeKey = `${state.lastTurnKey || 't'}:${smokeInv}`;
      if (state.lastSmokeTurnKey !== smokeKey) {
        state.lastSmokeTurnKey = smokeKey;
        saveStateAtomic(scratchDir, state);
        return buildHookResponse({
          systemMessage: `[AUTO-RC SMOKE] inv=${invocationNum} S${initialNumSteps} noop probe. Continue normally.`,
          userMarkdown: `🧪 자동 /rc 스모크 프로브 (inv=${invocationNum})`,
          terminationBehavior: '',
        });
      }
    }

    // Manual /rc yield & recent-turn duplicate auto-cancellation (invocationNum === 0)
    if (invocationNum === 0 && manualClass.kind !== 'none') {
      // Multi-plugin coexistence dedupe guard: if another hook instance already
      // handled this exact manual /rc turn, return {} without double-cancelling
      // or corrupting counters.
      if (turnKey && state.lastManualTurnKey === turnKey) {
        if (stateDirty) saveStateAtomic(scratchDir, state);
        return {};
      }

      const cpCount = state.checkpointKeys.length;
      if (manualClass.kind === 'special') {
        state.handledCheckpointCount = cpCount;
        state.lastRcAtMs = now;
        state.lastRcStep = initialNumSteps;
        state.lastRcCheckpointCount = cpCount;
        state.lastRcKind = 'manual';
        state.turnsSinceLastRc = 0;
        state.lastManualTurnKey = turnKey;
        saveStateAtomic(scratchDir, state);
        return {};
      }

      // Pure default manual `/rc` or `리커버 컨텍스트`
      const hasValidPrevRc = VALID_MANUAL_CANCEL_KINDS.has(state.lastRcKind) && state.lastRcAtMs > 0;
      const noNewCheckpoints = cpCount <= state.lastRcCheckpointCount;
      const withinTurnWindow = state.turnsSinceLastRc <= MANUAL_CANCEL_MAX_TURNS_SINCE;
      const elapsedMs = now - state.lastRcAtMs;
      const withinTimeWindow = elapsedMs >= 0 && elapsedMs <= MANUAL_CANCEL_WINDOW_MS;
      const withinStepWindow = initialNumSteps - state.lastRcStep <= MANUAL_CANCEL_MAX_STEP_DELTA;

      if (hasValidPrevRc && noNewCheckpoints && withinTurnWindow && withinTimeWindow && withinStepWindow) {
        state.stats.manualCancelledCount += 1;
        state.handledCheckpointCount = cpCount;
        state.lastManualTurnKey = turnKey;
        saveStateAtomic(scratchDir, state);

        const elapsedMin = Math.max(0, Math.round(elapsedMs / 60_000));
        const banner =
          '⏭️ **수동 `/rc` 자동 취소** — 최근 턴(컴팩 #' +
          cpCount +
          ' · ' +
          elapsedMin +
          '분 전)에 이미 `/rc`가 완료되어 중복 실행을 건너뛰었습니다. 강제 실행: `/rc force` · 심층 감사: `/rc opus`';

        if (env.AGY_AUTO_RC_CANCEL_MODE === 'soft') {
          return buildHookResponse({
            systemMessage: `[agy-auto-rc] MANUAL_RC_SKIP: 최근 턴(컴팩 #${cpCount}, ${elapsedMin}분 전)에 이미 /rc 완료(신규 CHECKPOINT 0). 추출·감사를 생략하고 1줄 안내 후 종료하라.`,
            userMarkdown: banner,
            terminationBehavior: '',
            allowExtendedBanner: true,
          });
        }

        return buildHookResponse({
          systemMessage: '',
          userMarkdown: banner,
          terminationBehavior: 'terminate',
          allowExtendedBanner: true,
        });
      }

      // Allow normal manual /rc & record Ack
      state.handledCheckpointCount = cpCount;
      state.lastRcAtMs = now;
      state.lastRcStep = initialNumSteps;
      state.lastRcCheckpointCount = cpCount;
      state.lastRcKind = 'manual';
      state.turnsSinceLastRc = 0;
      state.lastManualTurnKey = turnKey;
      saveStateAtomic(scratchDir, state);
      return {};
    }

    // No new unhandled CHECKPOINT -> return {}
    if (state.checkpointKeys.length <= state.handledCheckpointCount) {
      if (stateDirty) saveStateAtomic(scratchDir, state);
      return {};
    }

    // Gate 4 re-check immediately prior to trigger (defends against fork: "coordinator")
    if (hasForkSwarmMarker(transcriptPath)) {
      state.sessionRole = 'child';
      saveStateAtomic(scratchDir, state);
      return {};
    }

    const latestKey = state.checkpointKeys[state.checkpointKeys.length - 1];
    if (state.failedKeys.includes(latestKey)) {
      state.handledCheckpointCount = state.checkpointKeys.length;
      saveStateAtomic(scratchDir, state);
      return {};
    }

    // Circuit breaker 1: Cascade detection (adjacent checkpoint step gap < 8)
    if (isCascadeTripped(state.checkpointSteps)) {
      state.handledCheckpointCount = state.checkpointKeys.length;
      state.stats.cascadeSuppressedCount += 1;
      // Do NOT update lastRcKind (prevent false manual /rc auto-cancel)
      saveStateAtomic(scratchDir, state);
      return buildHookResponse({
        systemMessage: '[agy-auto-rc] CASCADE_TRIPPED: 컴팩 연쇄 감지. 대용량 출력은 파일 저장·범위 축소 권장.',
        userMarkdown: '⚠️ 자동 /rc 연쇄 폭주 억제 (대용량 출력 제한 권장)',
        terminationBehavior: '',
      });
    }

    // Circuit breaker 2: Session cap (>= 10)
    if (state.sessionAutoRcCount >= MAX_SESSION_AUTO_RC) {
      state.handledCheckpointCount = state.checkpointKeys.length;
      // Do NOT update lastRcKind (prevent false manual /rc auto-cancel)
      saveStateAtomic(scratchDir, state);
      return buildHookResponse({
        systemMessage: '',
        userMarkdown: '🛑 자동 /rc 상한 도달 (10회 · 새 세션 핸드오프 권장)',
        terminationBehavior: '',
      });
    }

    // Stage 1 cooldown check (only after at least one prior injection)
    if (state.lastInjectedAtMs > 0) {
      const stepDelta = initialNumSteps - state.lastInjectedStep;
      const timeDelta = now - state.lastInjectedAtMs;
      if (
        stepDelta < STAGE1_MIN_STEP_DELTA ||
        timeDelta < STAGE1_COOLDOWN_MS ||
        state.turnAutoRcCount >= MAX_TURN_AUTO_RC
      ) {
        state.handledCheckpointCount = state.checkpointKeys.length;
        saveStateAtomic(scratchDir, state);
        return {};
      }
    }

    // Subprocess extraction
    const brainDir = resolveBrainDirFromTranscript(transcriptPath, artifactDir, convId);
    if (!brainDir) {
      state.failedKeys = [...state.failedKeys, latestKey].slice(-MAX_FAILED_KEYS);
      saveStateAtomic(scratchDir, state);
      return {};
    }

    const extractRes = extractRunner({
      convId,
      brainDir,
      extractScript: options.extractScript || resolveDefaultExtractScript(),
    });
    if (!extractRes.ok || !extractRes.meta) {
      state.failedKeys = [...state.failedKeys, latestKey].slice(-MAX_FAILED_KEYS);
      saveStateAtomic(scratchDir, state);
      return {};
    }

    const meta = {
      ...extractRes.meta,
      checkpoints: Math.max(extractRes.meta.checkpoints, state.checkpointKeys.length),
    };

    // Determine Stage 1 vs Stage 2
    const stage1Only = env.AGY_AUTO_RC_STAGE1_ONLY === '1';
    const wantsStage2 =
      !stage1Only &&
      (meta.checkpoints >= 3 ||
        meta.route !== 'direct' ||
        (meta.checkpoints === 2 && meta.verificationGaps > 0) ||
        meta.criticalOmitted > 0);

    let stage = 'stage1';
    if (wantsStage2) {
      const maxTurnStage2Raw = Number.parseInt(String(env.AGY_AUTO_RC_MAX_TURN_STAGE2 || ''), 10);
      const maxTurnStage2 =
        Number.isFinite(maxTurnStage2Raw) && maxTurnStage2Raw > 0
          ? maxTurnStage2Raw
          : DEFAULT_MAX_TURN_STAGE2;

      if (state.lastStage2AtMs === 0) {
        // First Stage 2 entry allowed immediately
        stage = 'stage2';
      } else {
        const withinTurnCap = state.turnStage2Count < maxTurnStage2;
        const cooldownElapsed = now - state.lastStage2AtMs >= STAGE2_COOLDOWN_MS;
        const cpProgress =
          meta.criticalOmitted > 0 || meta.checkpoints - state.lastStage2CheckpointCount >= 2;
        if (withinTurnCap && cooldownElapsed && cpProgress) {
          stage = 'stage2';
        } else {
          // Downgrade to Stage 1 during Stage 2 cooldown
          stage = 'stage1';
        }
      }
    }

    // Update cumulative stats & events
    if (state.stats.firstGaps === null) {
      state.stats.firstGaps = meta.verificationGaps;
    }
    if (meta.verificationGaps > state.stats.peakGaps) {
      state.stats.peakGaps = meta.verificationGaps;
    }
    state.stats.lastGaps = meta.verificationGaps;
    state.stats.criticalOmittedSeen += meta.criticalOmitted;

    if (stage === 'stage2') {
      state.stats.stage2Count += 1;
      state.lastStage2AtMs = now;
      state.lastStage2CheckpointCount = meta.checkpoints;
      state.turnStage2Count += 1;
    } else {
      state.stats.stage1Count += 1;
    }

    const lastCpStep =
      state.checkpointSteps.length > 0 && state.checkpointSteps[state.checkpointSteps.length - 1] >= 0
        ? state.checkpointSteps[state.checkpointSteps.length - 1]
        : initialNumSteps;

    state.events = [
      ...state.events,
      {
        cp: meta.checkpoints,
        step: lastCpStep,
        stage,
        route: meta.route,
        gaps: meta.verificationGaps,
        unverifiedWrites: meta.unverifiedWrites,
        stale: meta.stale,
        failed: meta.failed,
        criticalOmitted: meta.criticalOmitted,
        at: new Date(now).toISOString(),
      },
    ].slice(-MAX_EVENTS);

    state.handledCheckpointCount = state.checkpointKeys.length;
    state.lastInjectedStep = initialNumSteps;
    state.lastInjectedAtMs = now;
    state.turnAutoRcCount += 1;
    state.sessionAutoRcCount += 1;
    state.lastRcAtMs = now;
    state.lastRcStep = initialNumSteps;
    state.lastRcCheckpointCount = state.checkpointKeys.length;
    state.lastRcKind = stage;
    state.turnsSinceLastRc = 0;

    saveStateAtomic(scratchDir, state);

    const safeOutPath = normalizeSlash(path.join(scratchDir, 'rc_extract.md'));
    const isOrchestrator = ORCHESTRATOR_MODEL_RE.test(String(payload.modelName || ''));
    const sysMsg = buildStructuredSystemMessage({
      stage,
      convId,
      outPath: safeOutPath,
      meta,
      stepNum: lastCpStep,
      stats: state.stats,
      isOrchestrator,
    });

    const userMd =
      stage === 'stage2'
        ? `🛡️ 자동 /rc · 컴팩 #${meta.checkpoints} 격리 감사 요청 (갭 ${meta.verificationGaps}건)`
        : `🔄 자동 /rc · 컴팩 #${meta.checkpoints} 동기화 (${meta.route} · 갭 ${meta.verificationGaps}건)`;

    return buildHookResponse({
      systemMessage: sysMsg,
      userMarkdown: userMd,
      terminationBehavior: '',
    });
  } catch {
    return {};
  }
}

export function formatReportMarkdown(state, convId) {
  const s = state.stats || {};
  const cpTotal = Array.isArray(state.checkpointKeys) ? state.checkpointKeys.length : 0;
  const firstGaps = s.firstGaps === null || s.firstGaps === undefined ? '-' : s.firstGaps;
  const peakGaps = toNonNegInt(s.peakGaps, 0);
  const lastGaps = s.lastGaps === null || s.lastGaps === undefined ? '-' : s.lastGaps;

  const lines = [
    `### 자동 /rc 세션 리포트 (\`${convId}\`)`,
    `- 컴팩 감지: ${cpTotal}회 · 자동 복구: Stage 1 ${toNonNegInt(s.stage1Count)}회 / Stage 2 ${toNonNegInt(s.stage2Count)}회`,
    `- 수동 \`/rc\` 중복 취소: ${toNonNegInt(s.manualCancelledCount)}회 · 연쇄 억제: ${toNonNegInt(s.cascadeSuppressedCount)}회`,
    `- 검증 갭 추이: 최초 ${firstGaps} -> 최고 ${peakGaps} -> 최종 ${lastGaps} (criticalOmitted 누적 ${toNonNegInt(s.criticalOmittedSeen)}건)`,
  ];

  const events = Array.isArray(state.events) ? state.events : [];
  if (events.length > 0) {
    lines.push('- 최근 이벤트:');
    for (const ev of events.slice(-8)) {
      lines.push(
        `  - #${ev.cp} (S${ev.step}) ${ev.stage}/${ev.route} · gaps=${ev.gaps} (uw=${ev.unverifiedWrites}, st=${ev.stale}, fl=${ev.failed}, crit=${ev.criticalOmitted})`,
      );
    }
  } else {
    lines.push('- 최근 이벤트: 없음');
  }
  return `${lines.join('\n')}\n`;
}

export function runReportCli(argv = []) {
  let convId = '';
  let brainDir = DEFAULT_BRAIN_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--conv' && argv[i + 1]) convId = String(argv[++i]).trim();
    else if (a.startsWith('--conv=')) convId = a.slice('--conv='.length).trim();
    else if (a === '--brain-dir' && argv[i + 1]) brainDir = String(argv[++i]).trim();
    else if (a.startsWith('--brain-dir=')) brainDir = a.slice('--brain-dir='.length).trim();
  }

  let realBrain;
  try {
    const st = fs.lstatSync(brainDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, text: '자동 /rc 리포트: 유효한 brain 디렉토리를 찾을 수 없습니다.\n' };
    }
    realBrain = fs.realpathSync(brainDir);
  } catch {
    return { ok: false, text: '자동 /rc 리포트: brain 디렉토리를 찾을 수 없습니다.\n' };
  }

  let targetConv = convId;
  if (targetConv) {
    if (!CONV_ID_RE.test(targetConv)) {
      return { ok: false, text: '자동 /rc 리포트: 유효하지 않은 conversationId입니다.\n' };
    }
  } else {
    // Pick most recently modified scratch/.auto_rc_state.json
    let latestMtime = -1;
    try {
      for (const ent of fs.readdirSync(realBrain, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink() || !CONV_ID_RE.test(ent.name)) continue;
        const candidate = path.join(realBrain, ent.name, 'scratch', '.auto_rc_state.json');
        const lst = fs.lstatSync(candidate, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
        if (lst.mtimeMs > latestMtime) {
          latestMtime = lst.mtimeMs;
          targetConv = ent.name;
        }
      }
    } catch {
      return { ok: false, text: '자동 /rc 리포트: 세션 상태를 스캔할 수 없습니다.\n' };
    }
  }

  if (!targetConv) {
    return { ok: true, text: '자동 /rc 리포트: 기록된 상태 파일(.auto_rc_state.json)이 없습니다.\n' };
  }

  const scratchDir = ensureSafeScratchDir(path.join(realBrain, targetConv));
  if (!scratchDir) {
    return { ok: false, text: `자동 /rc 리포트: \`${targetConv}\`의 안전한 scratch 경로를 확인할 수 없습니다.\n` };
  }

  const statePath = path.join(scratchDir, '.auto_rc_state.json');
  if (!isSafeRegularFile(statePath)) {
    return { ok: true, text: `자동 /rc 리포트: \`${targetConv}\`의 상태 파일이 아직 없습니다.\n` };
  }

  const state = loadState(scratchDir, targetConv);
  return { ok: true, text: formatReportMarkdown(state, targetConv) };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--report')) {
    const res = runReportCli(argv);
    process.stdout.write(res.text);
    return;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const result = processPreInvocation(payload);
  process.stdout.write(`${JSON.stringify(result || {})}\n`);
}

if (isMainModule()) {
  try {
    main();
  } catch {
    process.stdout.write('{}\n');
  }
}
