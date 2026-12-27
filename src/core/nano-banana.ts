import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findAppDataDirs,
  findHostAppDataDir,
  mergeSteps,
  parseSteps,
  type TranscriptFileInfo,
  type TranscriptStep,
} from './context-engine.js';
import type { NanoBananaQuotaFallback, NanoBananaState, NanoBananaStatus } from './types.js';

const FIVE_HOURS_MS = 5 * 3_600_000;
const DEFAULT_LOOKBACK_MS = 6 * 3_600_000;
const DEFAULT_QUOTA_LOOKBACK_MS = 48 * 3_600_000;
const DEFAULT_BUSY_TTL_MS = 15 * 60_000;
const DEFAULT_ERROR_TTL_MS = 10 * 60_000;
const DEFAULT_SCAN_THROTTLE_MS = 15_000;
const FILE_CACHE_LIMIT = 64;
const PENDING_CALLS_BY_ID_LIMIT = 256;
const UNDATED_CACHE_LIMIT = 256;
const MAX_REGULAR_FILE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
const ASYNC_CONCURRENCY = 8;
const MAX_DATE_MS = 8.64e15;
const RECLAIM_LOCK_STALE_MS = 5_000;

const RAW_IMAGE_HINT_RE =
  /generate_image|image-generator|image failed to generate|image generation quota exceeded/i;

const IMAGE_QUOTA_429_RE =
  /image generation quota exceeded[\s\S]*?(?:ResourceExhausted,\s*HTTP\s*429|RESOURCE_EXHAUSTED\s*\(code\s*429\))(?:[\s\S]*?reset(?:s)?\s+(?:after|in)\s+((?:\d+h)?(?:\d+m(?!s))?(?:\d+(?:\.\d+)?s)?(?:\d+(?:\.\d+)?ms)?)(?!\w))?/i;

const BASELINE_QUOTA_429_RE =
  /^(?:\s*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\s*)?(?:<SYSTEM_MESSAGE>\s*)?\[Message\]\s+timestamp=([0-9T:+\-.Z]+)\s+sender=system\b[^\n]*\bcontent=The subagent [^\n]*\(image-generator\)[^\n]*encountered an error[^\n]*RESOURCE_EXHAUSTED\s*\(code\s*429\):(?:[^\n]*Resets?\s+in\s+((?:\d+h)?(?:\d+m(?!s))?(?:\d+(?:\.\d+)?s)?(?:\d+(?:\.\d+)?ms)?)(?!\w))?/i;

const SERVER_BUSY_503_RE =
  /image failed to generate:[\s\S]*?(?:Unavailable,\s*HTTP\s*503|UNAVAILABLE\s*\(code\s*503\))/i;
const SERVER_BUSY_MODEL_RE = /No capacity available for model\s+([\w.-]+)/i;

const SERVER_ERROR_5XX_RE =
  /image failed to generate:[\s\S]*?(?:HTTP\s*(500|504)|code\s*(500|504)|\b(INTERNAL|DEADLINE_EXCEEDED)\b)/i;

const IMAGE_BLOCK_RE =
  /\b(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION|IMAGE_OTHER|NO_IMAGE)\b/i;

const IMAGE_STEP_ERROR_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?(?:Encountered error in (?:step|tool) execution:\s*)?image (?:generation quota exceeded|failed to generate)/i;
const SHELL_OUTPUT_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?Command exited with code\b/i;
const STEP_ERROR_MARKER_RE =
  /Encountered error in step execution:|image failed to generate:|image generation quota exceeded/i;
const IMAGE_CONTEXT_RE = /image failed to generate:|generate_image/i;
const HEADER_COMPLETED_AT_RE =
  /^(?:Created At:\s*[0-9T:+\-.Z]+\r?\n)?Completed At:\s*([0-9T:+\-.Z]+)/i;
const HEADER_CREATED_AT_RE = /^Created At:\s*([0-9T:+\-.Z]+)/i;

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
let atomicWriteSeq = 0;

const isValidId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^\w-]/.test(id);

const fp = (file: TranscriptFileInfo | null | undefined): string =>
  file ? `${file.info.mtimeMs}:${file.info.size}` : '';

function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function durableUndatedKey(cacheKey: string, sid: string): string {
  return createHash('sha256').update(`${cacheKey}\0${sid}`).digest('hex').slice(0, 16);
}

function statFingerprint(filePath: string): string {
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
    return info?.isFile() ? `${info.mtimeMs}:${info.size}` : '';
  } catch {
    return '';
  }
}

interface ExpectedFileIdentity {
  dev?: number;
  ino?: number;
  allowedPrefix?: string;
}

interface ContainedTranscriptFile extends TranscriptFileInfo {
  allowedPrefix?: string;
}

function readRegularFileSafe(
  filePath: string,
  maxBytes = MAX_REGULAR_FILE_BYTES,
  expected?: ExpectedFileIdentity,
): string | null {
  let fd: number | undefined;
  try {
    const linfo = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!linfo?.isFile() || linfo.size > maxBytes) return null;
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const finfo = fs.fstatSync(fd);
    if (!finfo.isFile() || finfo.dev !== linfo.dev || finfo.ino !== linfo.ino || finfo.size > maxBytes) {
      return null;
    }
    if (expected) {
      if (
        Number.isFinite(expected.dev) &&
        Number.isFinite(expected.ino) &&
        (finfo.dev !== expected.dev || finfo.ino !== expected.ino)
      ) {
        return null;
      }
      if (expected.allowedPrefix) {
        const resolved = fs.realpathSync(filePath);
        if (!resolved.startsWith(expected.allowedPrefix)) return null;
        const rinfo = fs.lstatSync(resolved, { throwIfNoEntry: false });
        if (!rinfo?.isFile() || rinfo.dev !== finfo.dev || rinfo.ino !== finfo.ino) return null;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

async function readRegularFileSafeAsync(
  filePath: string,
  maxBytes = MAX_REGULAR_FILE_BYTES,
  expected?: ExpectedFileIdentity,
): Promise<string | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    const linfo = await fs.promises.lstat(filePath);
    if (!linfo.isFile() || linfo.size > maxBytes) return null;
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fs.promises.open(filePath, flags);
    const finfo = await handle.stat();
    if (!finfo.isFile() || finfo.dev !== linfo.dev || finfo.ino !== linfo.ino || finfo.size > maxBytes) {
      return null;
    }
    if (expected) {
      if (
        Number.isFinite(expected.dev) &&
        Number.isFinite(expected.ino) &&
        (finfo.dev !== expected.dev || finfo.ino !== expected.ino)
      ) {
        return null;
      }
      if (expected.allowedPrefix) {
        const resolved = await fs.promises.realpath(filePath);
        if (!resolved.startsWith(expected.allowedPrefix)) return null;
        const rinfo = await fs.promises.lstat(resolved);
        if (!rinfo.isFile() || rinfo.dev !== finfo.dev || rinfo.ino !== finfo.ino) return null;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

function safeReaddirWithStatus(targetPath: string): {
  entries: fs.Dirent[];
  hadError: boolean;
  missing: boolean;
} {
  try {
    return {
      entries: fs.readdirSync(targetPath, { withFileTypes: true }),
      hadError: false,
      missing: false,
    };
  } catch (error) {
    const missing = isNotFoundError(error);
    return { entries: [], hadError: !missing, missing };
  }
}

async function safeReaddirAsyncWithStatus(
  targetPath: string,
  readdirFn: typeof fs.promises.readdir,
): Promise<{ entries: fs.Dirent[]; hadError: boolean; missing: boolean }> {
  try {
    return {
      entries: (await readdirFn(targetPath, { withFileTypes: true })) as fs.Dirent[],
      hadError: false,
      missing: false,
    };
  } catch (error) {
    const missing = isNotFoundError(error);
    return { entries: [], hadError: !missing, missing };
  }
}

function isWindowsLockContention(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY');
}

function sameLock(lockPath: string, owner: fs.Stats): boolean {
  try {
    const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    return Boolean(current && current.isFile() && current.ino === owner.ino && current.dev === owner.dev);
  } catch {
    return false;
  }
}

function isLockContentStale(
  lockPath: string,
  owner: fs.Stats,
  fallbackStaleMs = 2000,
): boolean {
  const raw = readRegularFileSafe(lockPath, 256);
  if (raw === null) return false;
  const [pid, writtenAt] = raw.split(':').map(Number);
  if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH';
    }
  }
  const refTime = Number.isFinite(writtenAt) && writtenAt > 0 ? writtenAt : owner.mtimeMs;
  return Date.now() - refTime > fallbackStaleMs;
}

function reclaimLock(lockPath: string): void {
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd: number | undefined;
  let reclaimOwner: fs.Stats | undefined;
  try {
    try {
      reclaimFd = fs.openSync(reclaimPath, 'wx', 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' && !isWindowsLockContention(error)) return;
      const existing = fs.lstatSync(reclaimPath, { throwIfNoEntry: false });
      // Never steal a .reclaim guard owned by a live PID solely based on elapsed time.
      if (
        existing?.isFile() &&
        isLockContentStale(reclaimPath, existing, RECLAIM_LOCK_STALE_MS) &&
        sameLock(reclaimPath, existing)
      ) {
        fs.unlinkSync(reclaimPath);
      }
      return;
    }
    reclaimOwner = fs.fstatSync(reclaimFd);
    fs.writeFileSync(reclaimFd, `${process.pid}:${Date.now()}`);

    const owner = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!owner || !owner.isFile()) return;
    if (isLockContentStale(lockPath, owner) && sameLock(lockPath, owner)) {
      fs.unlinkSync(lockPath);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && !isWindowsLockContention(error)) throw error;
  } finally {
    if (reclaimFd !== undefined) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // Ignore close error.
      }
    }
    if (reclaimOwner) {
      try {
        if (sameLock(reclaimPath, reclaimOwner)) fs.unlinkSync(reclaimPath);
      } catch {
        // Ignore unlink error.
      }
    }
  }
}

function withFileLock<T>(filePath: string, write: () => T): T | false {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  let fd: number;
  const deadline = Date.now() + 150;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' && !isWindowsLockContention(error)) throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (remaining < 100) reclaimLock(lockPath);
      Atomics.wait(LOCK_WAIT, 0, 0, Math.min(5, remaining));
    }
  }
  const owner = fs.fstatSync(fd);
  try {
    fs.writeFileSync(fd, `${process.pid}:${Date.now()}`);
    return write();
  } finally {
    fs.closeSync(fd);
    try {
      if (sameLock(lockPath, owner)) fs.unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
    }
  }
}

function readJsonFile(filePath: string): unknown {
  const raw = readRegularFileSafe(filePath, MAX_JSON_FILE_BYTES);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${atomicWriteSeq++}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        break;
      } catch (error) {
        if (!isWindowsLockContention(error) || attempt >= 5) throw error;
        Atomics.wait(LOCK_WAIT, 0, 0, 5 * (attempt + 1));
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Rename already moved the temp file.
    }
  }
}

function toIsoSafe(ms: number): string | undefined {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : undefined;
}

interface ReadResult {
  ok: boolean;
  hasHint: boolean;
  raw: string;
}

function canSkipFull(
  full: ContainedTranscriptFile | null,
  compact: ContainedTranscriptFile | null,
  compactRead: ReadResult,
): boolean {
  if (!compact || !compactRead.ok || compactRead.hasHint) return false;
  // Never skip a non-empty transcript_full.jsonl: a syntactically valid compact prefix
  // cannot prove snapshot completeness while the full log may contain later errors.
  return !full || full.info.size === 0;
}

interface SafeTranscriptLookup {
  full: ContainedTranscriptFile | null;
  compact: ContainedTranscriptFile | null;
  hadError: boolean;
}

