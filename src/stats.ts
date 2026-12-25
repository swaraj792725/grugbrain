/**
 * Append-only event logs that feed the dashboard.
 *  - events.jsonl: one line per proxied API request (real usage numbers).
 *  - activity.jsonl: one line per thing grug did (trimmed output, blocked read, memory brief, ...).
 */

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { ensureDir, paths } from './config.js';
import { cacheReadMult, cacheSavingsOf, costOf, priceFor, promptTokensOf, Usage } from './tokens.js';

const MAX_LOG_BYTES = 8 * 1024 * 1024;

export interface RequestEvent {
  ts: number;
  model: string;
  usage: Usage;
  status: number;
  /** Tokens removed from the request by grug transforms (estimate). */
  trimmedTokens: number;
  cacheBreakpointsAdded: number;
  fallback?: boolean;
  project?: string;
  /** Set for synthetic traffic (e.g. `grug bench`); excluded from dashboard totals. */
  tag?: string;
  /** Context tokens auto-compaction kept out of this reply versus the no-compaction baseline (derived from real context drops). */
  ctxCutTokens?: number;
  /** Transcript message id: resumed and forked transcripts copy replies, which must count once. */
  id?: string;
  /** When a transcript row was written (later than `ts`, the reply's own time): lets a tail read know where to stop. */
  at?: number;
  /** First reply after an auto-compaction that ctxCut counted: its cost is charged against the smaller-chat credit. */
  compaction?: boolean;
  /** 'transcript' = measured from the session transcript (proxy not in the path). */
  source?: 'proxy' | 'transcript';
}

export type ActivityKind =
  | 'trim'
  | 'dedupe'
  | 'cache'
  | 'read-guard'
  | 'reread'
  | 'testsum'
  | 'cmdrules'
  | 'json'
  | 'cache-miss'
  | 'bench'
  | 'update'
  | 'context-alert'
  | 'idle-alert'
  | 'window'
  | 'media'
  | 'nav'
  | 'task-shift'
  | 'history'
  | 'handoff'
  | 'subagent'
  | 'routing'
  | 'verify'
  | 'guard'
  | 'convention'
  | 'brief'
  | 'recall'
  | 'auto-recall'
  | 'graph'
  | 'facts'
  | 'remember'
  | 'batch'
  | 'consolidate'
  | 'outline'
  | 'fallback'
  | 'install'
  | 'bridge'
  | 'error';

export interface Activity {
  ts: number;
  kind: ActivityKind;
  msg: string;
  /** Estimated tokens saved (positive) or spent (negative, e.g. a memory brief). */
  tokens?: number;
  project?: string;
  tag?: string;
}

function appendLine(file: string, obj: unknown): void {
  try {
    ensureDir(paths.home());
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, file + '.1');
    } catch {
      /* no file yet */
    }
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  } catch {
    // Stats must never break the caller.
  }
}

export function recordRequest(ev: RequestEvent): void {
  appendLine(paths.events(), ev);
}

export function recordActivity(a: Omit<Activity, 'ts'> & { ts?: number }): void {
  const tag = process.env.GRUG_TAG;
  appendLine(paths.activity(), { ts: Date.now(), ...a, ...(tag && a.kind !== 'bench' ? { tag } : {}) });
}

function parseRows<T>(text: string, out: T[] = []): T[] {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip torn line */
    }
  }
  return out;
}

function readLines<T>(file: string, limit = 50000): T[] {
  const out: T[] = [];
  for (const f of [file + '.1', file]) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    parseRows(text, out);
  }
  return out.slice(-limit);
}

const TAIL_BYTES = 64 * 1024;
/** Up to this many rows are read from the end of the log; above it the whole log is read. */
const TAIL_LIMIT = 1000;

