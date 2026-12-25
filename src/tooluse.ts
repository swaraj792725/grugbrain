/**
 * Tool definitions a project re-reads on every reply without calling them, and which of them to put
 * behind tool search.
 *
 * Measured 2026-12-25 (Claude Code 2.1.358, desktop Code tab, this repo): one request carries ~65 tool
 * definitions, ~110k chars (~27k tokens) of them inline: the iOS simulator tool 9.4k chars, the browser
 * pane ~25k, artifacts ~20k, Workflow 5.9k, ScheduleWakeup 4.6k. Most are never called in a given
 * project, yet they are re-read with every reply. The plugin API's `tool.describe` hook can answer
 * `isDeferred: true`: the tool's name stays listed, its definition leaves every request, and a call costs
 * one extra reply to load it through ToolSearch (mock run: 12 -> 8 tools sent; the deferred ones still
 * loaded and ran).
 *
 * This file keeps a small per-project index of real use (`~/.grug/tooluse.json`, read incrementally like
 * floor.ts) and decides. The unit is a segment: the stretch of one chat between two compactions, because
 * a tool loaded through ToolSearch is gone again after a compaction. A group (one MCP server's tools
 * together, a built-in alone) is deferred when the share of segments that use it is clearly below the
 * point where the extra replies would cost more than the re-reading saved.
 *
 * Deferral only: nothing is removed, the model can always load a tool again. A fixed core is never touched.
 * Backtest on 41 desktop sessions / 32,844 replies (rule fitted on earlier days, scored on later ones):
 * about 7.7% of all context read, 16 extra replies.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { loadConfig, paths, readJson, userHome, writeJsonAtomic } from './config.js';
import { CACHE_WRITE_1H_MULT, cacheReadMult, priceFor } from './tokens.js';
import { toolSearchForced } from './toolsearch.js';

const SCAN_VERSION = 1;
const DAY = 86400000;
/** Segments older than this no longer say how a project uses its tools. */
const KEEP_MS = 14 * DAY;
/** A tool not seen in any request or tool listing for this long is forgotten. */
const TOOL_KEEP_MS = 30 * DAY;
/** A group first seen more recently than this is too new to judge. */
const NEW_MS = 5 * DAY;
const SAVED_KEEP_DAYS = 35;
const MAX_READ = 16 * 1024 * 1024;
/** One full pass reads at most this much; the rest waits for the next pass (newest transcripts first). */
const PASS_BYTES = 96 * 1024 * 1024;
/** Groups smaller than this are not worth an extra reply. */
const MIN_CHARS = 400;
/** Defer only when the measured use is below this share of the break-even point. */
const SAFETY = 0.5;
/** A thin project leans on all projects together: weight = segments / (segments + SHRINK). */
const SHRINK = 8;
const DEFAULT_REPLIES = 46;
const DEFAULT_CTX = 165000;
/** Output tokens of the extra reply that calls ToolSearch. */
const SEARCH_OUT_TOKENS = 90;
const DEFAULT_MODEL = 'claude-opus-5-5';

/** Never deferred: the tools every turn leans on, and the ones a person's answer or a permission rides on. */
const CORE = new Set([
  'ToolSearch',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'BashOutput',
  'KillShell',
  'Grep',
  'Glob',
  'Agent',
  'Skill',
  'AskUserQuestion',
  'SubagentHandback',
  'StructuredOutput',
  'DeferredToolPlaceholder',
  'advisor',
  'SendUserFile',
  'ExitPlanMode',
  'EnterPlanMode'
]);
const CORE_PREFIX = ['Task', 'Todo', 'mcp__ccd_turn__'];

/** `keep` holds exact names, group names, or a prefix ending in `*`. */
export function neverDefer(name: string, keep: string[] = []): boolean {
  if (CORE.has(name) || CORE_PREFIX.some((p) => name.startsWith(p))) return true;
  const group = toolGroup(name);
  return keep.some((k) => (k.endsWith('*') ? name.startsWith(k.slice(0, -1)) : k === name || k === group));
}

/** An MCP server's tools stand or fall together (`mcp__<server>`); a built-in is its own group. */
export function toolGroup(name: string): string {
  const m = /^(mcp__.+?)__/.exec(name);
  return m ? m[1] : name;
}