function safeTranscriptFilesSync(brainDir: string, convId: string): SafeTranscriptLookup {
  let realBrainDir: string;
  try {
    realBrainDir = fs.realpathSync(brainDir);
  } catch (error) {
    return { full: null, compact: null, hadError: !isNotFoundError(error) };
  }
  const segments = [convId, '.system_generated', 'logs'];
  let current = brainDir;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const info = fs.lstatSync(current);
      if (!info.isDirectory()) return { full: null, compact: null, hadError: false };
    } catch (error) {
      return { full: null, compact: null, hadError: !isNotFoundError(error) };
    }
  }
  const prefix = realBrainDir.endsWith(path.sep) ? realBrainDir : `${realBrainDir}${path.sep}`;
  let hadError = false;
  const check = (name: string): ContainedTranscriptFile | null => {
    const filePath = path.join(current, name);
    try {
      const info = fs.lstatSync(filePath);
      if (!info.isFile()) return null;
      const resolved = fs.realpathSync(filePath);
      if (!resolved.startsWith(prefix)) return null;
      return { path: filePath, info, allowedPrefix: prefix };
    } catch (error) {
      if (!isNotFoundError(error)) hadError = true;
      return null;
    }
  };
  return {
    full: check('transcript_full.jsonl'),
    compact: check('transcript.jsonl'),
    hadError,
  };
}

async function safeTranscriptFilesAsync(
  brainDir: string,
  convId: string,
  statFn: typeof fs.promises.stat,
  useSafeContainment: boolean,
): Promise<SafeTranscriptLookup> {
  if (!useSafeContainment) {
    const logs = path.join(brainDir, convId, '.system_generated', 'logs');
    let hadError = false;
    const results = await Promise.all(
      ['transcript_full.jsonl', 'transcript.jsonl'].map(async (name): Promise<ContainedTranscriptFile | null> => {
        const filePath = path.join(logs, name);
        try {
          const info = await statFn(filePath);
          return info?.isFile() ? { path: filePath, info } : null;
        } catch (error) {
          if (!isNotFoundError(error)) hadError = true;
          return null;
        }
      }),
    );
    return { full: results[0], compact: results[1], hadError };
  }

  let realBrainDir: string;
  try {
    realBrainDir = await fs.promises.realpath(brainDir);
  } catch (error) {
    return { full: null, compact: null, hadError: !isNotFoundError(error) };
  }
  const segments = [convId, '.system_generated', 'logs'];
  let current = brainDir;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const info = await fs.promises.lstat(current);
      if (!info.isDirectory()) return { full: null, compact: null, hadError: false };
    } catch (error) {
      return { full: null, compact: null, hadError: !isNotFoundError(error) };
    }
  }
  const prefix = realBrainDir.endsWith(path.sep) ? realBrainDir : `${realBrainDir}${path.sep}`;
  let hadError = false;
  const results = await Promise.all(
    ['transcript_full.jsonl', 'transcript.jsonl'].map(async (name): Promise<ContainedTranscriptFile | null> => {
      const filePath = path.join(current, name);
      try {
        const info = await fs.promises.lstat(filePath);
        if (!info.isFile()) return null;
        const resolved = await fs.promises.realpath(filePath);
        if (!resolved.startsWith(prefix)) return null;
        return { path: filePath, info, allowedPrefix: prefix };
      } catch (error) {
        if (!isNotFoundError(error)) hadError = true;
        return null;
      }
    }),
  );
  return { full: results[0], compact: results[1], hadError };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function parseDurationMs(text: string | undefined): number | null {
  if (!text) return null;
  const trimmed = String(text).trim();
  const match =
    /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3] && !match[4])) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const millis = Number(match[4] ?? 0);
  const total = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000 + millis);
  return Number.isFinite(total) && total > 0 ? total : null;
}

type EventKind = 'quota_reached' | 'server_busy' | 'error' | 'blocked' | 'success';

interface ParsedEvent {
  kind: EventKind;
  at: number;
  model?: string;
  resetAt?: string;
  quotaScope?: 'image_bucket' | 'baseline';
  httpStatus?: number;
  errorCode?: string;
  detail?: string;
}

interface PersistedQuota {
  kind: 'quota_reached';
  at: number;
  quotaScope: 'image_bucket' | 'baseline';
  httpStatus: number;
  errorCode: string;
  resetAt: string;
  detail: string;
}

interface PersistedConvCacheEntry {
  key: string;
  events: ParsedEvent[];
  callTimestamps: number[];
  latestMtime: number;
}

interface ClearedWatermark {
  at: number;
  until: number;
}

interface FileSummary {
  key: string;
  events: ParsedEvent[];
  callTimestamps: number[];
  undatedTimestamps: Map<string, number>;
  latestMtime: number;
}

interface LoadedConversation {
  cacheKey: string;
  cached: FileSummary;
  latestMtime: number;
  hadError: boolean;
}

interface QueuedCall {
  name?: string;
  id?: string;
}

function latestEventAt(entry: Pick<FileSummary, 'events'> | undefined): number {
  let max = -Infinity;
  for (const ev of entry?.events ?? []) {
    if (Number.isFinite(ev?.at) && ev.at > max) max = ev.at;
  }
  return max;
}

function stepText(step: TranscriptStep): string {
  const parts: string[] = [];
  if (typeof step.content === 'string' && step.content) parts.push(step.content);
  if (typeof step.error === 'string' && step.error) parts.push(step.error);
  if (typeof step.message === 'string' && step.message) parts.push(step.message);
  return parts.join('\n');
}

