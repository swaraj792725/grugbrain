/**
 * Tool definitions the app's chats re-read on every reply without calling them, and which of them to
 * put behind tool search.
 *
 * Measured 2026-12-25 (Claude Code 2.1.358, desktop Code tab, this repo): one request carries ~65 tool
 * definitions, ~110k chars (~27k tokens) of them inline: the iOS simulator tool 9.4k chars, the browser
 * pane ~25k, artifacts ~20k, Workflow 5.9k, ScheduleWakeup 4.6k. Most are never called in a given
 * project, yet they are re-read with every reply. The plugin API's `tool.describe` hook can answer
 * `isDeferred: true`: the tool's name stays listed, its definition leaves every request, and a call costs
 * one extra reply to load it through ToolSearch (mock run: 12 -> 8 tools sent; the deferred ones still
 * loaded and ran).
 *
 * This file keeps a small index of real use (`~/.grug/tooluse.json`, read incrementally like floor.ts)
 * and decides ONE plan for all projects: the tool block is a prompt-cache prefix that chats in different
 * projects share (measured: new chats read the same 41k-53k cached tokens), so a plan per project would
 * give every project its own block and break that. For the same reason the plan changes rarely
 * (HOLD_MS), and a saving is credited only when a request proves the tools were left out.
 * The unit is a segment: the stretch of one chat between two compactions, because a tool loaded through
 * ToolSearch is gone again after a compaction. A group (one MCP server's tools together, a built-in
 * alone) is deferred when the share of segments that use it is clearly below the point where the extra
 * replies would cost more than the re-reading saved.
 *
 * Deferral only: nothing is removed, the model can always load a tool again. A fixed core is never touched.
 * Backtest of the earlier per-project version on 41 desktop sessions / 32,844 replies (fitted on earlier days,
 * scored on later ones): about 7.7% of all context read, 16 extra replies. Not re-run for the one global plan.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { loadConfig, paths, readJson, userHome, writeJsonAtomic } from './config.js';
import { CACHE_WRITE_1H_MULT, cacheReadMult, priceFor } from './tokens.js';
import { toolSearchOn } from './toolsearch.js';

const SCAN_VERSION = 3;
const DAY = 86400000;
const HOUR = 3600000;
/** Segments older than this no longer say how tools are used. */
const KEEP_MS = 14 * DAY;
/** A tool not seen in any request or tool listing for this long is forgotten. */
const TOOL_KEEP_MS = 30 * DAY;
/** A group first seen more recently than this is too new to judge. */
const NEW_MS = 5 * DAY;
/** A stored plan stays as it is this long: every change of the tool list re-writes the shared cache. */
const HOLD_MS = 3 * DAY;
/** A tool the app itself deferred this recently is left to the app. */
const MIXED_MS = 14 * DAY;
/** A definition counts as sent today when a request carried it within this long of the newest request seen. */
const RECENT_MS = 7 * DAY;
/** A planned tool is part of today's figure when some chat listed it within this long of the newest request seen. */
const LIVE_MS = DAY;
const SAVED_KEEP_DAYS = 35;
const MAX_READ = 16 * 1024 * 1024;
/** One pass reads at most this much (about 1-2 s on a busy laptop); the rest waits for the next pass, newest first. */
const PASS_BYTES = 24 * 1024 * 1024;
/** Groups smaller than this are not worth an extra reply. */
const MIN_CHARS = 400;
/** Defer only when the measured use is below this share of the break-even point. */
const SAFETY = 0.5;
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
  /** replies per model */
  m?: Record<string, number>;
}

interface FileState {
  o: number;
  v: number;
  at: number;
  ep?: string;
  model?: string;
  /** time of the reply that set `model` */
  modelAt?: number;
  /** id of the last reply counted: one reply spans several transcript lines */
  id?: string;
  segs: Seg[];
  cur?: Seg;
  /** the start of the current segment was not seen: it says nothing about use and earns nothing */
  part?: boolean;
  /** tools loaded through ToolSearch since the last reply */
  refs?: string[];
  /** tool names this chat lists as deferred */
  listed?: string[];
  /** planned tools that the newest request of this chat really left out, and their tokens */
  cut?: string[];
  cutTokens?: number;
  /** when that request was sent */
  shapeAt?: number;
  /** per UTC hour: [replies while tools were left out, read-token units saved net of the extra replies] */
  saved?: Record<string, [number, number]>;
}