/** One stretch between compactions: start, replies, summed context, groups used on the main chain. */
interface Seg {
  t: number;
  n: number;
  ctx: number;
  g: string[];
  /** deferred tools loaded again in this segment (they are back in the context until the next compaction) */
  l?: string[];
}

interface FileState {
  o: number;
  v: number;
  at: number;
  cwd: string;
  ep?: string;
  model?: string;
  /** id of the last reply counted: one reply spans several transcript lines */
  id?: string;
  segs: Seg[];
  cur?: Seg;
  /** planned tools that the newest request of this chat really left out, and their tokens */
  cut?: string[];
  cutTokens?: number;
  /** when that request was sent */
  shapeAt?: number;
  /** planned tools this chat lists as deferred (name seen in a deferred-tools listing) */
  listed?: string[];
  /** per day: [replies while tools were left out, read-token units saved net of the extra replies] */
  saved?: Record<string, [number, number]>;
}

/** name -> [chars of the definition, first seen inline, last seen at all] */
type ToolTable = Record<string, [number, number, number]>;

interface Db {
  v: number;
  files: Record<string, FileState>;
  tools: Record<string, ToolTable>;
  plans: Record<string, { at: number; tools: string[] }>;
}

const dbFile = () => path.join(paths.home(), 'tooluse.json');

function loadDb(): Db {
  const r = readJson<Db>(dbFile());
  const d = r.ok && r.value && r.value.v === SCAN_VERSION && typeof r.value.files === 'object' ? r.value : null;
  return d ? { v: SCAN_VERSION, files: d.files || {}, tools: d.tools || {}, plans: d.plans || {} } : { v: SCAN_VERSION, files: {}, tools: {}, plans: {} };
}

const isSdk = (ep: string | undefined) => (ep || '').startsWith('sdk');
const dayOf = (ts: number) => String(Math.floor(ts / DAY));

/** What one written token and one ToolSearch reply cost, in cache-read tokens of this model. */
function units(model: string | undefined, ctx: number): { write: number; search: number } {
  const read = cacheReadMult(model) || 0.1;
  const price = priceFor(model, ctx);
  return { write: CACHE_WRITE_1H_MULT / read, search: (SEARCH_OUT_TOKENS * price.output) / (price.input * read || 1) };
}

/** The share of segments using a group below which deferring it pays (before the safety factor). */
export function breakEven(tokens: number, replies: number, ctx: number, model?: string): number {
  if (tokens <= 0 || replies <= 0) return 0;
  const u = units(model, ctx);
  return Math.min(1, (replies * tokens) / ((replies / 2 + u.write) * tokens + ctx + u.search));
}

function sizeOf(table: ToolTable | undefined, names: string[]): number {
  let chars = 0;
  for (const n of names) chars += table?.[n]?.[0] || 0;
  return chars / 4;
}