/** Rows from the end of one log file: the window grows until `enough` or the whole file is read. */
function tailRows<T>(file: string, enough: (rows: T[]) => boolean): T[] {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    for (let want = TAIL_BYTES; ; want *= 4) {
      const len = Math.min(size, want);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      // A window that starts mid-file starts mid-line: drop that first piece.
      const rows = parseRows<T>(len < size ? text.slice(text.indexOf('\n') + 1) : text);
      if (len >= size || enough(rows)) return rows;
    }
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

export function readRequests(): RequestEvent[] {
  return readLines<RequestEvent>(paths.events());
}

/**
 * The end of the request log, far enough back to hold every proxy row from `since` on. The log is in
 * writing order: a proxy row is written at its own time, a transcript row later, at `at`. One row
 * written before `since` means everything written from `since` on is behind it, so the read stops
 * there (a transcript row without `at`, from an older version, says nothing).
 */
export function readRequestsSince(since: number): RequestEvent[] {
  const written = (r: RequestEvent) => (r.source === 'transcript' ? (r.at ?? Infinity) : r.ts + 60000);
  const reached = (rows: RequestEvent[]) => rows.some((r) => written(r) < since);
  const cur = tailRows<RequestEvent>(paths.events(), reached);
  return reached(cur) ? cur : [...tailRows<RequestEvent>(paths.events() + '.1', reached), ...cur];
}

export function readActivity(limit = 5000): Activity[] {
  if (limit > TAIL_LIMIT) return readLines<Activity>(paths.activity(), limit);
  // Status lines ask for a few rows every couple of seconds: do not parse megabytes for them.
  const cur = tailRows<Activity>(paths.activity(), (r) => r.length >= limit);
  if (cur.length >= limit) return cur.slice(-limit);
  const old = tailRows<Activity>(paths.activity() + '.1', (r) => r.length >= limit - cur.length);
  return [...old, ...cur].slice(-limit);
}

export interface Summary {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  cacheSavedUsd: number;
  /** Cache savings on requests where grug added the breakpoints (client had none). */
  grugCacheSavedUsd: number;
  /** Trimmed/deduped tokens valued once at the request's input price (estimate). */
  trimSavedUsd: number;
  /** Smaller chat from auto-compaction: tokens not re-read, and their cache-read price. */
  ctxCutTokens: number;
  ctxCutUsd: number;
  /** Auto-compactions seen, and the sum of their models' input price per token (to charge what they cost). */
  compactions: number;
  compactionInputUsd: number;
  cacheHitRate: number;
  trimmedTokens: number;
  savedByKind: Record<string, number>;
  countByKind: Record<string, number>;
  byModel: Record<string, { requests: number; costUsd: number }>;
  byDay: Array<{ day: string; costUsd: number; savedUsd: number; requests: number }>;
  fallbacks: number;
}

/** A resumed or forked transcript repeats earlier replies. Proxy rows are never repeats. */
function uniqueReplies(reqs: RequestEvent[]): RequestEvent[] {
  const seen = new Set<string>();
  return reqs.filter((r) => {
    // Rows logged before ids were stored: same time, model and full usage is the same reply.
    const key = r.id || (r.source === 'transcript' ? `${r.ts}|${r.model}|${JSON.stringify(r.usage)}` : '');
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** `input`: logs the caller already read, so several windows cost one read. */
export function summarize(sinceMs = 0, input?: { requests: RequestEvent[]; activity: Activity[] }): Summary {
  const reqs = uniqueReplies((input ? input.requests : readRequests()).filter((r) => r.ts >= sinceMs && !r.tag));
  const acts = (input ? input.activity : readActivity(50000)).filter((a) => a.ts >= sinceMs && !a.tag);
  const s: Summary = {
    requests: reqs.length,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    cacheSavedUsd: 0,
    grugCacheSavedUsd: 0,
    trimSavedUsd: 0,
    ctxCutTokens: 0,
    ctxCutUsd: 0,
    compactions: 0,
    compactionInputUsd: 0,
    cacheHitRate: 0,
    trimmedTokens: 0,
    savedByKind: {},
    countByKind: {},
    byModel: {},
    byDay: [],
    fallbacks: 0
  };
  const days = new Map<string, { costUsd: number; savedUsd: number; requests: number }>();
  for (const r of reqs) {
    const u = r.usage || {};
    s.inputTokens += u.input_tokens || 0;
    s.outputTokens += u.output_tokens || 0;
    s.cacheReadTokens += u.cache_read_input_tokens || 0;
    s.cacheWriteTokens += u.cache_creation_input_tokens || 0;
    const cost = costOf(r.model, u);
    const saved = cacheSavingsOf(r.model, u);
    s.costUsd += cost;
    s.cacheSavedUsd += saved;
    s.trimmedTokens += r.trimmedTokens || 0;
    if (r.cacheBreakpointsAdded > 0) s.grugCacheSavedUsd += saved;
    const price = priceFor(r.model, promptTokensOf(u)).input;
    s.trimSavedUsd += ((r.trimmedTokens || 0) * price) / 1e6;
    if (r.compaction) {
      s.compactions++;
      s.compactionInputUsd += price / 1e6;
    }
    if (r.ctxCutTokens) {
      s.ctxCutTokens += r.ctxCutTokens;
      s.ctxCutUsd += (r.ctxCutTokens * price * cacheReadMult(r.model)) / 1e6;
    }
    if (r.fallback) s.fallbacks++;
    const m = (s.byModel[r.model || 'unknown'] ||= { requests: 0, costUsd: 0 });
    m.requests++;
    m.costUsd += cost;
    const day = new Date(r.ts).toISOString().slice(0, 10);
    const d = days.get(day) || { costUsd: 0, savedUsd: 0, requests: 0 };
    d.costUsd += cost;
    d.savedUsd += saved;
    d.requests++;
    days.set(day, d);
  }
  const totalIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  s.cacheHitRate = totalIn > 0 ? s.cacheReadTokens / totalIn : 0;
  for (const a of acts) {
    s.countByKind[a.kind] = (s.countByKind[a.kind] || 0) + 1;
    if (a.tokens) s.savedByKind[a.kind] = (s.savedByKind[a.kind] || 0) + a.tokens;
  }
  s.byDay = [...days.entries()].sort().map(([day, v]) => ({ day, ...v }));
  return s;
}

/**
 * Is Claude Code's traffic actually reaching the proxy? Hook sessions leave a buffer file per
 * session; proxied API calls land in events.jsonl. Sessions but zero calls = something else
 * (another proxy tool, an app-level setting) points Claude Code elsewhere.
 */
export function trafficCheck(sinceMs = Date.now() - 24 * 3600 * 1000): { sessions: number; requests: number; metered: number } {
  let sessions = 0;
  try {
    for (const f of fs.readdirSync(paths.sessions())) {
      try {
        if (fs.statSync(nodePath.join(paths.sessions(), f)).mtimeMs >= sinceMs) sessions++;
      } catch {
        /* vanished */
      }
    }
  } catch {
    /* no sessions yet */
  }
  const reqs = readRequestsSince(sinceMs).filter((r) => r.ts >= sinceMs && !r.tag); // the end of the log, not 15 MB of it
  const metered = reqs.filter((r) => r.source === 'transcript').length;
  return { sessions, requests: reqs.length - metered, metered };
}