/** name -> [chars of the definition, first seen inline, last seen at all, last seen inline, last deferred by the app]; times in ms, 0 = never */
type ToolTable = Record<string, [number, number, number, number, number]>;

interface Db {
  v: number;
  files: Record<string, FileState>;
  tools: ToolTable;
  /** `shared`: planned tools the app also defers by itself in some chats; left out, never credited */
  plan?: { at: number; tools: string[]; shared?: string[] };
  /** name -> when it left the stored plan: chats that loaded the old plan go on deferring it */
  dropped?: Record<string, number>;
  /** when a pass first read everything that was waiting: no plan from half the picture */
  full?: number;
}

const dbFile = () => path.join(paths.home(), 'tooluse.json');

function loadDb(): Db {
  const r = readJson<Db>(dbFile());
  const raw: any = r.ok && r.value && typeof r.value === 'object' ? r.value : null;
  const db: Db = { v: SCAN_VERSION, files: {}, tools: {} };
  // The plan outlives a change of the index format: the app goes on deferring by it, and a scan that had
  // forgotten it would take those tools for ones the app defers by itself.
  takePlan(db, raw);
  const d: any = raw && raw.v === SCAN_VERSION && raw.files && typeof raw.files === 'object' ? raw : null;
  if (!d) return db;
  // damaged entries are dropped, not trusted
  for (const [file, st] of Object.entries<any>(d.files || {})) if (st && Array.isArray(st.segs)) db.files[file] = st;
  for (const [name, row] of Object.entries<any>(d.tools || {})) if (!unsafeName(name) && Array.isArray(row) && row.length === 5) db.tools[name] = row as ToolTable[string];
  if (typeof d.full === 'number') db.full = d.full;
  return db;
}

/** Set `plan` and `dropped` to what the stored index `raw` says. */
function takePlan(db: Db, raw: any): void {
  delete db.plan;
  delete db.dropped;
  if (raw?.plan && Array.isArray(raw.plan.tools) && typeof raw.plan.at === 'number') db.plan = { at: raw.plan.at, tools: names(raw.plan.tools), shared: names(raw.plan.shared) };
  for (const [name, at] of Object.entries<any>(raw?.dropped || {})) if (!unsafeName(name) && typeof at === 'number') (db.dropped ||= {})[name] = at;
}