function scanFile(db: Db, file: string, budget: { left: number }): boolean {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return false;
  }
  let st = db.files[file];
  if (!st || st.v !== SCAN_VERSION || size < st.o) st = { o: 0, v: SCAN_VERSION, at: 0, cwd: '', segs: [] };
  db.files[file] = st;
  if (size === st.o) return false;
  // `claude -p` runs are one-shot and carry a different tool set: they say nothing about a chat.
  if (isSdk(st.ep)) {
    st.o = size;
    return true;
  }
  // A first look at a big old transcript: its tail is enough.
  if (st.o === 0 && size > MAX_READ) st.o = size - MAX_READ;
  const len = Math.min(size - st.o, MAX_READ, Math.max(0, budget.left));
  if (len <= 0) return false;
  budget.left -= len;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, st.o);
  } finally {
    fs.closeSync(fd);
  }
  const lastNl = buf.lastIndexOf(10);
  if (lastNl < 0) {
    // one line longer than the read: step over it rather than stall on it forever
    if (len === MAX_READ) st.o += len;
    return len === MAX_READ;
  }
  const text = buf.toString('utf8', 0, lastNl);
  st.o += lastNl + 1;
  st.at = Date.now();

  let shape: { t: number; tools: any[] } | null = null;
  const deferredSeen = new Set<string>();
  for (const line of text.split('\n')) {
    const isShape = line.startsWith('{"type":"api-request-shape"');
    const isReply = !isShape && line.includes('"type":"assistant"') && line.includes('"usage"');
    const isBoundary = !isShape && !isReply && line.includes('"compact_boundary"');
    const isListing = !isShape && !isReply && line.includes('"deferred_tools_delta"');
    if (!isShape && !isReply && !isBoundary && !isListing) {
      // the first rows of a chat name its folder and how it was started
      if ((!st.cwd || !st.ep) && line.length < 20000 && line.includes('"cwd"')) noteOrigin(st, safeParse(line));
      continue;
    }
    const e = safeParse(line);
    if (!e) continue;
    noteOrigin(st, e);
    const ts = Date.parse(e.timestamp) || Date.now();
    if (isShape) {
      if (Array.isArray(e.shape?.tools)) shape = { t: ts, tools: e.shape.tools };
      continue;
    }
    if (e.isSidechain) continue;
    if (isBoundary) {
      if (e.type === 'system' && e.subtype === 'compact_boundary' && st.cur) {
        st.segs.push(st.cur);
        st.cur = undefined;
      }
      continue;
    }
    if (isListing) {
      const a = e.type === 'attachment' && e.attachment?.type === 'deferred_tools_delta' ? e.attachment : null;
      for (const n of Array.isArray(a?.addedNames) ? a.addedNames : []) if (typeof n === 'string') deferredSeen.add(n);
      continue;
    }
    if (e.type !== 'assistant' || e.isApiErrorMessage) continue;
    const m = e.message;
    const u = m?.usage;
    const ctx = u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0;
    if (ctx <= 0) continue;
    if (typeof m.model === 'string' && !m.model.startsWith('<')) st.model = m.model;
    const cur = (st.cur ||= { t: ts, n: 0, ctx: 0, g: [] });
    const fresh = m.id !== st.id;
    if (fresh) {
      st.id = m.id;
      cur.n++;
      cur.ctx += ctx;
    }
    const used: string[] = [];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue;
      used.push(b.name);
      const g = toolGroup(b.name);
      if (!cur.g.includes(g)) cur.g.push(g);
    }
    creditReply(db, st, cur, ts, ctx, used, fresh);
  }

  if (isSdk(st.ep)) {
    Object.assign(st, { o: size, segs: [], cur: undefined, cut: undefined, cutTokens: undefined, saved: undefined, listed: undefined });
    return true;
  }
  if (st.cwd) {
    const table = (db.tools[st.cwd] ||= {});
    const planned = db.plans[st.cwd]?.tools || [];
    for (const n of deferredSeen) {
      if (table[n]) table[n][2] = Math.max(table[n][2], st.at);
      if (planned.includes(n) && !(st.listed ||= []).includes(n)) st.listed.push(n);
    }
    if (shape) noteShape(st, table, planned, shape);
  }
  const cut = Date.now() - KEEP_MS;
  st.segs = st.segs.filter((s) => s.t > cut).slice(-400);
  const oldest = Math.floor(Date.now() / DAY) - SAVED_KEEP_DAYS;
  for (const d of Object.keys(st.saved || {})) if (Number(d) < oldest) delete st.saved![d];
  return true;
}

function safeParse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function noteOrigin(st: FileState, e: any): void {
  if (!st.cwd && typeof e?.cwd === 'string') st.cwd = e.cwd;
  if (!st.ep && typeof e?.entrypoint === 'string') st.ep = e.entrypoint;
}

/** The newest request of a chat: which tools it carried inline, and which planned ones it left out. */
function noteShape(st: FileState, table: ToolTable, planned: string[], shape: { t: number; tools: any[] }): void {
  const inline = new Set<string>();
  const loaded = new Set<string>();
  for (const t of shape.tools) {
    if (!t || typeof t.name !== 'string') continue;
    const chars = JSON.stringify(t).length;
    if (t.defer_loading) {
      loaded.add(t.name);
      // a deferred tool that was loaded: still there, and its size is current
      if (table[t.name]) table[t.name] = [chars, table[t.name][1], Math.max(table[t.name][2], shape.t)];
      continue;
    }
    inline.add(t.name);
    const had = table[t.name];
    table[t.name] = [chars, had ? Math.min(had[1], shape.t) : shape.t, Math.max(had?.[2] || 0, shape.t)];
  }
  // Left out by the plan = planned, known, not inline, and this chat lists it as deferred (or loaded it).
  const cut = planned.filter((n) => table[n] && !inline.has(n) && (loaded.has(n) || (st.listed || []).includes(n)));
  st.cut = cut.length ? cut : undefined;
  st.cutTokens = cut.length ? Math.round(sizeOf(table, cut)) : undefined;
  st.shapeAt = shape.t;
}