function parseExplicitStepTimestamp(step: TranscriptStep, text: string): number | null {
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  const isToolResult =
    type === 'GENERIC' || /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(type) || type === 'FUNCTION_RESPONSE';
  const completed = HEADER_COMPLETED_AT_RE.exec(text)?.[1];
  if (isToolResult && completed) {
    const ms = Date.parse(completed);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof step.created_at === 'string') {
    const ms = Date.parse(step.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  if (completed) {
    const ms = Date.parse(completed);
    if (Number.isFinite(ms)) return ms;
  }
  const created = HEADER_CREATED_AT_RE.exec(text)?.[1];
  if (created) {
    const ms = Date.parse(created);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function stepIdentity(step: TranscriptStep, index: number, text: string): string {
  if (typeof step.step_index === 'number' && Number.isSafeInteger(step.step_index)) {
    return `index:${step.step_index}`;
  }
  return `pos:${index}:${step.type ?? ''}:${step.tool_name ?? ''}:${String(step.status ?? '')}:${text.slice(0, 160)}`;
}

function isErrorStep(step: TranscriptStep): boolean {
  const status = typeof step.status === 'string' ? step.status.toUpperCase() : '';
  if (status === 'ERROR') return true;
  if (typeof step.error === 'string' && step.error.trim().length > 0) return true;
  return false;
}

function isSystemMessage(step: TranscriptStep): boolean {
  const source = typeof step.source === 'string' ? step.source.toUpperCase() : '';
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  return source === 'SYSTEM' || type === 'SYSTEM_MESSAGE';
}

function classifyBaselineError(text: string, at: number): ParsedEvent | null {
  const baseMatch = BASELINE_QUOTA_429_RE.exec(text);
  if (!baseMatch) return null;
  const msgAt = Date.parse(baseMatch[1]);
  const eventAt = Number.isFinite(msgAt) ? msgAt : at;
  const durMs = baseMatch[2] ? parseDurationMs(baseMatch[2]) : null;
  const resetAt = durMs !== null ? toIsoSafe(eventAt + durMs) : undefined;
  return {
    kind: 'quota_reached',
    at: eventAt,
    quotaScope: 'baseline',
    httpStatus: 429,
    errorCode: 'RESOURCE_EXHAUSTED',
    ...(resetAt ? { resetAt } : {}),
    detail: 'Baseline quota reached (HTTP 429 RESOURCE_EXHAUSTED)',
  };
}

function classifyToolError(
  step: TranscriptStep,
  text: string,
  at: number,
  pendingTool: string | undefined,
): ParsedEvent | null {
  if (!isErrorStep(step)) return null;
  if (typeof step.exit_code === 'number' || SHELL_OUTPUT_PREFIX_RE.test(text)) return null;

  const errorText =
    typeof step.error === 'string' && step.error.trim().length > 0 ? step.error : text;

  if (pendingTool !== 'generate_image' && !IMAGE_STEP_ERROR_PREFIX_RE.test(errorText)) {
    return null;
  }

  const imgQuotaMatch = IMAGE_QUOTA_429_RE.exec(errorText);
  if (imgQuotaMatch) {
    const durMs = imgQuotaMatch[1] ? parseDurationMs(imgQuotaMatch[1]) : null;
    const resetAt = durMs !== null ? toIsoSafe(at + durMs) : undefined;
    return {
      kind: 'quota_reached',
      at,
      quotaScope: 'image_bucket',
      httpStatus: 429,
      errorCode: 'RESOURCE_EXHAUSTED',
      ...(resetAt ? { resetAt } : {}),
      detail: 'Image quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)',
    };
  }

  const busyMatch = SERVER_BUSY_503_RE.exec(errorText);
  if (busyMatch) {
    const model =
      SERVER_BUSY_MODEL_RE.exec(errorText)?.[1]?.replace(/\.+$/, '') || 'gemini-nano-banana-3';
    return {
      kind: 'server_busy',
      at,
      model,
      httpStatus: 503,
      errorCode: 'UNAVAILABLE',
      detail: `Google server out of capacity for ${model} (not your quota)`,
    };
  }

  const serverErrMatch = SERVER_ERROR_5XX_RE.exec(errorText);
  if (serverErrMatch) {
    const codeStr = serverErrMatch[1] || serverErrMatch[2];
    const errToken = (serverErrMatch[3] || '').toUpperCase();
    const httpStatus = codeStr ? Number(codeStr) : errToken === 'DEADLINE_EXCEEDED' ? 504 : 500;
    const errorCode = errToken || (httpStatus === 504 ? 'DEADLINE_EXCEEDED' : 'INTERNAL');
    return {
      kind: 'error',
      at,
      httpStatus,
      errorCode,
      detail: `Transient image generation error (HTTP ${httpStatus} ${errorCode})`,
    };
  }

  if (pendingTool === 'generate_image' || IMAGE_CONTEXT_RE.test(errorText)) {
    const blockMatch = IMAGE_BLOCK_RE.exec(errorText);
    if (blockMatch) {
      const errorCode = blockMatch[1].toUpperCase();
      return {
        kind: 'blocked',
        at,
        errorCode,
        detail: `Last image blocked (${errorCode})`,
      };
    }
  }

  return null;
}

function extractFileEvents(
  steps: TranscriptStep[],
  fallbackMs: number,
  prevUndatedTimestamps: Map<string, number> = new Map(),
  cacheKey = '',
): Omit<FileSummary, 'key' | 'latestMtime'> {
  const events: ParsedEvent[] = [];
  const callTimestamps: number[] = [];
  const texts = steps.map(stepText);
  const explicitTs = steps.map((step, i) => parseExplicitStepTimestamp(step, texts[i]));
  const durableKeys = steps.map((step, i) => {
    const rawSid = stepIdentity(step, i, texts[i]);
    return {
      rawSid,
      durableKey: cacheKey ? durableUndatedKey(cacheKey, rawSid) : rawSid,
    };
  });
  // Propagate both explicit timestamps and previously persisted undated timestamps backward
  // so an evicted historical undated step cannot jump forward to fallbackMs.
  const nextKnown: Array<number | null> = new Array(steps.length).fill(null);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const own =
      explicitTs[i] ??
      prevUndatedTimestamps.get(durableKeys[i].durableKey) ??
      prevUndatedTimestamps.get(durableKeys[i].rawSid) ??
      null;
    nextKnown[i] = own !== null ? own : i + 1 < steps.length ? nextKnown[i + 1] : null;
  }
  // Only persist undated identities for Nano Banana events and generate_image calls so
  // unrelated USER_INPUT/tool rows can never evict event timestamps from the 256-slot cache.
  const undatedTimestamps = new Map<string, number>();
  let prevDated: number | null = null;
  let calls: QueuedCall[] = [];
  const pendingCallsById = new Map<string, QueuedCall>();

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
    const text = texts[i];
    const { rawSid, durableKey } = durableKeys[i];
    let at: number;
    const isUndated = explicitTs[i] === null;
    if (!isUndated) {
      at = explicitTs[i]!;
      prevDated = at;
    } else {
      at =
        prevUndatedTimestamps.get(durableKey) ??
        prevUndatedTimestamps.get(rawSid) ??
        prevDated ??
        nextKnown[i] ??
        fallbackMs;
    }
    const rememberUndated = () => {
      if (isUndated) undatedTimestamps.set(durableKey, at);
    };

    if (type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (toolCalls.length) {
        let hasImageCall = false;
        for (const tc of toolCalls) {
          if (tc?.name === 'generate_image') {
            callTimestamps.push(at);
            hasImageCall = true;
          }
        }
        if (hasImageCall) rememberUndated();
        calls = toolCalls.map((tc) => ({
          name: typeof tc?.name === 'string' ? tc.name : undefined,
          id:
            typeof tc?.id === 'string' && tc.id
              ? tc.id
              : typeof tc?.call_id === 'string' && tc.call_id
                ? tc.call_id
                : typeof tc?.tool_call_id === 'string' && tc.tool_call_id
                  ? tc.tool_call_id
                  : undefined,
        }));
        for (const entry of calls) {
          if (!entry.id) continue;
          pendingCallsById.delete(entry.id);
          pendingCallsById.set(entry.id, entry);
          if (pendingCallsById.size > PENDING_CALLS_BY_ID_LIMIT) {
            const oldest = pendingCallsById.keys().next().value;
            if (oldest !== undefined) pendingCallsById.delete(oldest);
          }
        }
      }
      continue;
    }

    if (isSystemMessage(step)) {
      const baseEvent = classifyBaselineError(text, at);
      if (baseEvent) {
        events.push(baseEvent);
        rememberUndated();
      }
      continue;
    }

    const explicitTool =
      typeof step.tool_name === 'string' && step.tool_name ? step.tool_name : undefined;
    const isToolResultStep =
      type === 'GENERIC' ||
      /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(type) ||
      type === 'FUNCTION_RESPONSE' ||
      Boolean(explicitTool);
    const errorStep = isErrorStep(step);

    if (!isToolResultStep && !errorStep) continue;

    const rawExplicitId =
      typeof step.tool_call_id === 'string' && step.tool_call_id
        ? step.tool_call_id
        : typeof step.call_id === 'string' && step.call_id
          ? step.call_id
          : undefined;
    const hasExplicitId = Boolean(rawExplicitId);
    const stepIdMatch =
      !rawExplicitId &&
      typeof step.id === 'string' &&
      (calls.some((c) => c.id === step.id) || pendingCallsById.has(step.id))
        ? step.id
        : undefined;
    const explicitId = rawExplicitId ?? stepIdMatch;
    const errorText =
      typeof step.error === 'string' && step.error.trim().length > 0 ? step.error : text;

    let pendingTool: string | undefined;
    let alreadyCounted = false;
    const idIdx = explicitId ? calls.findIndex((c) => c.id && c.id === explicitId) : -1;
    if (idIdx !== -1) {
      const [entry] = calls.splice(idIdx, 1);
      if (explicitId) pendingCallsById.delete(explicitId);
      pendingTool = explicitTool ?? entry.name;
      alreadyCounted = entry.name === 'generate_image';
    } else if (explicitId && pendingCallsById.has(explicitId)) {
      const entry = pendingCallsById.get(explicitId)!;
      pendingCallsById.delete(explicitId);
      pendingTool = explicitTool ?? entry.name;
      alreadyCounted = entry.name === 'generate_image';
    } else if (hasExplicitId) {
      // Unmatched explicit call ID must never fall through to FIFO pairing.
      pendingTool = explicitTool;
      alreadyCounted = false;
    } else if (explicitTool) {
      const idx = calls.findIndex((c) => c.name === explicitTool);
      if (idx !== -1) {
        const [entry] = calls.splice(idx, 1);
        if (entry.id) pendingCallsById.delete(entry.id);
      }
      pendingTool = explicitTool;
      alreadyCounted = idx !== -1 && explicitTool === 'generate_image';
    } else if (
      errorStep &&
      typeof step.exit_code !== 'number' &&
      !SHELL_OUTPUT_PREFIX_RE.test(text) &&
      IMAGE_STEP_ERROR_PREFIX_RE.test(errorText)
    ) {
      const idx = calls.findIndex((c) => c.name === 'generate_image');
      if (idx !== -1) {
        const [entry] = calls.splice(idx, 1);
        if (entry.id) pendingCallsById.delete(entry.id);
        pendingTool = 'generate_image';
        alreadyCounted = true;
      } else {
        pendingTool = undefined;
      }
    } else if (isToolResultStep) {
      const entry = calls.shift();
      if (entry?.id) pendingCallsById.delete(entry.id);
      pendingTool = entry?.name;
      alreadyCounted = entry?.name === 'generate_image';
    }

    if (errorStep) {
      if (pendingTool !== undefined && pendingTool !== 'generate_image') continue;
      if (
        pendingTool === undefined &&
        !IMAGE_CONTEXT_RE.test(text) &&
        !IMAGE_QUOTA_429_RE.test(text)
      ) {
        continue;
      }
      const errEvent = classifyToolError(step, text, at, pendingTool);
      if (errEvent) {
        events.push(errEvent);
        rememberUndated();
        if (!alreadyCounted) callTimestamps.push(at);
      }
      continue;
    }

    if (pendingTool === 'generate_image' && !STEP_ERROR_MARKER_RE.test(text)) {
      if (!alreadyCounted) callTimestamps.push(at);
      events.push({ kind: 'success', at, detail: 'Image generated successfully' });
      rememberUndated();
    }
  }

  return { events, callTimestamps, undatedTimestamps };
}

function isEventActive(
  ev: ParsedEvent,
  now: number,
  busyTtlMs: number,
  errorTtlMs: number,
): boolean {
  const ageMs = Math.max(0, now - ev.at);
  if (ev.kind === 'quota_reached') {
    const resetMs = ev.resetAt ? Date.parse(ev.resetAt) : NaN;
    return Number.isFinite(resetMs) ? resetMs > now : ageMs < errorTtlMs;
  }
  if (ev.kind === 'server_busy') return ageMs < busyTtlMs;
  if (ev.kind === 'error' || ev.kind === 'blocked') return ageMs < errorTtlMs;
  return false;
}

function quotaExpiryMs(ev: ParsedEvent, errorTtlMs: number): number {
  const resetMs = ev.resetAt ? Date.parse(ev.resetAt) : NaN;
  return Number.isFinite(resetMs) ? resetMs : ev.at + errorTtlMs;
}

function canQuotaOutlive(candidate: ParsedEvent, primary: ParsedEvent, errorTtlMs: number): boolean {
  return quotaExpiryMs(candidate, errorTtlMs) > quotaExpiryMs(primary, errorTtlMs);
}

function toQuotaFallback(
  ev: ParsedEvent,
  next?: NanoBananaQuotaFallback,
): NanoBananaQuotaFallback {
  const resetMs = ev.resetAt ? Date.parse(ev.resetAt) : NaN;
  const safeResetAt = Number.isFinite(resetMs) ? toIsoSafe(resetMs) : undefined;
  const safeLastAt = toIsoSafe(ev.at);
  return {
    state: 'quota_reached',
    ...(safeResetAt ? { resetAt: safeResetAt } : {}),
    ...(safeLastAt ? { lastEventAt: safeLastAt } : {}),
    quotaScope: ev.quotaScope,
    httpStatus: ev.httpStatus,
    errorCode: ev.errorCode,
    detail: ev.detail,
    ...(next ? { fallbackQuota: next } : {}),
  };
}

function buildQuotaChain(
  quotas: ParsedEvent[],
  errorTtlMs: number,
): NanoBananaQuotaFallback | undefined {
  if (!quotas.length) return undefined;
  let chain: NanoBananaQuotaFallback | undefined;
  for (let i = quotas.length - 1; i >= 0; i -= 1) {
    chain = toQuotaFallback(quotas[i], chain);
  }
  void errorTtlMs;
  return chain;
}

function serializeFallbackChain(fb: NanoBananaQuotaFallback | undefined): string {
  const parts: string[] = [];
  let cur = fb;
  let depth = 0;
  while (cur && depth < 4) {
    parts.push(`${cur.quotaScope ?? ''}:${cur.resetAt ?? ''}:${cur.lastEventAt ?? ''}`);
    cur = cur.fallbackQuota;
    depth += 1;
  }
  return parts.join('|');
}

function buildStatus(
  events: ParsedEvent[],
  callTimestamps: number[],
  now: number,
  busyTtlMs: number,
  errorTtlMs: number,
  clearedAt = -Infinity,
): NanoBananaStatus {
  const cutoff5h = now - FIVE_HOURS_MS;
  const recentCalls5h = callTimestamps.filter((ts) => ts >= cutoff5h && ts <= now + 60_000).length;

  let latestAny: ParsedEvent | undefined;
  let latestSuccessAt = clearedAt;
  const latestQuotaByScope = new Map<string, ParsedEvent>();
  for (const ev of events) {
    if (!latestAny || ev.at >= latestAny.at) latestAny = ev;
    if (ev.kind === 'success' && ev.at >= latestSuccessAt) latestSuccessAt = ev.at;
    if (ev.kind === 'quota_reached') {
      const scope = ev.quotaScope ?? 'image_bucket';
      const prev = latestQuotaByScope.get(scope);
      if (!prev || ev.at >= prev.at) latestQuotaByScope.set(scope, ev);
    }
  }

  let effective: ParsedEvent | undefined;
  for (const ev of events) {
    let eligible = false;
    if (ev.kind === 'success') {
      eligible = true;
    } else if (ev.kind === 'quota_reached') {
      const scope = ev.quotaScope ?? 'image_bucket';
      eligible =
        latestQuotaByScope.get(scope) === ev &&
        isEventActive(ev, now, busyTtlMs, errorTtlMs) &&
        (latestSuccessAt === -Infinity || ev.at > latestSuccessAt);
    } else {
      eligible = isEventActive(ev, now, busyTtlMs, errorTtlMs);
    }
    if (eligible && (!effective || ev.at >= effective.at)) {
      effective = ev;
    }
  }

  const activeQuotas = [...latestQuotaByScope.values()]
    .filter(
      (quotaEv) =>
        isEventActive(quotaEv, now, busyTtlMs, errorTtlMs) &&
        (latestSuccessAt === -Infinity || quotaEv.at > latestSuccessAt),
    )
    .sort((a, b) => {
      if (b.at !== a.at) return b.at - a.at;
      return quotaExpiryMs(b, errorTtlMs) - quotaExpiryMs(a, errorTtlMs);
    });

  let state: NanoBananaState = 'ready';
  let model: string | undefined;
  let resetAt: string | undefined;
  let lastEventAt: string | undefined;
  let quotaScope: NanoBananaStatus['quotaScope'];
  let httpStatus: number | undefined;
  let errorCode: string | undefined;
  let detail: string | undefined;
  let fallbackQuota: NanoBananaQuotaFallback | undefined;

  if (effective && effective.kind !== 'success') {
    lastEventAt = toIsoSafe(effective.at);
    state = effective.kind;
    if (effective.kind === 'quota_reached') {
      const resetMs = effective.resetAt ? Date.parse(effective.resetAt) : NaN;
      if (Number.isFinite(resetMs)) resetAt = toIsoSafe(resetMs);
      quotaScope = effective.quotaScope;
      httpStatus = effective.httpStatus;
      errorCode = effective.errorCode;
      detail = effective.detail;
      const effScope = effective.quotaScope ?? 'image_bucket';
      const secondary = activeQuotas.filter(
        (q) =>
          (q.quotaScope ?? 'image_bucket') !== effScope &&
          canQuotaOutlive(q, effective!, errorTtlMs),
      );
      fallbackQuota = buildQuotaChain(secondary, errorTtlMs);
    } else if (effective.kind === 'server_busy') {
      model = effective.model;
      httpStatus = effective.httpStatus;
      errorCode = effective.errorCode;
      detail = effective.detail;
      fallbackQuota = buildQuotaChain(activeQuotas, errorTtlMs);
    } else if (effective.kind === 'error') {
      httpStatus = effective.httpStatus;
      errorCode = effective.errorCode;
      detail = effective.detail;
      fallbackQuota = buildQuotaChain(activeQuotas, errorTtlMs);
    } else if (effective.kind === 'blocked') {
      errorCode = effective.errorCode;
      detail = effective.detail;
      fallbackQuota = buildQuotaChain(activeQuotas, errorTtlMs);
    }
  } else if (latestAny) {
    lastEventAt = toIsoSafe(latestAny.at);
  }

  if (state === 'ready') {
    detail =
      recentCalls5h > 0
        ? `Nano Banana ready · ${recentCalls5h} image ${recentCalls5h === 1 ? 'call' : 'calls'} in last 5h`
        : 'Nano Banana ready';
  }

  const etag = createHash('sha256')
    .update(
      JSON.stringify([
        state,
        model ?? '',
        quotaScope ?? '',
        resetAt ?? '',
        lastEventAt ?? '',
        recentCalls5h,
        httpStatus ?? '',
        errorCode ?? '',
        serializeFallbackChain(fallbackQuota),
      ]),
    )
    .digest('hex')
    .slice(0, 16);

  return {
    state,
    ...(model ? { model } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(lastEventAt ? { lastEventAt } : {}),
    ...(quotaScope ? { quotaScope } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(detail ? { detail } : {}),
    ...(fallbackQuota ? { fallbackQuota } : {}),
    recentCalls5h,
    etag,
  };
}

function hasUnexpiredQuota(entry: Pick<FileSummary, 'events'> | undefined, now: number): boolean {
  return Boolean(
    entry?.events?.some(
      (ev) => ev.kind === 'quota_reached' && ev.resetAt && Date.parse(ev.resetAt) > now,
    ),
  );
}

function collectActiveFutureQuotas(
  events: ParsedEvent[],
  now: number,
  busyTtlMs: number,
  errorTtlMs: number,
  clearedAt = -Infinity,
  prevCleared: ClearedWatermark | null = null,
): { active: ParsedEvent[]; nextCleared: ClearedWatermark | null } {
  let latestSuccessAt = clearedAt;
  const latestQuotaByScope = new Map<string, ParsedEvent>();
  for (const ev of events) {
    if (ev.kind === 'success' && ev.at >= latestSuccessAt) latestSuccessAt = ev.at;
    if (ev.kind === 'quota_reached') {
      const scope = ev.quotaScope ?? 'image_bucket';
      const prev = latestQuotaByScope.get(scope);
      if (!prev || ev.at >= prev.at) latestQuotaByScope.set(scope, ev);
    }
  }
  const active: ParsedEvent[] = [];
  for (const quotaEv of latestQuotaByScope.values()) {
    if (!isEventActive(quotaEv, now, busyTtlMs, errorTtlMs)) continue;
    if (latestSuccessAt !== -Infinity && quotaEv.at <= latestSuccessAt) continue;
    const resetMs = quotaEv.resetAt ? Date.parse(quotaEv.resetAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs > now && toIsoSafe(resetMs)) active.push(quotaEv);
  }
  let clearedUntil =
    prevCleared && prevCleared.until > now && prevCleared.at <= latestSuccessAt
      ? prevCleared.until
      : -Infinity;
  if (latestSuccessAt !== -Infinity) {
    for (const ev of events) {
      if (ev.kind !== 'quota_reached' || ev.at > latestSuccessAt) continue;
      const resetMs = ev.resetAt ? Date.parse(ev.resetAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs > now && resetMs > clearedUntil) {
        clearedUntil = resetMs;
      }
    }
  }
  const nextCleared =
    Number.isFinite(clearedUntil) && clearedUntil > now && latestSuccessAt !== -Infinity
      ? { at: latestSuccessAt, until: clearedUntil }
      : null;
  return { active, nextCleared };
}

function normalizePersistedQuotas(list: unknown, now: number): PersistedQuota[] {
  if (!Array.isArray(list)) return [];
  const valid: PersistedQuota[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as Partial<PersistedQuota>;
    if (ev.kind !== 'quota_reached') continue;
    if (typeof ev.at !== 'number' || !Number.isFinite(ev.at)) continue;
    const resetMs = typeof ev.resetAt === 'string' ? Date.parse(ev.resetAt) : NaN;
    const safeResetAt = Number.isFinite(resetMs) && resetMs > now ? toIsoSafe(resetMs) : undefined;
    if (!safeResetAt) continue;
    valid.push({
      kind: 'quota_reached',
      at: ev.at,
      quotaScope: ev.quotaScope === 'baseline' ? 'baseline' : 'image_bucket',
      httpStatus:
        typeof ev.httpStatus === 'number' && Number.isFinite(ev.httpStatus) ? ev.httpStatus : 429,
      errorCode: typeof ev.errorCode === 'string' ? ev.errorCode : 'RESOURCE_EXHAUSTED',
      resetAt: safeResetAt,
      detail:
        typeof ev.detail === 'string' ? ev.detail : 'Quota reached (HTTP 429 RESOURCE_EXHAUSTED)',
    });
  }
  return valid;
}

function normalizeUndatedSteps(raw: unknown, cutoff: number): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v) && v >= cutoff) {
      out.set(k, v);
    }
  }
  return out;
}