/** Tool names come from transcripts: these would reach into the object itself. */
const unsafeName = (n: string) => n === '__proto__' || n === 'constructor' || n === 'prototype';
const rowOf = (table: ToolTable, name: string) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);
const names = (x: unknown): string[] => (Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string' && !unsafeName(n)) : []);
/**
 * Chats started outside the app (`claude -p`, a terminal) carry another tool set and defer on their
 * own: they say nothing about the app's chats.
 */
const isForeign = (ep: string | undefined) => !!ep && !ep.startsWith('claude-desktop');
const hourOf = (ts: number) => String(Math.floor(ts / HOUR));

/** Keep the record of names that left the stored plan: `left` just did, `planned` are in it again. */
function noteDropped(db: Db, left: string[], planned: string[], now: number): void {
  const dropped = (db.dropped ||= {});
  for (const n of left) dropped[n] = now;
  for (const n of planned) delete dropped[n];
  for (const [n, at] of Object.entries(dropped)) if (at <= now - MIXED_MS) delete dropped[n];
}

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

function sizeOf(table: ToolTable, list: string[]): number {
  let chars = 0;
  for (const n of list) chars += rowOf(table, n)?.[0] || 0;
  return chars / 4;
}

function scanFile(db: Db, file: string, budget: { left: number; cut?: boolean }, now: number): boolean {
  // a subagent has its own, smaller tool set
  if (/[\\/]subagents[\\/]/.test(file)) return false;
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return false;
  }
  let st = db.files[file];
  if (!st || st.v !== SCAN_VERSION || size < st.o) st = { o: 0, v: SCAN_VERSION, at: 0, segs: [] };
  if (size === st.o) return false;
  if (isForeign(st.ep)) {
    st.o = size;
    return true;
  }
  if (budget.left <= 0) {
    budget.cut = true;
    return false;
  }
  // only now: a file that was not read has no date, and prune would count it gone on every pass
  db.files[file] = st;
  // A first look at a big old transcript: its tail is enough.
  if (st.o === 0 && size > MAX_READ) {
    st.o = size - MAX_READ;
    st.part = true;
  }
  const most = Math.min(size - st.o, MAX_READ);
  let len = Math.min(most, budget.left);
  let buf = readAt(file, st.o, len);
  let lastNl = buf.lastIndexOf(10);
  // a line longer than what the budget has left: read it whole, or no pass ever gets past it
  if (lastNl < 0 && len < most) {
    len = most;
    buf = readAt(file, st.o, len);
    lastNl = buf.lastIndexOf(10);
  }
  budget.left -= len;
  if (len < size - st.o) budget.cut = true;
  if (lastNl < 0) {
    // one line longer than the read: step over it rather than stall on it forever.
    // A shorter one is half written: it waits for its newline.
    if (len === MAX_READ) st.o += len;
    return len === MAX_READ;
  }
  const text = buf.toString('utf8', 0, lastNl);
  st.o += lastNl + 1;
  st.at = now;
  // learned before any row is used: a request row names no entrypoint
  st.ep ||= /"entrypoint":"([a-z0-9_-]+)"/.exec(text)?.[1];

  if (!isForeign(st.ep)) {
    for (const line of text.split('\n')) {
      const isShape = line.startsWith('{"type":"api-request-shape"');
      if (!isShape && !line.includes('"usage"') && !line.includes('"compact_boundary"') && !line.includes('"deferred_tools_delta"') && !line.includes('"tool_reference"')) continue;
      const e = safeParse(line);
      if (!e) continue;
      const ts = Date.parse(e.timestamp) || now;
      if (isShape) {
        if (Array.isArray(e.shape?.tools)) noteShape(db, st, e.shape, ts);
      } else if (!e.isSidechain) noteRow(db, st, e, ts);
    }
  }

  if (isForeign(st.ep)) {
    Object.assign(st, { o: size, segs: [], cur: undefined, cut: undefined, cutTokens: undefined, shapeAt: undefined, saved: undefined, listed: undefined, refs: undefined });
    return true;
  }
  const cut = now - KEEP_MS;
  st.segs = st.segs.filter((s) => s.t > cut).slice(-400);
  const oldest = Math.floor((now - SAVED_KEEP_DAYS * DAY) / HOUR);
  for (const h of Object.keys(st.saved || {})) if (Number(h) < oldest) delete st.saved![h];
  return true;
}

function readAt(file: string, offset: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, offset);
  } finally {
    fs.closeSync(fd);
  }
  return buf;
}

function safeParse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const newSeg = (t: number): Seg => ({ t, n: 0, ctx: 0, g: [] });