/** Book one reply of a chat whose requests leave planned tools out: the saving, and the cost of loading one back. */
function creditReply(db: Db, st: FileState, cur: Seg, ts: number, ctx: number, used: string[], fresh: boolean): void {
  if (!st.cut?.length || !st.cutTokens) return;
  const table = db.tools[st.cwd];
  const back = (cur.l ||= []);
  const row = ((st.saved ||= {})[dayOf(ts)] ||= [0, 0]);
  if (fresh) {
    row[0]++;
    row[1] += Math.max(0, st.cutTokens - sizeOf(table, back));
  }
  const newly = [...new Set(used.filter((n) => st.cut!.includes(n) && !back.includes(n)))];
  if (!newly.length) return;
  const u = units(st.model, ctx);
  row[1] -= ctx + u.search + u.write * sizeOf(table, newly);
  back.push(...newly);
}

function transcriptsSince(cutoff: number): { file: string; mtime: number }[] {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), '.claude'), 'projects');
  const out: { file: string; mtime: number }[] = [];
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(root, d, f);
      try {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime >= cutoff) out.push({ file: full, mtime });
      } catch {
        /* gone */
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Read the new bytes of the given transcripts (default: every one touched in the last 14 days, newest
 * first, at most `maxBytes` per call). `more` = the pass stopped at its limit and another one is due.
 */
export function updateToolUse(files?: (string | undefined)[], opts: { now?: number; maxBytes?: number } = {}): { files: number; more: boolean } {
  const now = opts.now ?? Date.now();
  const db = loadDb();
  const budget = { left: opts.maxBytes ?? PASS_BYTES };
  const list = files ? (files.filter(Boolean) as string[]) : transcriptsSince(now - KEEP_MS).map((x) => x.file);
  let touched = 0;
  let more = false;
  for (const f of list) {
    if (budget.left <= 0) {
      more = true;
      break;
    }
    try {
      if (scanFile(db, f, budget)) touched++;
      // a file bigger than one read still has bytes waiting
      const st = db.files[f];
      if (st && fs.statSync(f).size > st.o) more = true;
    } catch {
      /* unreadable: next time */
    }
  }
  if (!files) touched += prune(db, now);
  if (touched) save(db);
  return { files: touched, more };
}

function prune(db: Db, now: number): number {
  let n = 0;
  for (const [file, st] of Object.entries(db.files)) {
    if (st.at > now - (SAVED_KEEP_DAYS + 10) * DAY) continue;
    delete db.files[file];
    n++;
  }
  for (const [cwd, table] of Object.entries(db.tools)) {
    const planned = db.plans[cwd]?.tools || [];
    for (const [name, row] of Object.entries(table)) {
      // A deferred tool no chat ever loads is seen only in tool listings; the plan itself keeps it known.
      if (row[2] > now - TOOL_KEEP_MS || planned.includes(name)) continue;
      delete table[name];
      n++;
    }
    if (!Object.keys(table).length) delete db.tools[cwd];
  }
  for (const [cwd, plan] of Object.entries(db.plans)) {
    if (db.tools[cwd] && plan.at > now - TOOL_KEEP_MS) continue;
    delete db.plans[cwd];
    n++;
  }
  return n;
}

function save(db: Db): void {
  try {
    writeJsonAtomic(dbFile(), db);
  } catch {
    /* read-only home: decide from what is in memory */
  }
}

export interface DeferGroup {
  group: string;
  tools: string[];
  /** tokens of the group's definitions */
  tokens: number;
  /** estimated share of segments that use the group */
  p: number;
  /** defer below this share */
  bar: number;
  /** this project's segments in the window, and how many used the group */
  segs: number;
  used: number;
  defer: boolean;
  /** why it stays, when it does */
  why?: 'core' | 'kept' | 'small' | 'new' | 'used';
}

export interface DeferPlan {
  /** exact tool names to put behind tool search */
  tools: string[];
  /** tokens those definitions take in every reply */
  tokens: number;
  /** tokens of all definitions the project's requests carry inline */
  inlineTokens: number;
  groups: DeferGroup[];
  /** what the decision stands on */
  basis: { segs: number; allSegs: number; replies: number; ctx: number; model: string };
  /** why there is no plan, when there is none */
  off?: 'off' | 'no tool search' | 'no data';
}

function segmentsOf(db: Db, now: number): { cwd: string; s: Seg }[] {
  const out: { cwd: string; s: Seg }[] = [];
  const cut = now - KEEP_MS;
  for (const st of Object.values(db.files)) {
    if (!st.cwd || isSdk(st.ep)) continue;
    for (const s of st.segs) if (s.t > cut && s.t <= now) out.push({ cwd: st.cwd, s });
    if (st.cur && st.cur.n > 0 && st.cur.t > cut && st.cur.t <= now) out.push({ cwd: st.cwd, s: st.cur });
  }
  return out;
}

function newestModel(db: Db, cwd: string): string {
  let best = '';
  let at = 0;
  for (const st of Object.values(db.files)) {
    if (st.cwd !== cwd || !st.model || st.at < at) continue;
    best = st.model;
    at = st.at;
  }
  return best || DEFAULT_MODEL;
}

/**
 * Which tools this project should keep behind tool search. Reads the index only (run `updateToolUse`
 * first for fresh numbers). `save` records the plan, so later requests can be checked against it.
 */
export function deferPlan(cwd: string, opts: { now?: number; model?: string; save?: boolean; force?: boolean } = {}): DeferPlan {
  const now = opts.now ?? Date.now();
  const cfg = loadConfig();
  const none = (off: DeferPlan['off'], extra: Partial<DeferPlan> = {}): DeferPlan => ({
    tools: [],
    tokens: 0,
    inlineTokens: 0,
    groups: [],
    basis: { segs: 0, allSegs: 0, replies: DEFAULT_REPLIES, ctx: DEFAULT_CTX, model: opts.model || DEFAULT_MODEL },
    off,
    ...extra
  });
  // The switches are not in the config type yet: read them loosely until they are wired in.
  const slim = (cfg.appSlim || {}) as { enabled?: boolean; tools?: 'auto' | boolean; keepTools?: unknown };
  const mode = slim.tools ?? 'auto';
  if (!slim.enabled || mode === false) return none('off');
  // Without tool search a deferred tool has no way back in; Claude Code ignores the hook's answer then.
  if (mode === 'auto' && !opts.force && !toolSearchForced()) return none('no tool search');
  const db = loadDb();
  const table = db.tools[cwd];
  if (!table || !Object.keys(table).length) return none('no data');

  const all = segmentsOf(db, now);
  const mine = all.filter((x) => x.cwd === cwd).map((x) => x.s);
  const sum = (xs: Seg[], f: (s: Seg) => number) => xs.reduce((n, s) => n + f(s), 0);
  const allSegs = all.map((x) => x.s);
  const w = mine.length / (mine.length + SHRINK);
  const mix = (own: number, shared: number, fallback: number) =>
    mine.length && allSegs.length ? w * own + (1 - w) * shared : allSegs.length ? shared : fallback;
  const repliesAll = sum(allSegs, (s) => s.n);
  const repliesMine = sum(mine, (s) => s.n);
  const replies = mix(repliesMine / Math.max(1, mine.length), repliesAll / Math.max(1, allSegs.length), DEFAULT_REPLIES);
  const ctx = mix(sum(mine, (s) => s.ctx) / Math.max(1, repliesMine), sum(allSegs, (s) => s.ctx) / Math.max(1, repliesAll), DEFAULT_CTX);
  const model = opts.model || newestModel(db, cwd);

  const keep = Array.isArray(slim.keepTools) ? slim.keepTools.filter((k): k is string => typeof k === 'string') : [];
  const before = new Set(db.plans[cwd]?.tools || []);
  const byGroup = new Map<string, string[]>();
  for (const name of Object.keys(table)) {
    const g = toolGroup(name);
    byGroup.set(g, [...(byGroup.get(g) || []), name]);
  }
  const groups: DeferGroup[] = [];
  let inlineTokens = 0;
  for (const [group, names] of byGroup) {
    names.sort();
    const tokens = Math.round(sizeOf(table, names));
    inlineTokens += tokens;
    const used = mine.filter((s) => s.g.includes(group)).length;
    const usedAll = allSegs.filter((s) => s.g.includes(group)).length;
    const shared = (usedAll + 0.5) / (allSegs.length + 1);
    const p = w * ((used + 0.5) / (mine.length + 1)) + (1 - w) * shared;
    const even = breakEven(tokens, replies, ctx, model);
    const wasDeferred = names.some((n) => before.has(n));
    // A group already deferred stays until its use reaches the break-even point itself: no flapping,
    // since every change of the tool list costs one cache write.
    const bar = wasDeferred ? even : SAFETY * even;
    const row: DeferGroup = { group, tools: names, tokens, p, bar, segs: mine.length, used, defer: false };
    if (names.some((n) => CORE.has(n) || CORE_PREFIX.some((c) => n.startsWith(c)))) row.why = 'core';
    else if (names.some((n) => neverDefer(n, keep))) row.why = 'kept';
    else if (tokens * 4 < MIN_CHARS) row.why = 'small';
    else if (!wasDeferred && Math.min(...names.map((n) => table[n][1])) > now - NEW_MS) row.why = 'new';
    else if (p >= bar) row.why = 'used';
    else row.defer = true;
    groups.push(row);
  }
  groups.sort((a, b) => Number(b.defer) - Number(a.defer) || b.tokens - a.tokens);
  const tools = groups.filter((g) => g.defer).flatMap((g) => g.tools);
  const plan: DeferPlan = {
    tools,
    tokens: groups.filter((g) => g.defer).reduce((n, g) => n + g.tokens, 0),
    inlineTokens,
    groups,
    basis: { segs: mine.length, allSegs: allSegs.length, replies: Math.round(replies), ctx: Math.round(ctx), model }
  };
  if (opts.save) {
    const old = db.plans[cwd];
    const same = old && old.tools.length === tools.length && old.tools.every((n) => tools.includes(n));
    if (!same) {
      db.plans[cwd] = { at: now, tools };
      // a planned tool stays known while the plan holds it
      for (const n of tools) if (table[n]) table[n][2] = Math.max(table[n][2], now);
      save(db);
    }
  }
  return plan;
}

export interface DeferEffect {
  /** tools the plan names for this project */
  planned: number;
  /** when the plan last changed */
  plannedAt: number;
  /** tools the newest chat's requests really leave out, and their tokens per reply */
  cut: number;
  cutTokens: number;
  /** when that request was sent (0 = no request seen since the plan) */
  seenAt: number;
}

/** Whether the newest chat in this project really sends fewer tool definitions. */
export function deferEffect(cwd: string): DeferEffect {
  const db = loadDb();
  const plan = db.plans[cwd];
  const out: DeferEffect = { planned: plan?.tools.length || 0, plannedAt: plan?.at || 0, cut: 0, cutTokens: 0, seenAt: 0 };
  for (const st of Object.values(db.files)) {
    if (st.cwd !== cwd || !st.shapeAt || st.shapeAt < out.plannedAt || st.shapeAt < out.seenAt) continue;
    out.seenAt = st.shapeAt;
    out.cut = st.cut?.length || 0;
    out.cutTokens = st.cutTokens || 0;
  }
  return out;
}

/**
 * What leaving tools out has saved since `sinceMs`: tokens not re-read, net of the extra replies that
 * loaded a tool back, priced at each chat's cache-read rate. Counted from the requests themselves.
 */
export function deferSaved(sinceMs = 0): { replies: number; tokens: number; usd: number } {
  const db = loadDb();
  const first = Math.floor(sinceMs / DAY);
  let replies = 0;
  let tokens = 0;
  let usd = 0;
  for (const st of Object.values(db.files)) {
    for (const [day, row] of Object.entries(st.saved || {})) {
      if (Number(day) < first) continue;
      replies += row[0];
      tokens += row[1];
      usd += (row[1] * priceFor(st.model).input * cacheReadMult(st.model)) / 1e6;
    }
  }
  return { replies, tokens: Math.round(tokens), usd };
}