function mergeUndatedMaps(
  a: Map<string, number>,
  b: Map<string, number>,
  cutoff: number,
): Record<string, number> {
  const merged = new Map<string, number>();
  for (const [k, v] of [...a.entries(), ...b.entries()]) {
    if (!Number.isFinite(v) || v < cutoff) continue;
    const prev = merged.get(k);
    if (prev === undefined || v < prev) merged.set(k, v);
  }
  const sorted = [...merged.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, UNDATED_CACHE_LIMIT);
  return Object.fromEntries(sorted);
}

function normalizeConvCache(raw: unknown, cutoff: number, now: number): Record<string, PersistedConvCacheEntry> {
  const out: Record<string, PersistedConvCacheEntry> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [cacheKey, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const item = val as Partial<PersistedConvCacheEntry>;
    if (typeof item.key !== 'string' || !Array.isArray(item.events) || !Array.isArray(item.callTimestamps)) {
      continue;
    }
    const latestMtime = typeof item.latestMtime === 'number' && Number.isFinite(item.latestMtime) ? item.latestMtime : 0;
    const events = item.events.filter(
      (ev): ev is ParsedEvent =>
        Boolean(ev && typeof ev === 'object' && typeof ev.kind === 'string' && typeof ev.at === 'number' && Number.isFinite(ev.at)),
    );
    const callTimestamps = item.callTimestamps.filter(
      (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts),
    );
    const hasFutureQuota = events.some(
      (ev) => ev.kind === 'quota_reached' && ev.resetAt && Date.parse(ev.resetAt) > now,
    );
    if (latestMtime < cutoff && !hasFutureQuota) continue;
    out[cacheKey] = { key: item.key, events, callTimestamps, latestMtime };
  }
  return out;
}

function buildMergedConvCache(
  diskCache: Record<string, PersistedConvCacheEntry>,
  active: Map<string, FileSummary>,
  cutoff: number,
  now: number,
): Record<string, PersistedConvCacheEntry> {
  const combined = new Map<string, PersistedConvCacheEntry>();
  for (const [k, v] of Object.entries(diskCache)) {
    combined.set(k, v);
  }
  for (const [k, summary] of active) {
    const keep = summary.latestMtime >= cutoff || hasUnexpiredQuota(summary, now);
    if (!keep) continue;
    combined.set(k, {
      key: summary.key,
      events: summary.events,
      callTimestamps: summary.callTimestamps,
      latestMtime: summary.latestMtime,
    });
  }
  const sorted = [...combined.entries()]
    .filter(([, v]) => v.latestMtime >= cutoff || hasUnexpiredQuota(v, now))
    .sort((a, b) => b[1].latestMtime - a[1].latestMtime)
    .slice(0, FILE_CACHE_LIMIT);
  return Object.fromEntries(sorted);
}

function mergeClearedWatermarks(
  a: ClearedWatermark | null,
  b: ClearedWatermark | null,
  now: number,
): ClearedWatermark | null {
  const validA = a && a.until > now ? a : null;
  const validB = b && b.until > now ? b : null;
  if (!validA) return validB;
  if (!validB) return validA;
  return {
    at: Math.max(validA.at, validB.at),
    until: Math.max(validA.until, validB.until),
  };
}

function preserveFullFields(
  fullSteps: TranscriptStep[],
  merged: TranscriptStep[],
): TranscriptStep[] {
  if (!fullSteps.length || !merged.length) return merged;
  const lastFull = fullSteps[fullSteps.length - 1];
  if (typeof lastFull.step_index !== 'number' || !Number.isSafeInteger(lastFull.step_index)) {
    return merged;
  }
  const mergedIdx = merged.findIndex((s) => s?.step_index === lastFull.step_index);
  if (mergedIdx === -1) return merged;
  const candidate = merged[mergedIdx];
  const truncated = candidate?.truncated_fields;
  if (!Array.isArray(truncated) || !truncated.length) return merged;
  const restored: TranscriptStep = { ...candidate };
  for (const field of truncated) {
    if (typeof field === 'string' && lastFull[field] !== undefined) {
      restored[field] = lastFull[field];
    }
  }
  const next = merged.slice();
  next[mergedIdx] = restored;
  return next;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

function nonTruncatedKey(step: TranscriptStep, truncatedFields: string[]): string {
  const skip = new Set<string>(['truncated_fields', 'created_at', ...truncatedFields]);
  const createdMs = typeof step.created_at === 'string' ? Date.parse(step.created_at) : NaN;
  const tsPart = Number.isFinite(createdMs) ? String(createdMs) : String(step.created_at ?? '');
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step)) {
    if (!skip.has(k) && v !== undefined) filtered[k] = v;
  }
  return `nt:${step.type}:${tsPart}:${canonicalStringify(filtered)}`;
}

function restoreTruncatedFields(fullStep: TranscriptStep, compactStep: TranscriptStep): TranscriptStep {
  const restored: TranscriptStep = { ...fullStep, ...compactStep };
  if (Array.isArray(compactStep.truncated_fields)) {
    for (const field of compactStep.truncated_fields) {
      if (typeof field === 'string' && fullStep[field] !== undefined) {
        restored[field] = fullStep[field];
      }
    }
  }
  return restored;
}