/** One main-chain row: a compaction, a deferred-tools listing, a tool loaded through ToolSearch, or a reply. */
function noteRow(db: Db, st: FileState, e: any, ts: number): void {
  if (e.type === 'system' && e.subtype === 'compact_boundary') {
    if (st.cur?.n && !st.part) st.segs.push(st.cur);
    st.cur = undefined;
    st.part = undefined;
    st.refs = undefined;
    return;
  }
  if (e.type === 'attachment') {
    const a = e.attachment;
    if (a?.type !== 'deferred_tools_delta') return;
    const listed = new Set(st.listed || []);
    for (const n of names(a.addedNames)) {
      listed.add(n);
      const row = rowOf(db.tools, n);
      if (row) row[2] = Math.max(row[2], ts);
    }
    for (const n of names(a.removedNames)) listed.delete(n);
    st.listed = listed.size ? [...listed] : undefined;
    // the app put these definitions back by itself: nothing to charge, and nothing saved on them
    const back = [...names(a.readdedNames), ...names(a.surfacedNames), ...names(a.loadedBeforeSummaryNames)];
    if (back.length) {
      const cur = (st.cur ||= newSeg(ts));
      cur.l = [...new Set([...(cur.l || []), ...back])];
    }
    return;
  }
  const content = e.message?.content;
  if (e.type === 'user') {
    for (const b of Array.isArray(content) ? content : []) {
      if (b?.type !== 'tool_result' || !Array.isArray(b.content)) continue;
      const refs = names(b.content.map((c: any) => (c?.type === 'tool_reference' ? c.tool_name : null)));
      if (refs.length) st.refs = [...new Set([...(st.refs || []), ...refs])];
    }
    return;
  }
  if (e.type !== 'assistant' || e.isApiErrorMessage) return;
  const m = e.message;
  const u = m?.usage;
  const ctx = u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0;
  if (ctx <= 0) return;
  const model = typeof m.model === 'string' && !m.model.startsWith('<') && !unsafeName(m.model) ? (m.model as string) : '';
  if (model && model !== st.model) {
    st.model = model;
    st.modelAt = ts;
  }
  const cur = (st.cur ||= newSeg(ts));
  const fresh = !m.id || m.id !== st.id;
  if (fresh) {
    st.id = m.id;
    if (!cur.n) cur.t = ts;
    cur.n++;
    cur.ctx += ctx;
    if (st.model) {
      const by = (cur.m ||= {});
      by[st.model] = (by[st.model] || 0) + 1;
    }
  }
  const used: string[] = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (b?.type !== 'tool_use' || typeof b.name !== 'string' || unsafeName(b.name)) continue;
    used.push(b.name);
    const g = toolGroup(b.name);
    if (!cur.g.includes(g)) cur.g.push(g);
  }
  creditReply(db, st, cur, ts, ctx, used, fresh);
  st.refs = undefined;
}

/** One request of a chat: which tools it carried inline, and which planned ones it left out. */
function noteShape(db: Db, st: FileState, shape: { tools: any[] }, ts: number): void {
  const tools = shape.tools.filter((t) => t && typeof t.name === 'string' && !unsafeName(t.name));
  const planned = new Set(db.plan?.tools || []);
  const shared = new Set(db.plan?.shared || []);
  // Without ToolSearch tool search is off: everything is inline by force, nothing to learn. A planned
  // tool it carries is not being left out, so nothing may be credited after it either.
  if (!tools.some((t) => t.name === 'ToolSearch')) {
    if (tools.some((t) => planned.has(t.name) && !t.defer_loading)) st.cut = st.cutTokens = undefined;
    return;
  }
  const table = db.tools;
  const inline = new Set<string>();
  const declared = new Set<string>();
  for (const t of tools) {
    const chars = JSON.stringify(t).length;
    const row = rowOf(table, t.name) || (table[t.name] = [0, 0, 0, 0, 0]);
    // files are read newest first: an older request never overrides a newer size
    if (!row[0] || ts >= row[2]) row[0] = chars;
    row[2] = Math.max(row[2], ts);
    if (t.defer_loading) declared.add(t.name);
    else {
      inline.add(t.name);
      row[1] = row[1] ? Math.min(row[1], ts) : ts;
      row[3] = Math.max(row[3], ts);
    }
  }
  const deferred = new Set([...declared, ...(st.listed || [])]);
  // deferred here although no plan of ours says so: the app defers it by itself in some chats
  for (const n of deferred) {
    if (inline.has(n) || planned.has(n)) continue;
    const row = rowOf(table, n) || (table[n] = [0, 0, 0, 0, 0]);
    row[2] = Math.max(row[2], ts);
    // a name that just left the plan is still deferred by chats running the old one, not by the app
    const left = db.dropped && Object.prototype.hasOwnProperty.call(db.dropped, n) ? db.dropped[n] : undefined;
    if (left === undefined || ts - left >= MIXED_MS) row[4] = Math.max(row[4], ts);
  }
  // Left out = planned, known, not inline, and this chat lists it as deferred (or declares it).
  const left = [...planned].filter((n) => (rowOf(table, n)?.[0] || 0) > 0 && !inline.has(n) && deferred.has(n));
  // a planned tool the app still lists stays known
  for (const n of left) table[n][2] = Math.max(table[n][2], ts);
  // Left out by the plan, for certain: the app defers a shared one by itself now and then, so no saving is booked for it.
  const cut = left.filter((n) => !shared.has(n));
  st.cut = cut.length ? cut : undefined;
  st.cutTokens = cut.length ? Math.round(sizeOf(table, cut)) : undefined;
  st.shapeAt = ts;
}

