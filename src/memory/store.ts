/**
 * Memory graph: projects, sessions, files, topics, notes, digests.
 *
 * Why it never piles up:
 *  - Every node's score decays (half-life, default 14 days) unless it keeps getting used.
 *  - Sessions older than `foldAfterDays` are folded into one monthly digest per project.
 *  - Near-duplicate notes are merged; each project is capped at `maxNodesPerProject`.
 *  - What gets injected into Claude is chosen by score under a fixed token budget,
 *    so the context cost per session is flat no matter how much history exists.
 *
 * Capture is automatic via Claude Code hooks writing to ~/.grug/sessions/<id>.jsonl.
 * Ingest is idempotent: re-ingesting a session rebuilds its node from its buffer.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ensureDir, GrugConfig, paths, readJson, writeFileAtomic, writeJsonAtomic } from '../config.js';
import { isSynthetic } from '../synthetic.js';

export type NodeType = 'project' | 'session' | 'file' | 'topic' | 'note' | 'digest';

export interface MemNode {
  id: string;
  type: NodeType;
  label: string;
  project: string;
  created: number;
  updated: number;
  weight: number;
  touches: number;
  data?: any;
}

export interface MemEdge {
  a: string;
  b: string;
  w: number;
}

export interface MemoryDB {
  version: 1;
  nodes: Record<string, MemNode>;
  edges: Record<string, MemEdge>;
  /** Session id -> the buffer's mtime when it was last read. Kept apart from the nodes: consolidate prunes old session nodes,
   * and judging "already read" by the node made every run re-read thousands of sessions (2026-12-21). */
  ingested?: Record<string, number>;
}

export type BufferEvent =
  | { t: 'start'; ts: number; cwd: string; source?: string }
  | { t: 'prompt'; ts: number; text: string }
  | { t: 'turn'; ts: number } // a turn the app started itself (task notice, other session, CI event): no prompt text kept
  | { t: 'file'; ts: number; path: string; op: 'read' | 'edit'; ranged?: boolean }
  | { t: 'cmd'; ts: number; cmd: string }
  | { t: 'assistant'; ts: number; text: string }
  | { t: 'injected'; ts: number; ids: string[] }
  | { t: 'read'; ts: number; path: string; key: string; mtime: number; size: number }
  | { t: 'skip'; ts: number; key: string }
  | { t: 'compact'; ts: number }
  | { t: 'alert'; ts: number; level: number }
  | { t: 'idle'; ts: number; since: number }
  | { t: 'shot'; ts: number; key: string; tokens: number }
  | { t: 'mcp'; ts: number; name: string; ro: boolean }
  | { t: 'check'; ts: number; tool: string } // a non-Bash check ran (browser, simulator, preview, test tool)
  | { t: 'img'; ts: number; tokens: number; src: string }
  | { t: 'guided'; ts: number }
  | { t: 'use'; ts: number; k: 'grug' | 'read' | 'grep' | 'glob' }
  | { t: 'nav'; ts: number; key: string; files: string[] }
  | { t: 'verify'; ts: number; sig: string; ok: boolean | null; ms: number; fp?: string }
  | { t: 'adopted'; ts: number }
  | { t: 'boundary'; ts: number; prompts: number }
  | { t: 'shrunk'; ts: number; key: string }
  | { t: 'imgalert'; ts: number; level: number }
  | { t: 'facts'; ts: number; items: Array<{ kind: string; text: string; ts: number }>; offset?: number; failed?: string[] }
  | { t: 'factscan'; ts: number; offset: number; failed: string[] }
  | { t: 'recall'; ts: number; keys: string[]; tokens: number; files?: string[] }
  | { t: 'scored'; ts: number }
  | { t: 'nudge'; ts: number; k: 'batch' | 'proof' | 'model' | 'compact' | 'verify' }
  | { t: 'end'; ts: number; reason?: string };

const DAY = 86400000;
const MAX_FACTS_PER_PROJECT = 60;

// ---------- persistence ----------

export function loadMemory(): MemoryDB {
  const r = readJson<MemoryDB>(paths.memory());
  if (r.ok && r.value && (r.value as any).nodes) return r.value;
  return { version: 1, nodes: {}, edges: {} };
}

export function saveMemory(db: MemoryDB): void {
  writeJsonAtomic(paths.memory(), db);
  const src = memorySignature();
  if (src) writeNoteIndex(src, noteRefs(db));
}

// ---------- notes index: what a hook before an edit needs, without parsing all of memory.json ----------

export interface NoteRef {
  id: string;
  project: string;
  label: string;
  updated: number;
}

/** Note kinds worth raising before an edit (pinned notes always are). */
const EDIT_KINDS = new Set(['decision', 'cause', 'preference', 'rule', 'fix']);