function mergeTranscriptSteps(
  fullSteps: TranscriptStep[],
  compactSteps: TranscriptStep[],
  compactIsOlder: boolean,
): TranscriptStep[] {
  if (compactIsOlder || !fullSteps.length || !compactSteps.length) {
    return mergeSteps(fullSteps, compactSteps, compactIsOlder);
  }
  const lastFull = fullSteps[fullSteps.length - 1];
  if (typeof lastFull.step_index === 'number' && Number.isSafeInteger(lastFull.step_index)) {
    return preserveFullFields(fullSteps, mergeSteps(fullSteps, compactSteps, compactIsOlder));
  }

  const keyOf = (step: TranscriptStep): string =>
    typeof step.step_index === 'number' && Number.isSafeInteger(step.step_index)
      ? `index:${step.step_index}`
      : `row:${step.type}:${step.created_at ?? ''}:${JSON.stringify(step)}`;
  const stepsMatch = (fullStep: TranscriptStep, compactStep: TranscriptStep): boolean => {
    if (keyOf(fullStep) === keyOf(compactStep)) return true;
    const truncated = Array.isArray(compactStep.truncated_fields)
      ? compactStep.truncated_fields.filter((f): f is string => typeof f === 'string')
      : [];
    if (!truncated.length) return false;
    return nonTruncatedKey(fullStep, truncated) === nonTruncatedKey(compactStep, truncated);
  };

  // Ordered one-to-one check: if the entire compact array matches a contiguous slice of fullSteps,
  // there are no new tail steps to append.
  if (compactSteps.length <= fullSteps.length) {
    for (let fStart = 0; fStart <= fullSteps.length - compactSteps.length; fStart += 1) {
      let allMatch = true;
      for (let j = 0; j < compactSteps.length; j += 1) {
        if (!stepsMatch(fullSteps[fStart + j], compactSteps[j])) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        if (fStart + compactSteps.length === fullSteps.length) {
          return [
            ...fullSteps.slice(0, -1),
            restoreTruncatedFields(lastFull, compactSteps[compactSteps.length - 1]),
          ];
        }
        return fullSteps;
      }
    }
  }

  // Ordered one-to-one suffix-to-prefix overlap: pick the largest k, and for that k
  // the earliest compact start index so ambiguous distinct same-time rows stay in the tail.
  const maxK = Math.min(fullSteps.length, compactSteps.length);
  let matchedK = 0;
  let matchedCStart = -1;
  for (let k = maxK; k >= 1; k -= 1) {
    const fBase = fullSteps.length - k;
    for (let cStart = 0; cStart <= compactSteps.length - k; cStart += 1) {
      let ok = true;
      for (let j = 0; j < k; j += 1) {
        if (!stepsMatch(fullSteps[fBase + j], compactSteps[cStart + j])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchedK = k;
        matchedCStart = cStart;
        break;
      }
    }
    if (matchedK > 0) break;
  }

  const lastFullMs = typeof lastFull.created_at === 'string' ? Date.parse(lastFull.created_at) : NaN;
  const filterTail = (rows: TranscriptStep[]): TranscriptStep[] =>
    rows.filter((step) => {
      if (lastFull.created_at && step.created_at) {
        const stepMs = Date.parse(step.created_at);
        if (Number.isFinite(lastFullMs) && Number.isFinite(stepMs)) {
          if (stepMs < lastFullMs) return false;
        } else if (step.created_at < lastFull.created_at) {
          return false;
        }
      }
      return true;
    });

  if (matchedK > 0) {
    const tail = filterTail(compactSteps.slice(matchedCStart + matchedK));
    const mergedLast = restoreTruncatedFields(lastFull, compactSteps[matchedCStart + matchedK - 1]);
    return [...fullSteps.slice(0, -1), mergedLast, ...tail];
  }

  const fullExactKeys = new Set(fullSteps.map(keyOf));
  const tail = filterTail(compactSteps).filter((step) => {
    const k = keyOf(step);
    if (fullExactKeys.has(k)) return false;
    fullExactKeys.add(k);
    return true;
  });
  return tail.length ? [...fullSteps, ...tail] : fullSteps;
}

interface PersistedScopeRecord {
  quotas?: unknown;
  clearedAt?: unknown;
  clearedUntil?: unknown;
  covered?: unknown;
  undatedSteps?: unknown;
  convCache?: unknown;
  updatedAt?: unknown;
}

interface PersistedStateFile {
  version?: unknown;
  scopes?: Record<string, PersistedScopeRecord>;
}

export interface NanoBananaTrackerOptions {
  directory?: string;
  home?: string;
  clock?: () => number;
  lookbackMs?: number;
  quotaLookbackMs?: number;
  statePath?: string;
  readState?: (statePath: string) => unknown;
  writeState?: (statePath: string, data: unknown) => void;
  lockState?: <T>(statePath: string, fn: () => T) => T | false;
  busyTtlMs?: number;
  errorTtlMs?: number;
  scanThrottleMs?: number;
  readFile?: (filePath: string, encoding: BufferEncoding) => string;
  readFileAsync?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  readdirAsync?: typeof fs.promises.readdir;
  statAsync?: typeof fs.promises.stat;
}

export interface NanoBananaTracker {
  readCurrent(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): NanoBananaStatus;
  readCached(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): NanoBananaStatus;
  refreshAsync(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): Promise<NanoBananaStatus>;
  refreshConversationAsync(
    convId: string,
    nowArg?: Date | number,
    appDataDir?: string,
    activeKeyToAck?: string,
  ): Promise<NanoBananaStatus>;
}

export function createNanoBananaTracker(
  options: NanoBananaTrackerOptions = {},
): NanoBananaTracker {
  const hasCustomHome = options.home !== undefined;
  const hasExplicitQuotaLookback = options.quotaLookbackMs !== undefined;
  const useDefaultStateRead = options.readState === undefined;
  const useSafeFileRead = options.readFile === undefined && options.readFileAsync === undefined;
  const useSafeContainment = options.statAsync === undefined && options.readFile === undefined;
  const {
    directory,
    home = os.homedir(),
    clock = Date.now,
    lookbackMs = DEFAULT_LOOKBACK_MS,
    statePath,
    readState = readJsonFile,
    writeState = writeJsonAtomic,
    lockState =
      options.readState === undefined && options.writeState === undefined
        ? withFileLock
        : <T>(_path: string, fn: () => T) => fn(),
    busyTtlMs = DEFAULT_BUSY_TTL_MS,
    errorTtlMs = DEFAULT_ERROR_TTL_MS,
    scanThrottleMs = DEFAULT_SCAN_THROTTLE_MS,
    readFile = (filePath: string, _enc: BufferEncoding) => {
      const content = readRegularFileSafe(filePath);
      if (content === null) throw new Error('Unreadable or unsafe file');
      return content;
    },
    readFileAsync = options.readFile
      ? async (filePath: string, enc: BufferEncoding) => options.readFile!(filePath, enc)
      : async (filePath: string, _enc: BufferEncoding) => {
          const content = await readRegularFileSafeAsync(filePath);
          if (content === null) throw new Error('Unreadable or unsafe file');
          return content;
        },
    readdirAsync = fs.promises.readdir,
    statAsync = fs.promises.stat,
  } = options;
  void useSafeFileRead;

  const fileCache = new Map<string, FileSummary>();
  let scannedNoQuota = new Map<string, string>();
  let activeEntries = new Map<string, FileSummary>();
  let persistedQuotas: PersistedQuota[] = [];
  let persistedCleared: ClearedWatermark | null = null;
  let persistedUndated = new Map<string, number>();
  let hasPersistedScope = false;
  let lastScanComplete = false;
  let persistDirty = false;
  let lastPersistedKey = '';
  let lastStateFileKey = '';
  let lastScanAt = -Infinity;
  let lastActiveKey = '';
  let pendingActiveKey = '';
  let lastBrainsKey = '';
  let hasScanned = false;
  let scopeGen = 0;
  let convVersionSeq = 0;
  let activeAsyncScans = 0;
  const convVersions = new Map<string, number>();
  let scanInFlight: {
    scopeGen: number;
    brainsKey: string;
    promise: Promise<NanoBananaStatus>;
  } | null = null;
  let queuedScan: {
    now: number;
    brains: string[];
    brainsKey: string;
    scopeGen: number;
    activeKey: string;
  } | null = null;
  const activeRefreshInFlight = new Map<
    string,
    {
      scopeGen: number;
      convId: string;
      promise: Promise<NanoBananaStatus>;
      queued: { now: number; activeKeyToAck?: string } | null;
    }
  >();

  function effectiveQuotaLookbackMs(): number {
    if (hasExplicitQuotaLookback) return options.quotaLookbackMs!;
    if (statePath && hasPersistedScope) return lookbackMs;
    return Math.max(lookbackMs, DEFAULT_QUOTA_LOOKBACK_MS);
  }

  function undatedCutoffMs(now: number): number {
    return now - Math.max(lookbackMs, DEFAULT_QUOTA_LOOKBACK_MS);
  }

  function bumpVersion(cacheKey: string): number {
    convVersionSeq += 1;
    convVersions.set(cacheKey, convVersionSeq);
    return convVersionSeq;
  }

  function pruneConvVersions(): void {
    if (activeAsyncScans > 0) return;
    const pinned = new Set<string>(activeEntries.keys());
    const activeConvIds = new Set<string>();
    for (const ref of activeRefreshInFlight.values()) {
      if (ref.scopeGen === scopeGen) activeConvIds.add(ref.convId);
    }
    for (const cacheKey of convVersions.keys()) {
      if (pinned.has(cacheKey)) continue;
      const slash = cacheKey.lastIndexOf('/');
      const convId = slash >= 0 ? cacheKey.slice(slash + 1) : cacheKey;
      if (activeConvIds.has(convId)) continue;
      convVersions.delete(cacheKey);
    }
  }

  function rememberFile(cacheKey: string, summary: FileSummary): FileSummary {
    fileCache.delete(cacheKey);
    fileCache.set(cacheKey, summary);
    if (fileCache.size > FILE_CACHE_LIMIT) {
      const oldest = fileCache.keys().next().value;
      if (oldest !== undefined) fileCache.delete(oldest);
    }
    return summary;
  }

  function recordUndatedTimestamps(map: Map<string, number>, now: number): void {
    const cutoff = undatedCutoffMs(now);
    for (const [k, ts] of map) {
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      const prev = persistedUndated.get(k);
      if (prev === undefined || ts < prev) persistedUndated.set(k, ts);
    }
    if (persistedUndated.size > UNDATED_CACHE_LIMIT) {
      const sorted = [...persistedUndated.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, UNDATED_CACHE_LIMIT);
      persistedUndated = new Map(sorted);
    }
  }

  function hydrateConvCache(convCache: Record<string, PersistedConvCacheEntry>): void {
    for (const [cacheKey, entry] of Object.entries(convCache)) {
      if (!fileCache.has(cacheKey)) {
        rememberFile(cacheKey, {
          key: entry.key,
          events: entry.events,
          callTimestamps: entry.callTimestamps,
          undatedTimestamps: new Map(),
          latestMtime: entry.latestMtime,
        });
      }
    }
  }

  function readScopeRecordFromStored(
    stored: unknown,
    brainsKey: string,
    now: number,
  ): {
    found: boolean;
    covered: boolean;
    quotas: PersistedQuota[];
    cleared: ClearedWatermark | null;
    undatedSteps: Map<string, number>;
    convCache: Record<string, PersistedConvCacheEntry>;
  } {
    const file = stored as PersistedStateFile | null;
    const scopeRecord =
      file?.version === 1 && file?.scopes && typeof file.scopes === 'object'
        ? file.scopes[brainsKey]
        : null;
    if (
      scopeRecord &&
      typeof scopeRecord === 'object' &&
      typeof scopeRecord.updatedAt === 'number' &&
      Number.isFinite(scopeRecord.updatedAt)
    ) {
      const cleared =
        typeof scopeRecord.clearedAt === 'number' &&
        Number.isFinite(scopeRecord.clearedAt) &&
        typeof scopeRecord.clearedUntil === 'number' &&
        Number.isFinite(scopeRecord.clearedUntil) &&
        scopeRecord.clearedUntil > now
          ? { at: scopeRecord.clearedAt, until: scopeRecord.clearedUntil }
          : null;
      return {
        found: true,
        covered: scopeRecord.covered !== false,
        quotas: normalizePersistedQuotas(scopeRecord.quotas, now),
        cleared,
        undatedSteps: normalizeUndatedSteps(scopeRecord.undatedSteps, undatedCutoffMs(now)),
        convCache: normalizeConvCache(scopeRecord.convCache, now - lookbackMs, now),
      };
    }
    return {
      found: false,
      covered: false,
      quotas: [],
      cleared: null,
      undatedSteps: new Map(),
      convCache: {},
    };
  }

  function loadPersistedQuotas(brainsKey: string, now: number): void {
    if (!statePath) {
      hasPersistedScope = false;
      lastScanComplete = false;
      persistedQuotas = [];
      persistedCleared = null;
      persistedUndated = new Map();
      lastPersistedKey = '';
      lastStateFileKey = '';
      persistDirty = false;
      return;
    }
    try {
      const record = readScopeRecordFromStored(readState(statePath), brainsKey, now);
      if (useDefaultStateRead) {
        lastStateFileKey = statFingerprint(statePath);
      }
      if (record.found) {
        hasPersistedScope = record.covered;
        persistedQuotas = record.quotas;
        persistedCleared = record.cleared;
        persistedUndated = record.undatedSteps;
        hydrateConvCache(record.convCache);
        const hydratedSig = Object.entries(record.convCache)
          .sort((a, b) => b[1].latestMtime - a[1].latestMtime)
          .slice(0, FILE_CACHE_LIMIT)
          .map(([k, s]) => `${k}:${s.key}`);
        lastPersistedKey = JSON.stringify({
          quotas: persistedQuotas,
          cleared: persistedCleared,
          covered: record.covered,
          undated: Object.fromEntries(
            [...persistedUndated.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
          ),
          convCacheSig: hydratedSig,
        });
        persistDirty = false;
        return;
      }
    } catch {
      // Treat unreadable snapshots as missing so recovery scan runs.
    }
    hasPersistedScope = false;
    lastScanComplete = false;
    persistedQuotas = [];
    persistedCleared = null;
    persistedUndated = new Map();
    lastPersistedKey = '';
    persistDirty = true;
  }

  function mergeExternalStateIfChanged(brainsKey: string, now: number): void {
    if (!statePath || !useDefaultStateRead || !brainsKey) return;
    const currentKey = statFingerprint(statePath);
    if (!currentKey || currentKey === lastStateFileKey) return;
    try {
      const record = readScopeRecordFromStored(readState(statePath), brainsKey, now);
      lastStateFileKey = currentKey;
      if (record.found) {
        hasPersistedScope = hasPersistedScope || record.covered;
        const seen = new Set(persistedQuotas.map((q) => `${q.quotaScope}:${q.at}:${q.resetAt}`));
        const nextQuotas = [...persistedQuotas];
        for (const q of record.quotas) {
          const k = `${q.quotaScope}:${q.at}:${q.resetAt}`;
          if (!seen.has(k)) {
            seen.add(k);
            nextQuotas.push(q);
          }
        }
        persistedQuotas = normalizePersistedQuotas(nextQuotas, now);
        persistedCleared = mergeClearedWatermarks(persistedCleared, record.cleared, now);
        recordUndatedTimestamps(record.undatedSteps, now);
        hydrateConvCache(record.convCache);
        lastPersistedKey = '';
      }
    } catch {
      // Ignore transient external read errors.
    }
  }

  function syncPersistedQuotas(
    brainsKey: string,
    activeEvents: ParsedEvent[],
    now: number,
  ): { mergedQuotas: PersistedQuota[]; clearedAt: number } {
    const initialClearedAt =
      persistedCleared && persistedCleared.until > now ? persistedCleared.at : -Infinity;
    const combinedLocal: ParsedEvent[] = [...persistedQuotas, ...activeEvents];
    const { active: localActive, nextCleared: localCleared } = collectActiveFutureQuotas(
      combinedLocal,
      now,
      busyTtlMs,
      errorTtlMs,
      initialClearedAt,
      persistedCleared,
    );
    const localValid = normalizePersistedQuotas(localActive, now);
    const candidateCovered = hasPersistedScope || lastScanComplete;
    const convCacheSig = [...activeEntries.entries()]
      .filter(([, s]) => s.latestMtime >= now - lookbackMs || hasUnexpiredQuota(s, now))
      .sort((a, b) => b[1].latestMtime - a[1].latestMtime)
      .slice(0, FILE_CACHE_LIMIT)
      .map(([k, s]) => `${k}:${s.key}`);
    const candidateKey = JSON.stringify({
      quotas: localValid,
      cleared: localCleared,
      covered: candidateCovered,
      undated: Object.fromEntries(
        [...persistedUndated.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
      convCacheSig,
    });

    const diskUnchanged =
      !useDefaultStateRead || statFingerprint(statePath ?? '') === lastStateFileKey;
    if (!statePath || !brainsKey || (!persistDirty && diskUnchanged && candidateKey === lastPersistedKey)) {
      persistedQuotas = localValid;
      persistedCleared = localCleared;
      if (statePath && candidateCovered) hasPersistedScope = true;
      return {
        mergedQuotas: localValid,
        clearedAt: localCleared ? localCleared.at : -Infinity,
      };
    }

    let resultQuotas = localValid;
    let resultCleared = localCleared;
    try {
      let wrote = false;
      lockState(statePath, () => {
        const stored = readState(statePath) as PersistedStateFile | null;
        const disk = readScopeRecordFromStored(stored, brainsKey, now);
        const mergedCleared = mergeClearedWatermarks(disk.cleared, persistedCleared, now);
        const mergedClearedAt = mergedCleared ? mergedCleared.at : -Infinity;
        const { active: lockedActive, nextCleared: lockedCleared } = collectActiveFutureQuotas(
          [...disk.quotas, ...persistedQuotas, ...activeEvents],
          now,
          busyTtlMs,
          errorTtlMs,
          mergedClearedAt,
          mergedCleared,
        );
        const lockedValid = normalizePersistedQuotas(lockedActive, now);
        const nextCovered = (disk.found && disk.covered) || lastScanComplete;
        const mergedUndatedObj = mergeUndatedMaps(
          disk.undatedSteps,
          persistedUndated,
          undatedCutoffMs(now),
        );
        const mergedConvCache = buildMergedConvCache(
          disk.convCache,
          activeEntries,
          now - lookbackMs,
          now,
        );
        const scopes =
          stored?.scopes && typeof stored.scopes === 'object' ? { ...stored.scopes } : {};
        scopes[brainsKey] = {
          quotas: lockedValid,
          ...(lockedCleared
            ? { clearedAt: lockedCleared.at, clearedUntil: lockedCleared.until }
            : {}),
          covered: nextCovered,
          undatedSteps: mergedUndatedObj,
          convCache: mergedConvCache,
          updatedAt: now,
        };
        writeState(statePath, { version: 1, scopes });
        resultQuotas = lockedValid;
        resultCleared = lockedCleared;
        persistedUndated = new Map(Object.entries(mergedUndatedObj));
        hasPersistedScope = nextCovered;
        const nextConvCacheSig = Object.entries(mergedConvCache)
          .sort((a, b) => b[1].latestMtime - a[1].latestMtime)
          .slice(0, FILE_CACHE_LIMIT)
          .map(([k, s]) => `${k}:${s.key}`);
        lastPersistedKey = JSON.stringify({
          quotas: lockedValid,
          cleared: lockedCleared,
          covered: nextCovered,
          undated: Object.fromEntries(
            [...persistedUndated.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
          ),
          convCacheSig: nextConvCacheSig,
        });
        wrote = true;
      });
      persistedQuotas = resultQuotas;
      persistedCleared = resultCleared;
      if (wrote) {
        persistDirty = false;
        if (useDefaultStateRead) {
          lastStateFileKey = statFingerprint(statePath);
        }
      } else {
        persistDirty = true;
      }
    } catch {
      persistedQuotas = localValid;
      persistedCleared = localCleared;
      persistDirty = true;
    }

    return {
      mergedQuotas: resultQuotas,
      clearedAt: resultCleared ? resultCleared.at : -Infinity,
    };
  }

  function safeReadFileSync(file: ContainedTranscriptFile | null): ReadResult {
    if (!file) return { ok: true, hasHint: false, raw: '' };
    try {
      const raw = useSafeFileRead
        ? readRegularFileSafe(file.path, MAX_REGULAR_FILE_BYTES, {
            dev: file.info.dev,
            ino: file.info.ino,
            allowedPrefix: file.allowedPrefix,
          })
        : readFile(file.path, 'utf8');
      if (raw === null) return { ok: false, hasHint: false, raw: '' };
      return { ok: true, hasHint: RAW_IMAGE_HINT_RE.test(raw), raw };
    } catch {
      return { ok: false, hasHint: false, raw: '' };
    }
  }

  async function safeReadFileAsync(file: ContainedTranscriptFile | null): Promise<ReadResult> {
    if (!file) return { ok: true, hasHint: false, raw: '' };
    try {
      const raw = useSafeFileRead
        ? await readRegularFileSafeAsync(file.path, MAX_REGULAR_FILE_BYTES, {
            dev: file.info.dev,
            ino: file.info.ino,
            allowedPrefix: file.allowedPrefix,
          })
        : await readFileAsync(file.path, 'utf8');
      if (raw === null) return { ok: false, hasHint: false, raw: '' };
      return { ok: true, hasHint: RAW_IMAGE_HINT_RE.test(raw), raw };
    } catch {
      return { ok: false, hasHint: false, raw: '' };
    }
  }

  function resolveBrains(appDataDir?: string): string[] {
    if (directory) return [directory];
    if (typeof appDataDir === 'string' && appDataDir) return [path.join(appDataDir, 'brain')];
    if (!hasCustomHome) {
      const hostDir = findHostAppDataDir();
      if (hostDir) return [path.join(hostDir, 'brain')];
    }
    return findAppDataDirs({ home, ...(hasCustomHome ? { dataDir: '' } : {}) }).map((dir) =>
      path.join(dir, 'brain'),
    );
  }

  function ensureScope(appDataDir: string | undefined, now: number): {
    brains: string[];
    brainsKey: string;
  } {
    const brains = resolveBrains(appDataDir);
    const brainsKey = brains.join('\0');
    if (brainsKey !== lastBrainsKey) {
      scopeGen += 1;
      convVersions.clear();
      queuedScan = null;
      pendingActiveKey = '';
      lastScanAt = -Infinity;
      activeEntries = new Map();
      scannedNoQuota = new Map();
      lastActiveKey = '';
      lastBrainsKey = brainsKey;
      hasScanned = false;
      lastScanComplete = false;
      loadPersistedQuotas(brainsKey, now);
    }
    return { brains, brainsKey };
  }

  function finalizeConversation(
    cacheKey: string,
    key: string,
    full: ContainedTranscriptFile | null,
    compact: ContainedTranscriptFile | null,
    fullRead: ReadResult,
    compactRead: ReadResult,
    latestMtime: number,
    previous: FileSummary | undefined,
    inLookback: boolean,
    now: number,
    undatedSource: Map<string, number>,
    lookupHadError: boolean,
    nextNoQuota?: Map<string, string>,
  ): LoadedConversation | null {
    const bothOk = fullRead.ok && compactRead.ok;
    const anyOk = Boolean((full && fullRead.ok) || (compact && compactRead.ok));
    const hadError = lookupHadError || !bothOk;

    if (!anyOk) {
      if (previous && (inLookback || hasUnexpiredQuota(previous, now))) {
        return { cacheKey, cached: previous, latestMtime, hadError: true };
      }
      return hadError ? { cacheKey, cached: { key: 'err|err', events: [], callTimestamps: [], undatedTimestamps: new Map(), latestMtime }, latestMtime, hadError: true } : null;
    }

    const anyHint = Boolean(
      (full && fullRead.ok && fullRead.hasHint) || (compact && compactRead.ok && compactRead.hasHint),
    );
    let extracted: Omit<FileSummary, 'key' | 'latestMtime'>;
    if (!anyHint && bothOk) {
      extracted = { events: [], callTimestamps: [], undatedTimestamps: new Map() };
    } else {
      const fullSteps = full && fullRead.ok ? parseSteps(fullRead.raw) : [];
      const compactSteps = compact && compactRead.ok ? parseSteps(compactRead.raw) : [];
      const steps = bothOk
        ? mergeTranscriptSteps(
            fullSteps,
            compactSteps,
            (compact?.info.mtimeMs ?? 0) < (full?.info.mtimeMs ?? 0),
          )
        : full && fullRead.ok
          ? fullSteps
          : compactSteps;
      const mergedUndated = new Map<string, number>(undatedSource);
      if (previous?.undatedTimestamps) {
        for (const [k, v] of previous.undatedTimestamps) {
          const prev = mergedUndated.get(k);
          if (prev === undefined || v < prev) mergedUndated.set(k, v);
        }
      }
      extracted = extractFileEvents(steps, latestMtime, mergedUndated, cacheKey);
      recordUndatedTimestamps(extracted.undatedTimestamps, now);
    }

    if (!bothOk && previous && (inLookback || hasUnexpiredQuota(previous, now))) {
      const extractedSummary: FileSummary = { key: '', latestMtime, ...extracted };
      if (
        extracted.events.length === 0 ||
        latestEventAt(previous) > latestEventAt(extractedSummary)
      ) {
        return { cacheKey, cached: previous, latestMtime, hadError: true };
      }
    }

    if (!inLookback && !hasUnexpiredQuota(extracted, now)) {
      if (bothOk && !lookupHadError) (nextNoQuota ?? scannedNoQuota).set(cacheKey, key);
      return hadError
        ? {
            cacheKey,
            cached: { key: `err|err`, events: [], callTimestamps: [], undatedTimestamps: new Map(), latestMtime },
            latestMtime,
            hadError: true,
          }
        : null;
    }

    scannedNoQuota.delete(cacheKey);
    const effectiveKey = bothOk
      ? key
      : `${fullRead.ok ? fp(full) : 'err'}|${compactRead.ok ? fp(compact) : 'err'}`;
    const cached = rememberFile(cacheKey, { key: effectiveKey, latestMtime, ...extracted });
    return { cacheKey, cached, latestMtime, hadError };
  }

  function loadConversation(
    brainDir: string,
    convId: string,
    cutoff: number,
    quotaCutoff: number,
    now: number,
    undatedSource: Map<string, number>,
    nextNoQuota?: Map<string, string>,
  ): LoadedConversation | null {
    const { full, compact, hadError: lookupHadError } = safeTranscriptFilesSync(brainDir, convId);
    if (!full && !compact) {
      if (lookupHadError) {
        return {
          cacheKey: `${brainDir}/${convId}`,
          cached: { key: 'err|err', events: [], callTimestamps: [], undatedTimestamps: new Map(), latestMtime: 0 },
          latestMtime: 0,
          hadError: true,
        };
      }
      return null;
    }
    const latestMtime = Math.max(full?.info.mtimeMs ?? -Infinity, compact?.info.mtimeMs ?? -Infinity);
    const cacheKey = `${brainDir}/${convId}`;
    const key = `${fp(full)}|${fp(compact)}`;
    const previous = fileCache.get(cacheKey) ?? activeEntries.get(cacheKey);
    const inLookback = latestMtime >= cutoff;

    if (!inLookback) {
      if (previous?.key === key) {
        return hasUnexpiredQuota(previous, now)
          ? { cacheKey, cached: previous, latestMtime, hadError: lookupHadError }
          : null;
      }
      if (latestMtime < quotaCutoff) return null;
      if (scannedNoQuota.get(cacheKey) === key) {
        nextNoQuota?.set(cacheKey, key);
        return null;
      }
    }

    if (previous?.key === key) {
      return { cacheKey, cached: previous, latestMtime, hadError: lookupHadError };
    }

    if (compact && (!full || compact.info.mtimeMs >= full.info.mtimeMs)) {
      const compactRead = safeReadFileSync(compact);
      if (canSkipFull(full, compact, compactRead)) {
        const emptyFull: ReadResult = { ok: true, hasHint: false, raw: '' };
        return finalizeConversation(
          cacheKey,
          key,
          full,
          compact,
          emptyFull,
          compactRead,
          latestMtime,
          previous,
          inLookback,
          now,
          undatedSource,
          lookupHadError,
          nextNoQuota,
        );
      }
      const fullRead = safeReadFileSync(full);
      return finalizeConversation(
        cacheKey,
        key,
        full,
        compact,
        fullRead,
        compactRead,
        latestMtime,
        previous,
        inLookback,
        now,
        undatedSource,
        lookupHadError,
        nextNoQuota,
      );
    }

    const fullRead = safeReadFileSync(full);
    const compactRead = safeReadFileSync(compact);
    return finalizeConversation(
      cacheKey,
      key,
      full,
      compact,
      fullRead,
      compactRead,
      latestMtime,
      previous,
      inLookback,
      now,
      undatedSource,
      lookupHadError,
      nextNoQuota,
    );
  }

  async function loadConversationAsync(
    brainDir: string,
    convId: string,
    cutoff: number,
    quotaCutoff: number,
    now: number,
    undatedSource: Map<string, number>,
    nextNoQuota?: Map<string, string>,
  ): Promise<LoadedConversation | null> {
    const { full, compact, hadError: lookupHadError } = await safeTranscriptFilesAsync(
      brainDir,
      convId,
      statAsync,
      useSafeContainment,
    );
    if (!full && !compact) {
      if (lookupHadError) {
        return {
          cacheKey: `${brainDir}/${convId}`,
          cached: { key: 'err|err', events: [], callTimestamps: [], undatedTimestamps: new Map(), latestMtime: 0 },
          latestMtime: 0,
          hadError: true,
        };
      }
      return null;
    }
    const latestMtime = Math.max(full?.info.mtimeMs ?? -Infinity, compact?.info.mtimeMs ?? -Infinity);
    const cacheKey = `${brainDir}/${convId}`;
    const key = `${fp(full)}|${fp(compact)}`;
    const previous = fileCache.get(cacheKey) ?? activeEntries.get(cacheKey);
    const inLookback = latestMtime >= cutoff;

    if (!inLookback) {
      if (previous?.key === key) {
        return hasUnexpiredQuota(previous, now)
          ? { cacheKey, cached: previous, latestMtime, hadError: lookupHadError }
          : null;
      }
      if (latestMtime < quotaCutoff) return null;
      if (scannedNoQuota.get(cacheKey) === key) {
        nextNoQuota?.set(cacheKey, key);
        return null;
      }
    }

    if (previous?.key === key) {
      return { cacheKey, cached: previous, latestMtime, hadError: lookupHadError };
    }

    if (compact && (!full || compact.info.mtimeMs >= full.info.mtimeMs)) {
      const compactRead = await safeReadFileAsync(compact);
      if (canSkipFull(full, compact, compactRead)) {
        const emptyFull: ReadResult = { ok: true, hasHint: false, raw: '' };
        return finalizeConversation(
          cacheKey,
          key,
          full,
          compact,
          emptyFull,
          compactRead,
          latestMtime,
          previous,
          inLookback,
          now,
          undatedSource,
          lookupHadError,
          nextNoQuota,
        );
      }
      const fullRead = await safeReadFileAsync(full);
      return finalizeConversation(
        cacheKey,
        key,
        full,
        compact,
        fullRead,
        compactRead,
        latestMtime,
        previous,
        inLookback,
        now,
        undatedSource,
        lookupHadError,
        nextNoQuota,
      );
    }

    const [fullRead, compactRead] = await Promise.all([
      safeReadFileAsync(full),
      safeReadFileAsync(compact),
    ]);
    return finalizeConversation(
      cacheKey,
      key,
      full,
      compact,
      fullRead,
      compactRead,
      latestMtime,
      previous,
      inLookback,
      now,
      undatedSource,
      lookupHadError,
      nextNoQuota,
    );
  }

  function scan(now: number, brains: string[]): void {
    const cutoff = now - lookbackMs;
    const quotaCutoff = now - effectiveQuotaLookbackMs();
    const loadedList: LoadedConversation[] = [];
    const nextNoQuota = new Map<string, string>();
    const failedRoots: string[] = [];
    let complete = brains.length > 0;

    for (const brainDir of brains) {
      const { entries, hadError, missing } = safeReaddirWithStatus(brainDir);
      if (hadError) {
        complete = false;
        failedRoots.push(brainDir);
      } else if (missing) {
        complete = false;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue;
        const loaded = loadConversation(
          brainDir,
          entry.name,
          cutoff,
          quotaCutoff,
          now,
          persistedUndated,
          nextNoQuota,
        );
        if (loaded) {
          if (loaded.hadError) complete = false;
          if (loaded.cached.key !== 'err|err') loadedList.push(loaded);
        }
      }
    }

    loadedList.sort((a, b) => a.latestMtime - b.latestMtime);
    const nextActive = new Map<string, FileSummary>();
    for (const loaded of loadedList) {
      nextActive.set(loaded.cacheKey, loaded.cached);
      bumpVersion(loaded.cacheKey);
    }
    // Preserve healthy cached summaries for roots whose enumeration failed.
    if (failedRoots.length) {
      for (const root of failedRoots) {
        const prefix = `${root}/`;
        for (const [cacheKey, existing] of activeEntries) {
          if (!cacheKey.startsWith(prefix)) continue;
          if (existing.latestMtime >= cutoff || hasUnexpiredQuota(existing, now)) {
            nextActive.set(cacheKey, existing);
          }
        }
        for (const [cacheKey, key] of scannedNoQuota) {
          if (cacheKey.startsWith(prefix)) nextNoQuota.set(cacheKey, key);
        }
      }
    }

    activeEntries = nextActive;
    scannedNoQuota = nextNoQuota;
    lastScanAt = now;
    lastScanComplete = complete;
    hasScanned = true;
    pruneConvVersions();
  }

  function refreshActive(convId: string, now: number, brains: string[]): void {
    const cutoff = now - lookbackMs;
    const quotaCutoff = now - effectiveQuotaLookbackMs();
    for (const brainDir of brains) {
      const { full, compact } = safeTranscriptFilesSync(brainDir, convId);
      if (!full && !compact) continue;
      const loaded = loadConversation(
        brainDir,
        convId,
        cutoff,
        quotaCutoff,
        now,
        persistedUndated,
      );
      const cacheKey = `${brainDir}/${convId}`;
      if (loaded && loaded.cached.key !== 'err|err') activeEntries.set(cacheKey, loaded.cached);
      else if (!loaded) activeEntries.delete(cacheKey);
      bumpVersion(cacheKey);
      return;
    }
  }

  function computeStatus(now: number, brainsKey: string): NanoBananaStatus {
    mergeExternalStateIfChanged(brainsKey, now);
    const activeEvents: ParsedEvent[] = [];
    const callTimestamps: number[] = [];
    for (const entry of activeEntries.values()) {
      activeEvents.push(...entry.events);
      callTimestamps.push(...entry.callTimestamps);
    }
    let clearedAt =
      persistedCleared && persistedCleared.until > now ? persistedCleared.at : -Infinity;
    let events: ParsedEvent[];
    if (hasScanned && statePath) {
      const synced = syncPersistedQuotas(brainsKey, activeEvents, now);
      clearedAt = synced.clearedAt;
      events = [...synced.mergedQuotas, ...activeEvents];
    } else if (hasScanned) {
      const { active, nextCleared } = collectActiveFutureQuotas(
        [...persistedQuotas, ...activeEvents],
        now,
        busyTtlMs,
        errorTtlMs,
        clearedAt,
        persistedCleared,
      );
      persistedQuotas = normalizePersistedQuotas(active, now);
      persistedCleared = nextCleared;
      clearedAt = nextCleared ? nextCleared.at : -Infinity;
      events = [...persistedQuotas, ...activeEvents];
    } else {
      events = [...persistedQuotas, ...activeEvents];
    }
    return buildStatus(events, callTimestamps, now, busyTtlMs, errorTtlMs, clearedAt);
  }

  function readCurrent(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): NanoBananaStatus {
    const now =
      nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    try {
      const { brains, brainsKey } = ensureScope(appDataDir, now);
      const activeKey =
        activeConversationId && isValidId(activeConversationId) && activeContextEtag
          ? `${activeConversationId}:${activeContextEtag}`
          : '';
      if (lastScanAt === -Infinity || now < lastScanAt || now - lastScanAt >= scanThrottleMs) {
        scan(now, brains);
        lastActiveKey = activeKey;
      } else if (activeKey && activeKey !== lastActiveKey) {
        lastActiveKey = activeKey;
        refreshActive(activeConversationId!, now, brains);
      }
      return computeStatus(now, brainsKey);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  function scanAsync(
    now: number,
    brains: string[],
    runBrainsKey: string,
    runScopeGen: number,
    activeKeyToAck: string,
  ): Promise<NanoBananaStatus> {
    const startVersions = new Map(convVersions);
    const runScopeQuotas = [...persistedQuotas];
    const runScopeClearedAt =
      persistedCleared && persistedCleared.until > now ? persistedCleared.at : -Infinity;
    const runScopeUndated = new Map(persistedUndated);
    const runQuotaLookback = effectiveQuotaLookbackMs();
    activeAsyncScans += 1;

    const promise = (async (): Promise<NanoBananaStatus> => {
      const cutoff = now - lookbackMs;
      const quotaCutoff = now - runQuotaLookback;
      const targets: Array<{ brainDir: string; convId: string }> = [];
      const failedRoots: string[] = [];
      let complete = brains.length > 0;

      for (const brainDir of brains) {
        const { entries, hadError, missing } = await safeReaddirAsyncWithStatus(brainDir, readdirAsync);
        if (hadError) {
          complete = false;
          failedRoots.push(brainDir);
        } else if (missing) {
          complete = false;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || !isValidId(entry.name)) continue;
          targets.push({ brainDir, convId: entry.name });
        }
      }

      const nextNoQuota = new Map<string, string>();
      const loadedList = await mapWithConcurrency(targets, ASYNC_CONCURRENCY, (target) =>
        loadConversationAsync(
          target.brainDir,
          target.convId,
          cutoff,
          quotaCutoff,
          now,
          runScopeUndated,
          nextNoQuota,
        ),
      );

      const validLoaded: LoadedConversation[] = [];
      for (const loaded of loadedList) {
        if (!loaded) continue;
        if (loaded.hadError) complete = false;
        if (loaded.cached.key !== 'err|err') validLoaded.push(loaded);
      }
      validLoaded.sort((a, b) => a.latestMtime - b.latestMtime);

      if (scopeGen !== runScopeGen || lastBrainsKey !== runBrainsKey) {
        // Scope changed while scanning: return isolated status for this scan's own scope only.
        const isolatedEvents: ParsedEvent[] = [...runScopeQuotas];
        const isolatedCalls: number[] = [];
        for (const loaded of validLoaded) {
          isolatedEvents.push(...loaded.cached.events);
          isolatedCalls.push(...loaded.cached.callTimestamps);
        }
        return buildStatus(isolatedEvents, isolatedCalls, now, busyTtlMs, errorTtlMs, runScopeClearedAt);
      }

      const nextActive = new Map<string, FileSummary>();
      const updatedFromScan: string[] = [];
      for (const loaded of validLoaded) {
        const startVer = startVersions.get(loaded.cacheKey) ?? 0;
        const currentVer = convVersions.get(loaded.cacheKey) ?? 0;
        if (currentVer === startVer) {
          nextActive.set(loaded.cacheKey, loaded.cached);
          updatedFromScan.push(loaded.cacheKey);
        }
      }
      // Preserve healthy cached summaries for roots whose enumeration failed.
      if (failedRoots.length) {
        for (const root of failedRoots) {
          const prefix = `${root}/`;
          for (const [cacheKey, existing] of activeEntries) {
            if (!cacheKey.startsWith(prefix)) continue;
            if (existing.latestMtime >= cutoff || hasUnexpiredQuota(existing, now)) {
              nextActive.set(cacheKey, existing);
            }
          }
          for (const [cacheKey, key] of scannedNoQuota) {
            if (cacheKey.startsWith(prefix)) nextNoQuota.set(cacheKey, key);
          }
        }
      }
      // Preserve any targeted refresh updates that landed while this scan ran.
      for (const [cacheKey, currentVer] of convVersions) {
        const startVer = startVersions.get(cacheKey) ?? 0;
        if (currentVer <= startVer) continue;
        const existing = activeEntries.get(cacheKey);
        if (existing) {
          nextActive.set(cacheKey, existing);
          nextNoQuota.delete(cacheKey);
        } else {
          nextActive.delete(cacheKey);
        }
      }
      for (const cacheKey of updatedFromScan) bumpVersion(cacheKey);

      activeEntries = nextActive;
      scannedNoQuota = nextNoQuota;
      lastScanAt = now;
      lastScanComplete = complete;
      hasScanned = true;
      if (activeKeyToAck) lastActiveKey = activeKeyToAck;
      return computeStatus(now, runBrainsKey);
    })();

    const tracker = { scopeGen: runScopeGen, brainsKey: runBrainsKey, promise };
    scanInFlight = tracker;
    const cleanup = () => {
      activeAsyncScans = Math.max(0, activeAsyncScans - 1);
      if (scanInFlight !== tracker) {
        pruneConvVersions();
        return;
      }
      scanInFlight = null;
      if (
        queuedScan &&
        queuedScan.scopeGen === scopeGen &&
        queuedScan.brainsKey === lastBrainsKey
      ) {
        const next = queuedScan;
        queuedScan = null;
        void scanAsync(next.now, next.brains, next.brainsKey, next.scopeGen, next.activeKey);
      } else {
        pruneConvVersions();
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async function refreshAsync(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): Promise<NanoBananaStatus> {
    const now =
      nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    try {
      let brains: string[];
      let brainsKey: string;
      if (appDataDir === undefined && lastBrainsKey) {
        brains = lastBrainsKey.split('\0');
        brainsKey = lastBrainsKey;
      } else {
        ({ brains, brainsKey } = ensureScope(appDataDir, now));
      }
      const runScopeGen = scopeGen;
      const activeKey =
        activeConversationId && isValidId(activeConversationId) && activeContextEtag
          ? `${activeConversationId}:${activeContextEtag}`
          : '';

      let targetPromise: Promise<NanoBananaStatus>;
      if (scanInFlight?.scopeGen === runScopeGen) {
        queuedScan = { now, brains, brainsKey, scopeGen: runScopeGen, activeKey };
        targetPromise = scanInFlight.promise;
      } else {
        targetPromise = scanAsync(now, brains, brainsKey, runScopeGen, activeKey);
      }
      let result = await targetPromise;
      while (scanInFlight?.scopeGen === runScopeGen && scanInFlight.promise !== targetPromise) {
        targetPromise = scanInFlight.promise;
        try {
          result = await targetPromise;
        } catch {
          break;
        }
      }
      if (scopeGen !== runScopeGen || lastBrainsKey !== brainsKey) {
        return result;
      }
      return computeStatus(now, brainsKey);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  async function refreshConversationAsync(
    convId: string,
    nowArg?: Date | number,
    appDataDir?: string,
    activeKeyToAck?: string,
  ): Promise<NanoBananaStatus> {
    const now =
      nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    if (!isValidId(convId)) return computeStatus(now, lastBrainsKey);
    try {
      let brains: string[];
      let runBrainsKey: string;
      if (typeof appDataDir === 'string' && appDataDir) {
        const candidateBrains = resolveBrains(appDataDir);
        const candidateKey = candidateBrains.join('\0');
        if (lastBrainsKey && candidateKey !== lastBrainsKey) {
          return computeStatus(now, lastBrainsKey);
        }
        ({ brains, brainsKey: runBrainsKey } = ensureScope(appDataDir, now));
      } else if (lastBrainsKey) {
        brains = lastBrainsKey.split('\0');
        runBrainsKey = lastBrainsKey;
      } else {
        ({ brains, brainsKey: runBrainsKey } = ensureScope(undefined, now));
      }

      const runScopeGen = scopeGen;
      const runScopeQuotas = [...persistedQuotas];
      const runScopeClearedAt =
        persistedCleared && persistedCleared.until > now ? persistedCleared.at : -Infinity;
      const runScopeUndated = new Map(persistedUndated);
      const inflightKey = `${runScopeGen}\0${convId}`;
      const existing = activeRefreshInFlight.get(inflightKey);
      if (existing) {
        existing.queued = { now, activeKeyToAck };
        try {
          const res = await existing.promise;
          if (scopeGen !== runScopeGen || lastBrainsKey !== runBrainsKey) return res;
        } catch {
          // Ignore transient read errors.
        }
        return computeStatus(now, runBrainsKey);
      }

      const state: {
        scopeGen: number;
        convId: string;
        promise: Promise<NanoBananaStatus>;
        queued: { now: number; activeKeyToAck?: string } | null;
      } = {
        scopeGen: runScopeGen,
        convId,
        promise: Promise.resolve(buildStatus([], [], now, busyTtlMs, errorTtlMs)),
        queued: null,
      };
      const promise = (async (): Promise<NanoBananaStatus> => {
        let stepNow = now;
        let stepActiveKey = activeKeyToAck;
        let lastIsolated: NanoBananaStatus | undefined;
        while (true) {
          const cutoff = stepNow - lookbackMs;
          const quotaCutoff = stepNow - effectiveQuotaLookbackMs();
          for (const brainDir of brains) {
            const { full, compact } = await safeTranscriptFilesAsync(
              brainDir,
              convId,
              statAsync,
              useSafeContainment,
            );
            if (!full && !compact) continue;
            const loaded = await loadConversationAsync(
              brainDir,
              convId,
              cutoff,
              quotaCutoff,
              stepNow,
              runScopeUndated,
            );
            if (scopeGen !== runScopeGen || lastBrainsKey !== runBrainsKey) {
              const evs = [...runScopeQuotas, ...(loaded && loaded.cached.key !== 'err|err' ? loaded.cached.events : [])];
              const calls = loaded && loaded.cached.key !== 'err|err' ? loaded.cached.callTimestamps : [];
              return buildStatus(evs, calls, stepNow, busyTtlMs, errorTtlMs, runScopeClearedAt);
            }
            const cacheKey = `${brainDir}/${convId}`;
            if (loaded && loaded.cached.key !== 'err|err') {
              activeEntries.set(cacheKey, loaded.cached);
            } else if (!loaded) {
              activeEntries.delete(cacheKey);
            }
            bumpVersion(cacheKey);
            break;
          }
          if (scopeGen !== runScopeGen || lastBrainsKey !== runBrainsKey) {
            return lastIsolated ?? buildStatus(runScopeQuotas, [], stepNow, busyTtlMs, errorTtlMs, runScopeClearedAt);
          }
          if (stepActiveKey) lastActiveKey = stepActiveKey;
          lastIsolated = computeStatus(stepNow, runBrainsKey);
          if (!state.queued) return lastIsolated;
          stepNow = state.queued.now;
          stepActiveKey = state.queued.activeKeyToAck;
          state.queued = null;
        }
      })();
      state.promise = promise;
      activeRefreshInFlight.set(inflightKey, state);
      const clear = () => {
        if (activeRefreshInFlight.get(inflightKey) === state) {
          activeRefreshInFlight.delete(inflightKey);
        }
        pruneConvVersions();
      };
      promise.then(clear, clear);
      try {
        const res = await promise;
        if (scopeGen !== runScopeGen || lastBrainsKey !== runBrainsKey) return res;
      } catch {
        // Ignore transient read errors.
      }
      return computeStatus(now, runBrainsKey);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  function readCached(
    nowArg?: Date | number,
    activeConversationId?: string,
    activeContextEtag?: string,
    appDataDir?: string,
  ): NanoBananaStatus {
    const now =
      nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    try {
      const { brains, brainsKey } = ensureScope(appDataDir, now);
      const activeKey =
        activeConversationId && isValidId(activeConversationId) && activeContextEtag
          ? `${activeConversationId}:${activeContextEtag}`
          : '';
      if (!hasScanned) {
        scan(now, brains);
        lastActiveKey = activeKey;
      } else if (now < lastScanAt || now - lastScanAt >= scanThrottleMs) {
        void refreshAsync(now, activeConversationId, activeContextEtag, appDataDir);
      } else if (activeKey && activeKey !== lastActiveKey && activeKey !== pendingActiveKey) {
        pendingActiveKey = activeKey;
        const clearPending = () => {
          if (pendingActiveKey === activeKey) pendingActiveKey = '';
        };
        refreshConversationAsync(activeConversationId!, now, appDataDir, activeKey).then(
          clearPending,
          clearPending,
        );
      }
      return computeStatus(now, brainsKey);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  return { readCurrent, readCached, refreshAsync, refreshConversationAsync };
}