/** Book one reply of a chat whose requests leave planned tools out: the saving, and the cost of loading one back. */
function creditReply(db: Db, st: FileState, cur: Seg, ts: number, ctx: number, used: string[], fresh: boolean): void {
  if (st.part || !st.cut?.length || !st.cutTokens) return;
  const back = (cur.l ||= []);
  const row = ((st.saved ||= {})[hourOf(ts)] ||= [0, 0]);
  const newly = [...new Set([...(st.refs || []), ...used])].filter((n) => st.cut!.includes(n) && !back.includes(n));
  if (newly.length) {
    const u = units(st.model, ctx);
    // one extra reply loaded them all; each definition is written into the cache
    row[1] -= ctx + u.search + u.write * sizeOf(db.tools, newly);
    back.push(...newly);
  }
  if (fresh) {
    row[0]++;
    row[1] += Math.max(0, st.cutTokens - sizeOf(db.tools, back.filter((n) => st.cut!.includes(n))));
  }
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
  const budget: { left: number; cut?: boolean } = { left: opts.maxBytes ?? PASS_BYTES };
  const list = files ? (files.filter(Boolean) as string[]) : transcriptsSince(now - KEEP_MS).map((x) => x.file);
  let touched = 0;
  for (const f of list) {
    try {
      if (scanFile(db, f, budget, now)) touched++;
    } catch {
      /* unreadable: next time */
    }
  }
  const more = !!budget.cut;
  if (!files) touched += prune(db, now);
  const nowFull = !files && !more && !db.full;
  if (nowFull) db.full = now;
  if (touched || nowFull) {
    // A scan takes seconds, and a new plan may have been stored meanwhile. The plan is not the scan's to
    // change, so the stored one is kept; a file that is missing or unreadable leaves the one in memory.
    const r = readJson<any>(dbFile());
    if (r.ok && r.value?.v === SCAN_VERSION) {
      takePlan(db, r.value);
      pruneDropped(db, now);
    }
    save(db);
  }
  return { files: touched, more };
}

/** Forgets old files and tools. The stored plan is never dropped, nor are the tools it names. */
function prune(db: Db, now: number): number {
  let n = 0;
  for (const [file, st] of Object.entries(db.files)) {
    if (st.at > now - (SAVED_KEEP_DAYS + 10) * DAY) continue;
    delete db.files[file];
    n++;
  }
  const planned = new Set(db.plan?.tools || []);
  for (const [name, row] of Object.entries(db.tools)) {
    if (row[2] > now - TOOL_KEEP_MS || planned.has(name)) continue;
    delete db.tools[name];
    n++;
  }
  return n + pruneDropped(db, now);
}

function pruneDropped(db: Db, now: number): number {
  let n = 0;
  for (const [name, at] of Object.entries(db.dropped || {})) {
    if (at > now - MIXED_MS) continue;
    delete db.dropped![name];
    n++;
  }
  return n;
}

const savedFile = () => path.join(paths.home(), 'tooluse-saved.json');