/** A line of code ("Stop: [h('Stop', 120)]") or of a report ("never used, can hide: 48 skills"): pasted text, not an order. */
const NOT_AN_ORDER = /^\w+\s*(?:[:=]\s*(?:[[{(]|async\b|function\b)|\([^)]*\)\s*[;,{]?$)|^never\s+(?!(?:need|feed|seed|embed|exceed|proceed|succeed|speed|shed|heed)\b)\w+ed(?=\s*(?:$|[,:;.])|\s+(?:in|by|on|at|for|since|during|from|within|before|after|so|and|or|but)\b)/i;

// "root cause", an optional short qualifier in the same sentence (here, found, "in x.ts"; "of ..." may be longer), then
// ":" or is / was / turned out. A dot inside a name ("store.ts") does not end the sentence.
const CAUSE_FORM =
  /\broot cause(?:(?:\s+(?:here|found|confirmed|identified))?(?:\s+in(?:\s+(?:[^\s.:!?]|\.(?=\w))+){1,5}?)?(?:\s*:|\s+(?:is|was|turned out)\b)|\s+of\b(?:[^.!?]|\.(?=\w)){0,80}?(?::|\b(?:is|was|turned out)\b))|\bcaused by\b|\bthe (?:bug|issue|problem|error|failure|crash) (?:was|is|comes from)\b|\b(?:fails|failed|failing|broke|breaks|happens|happened) because\b|\bthe fix (?:was|is)\b|\bfixed (?:it )?by\b/i;

// An order to look for the cause ("find the root cause first"), or "no root cause".
const CAUSE_SOUGHT =
  /\bno root cause\b|\b(?:find|finds|finding|look(?:ing)? for|identify|report|ask)(?:\s+(?:out|about|on|the|a|an|its|this|that|actual|real|underlying))*\s+root cause\b/i;
const CAUSE_SOUGHT_ALL = new RegExp(CAUSE_SOUGHT.source, 'gi');
// "Root cause: unknown", "the root cause is not known yet": the non-answer has to come straight after the label or the
// verb that belongs to "root cause" and end the clause, so "Root cause: the config file was not found, so ..." and
// "was an unknown flag" still state a cause. A sentence that opens with the search and then names the cause
// ("Finding the root cause took a day: it was a lock") is lost: rare.
const CAUSE_UNKNOWN =
  /\broot cause\b(?:\s+(?:here|found|confirmed|identified))?(?:\s+(?:of|in)\b(?:(?!\b(?:is|was|remains)\b)(?:[^.!?:]|\.(?=\w))){0,80}?)?\s*(?::|\b(?:is|was|remains|turned out|has|had)\b)[\s*_]*(?:(?:still|currently|so far|as yet)\s+)?(?:unknown|unclear|not (?:yet )?(?:been )?(?:known|found|clear|identified|determined|established|confirmed)|still open|open|to be determined|tbd)[*_]*(?=\s*(?:$|[.,;:!?()\u2014\u2013]|-\s|(?:so far|for now|yet|at|and|but|to|in)\b))/i;

/** "The root cause is a stale lock" states a cause; "find the root cause first" or "root cause: unknown" does not. */
export function statesCause(text: string): boolean {
  // an order to look for the cause says nothing itself; a later clause of the same sentence still can
  const s = text.replace(CAUSE_SOUGHT_ALL, ' ');
  if (!/\broot cause\b/i.test(s) || CAUSE_UNKNOWN.test(s)) return false;
  const labelled = /^root cause:\s*\S/i.test(s);
  const rest = s.replace(/^root cause:\s*/i, '');
  if (labelled && !/\broot cause\b/i.test(rest)) return true; // "Root cause: <what it was>"
  return CAUSE_FORM.test(rest);
}

const NOT_DECIDERS = /\b(?:it|grug|grugbrain|claude|which|that|app|model|hook|engine|code|program|tool|plugin|script|daemon|test|check)\s+(?:has |had |have |then |now |already )?decided\b/i;
const DECISION_FORM = /\b(?:decision:|we chose|settled on|going with|we(?:'ll| will) (?:use|keep|go with)|convention is|agreed to)\b/i;

/** "We decided to keep the name" is a decision; "it decided its hints were unused" tells what a program did. */
export function statesDecision(s: string): boolean {
  return !NOT_DECIDERS.test(s) || DECISION_FORM.test(s);
}

/** The command of a "Command that works here" note without its pipes and redirects; '' when it is a chain of several. */
export function commandOf(label: string): string {
  const m = label.match(/^Command that works here: `(.+)`$/s);
  if (!m) return '';
  const cmd = m[1].replace(/^\s*cd\s+[^&;]+&&\s*/, '').trim();
  const mask = cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => '_'.repeat(q.length)); // quoted | > ; are arguments
  if (mask.includes(';') || mask.includes('\n')) return '';
  const cut = mask.search(/\s*(?:\||(?:(?<=\s)\d|&)?>|<)/);
  const bare = (cut < 0 ? cmd : cmd.slice(0, cut)).trim();
  return bare.length <= 120 ? bare : '';
}

/**
 * A stored note that should not be shown: a "preference" read out of pasted or generated text, or a sentence an older,
 * looser rule took from a reply ("...then applying the fix batch"). Checked when notes are read, so notes already
 * stored are covered too.
 */
export function isJunkNote(n: { label: string; data?: any }): boolean {
  if (n.data?.pinned && !n.data?.auto) return false; // typed with remember: the user's own words
  if (n.data && !n.data.pinned && !n.data.kind) return !noteWorthy(n.label); // taken from a reply: today's rule decides
  // Facts stored by an older scan: a sentence that only names "the root cause", or tells what a program "decided".
  if (n.data?.kind === 'cause') return !statesCause(n.label);
  if (n.data?.kind === 'decision') return !statesDecision(n.label);
  const m = n.label.match(/^User preference:\s*(.*)$/s);
  return !!m && NOT_AN_ORDER.test(m[1]);
}

function noteRefs(db: MemoryDB): NoteRef[] {
  return Object.values(db.nodes)
    .filter((n) => n.type === 'note' && (n.data?.pinned || EDIT_KINDS.has(String(n.data?.kind || ''))) && !isJunkNote(n))
    .map(({ id, project, label, updated }) => ({ id, project, label, updated }));
}

function noteIndexFile(): string {
  return path.join(path.dirname(paths.memory()), 'notes-index.json');
}

function memorySignature(): { size: number; mtimeMs: number } | null {
  try {
    const { size, mtimeMs } = fs.statSync(paths.memory());
    return { size, mtimeMs };
  } catch {
    return null;
  }
}

function writeNoteIndex(src: { size: number; mtimeMs: number }, notes: NoteRef[]): void {
  try {
    writeFileAtomic(noteIndexFile(), JSON.stringify({ src, notes }));
  } catch {
    /* only a cache */
  }
}

/** Pinned and decision-like notes. Read from the index; rebuilt once when memory.json changed without it (older grug, hand edit). */
export function loadNoteIndex(): NoteRef[] {
  const src = memorySignature(); // taken before loading: a write in between only causes another rebuild
  if (!src) return [];
  const r = readJson<{ src?: { size: number; mtimeMs: number }; notes?: NoteRef[] }>(noteIndexFile());
  const v = r.ok ? r.value : undefined;
  if (v && v.src?.size === src.size && v.src?.mtimeMs === src.mtimeMs && Array.isArray(v.notes)) return v.notes;
  const notes = noteRefs(loadMemory());
  writeNoteIndex(src, notes);
  return notes;
}

export function projectKey(cwd: string): string {
  const base = path.basename(path.resolve(cwd)) || 'root';
  const h = createHash('sha1').update(path.resolve(cwd)).digest('hex').slice(0, 6);
  return `${base}~${h}`;
}

export function projectName(key: string): string {
  return key.split('~')[0];
}

function sessionFile(id: string): string {
  return path.join(paths.sessions(), `${id.replace(/[^\w.-]/g, '_')}.jsonl`);
}

/** False when the event could not be written (the hook goes on either way). */
export function appendBuffer(sessionId: string, ev: BufferEvent): boolean {
  try {
    ensureDir(paths.sessions());
    fs.appendFileSync(sessionFile(sessionId), JSON.stringify(ev) + '\n', 'utf8');
    return true;
  } catch {
    return false; // never break the hook
  }
}

export function readBuffer(sessionId: string): BufferEvent[] {
  let text = '';
  try {
    text = fs.readFileSync(sessionFile(sessionId), 'utf8');
  } catch {
    return [];
  }
  const out: BufferEvent[] = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* torn line */
    }
  }
  return out;
}

// ---------- graph helpers ----------

function edgeKey(a: string, b: string) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function link(db: MemoryDB, a: string, b: string, w = 1) {
  const k = edgeKey(a, b);
  const e = db.edges[k];
  if (e) e.w += w;
  else db.edges[k] = { a, b, w };
}

function upsert(db: MemoryDB, n: Omit<MemNode, 'created' | 'updated' | 'weight' | 'touches'> & Partial<MemNode>, ts: number): MemNode {
  const cur = db.nodes[n.id];
  if (cur) {
    cur.updated = Math.max(cur.updated, ts);
    if (n.label) cur.label = n.label;
    if (n.data) cur.data = { ...cur.data, ...n.data };
    return cur;
  }
  const node: MemNode = { weight: 1, touches: 0, created: ts, updated: ts, ...n } as MemNode;
  db.nodes[n.id] = node;
  return node;
}

/** Edges to a removed node are dropped by consolidate's final sweep (one pass instead of one per removal);
 * neighbors() and recomputeTouches() skip them meanwhile. */
function removeNode(db: MemoryDB, id: string) {
  delete db.nodes[id];
}

export type Adjacency = Map<string, Array<{ id: string; w: number }>>;

/** Node id -> its edges, built in one pass; for callers that ask for many nodes' neighbors. */
export function adjacency(db: MemoryDB): Adjacency {
  const adj: Adjacency = new Map();
  const add = (x: string, y: string, w: number) => {
    let l = adj.get(x);
    if (!l) adj.set(x, (l = []));
    l.push({ id: y, w });
  };
  for (const e of Object.values(db.edges)) {
    add(e.a, e.b, e.w);
    add(e.b, e.a, e.w);
  }
  return adj;
}

export function neighbors(db: MemoryDB, id: string, adj?: Adjacency): Array<{ node: MemNode; w: number }> {
  const out: Array<{ node: MemNode; w: number }> = [];
  if (adj) {
    for (const x of adj.get(id) || []) if (db.nodes[x.id]) out.push({ node: db.nodes[x.id], w: x.w });
    return out;
  }
  for (const e of Object.values(db.edges)) {
    const other = e.a === id ? e.b : e.b === id ? e.a : null;
    if (other && db.nodes[other]) out.push({ node: db.nodes[other], w: e.w });
  }
  return out;
}

export function score(n: MemNode, halfLifeDays: number, now = Date.now()): number {
  if (n.type === 'project') return Infinity;
  const age = Math.max(0, now - n.updated) / DAY;
  const pinned = n.data?.pinned ? 3 : 0;
  return (n.weight + pinned + Math.log1p(n.touches)) * Math.pow(0.5, age / halfLifeDays);
}

// ---------- text heuristics ----------

const STOP = new Set(
  ('the a an and or but if then else for to of in on at by with from into onto over under this that these those it its is are was were be been being ' +
    'do does did done can could should would will shall may might must have has had not no yes you your we our i me my they them their he she ' +
    'what which who whom when where why how all any each few more most other some such only own same so than too very just also now here there ' +
    'please make sure want need like use using used file files code let lets get got add fix show tell help thing things work working way new one two ' +
    'never always again still really directly broken issue problem error errors check look see try trying think know able into about after before then because while there their')
    .split(' ')
);

export function keywords(text: string, max = 5): string[] {
  const counts = new Map<string, number>();
  const idents = text.match(/[A-Za-z_][A-Za-z0-9_]*(?:[A-Z][a-z0-9]+)+|[a-z]+_[a-z0-9_]+/g) || [];
  for (const w of idents) counts.set(w, (counts.get(w) || 0) + 2);
  for (const w of text.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) || []) {
    if (STOP.has(w)) continue;
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([w]) => w);
}

// "the fix" counts when the sentence says what it was ("the fix is to ...", "the fix in x.ts was ..."), not as a label
// ("the fix branch").
const NOTE_RE = /\b(?:root cause|the fix(?=:|\s+(?:was|is|for|to)\b|\s+(?:in|on)(?:\s+(?:[^\s.:;,!?]|\.(?=\w))+){1,4}?\s+(?:was|is)\b)|fixed by|fixed it|decided|decision|we chose|chose to|because|note that|important|gotcha|workaround|caveat|todo|must not|never|always|convention)\b/i;
/** "Status: all tests pass", a table row: what was going on at that moment. */
const PROGRESS = /^(?:status|progress|update|next step|plan)\s*:|^\||(?:\s\|\s.*){2,}/i;

/** "It isn't merged yet, because..." is true for an hour, not a fact to keep. */
const PASSING_STATE = /(?:\bnot|n['’]t)\b[^.;]{0,30}?\b(?:merged|pushed|committed|released|published|deployed)\s+yet\b|\bnot yet (?:been )?(?:merged|pushed|committed|released|published|deployed)\b/i;

/** A sentence of a reply worth keeping: it states a cause, a fix, a decision, a rule or a caveat, and is not a progress line. */
export function noteWorthy(s: string): boolean {
  // "I found one gap and fixed it", "Your doctor output shows...": talk to the user about that moment
  return NOTE_RE.test(s) && !PASSING_STATE.test(s) && !PROGRESS.test(s) && !/^(?:let me|now i|next,? i|i(?![\w/.])|i['’](?:ll|m|ve|d)|my|you|your|you['’](?:ll|re|ve))\b/i.test(s);
}

export function extractNotes(text: string, max = 3): string[] {
  const out: string[] = [];
  const clean = text.replace(/```[\s\S]*?```/g, ' ').replace(/`/g, '');
  for (const raw of clean.split(/(?<=[.!?])\s+|\n+/)) {
    const s = raw.replace(/^[\s\-*#>\d.)]+/, '').trim();
    if (s.length < 30 || s.length > 240) continue;
    if (!noteWorthy(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[a-z0-9]+/g) || []);
}

export function similarity(a: string, b: string): number {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// ---------- ingest ----------

function isManualPin(n: MemNode): boolean {
  return !!n.data?.pinned && !n.data?.auto;
}

/** "remember: ..." or "grug remember ..." typed as a prompt. A sentence that only starts with the word is a normal prompt. */
export const REMEMBER_RE = /^\s*(?:grug\s+remember\b\s*[:,-]?|remember\s*:)\s*(.{8,400})/i;
const NOTE_PREFIX_RE = /^\s*note\s*:\s*(.{8,400})/i;

/** The text a prompt asks to have pinned, or null. */
export function parseRemember(text: string): string | null {
  const m = text.match(REMEMBER_RE) || text.match(NOTE_PREFIX_RE);
  return m ? m[1].trim() : null;
}

export function addNote(db: MemoryDB, project: string, text: string, ts = Date.now(), opts: { pinned?: boolean; from?: string; kind?: string; auto?: boolean } = {}): MemNode {
  // Merge into an existing similar note instead of piling up. The same text's own node comes first: its label may have moved on.
  const id = `note:${project}:${createHash('sha1').update(text).digest('hex').slice(0, 10)}`;
  const manual = !!opts.pinned && !opts.auto;
  for (const n of db.nodes[id] ? [db.nodes[id]] : Object.values(db.nodes)) {
    if (n.id === id || (n.type === 'note' && n.project === project && similarity(n.label, text) >= 0.6)) {
      // The newer wording wins ("never ..." after "always ..."); only another remember: rewrites a manual pin.
      if (ts >= n.updated && (manual || !isManualPin(n))) {
        n.label = text;
        n.updated = ts;
      }
      // Count each source session once, so re-ingesting a session never inflates a note.
      const sources: string[] = n.data?.sources || [];
      if (!opts.from || !sources.includes(opts.from)) {
        n.touches++;
        n.updated = Math.max(n.updated, ts);
        if (opts.from) n.data = { ...n.data, sources: [...sources, opts.from].slice(-20) };
      }
      if (opts.pinned && !n.data?.pinned) n.data = { ...n.data, pinned: true, ...(opts.auto ? { auto: true } : {}) };
      else if (manual && n.data?.auto) n.data = { ...n.data, auto: false };
      if (opts.kind && !n.data?.kind) n.data = { ...n.data, kind: opts.kind };
      if (opts.from) link(db, n.id, opts.from);
      return n;
    }
  }
  const node = upsert(
    db,
    {
      id,
      type: 'note',
      label: text,
      project,
      weight: opts.pinned ? 3 : opts.kind === 'preference' ? 2.2 : 1.5,
      data: { pinned: !!opts.pinned, ...(opts.pinned && opts.auto ? { auto: true } : {}), sources: opts.from ? [opts.from] : [], ...(opts.kind ? { kind: opts.kind } : {}) }
    },
    ts
  );
  link(db, node.id, `project:${project}`);
  if (opts.from) link(db, node.id, opts.from);
  for (const k of keywords(text, 2)) {
    const tid = `topic:${project}:${k}`;
    if (db.nodes[tid]) link(db, node.id, tid);
  }
  return node;
}

export interface IngestOpts {
  /** Session node id -> its edge keys, built once per run (scanning all edges per session made a catch-up O(sessions x edges)). */
  edgesOf?: Map<string, string[]>;
  /** Projects whose file/topic touches need recomputing; when given, the caller recomputes once for all of them. */
  touched?: Set<string>;
}

/** Session node id -> keys of its edges, in one pass. */
export function sessionEdgeIndex(db: MemoryDB): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const [k, e] of Object.entries(db.edges))
    for (const x of [e.a, e.b])
      if (x.startsWith('session:')) {
        let l = m.get(x);
        if (!l) m.set(x, (l = []));
        l.push(k);
      }
  return m;
}

export function ingestSession(db: MemoryDB, sessionId: string, events = readBuffer(sessionId), opts: IngestOpts = {}): MemNode | null {
  const start = events.find((e) => e.t === 'start') as Extract<BufferEvent, { t: 'start' }> | undefined;
  const cwd = start?.cwd;
  if (!cwd) return null;
  const project = projectKey(cwd);
  const prompts = events.filter((e) => e.t === 'prompt' && !isSynthetic(e.text)) as Array<Extract<BufferEvent, { t: 'prompt' }>>;
  const fileEvs = events.filter((e) => e.t === 'file') as Array<Extract<BufferEvent, { t: 'file' }>>;
  const cmds = events.filter((e) => e.t === 'cmd').length;
  const lastAssistant = [...events].reverse().find((e) => e.t === 'assistant') as Extract<BufferEvent, { t: 'assistant' }> | undefined;
  if (!prompts.length && !fileEvs.length) return null;

  const t0 = start!.ts;
  const t1 = Math.max(...events.map((e) => e.ts));
  const pid = `project:${project}`;
  upsert(db, { id: pid, type: 'project', label: projectName(project), project, data: { path: cwd } }, t1);

  const sid = `session:${sessionId}`;
  // Idempotent: drop this session's old edges before relinking.
  if (opts.edgesOf) for (const k of opts.edgesOf.get(sid) || []) delete db.edges[k];
  else for (const [k, e] of Object.entries(db.edges)) if (e.a === sid || e.b === sid) delete db.edges[k];
  const label = oneLine(prompts[0]?.text || `worked on ${fileEvs[0]?.path}`, 70);
  const session = upsert(
    db,
    {
      id: sid,
      type: 'session',
      label,
      project,
      data: {
        started: t0,
        ended: t1,
        prompts: prompts.slice(0, 4).map((p) => oneLine(p.text, 160)),
        promptCount: prompts.length,
        commands: cmds,
        outcome: lastAssistant ? oneLine(lastAssistant.text, 280) : ''
      }
    },
    t1
  );
  session.touches = prompts.length;
  session.weight = 1 + Math.min(3, prompts.length / 4);
  link(db, sid, pid);

  const fileCounts = new Map<string, { n: number; edits: number; ts: number }>();
  for (const f of fileEvs) {
    const rel = path.isAbsolute(f.path) ? path.relative(cwd, f.path) : f.path;
    if (!rel || rel.startsWith('..')) continue;
    const c = fileCounts.get(rel) || { n: 0, edits: 0, ts: 0 };
    c.n++;
    if (f.op === 'edit') c.edits++;
    c.ts = Math.max(c.ts, f.ts);
    fileCounts.set(rel, c);
  }
  for (const [rel, c] of fileCounts) {
    const fid = `file:${project}:${rel}`;
    upsert(db, { id: fid, type: 'file', label: rel, project }, c.ts);
    link(db, sid, fid, c.n + c.edits * 2);
    link(db, fid, pid, 0);
  }

  const topicText = prompts
    .filter((p) => parseRemember(p.text) === null)
    .map((p) => p.text)
    .join('\n');
  for (const k of keywords(topicText, 5)) {
    const tid = `topic:${project}:${k}`;
    upsert(db, { id: tid, type: 'topic', label: k, project }, t1);
    link(db, sid, tid);
    link(db, tid, pid, 0);
  }

  for (const p of prompts) {
    const pin = parseRemember(p.text);
    if (pin) addNote(db, project, pin, p.ts, { pinned: true, from: sid });
  }
  if (lastAssistant) for (const n of extractNotes(lastAssistant.text)) addNote(db, project, n, lastAssistant.ts, { from: sid });
  // Durable facts picked from the transcript at handoff time (decisions, root causes, preferences, commands).
  for (const ev of events)
    if (ev.t === 'facts')
      for (const f of ev.items || [])
        if (f?.text && !isJunkNote({ label: String(f.text) })) addNote(db, project, String(f.text).slice(0, 400), f.ts || ev.ts, { from: sid, kind: f.kind, ...(isStandingRule(f) ? { pinned: true, auto: true } : {}) });
  capAutoPins(db, project);

  if (opts.touched) opts.touched.add(project);
  else recomputeTouches(db, new Set([project]));
  session.data.ingestedAt = Date.now();
  return session;
}

/** A standing instruction from the user ("never merge until I say", "always use pnpm"), not a one-off request. */
const STANDING_RULE = /^(?:User preference:\s*)?(?:please\s+)?(?:always|never|from now on|don'?t|do not|no more|stop|make sure (?:to|you)|prefer)\b/i;
export function isStandingRule(f: { kind?: string; text?: string }): boolean {
  return f.kind === 'preference' && STANDING_RULE.test(String(f.text || '')) && String(f.text).length >= 25;
}

/** Auto-pinned rules never decay or fold, so keep their number small (the brief budget stays fixed). Manual pins are untouched. */
export const MAX_AUTO_PINS = 6;
export function capAutoPins(db: MemoryDB, project: string): void {
  const auto = Object.values(db.nodes)
    .filter((n) => n.type === 'note' && n.project === project && n.data?.pinned && n.data?.auto)
    .sort((a, b) => b.updated - a.updated);
  for (const n of auto.slice(MAX_AUTO_PINS)) n.data = { ...n.data, pinned: false, auto: false };
}

/** touches for files/topics are derived from edges, so re-ingesting never double counts. No `projects` = all. */
function recomputeTouches(db: MemoryDB, projects?: Set<string>) {
  // One pass over the edges for every project at once: once per project (267 of them) cost 5.5 s a run (2026-12-21);
  // a neighbors() call per node was O(nodes x edges) before that.
  const want = (n: MemNode) => (n.type === 'file' || n.type === 'topic') && (!projects || projects.has(n.project));
  const deg = new Map<string, number>();
  const last = new Map<string, number>();
  for (const e of Object.values(db.edges)) {
    for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) {
      const n = db.nodes[x];
      const o = db.nodes[y];
      if (!n || !o || !want(n)) continue;
      if (o.type === 'session' || o.type === 'digest' || o.type === 'note') deg.set(x, (deg.get(x) || 0) + e.w);
      // last time any linked session touched it
      if (o.type === 'session') last.set(x, Math.max(last.get(x) || 0, o.updated));
    }
  }
  for (const n of Object.values(db.nodes)) {
    if (want(n)) {
      n.touches = deg.get(n.id) || 0;
      n.updated = Math.max(n.updated, last.get(n.id) || 0);
    }
  }
}

// ---------- consolidation ----------

export interface ConsolidateReport {
  folded: number;
  merged: number;
  pruned: number;
  nodes: number;
}

export function consolidate(db: MemoryDB, cfg: GrugConfig['memory'], now = Date.now(), dropProject?: (path: string) => boolean): ConsolidateReport {
  const rep: ConsolidateReport = { folded: 0, merged: 0, pruned: 0, nodes: 0 };
  // Nodes grouped once: walking all ~28k nodes several times per project (267 projects) cost 7.7 s a run (2026-12-21).
  const byProject = new Map<string, MemNode[]>();
  for (const n of Object.values(db.nodes)) {
    let l = byProject.get(n.project);
    if (!l) byProject.set(n.project, (l = []));
    l.push(n);
  }
  const live = (project: string) => (byProject.get(project) || []).filter((n) => db.nodes[n.id] === n);

  // 0. Projects that are throwaway folders (a script's temp dir): nothing there is worth remembering.
  if (dropProject)
    for (const [project, list] of byProject) {
      const p = list.find((n) => n.type === 'project');
      if (!p || !dropProject(String(p.data?.path || ''))) continue;
      for (const n of list) {
        if (n.type === 'session')
          try {
            fs.unlinkSync(sessionFile(n.id.slice('session:'.length)));
          } catch {
            /* already gone */
          }
        removeNode(db, n.id);
        rep.pruned++;
      }
      byProject.delete(project);
    }

  for (const project of byProject.keys()) {
    // 1. Fold old sessions into monthly digests.
    let adj: Adjacency | undefined;
    for (const s of live(project)) {
      if (s.type !== 'session') continue;
      if (now - s.updated < cfg.foldAfterDays * DAY) continue;
      const month = new Date(s.data?.started || s.updated).toISOString().slice(0, 7);
      const did = `digest:${project}:${month}`;
      const isNew = !db.nodes[did];
      const d = upsert(
        db,
        { id: did, type: 'digest', label: `${projectName(project)} ${month}`, project, data: { sessions: 0, prompts: 0, highlights: [] } },
        s.updated
      );
      if (isNew) byProject.get(project)!.push(d);
      d.data.sessions = (d.data.sessions || 0) + 1;
      d.data.prompts = (d.data.prompts || 0) + (s.data?.promptCount || 0);
      const hl: string[] = d.data.highlights || [];
      if (hl.length < 12) hl.push(s.label);
      d.data.highlights = hl;
      d.weight = Math.min(5, 1 + d.data.sessions / 5);
      d.touches += s.touches;
      adj ||= adjacency(db); // a session's own edges never change while folding others
      for (const { node, w } of neighbors(db, s.id, adj)) if (node.id !== did) link(db, did, node.id, w);
      removeNode(db, s.id);
      try {
        fs.unlinkSync(sessionFile(s.id.slice('session:'.length)));
      } catch {
        /* already gone */
      }
      rep.folded++;
    }

    // 2. Merge near-duplicate notes.
    const notes = live(project).filter((n) => n.type === 'note');
    for (let i = 0; i < notes.length; i++) {
      const a = notes[i];
      if (!db.nodes[a.id]) continue;
      for (let j = i + 1; j < notes.length; j++) {
        const b = notes[j];
        if (!db.nodes[b.id] || similarity(a.label, b.label) < 0.6) continue;
        const aHeld = isManualPin(a);
        const bHeld = isManualPin(b);
        // A manual pin's words beat captured ones; otherwise the newer wording wins.
        if (aHeld === bHeld ? b.updated > a.updated : bHeld) a.label = b.label;
        a.touches += b.touches + 1;
        a.weight = Math.max(a.weight, b.weight);
        a.updated = Math.max(a.updated, b.updated);
        if (a.data?.pinned || b.data?.pinned) a.data = { ...a.data, pinned: true, auto: !aHeld && !bHeld };
        for (const { node, w } of neighbors(db, b.id)) if (node.id !== a.id) link(db, a.id, node.id, w);
        removeNode(db, b.id);
        rep.merged++;
      }
    }

    // 3. Auto-captured facts get their own cap, so they never crowd out sessions and files.
    const facts = live(project)
      .filter((n) => n.type === 'note' && n.data?.kind && !n.data?.pinned)
      .sort((x, y) => score(y, cfg.halfLifeDays, now) - score(x, cfg.halfLifeDays, now));
    for (const n of facts.slice(MAX_FACTS_PER_PROJECT)) {
      removeNode(db, n.id);
      rep.pruned++;
    }
  }

  // 4. Cap node count by score (projects, digests and pinned notes are kept). Touches first, for every project in one pass.
  recomputeTouches(db);
  for (const project of byProject.keys()) {
    const all = live(project);
    const prunable = all
      .filter((n) => n.type !== 'project' && n.type !== 'digest' && !n.data?.pinned)
      .sort((x, y) => score(x, cfg.halfLifeDays, now) - score(y, cfg.halfLifeDays, now));
    let excess = all.length - cfg.maxNodesPerProject;
    for (const n of prunable) {
      if (excess <= 0) break;
      if (n.type === 'session' && now - n.updated < 2 * DAY) continue;
      removeNode(db, n.id);
      excess--;
      rep.pruned++;
    }
    // Forget stale, unused trivia even under the cap.
    for (const n of all) {
      if (!db.nodes[n.id] || (n.type !== 'topic' && n.type !== 'file')) continue;
      if (score(n, cfg.halfLifeDays, now) < 0.05) {
        removeNode(db, n.id);
        rep.pruned++;
      }
    }
  }
  for (const [k, e] of Object.entries(db.edges)) if (!db.nodes[e.a] || !db.nodes[e.b]) delete db.edges[k];
  rep.nodes = Object.keys(db.nodes).length;
  return rep;
}

export interface PendingOpts {
  /** A session whose start folder matches is not remembered; its buffer is deleted once a day old. */
  skipCwd?: (cwd: string) => boolean;
  /** Read buffers untouched this many days are deleted (the session is over and already in memory). 0 = keep. */
  keepDays?: number;
}

/** The start folder from a buffer's first line (the start event), without reading the whole file. */
function startCwd(f: string): string {
  try {
    const fd = fs.openSync(path.join(paths.sessions(), f), 'r');
    try {
      const buf = Buffer.alloc(1024);
      const len = fs.readSync(fd, buf, 0, buf.length, 0);
      const m = buf.toString('utf8', 0, len).match(/^\{"t":"start"[^\n]*?"cwd":("(?:[^"\\]|\\.)*")/);
      return m ? JSON.parse(m[1]) : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Ingest every session buffer that changed since its last ingest (catches missed SessionEnd). */
export function ingestPending(db: MemoryDB, quietMs = 0, opts: PendingOpts = {}): number {
  let n = 0;
  let files: string[] = [];
  try {
    files = fs.readdirSync(paths.sessions()).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return 0;
  }
  const now = Date.now();
  const ledger = (db.ingested ||= {});
  const present = new Set<string>();
  const ingest: IngestOpts = { touched: new Set() };
  const drop = (f: string) => {
    try {
      fs.unlinkSync(path.join(paths.sessions(), f));
      return true;
    } catch {
      return false;
    }
  };
  for (const f of files) {
    const id = f.replace(/\.jsonl$/, '');
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(paths.sessions(), f)).mtimeMs;
    } catch {
      continue;
    }
    const node = db.nodes[`session:${id}`];
    const read = Math.max(ledger[id] || 0, node?.data?.ingestedAt || 0) >= mtime;
    if (read && opts.keepDays && now - mtime > opts.keepDays * DAY && drop(f)) continue;
    // A throwaway session's buffer serves only its own (short) run: gone a day later, read or not.
    if (read && opts.skipCwd && now - mtime > DAY && !node && opts.skipCwd(startCwd(f)) && drop(f)) continue;
    present.add(id);
    if (read) continue;
    if (quietMs && now - mtime < quietMs) continue; // (mtime can be a fraction of a ms ahead of Date.now())
    const events = readBuffer(id);
    const start = events.find((e) => e.t === 'start') as Extract<BufferEvent, { t: 'start' }> | undefined;
    if (start?.cwd && opts.skipCwd?.(start.cwd)) {
      ledger[id] = mtime;
      if (now - mtime > DAY && drop(f)) present.delete(id);
      continue;
    }
    ingest.edgesOf ||= sessionEdgeIndex(db);
    const ok = ingestSession(db, id, events, ingest);
    ledger[id] = mtime;
    if (ok) n++;
    else if (now - mtime > 7 * DAY && drop(f)) present.delete(id);
  }
  if (ingest.touched!.size) recomputeTouches(db, ingest.touched);
  for (const id of Object.keys(ledger)) if (!present.has(id)) delete ledger[id];
  return n;
}

export function projectNodes(db: MemoryDB, project: string): MemNode[] {
  return Object.values(db.nodes).filter((n) => n.project === project);
}