function save(db: Db): void {
  try {
    writeJsonAtomic(dbFile(), db);
    // The saving per hour, as a file of its own: the status line and the app's footer ask for it every few
    // seconds, and the index itself is megabytes.
    const hours: Record<string, [number, number, number]> = {};
    for (const st of Object.values(db.files)) {
      const rate = (priceFor(st.model).input * cacheReadMult(st.model)) / 1e6;
      for (const [hour, row] of Object.entries(st.saved || {})) {
        const h = (hours[hour] ||= [0, 0, 0]);
        h[0] += row[0];
        h[1] += row[1];
        h[2] += row[1] * rate;
      }
    }
    writeJsonAtomic(savedFile(), { v: SCAN_VERSION, hours });
  } catch {
    /* read-only home: decide from what is in memory */
  }
}

export interface DeferGroup {
  group: string;
  /** the group's tools the plan can act on: sent inline lately, or behind search by this plan */
  tools: string[];
  /** tokens of those definitions */
  tokens: number;
  /** estimated share of segments that use the group */
  p: number;
  /** defer below this share */
  bar: number;
  /** segments in the window, and how many used the group */
  segs: number;
  used: number;
  defer: boolean;
  /** why it stays, when it does */
  why?: 'core' | 'kept' | 'held' | 'small' | 'new' | 'used';
}

export interface DeferPlan {
  /** exact tool names to put behind tool search (with `off` set: the stored plan, which stands) */
  tools: string[];
  /** those of them the app also defers by itself in some chats: left out, but never booked as a saving */
  shared: string[];
  /** tokens the planned definitions take in a reply that carries them all */
  tokens: number;
  /** the share of `tokens` that belongs to `shared` */
  sharedTokens: number;
  /** the share of `tokens` in tools some chat still listed in the last day of requests: what a chat of today can carry */
  liveTokens: number;
  /** tokens of all definitions the requests carry inline */
  inlineTokens: number;
  groups: DeferGroup[];
  /** what the decision stands on */
  basis: { segs: number; replies: number; ctx: number; model: string };
  /** why no decision was taken this time */
  off?: 'off' | 'no tool search' | 'still reading' | 'no data';
}

function segmentsOf(db: Db, now: number): Seg[] {
  const out: Seg[] = [];
  const cut = now - KEEP_MS;
  for (const st of Object.values(db.files)) {
    if (isForeign(st.ep)) continue;
    for (const s of st.segs) if (s.t > cut && s.t <= now) out.push(s);
    if (st.cur && !st.part && st.cur.n > 0 && st.cur.t > cut && st.cur.t <= now) out.push(st.cur);
  }
  return out;
}

/** The model most replies in the window came from: one side chat on another model must not set the price. */
function mainModel(segs: Seg[]): string {
  const replies = new Map<string, number>();
  for (const s of segs) for (const [model, n] of Object.entries(s.m || {})) replies.set(model, (replies.get(model) || 0) + n);
  return [...replies].sort((a, b) => b[1] - a[1])[0]?.[0] || DEFAULT_MODEL;
}

/**
 * Which tools the app should keep behind tool search. Reads the index only (run `updateToolUse`
 * first for fresh numbers). `save` records the plan, so later requests can be checked against it.
 */
export function deferPlan(opts: { now?: number; model?: string; save?: boolean; force?: boolean } = {}): DeferPlan {
  const now = opts.now ?? Date.now();
  const cfg = loadConfig();
  const none = (off: DeferPlan['off'], tools: string[] = []): DeferPlan => ({
    tools,
    shared: [],
    tokens: 0,
    sharedTokens: 0,
    liveTokens: 0,
    inlineTokens: 0,
    groups: [],
    basis: { segs: 0, replies: DEFAULT_REPLIES, ctx: DEFAULT_CTX, model: opts.model || DEFAULT_MODEL },
    off
  });
  const slim = cfg.appSlim;
  if (!slim?.enabled || !slim.tools) {
    // switched off by the user: a stored plan no longer says what the requests carry
    if (opts.save) {
      const db = loadDb();
      if (db.plan) {
        noteDropped(db, db.plan.tools, [], now);
        delete db.plan;
        save(db);
      }
    }
    return none('off');
  }
  const db = loadDb();
  // From here a doubt is no decision: the stored plan stands. This process may simply not see tool search
  // (a service or a terminal has another environment than the app), or the index is half read; emptying the
  // plan for that would change the tool list of every new chat, and change it back an hour later.
  const stored = db.plan?.tools || [];
  // Without tool search a deferred tool has no way back in; Claude Code ignores the hook's answer then.
  if (!opts.force && !toolSearchOn()) return none('no tool search', stored);
  if (!db.full && !opts.force) return none('still reading', stored);
  const table = db.tools;
  if (!Object.keys(table).length) return none('no data', stored);

  const segs = segmentsOf(db, now);
  const total = segs.reduce((n, s) => n + s.n, 0);
  const replies = segs.length ? total / segs.length : DEFAULT_REPLIES;
  const ctx = total ? segs.reduce((n, s) => n + s.ctx, 0) / total : DEFAULT_CTX;
  const model = opts.model || mainModel(segs);

  const keep = String(slim.keepTools || '').split(',').map((k) => k.trim()).filter(Boolean);
  const before = new Set(stored);
  const sharedBefore = new Set(db.plan?.shared || []);
  const sharedNow = new Set<string>();
  const held = !!db.plan && now - db.plan.at < HOLD_MS;
  // "Lately" counts from the newest request seen (the newest inline sighting of anything), not from today:
  // after two weeks away nothing was sent, and nothing may leave the plan for that.
  let latest = 0;
  for (const row of Object.values(table)) if (row[3] > latest && row[3] <= now) latest = row[3];
  const recent = latest - RECENT_MS;
  const byGroup = new Map<string, string[]>();
  for (const name of Object.keys(table)) {
    const g = toolGroup(name);
    byGroup.set(g, [...(byGroup.get(g) || []), name]);
  }
  const groups: DeferGroup[] = [];
  let inlineTokens = 0;
  for (const [group, list] of byGroup) {
    list.sort();
    // Sent inline lately. A definition the app defers by itself has nothing to leave out, and one the app has
    // dropped (Artifact, 9k tokens, gone since 2.1.347) must not be counted as a saving.
    const inline = list.filter((n) => table[n][0] > 0 && table[n][3] > recent);
    // Behind search by this plan already, and the app still lists it.
    const ours = list.filter((n) => before.has(n) && table[n][2] > recent);
    // Deferred in some chat with no plan of ours behind it: the app leaves it out by itself now and then (a
    // server that connected late, say). It can go behind search for good, but who left it out cannot be told
    // afterwards, so it is marked shared and never booked as a saving.
    for (const n of inline) if (!before.has(n) && table[n][4] > now - MIXED_MS) sharedNow.add(n);
    for (const n of ours) if (sharedBefore.has(n)) sharedNow.add(n);
    const sized = [...new Set([...inline, ...ours])].sort();
    if (!sized.length) continue;
    const tokens = Math.round(sizeOf(table, sized));
    inlineTokens += tokens;
    const used = segs.filter((s) => s.g.includes(group)).length;
    const p = (used + 0.5) / (segs.length + 1);
    const even = breakEven(tokens, replies, ctx, model);
    const wasDeferred = ours.length > 0;
    // A group already deferred stays until its use reaches the break-even point itself: no flapping,
    // since every change of the tool list costs one cache write.
    const bar = wasDeferred ? even : SAFETY * even;
    const row: DeferGroup = { group, tools: sized, tokens, p, bar, segs: segs.length, used, defer: false };
    if (list.some((n) => CORE.has(n) || CORE_PREFIX.some((c) => n.startsWith(c)))) row.why = 'core';
    else if (list.some((n) => neverDefer(n, keep))) row.why = 'kept';
    else if (held) {
      // the set does not move while the plan is held, in either direction
      if (wasDeferred) {
        row.defer = true;
        row.tools = ours;
        row.tokens = Math.round(sizeOf(table, ours));
      } else row.why = 'held';
    } else if (!wasDeferred && tokens * 4 < MIN_CHARS) row.why = 'small';
    else if (!wasDeferred && Math.min(...sized.map((n) => table[n][1] || Infinity)) > now - NEW_MS) row.why = 'new';
    else if (p >= bar) row.why = 'used';
    else row.defer = true;
    groups.push(row);
  }
  groups.sort((a, b) => Number(b.defer) - Number(a.defer) || b.tokens - a.tokens);
  const tools = groups.filter((g) => g.defer).flatMap((g) => g.tools);
  const shared = tools.filter((n) => sharedNow.has(n));
  // A tool only an old, resumed chat still lists (Artifact: gone from new requests) keeps its place in the plan
  // for RECENT_MS, so that chat still gets it deferred, but it is no part of what a chat of today carries.
  let seen = 0;
  for (const row of Object.values(table)) if (row[2] > seen && row[2] <= now) seen = row[2];
  const live = tools.filter((n) => table[n][2] > seen - LIVE_MS);
  const plan: DeferPlan = {
    tools,
    shared,
    tokens: groups.filter((g) => g.defer).reduce((n, g) => n + g.tokens, 0),
    sharedTokens: Math.round(sizeOf(table, shared)),
    liveTokens: Math.round(sizeOf(table, live)),
    inlineTokens,
    groups,
    basis: { segs: segs.length, replies: Math.round(replies), ctx: Math.round(ctx), model }
  };
  if (opts.save) {
    const old = db.plan?.tools || [];
    const want = new Set(tools);
    // the same set keeps its date, or the hold would never run out
    if (old.length !== want.size || !old.every((n) => want.has(n))) {
      noteDropped(db, old.filter((n) => !want.has(n)), tools, now);
      db.plan = { at: now, tools, shared };
      // a planned tool stays known while the plan holds it
      for (const n of tools) table[n][2] = Math.max(table[n][2], now);
      save(db);
    }
  }
  return plan;
}

export interface DeferEffect {
  /** tools the plan names */
  planned: number;
  /** when the plan last changed */
  plannedAt: number;
  /** tools the newest chat's requests really leave out, and their tokens per reply */
  cut: number;
  cutTokens: number;
  /** when that request was sent (0 = no request seen since the plan) */
  seenAt: number;
}

/** Whether the newest chat really sends fewer tool definitions. */
export function deferEffect(): DeferEffect {
  const db = loadDb();
  const out: DeferEffect = { planned: db.plan?.tools.length || 0, plannedAt: db.plan?.at || 0, cut: 0, cutTokens: 0, seenAt: 0 };
  for (const st of Object.values(db.files)) {
    if (!st.shapeAt || st.shapeAt < out.plannedAt || st.shapeAt < out.seenAt) continue;
    out.seenAt = st.shapeAt;
    out.cut = st.cut?.length || 0;
    out.cutTokens = st.cutTokens || 0;
  }
  return out;
}

/**
 * What leaving tools out has saved since `sinceMs`: tokens not re-read, net of the extra replies that
 * loaded a tool back, priced at each chat's cache-read rate. Counted from the requests themselves.
 * Only hours that start at or after `sinceMs` count, so a window is never given more than it saved.
 */
export function deferSaved(sinceMs = 0): { replies: number; tokens: number; usd: number } {
  const r = readJson<{ v: number; hours: Record<string, [number, number, number]> }>(savedFile());
  const hours = r.ok && r.value && r.value.v === SCAN_VERSION && r.value.hours && typeof r.value.hours === 'object' ? r.value.hours : {};
  const first = Math.ceil(sinceMs / HOUR);
  let replies = 0;
  let tokens = 0;
  let usd = 0;
  for (const [hour, row] of Object.entries(hours)) {
    if (Number(hour) < first || !Array.isArray(row)) continue;
    replies += Number(row[0]) || 0;
    tokens += Number(row[1]) || 0;
    usd += Number(row[2]) || 0;
  }
  return { replies, tokens: Math.round(tokens), usd };
}
