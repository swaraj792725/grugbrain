/**
 * Disk housekeeping for ~/.grug: caches, logs, backups and state files that nothing else ever removed
 * (hundreds of MB on a real machine). Run by maintain(), at most once an hour.
 * Everything is pruned by path under grugHome(); symlinks are never followed or removed.
 * Each rule stops at its share of the time budget and carries on next run.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { grugHome, userHome } from './config.js';
import { cleanup as cleanupBridge } from './bridge.js';

const DAY = 24 * 3600_000;
const OUTPUT_KEEP_MS = 7 * DAY;
const OUTPUT_MAX_BYTES = 20 * 1024 * 1024;
const HISTORY_GRACE_MS = DAY;
const GRAPH_KEEP_MS = 30 * DAY;
const LOG_MAX_BYTES = 1024 * 1024;
const BACKUP_KEEP_MS = 7 * DAY;
const BACKUP_KEEP_NEWEST = 10;
const FOREIGN_KEEP_MS = 60 * DAY;
const METER_KEEP_MS = 30 * DAY;
/** Both caches are rebuilt from their source when a file is missing, so only their total size needs a limit. */
const HISTORY_MAX_BYTES = 150 * 1024 * 1024;
const GRAPH_MAX_BYTES = 64 * 1024 * 1024;
/** The bridge runs last and the rules before it can use up all the time: its backlog grew faster than 25 a run. */
const BRIDGE_MIN_MS = 500;
/** The clock is looked at every N files, so each run gets somewhere even with no time left. */
const BATCH = 25;

export interface PruneResult {
  removed: number;
  bytes: number;
  by: Record<string, number>;
}

interface Tally {
  removed: number;
  bytes: number;
}
type Rule = (t: Tally, now: number, deadline: number) => void;

const late = (i: number, deadline: number) => i > 0 && i % BATCH === 0 && Date.now() >= deadline;

/** A folder under grugHome(), only if no part of the way there is a symlink. */
function ownDir(...parts: string[]): string | null {
  let dir = grugHome();
  for (const p of parts) {
    dir = path.join(dir, p);
    try {
      if (!fs.lstatSync(dir).isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return dir;
}

function names(dir: string | null): string[] {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** lstat of a regular file, else null (symlinks and folders are left alone). */
function fileStat(f: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(f);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

function remove(f: string, st: fs.Stats, t: Tally): boolean {
  try {
    fs.unlinkSync(f);
  } catch {
    return false;
  }
  t.removed++;
  t.bytes += st.size;
  return true;
}

/** Full outputs and frame sheets hold raw command output (maybe secrets): a week, and a size cap. */
const pruneFolder = (sub: string): Rule => (t, now, deadline) => {
  const dir = ownDir('cache', sub);
  const kept: { f: string; st: fs.Stats }[] = [];
  let total = 0;
  let i = 0;
  for (const n of names(dir)) {
    if (late(i++, deadline)) return; // the size cap needs the whole folder
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (!st) continue;
    if (now - st.mtimeMs > OUTPUT_KEEP_MS && remove(f, st, t)) continue;
    kept.push({ f, st });
    total += st.size;
  }
  for (const k of kept.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)) {
    if (total <= OUTPUT_MAX_BYTES) break;
    if (remove(k.f, k.st, t)) total -= k.st.size;
  }
};

/** After `rule`: keep the .json files of a cache folder under `max` bytes in total, oldest first. */
const capped = (rule: Rule, sub: string, max: number): Rule => (t, now, deadline) => {
  rule(t, now, deadline);
  const dir = ownDir('cache', sub);
  const kept: { f: string; st: fs.Stats }[] = [];
  let total = 0;
  let i = 0;
  for (const n of names(dir)) {
    if (!n.endsWith('.json')) continue;
    if (late(i++, deadline) && total <= max) return; // next run
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (!st) continue;
    kept.push({ f, st });
    total += st.size;
  }
  if (total <= max) return;
  for (const k of kept.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)) {
    if (total <= max) break;
    if (!remove(k.f, k.st, t)) continue;
    total -= k.st.size;
    const marker = k.f.replace(/\.json$/, '.refresh'); // code graph only
    const ms = fileStat(marker);
    if (ms) remove(marker, ms, t);
  }
};

/**
 * Every transcript there is: Claude Code's (subagents too), plus the folders under grugHome() named.
 * null when the projects folder cannot be listed: then nothing can be called an orphan.
 */
function transcripts(own: string[]): string[] | null {
  const out: string[] = [];
  const walk = (dir: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e: any) {
      return depth > 0 && e?.code === 'ENOENT';
    }
    for (const e of entries) {
      const p = path.resolve(dir, e.name);
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = fs.statSync(p).isDirectory(); // reading through a link only keeps more
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (depth < 5 && !walk(p, depth + 1)) return false;
      } else if (e.name.endsWith('.jsonl')) out.push(p);
    }
    return true;
  };
  if (!walk(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), '.claude'), 'projects'), 0)) return null;
  for (const sub of own) {
    const dir = path.join(grugHome(), sub);
    if (fs.existsSync(dir) && !walk(path.resolve(dir), 1)) return null;
  }
  return out;
}

const hashes = (files: string[], len: number) => new Set(files.map((f) => createHash('sha1').update(path.resolve(f)).digest('hex').slice(0, len)));

/** Cache or state files named by a transcript path hash, whose transcript is gone. */
const pruneOrphans = (parts: string[], own: string[], hashLen: number, graceMs: number): Rule => (t, now, deadline) => {
  const dir = ownDir(...parts);
  const files = names(dir).filter((n) => n.endsWith('.json'));
  if (!files.length) return;
  const all = transcripts(own);
  if (!all) return;
  const live = hashes(all, hashLen);
  let i = 0;
  for (const n of files) {
    if (late(i++, deadline)) return;
    if (live.has(n.slice(0, -'.json'.length))) continue;
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (st && now - st.mtimeMs > graceMs) remove(f, st, t);
  }
};

/** The project root of a code-graph index, read from the file's head (they run to megabytes). */
function graphRoot(f: string): string | null {
  try {
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(8192);
    let n = 0;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const m = /"root":("(?:[^"\\]|\\.)*")/.exec(buf.toString('utf8', 0, n));
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
}

/** Code-graph indexes of folders that are gone (worktrees, temp dirs) or not rebuilt in a month. */
const pruneGraph: Rule = (t, now, deadline) => {
  const dir = ownDir('cache', 'graph');
  let i = 0;
  for (const n of names(dir)) {
    if (!/\.(json|refresh)$/.test(n)) continue;
    if (late(i++, deadline)) return;
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (!st) continue;
    const root = n.endsWith('.json') ? graphRoot(f) : null;
    if (now - st.mtimeMs <= GRAPH_KEEP_MS && !(root && !fs.existsSync(root))) continue;
    if (!remove(f, st, t) || !n.endsWith('.json')) continue;
    const marker = f.replace(/\.json$/, '.refresh');
    const ms = fileStat(marker);
    if (ms) remove(marker, ms, t);
  }
};

/** Copy to <name>.1 and truncate in place: launchd keeps daemon.log open, so renaming would not stop it. */
const rotateLogs: Rule = (t) => {
  const dir = ownDir('logs');
  for (const n of names(dir)) {
    if (n.endsWith('.1')) continue;
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (!st || st.size <= LOG_MAX_BYTES) continue;
    try {
      const old = fileStat(`${f}.1`);
      fs.rmSync(`${f}.1`, { force: true }); // a link there is dropped, never written through
      fs.copyFileSync(f, `${f}.1`);
      fs.truncateSync(f, 0);
      t.removed++;
      t.bytes += old?.size || 0;
    } catch {
      /* next run */
    }
  }
};

/** grug's own settings backups: a week, the newest 10 and the very first (the pre-grug original) of each file. */
const pruneBackups: Rule = (t, now, deadline) => {
  const dir = ownDir('backups');
  const groups = new Map<string, { n: string; at: number }[]>();
  for (const n of names(dir)) {
    const m = /^(.+)\.(\d{4}-\d\d-\d\dT)(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.bak$/.exec(n);
    if (!m) continue; // named by hand: not ours to remove
    const at = Date.parse(`${m[2]}${m[3]}:${m[4]}:${m[5]}.${m[6]}Z`);
    if (!Number.isFinite(at)) continue;
    const g = groups.get(m[1]) || [];
    g.push({ n, at });
    groups.set(m[1], g);
  }
  let i = 0;
  for (const g of groups.values()) {
    g.sort((a, b) => b.at - a.at);
    for (const b of g.slice(BACKUP_KEEP_NEWEST, -1)) {
      if (now - b.at <= BACKUP_KEEP_MS) continue;
      if (late(i++, deadline)) return;
      const f = path.join(dir!, b.n);
      const st = fileStat(f);
      if (st) remove(f, st, t);
    }
  }
};

/** Codex / Antigravity conversations idle for two months, all their files at once. */
const pruneForeign: Rule = (t, now, deadline) => {
  const dir = ownDir('foreign');
  const groups = new Map<string, { f: string; st: fs.Stats; state: boolean }[]>();
  for (const n of names(dir)) {
    const m = /^((?:antigravity|codex)-.+?)(\.state\.json|\.meta\.json|\.notes\.json|\.jsonl\.lock|\.jsonl)$/.exec(n);
    if (!m) continue;
    const f = path.join(dir!, n);
    const st = fileStat(f);
    if (!st) continue;
    const g = groups.get(m[1]) || [];
    g.push({ f, st, state: m[2] === '.state.json' });
    groups.set(m[1], g);
  }
  let i = 0;
  for (const g of groups.values()) {
    if (g.some((x) => now - x.st.mtimeMs <= FOREIGN_KEEP_MS)) continue;
    if (late(i++, deadline)) return;
    // The state goes first: a shadow without it starts over, a state without its shadow resumes mid-log.
    for (const x of g.sort((a, b) => Number(b.state) - Number(a.state))) if (!remove(x.f, x.st, t) && x.state) break;
  }
};

const bridge: Rule = (t, now, deadline) => {
  if (!ownDir('bridge')) return;
  const r = cleanupBridge(now, Math.max(deadline, Date.now() + BRIDGE_MIN_MS));
  t.removed += r.removed;
  t.bytes += r.bytes;
};

/** Cheap rules first; the bridge backlog gets whatever time is left. */
const RULES: [string, Rule][] = [
  ['logs', rotateLogs],
  ['backups', pruneBackups],
  ['outputs', pruneFolder('outputs')],
  ['media', pruneFolder('media')],
  ['foreign', pruneForeign],
  ['history', capped(pruneOrphans(['cache', 'history'], ['foreign', 'archive'], 16, HISTORY_GRACE_MS), 'history', HISTORY_MAX_BYTES)],
  ['graph', capped(pruneGraph, 'graph', GRAPH_MAX_BYTES)],
  // A meter state deleted while its transcript exists would count that transcript twice.
  ['meter', pruneOrphans(['meter'], ['foreign'], 20, METER_KEEP_MS)],
  ['bridge', bridge]
];

export function pruneAll(now = Date.now(), budgetMs = 1500): PruneResult {
  const res: PruneResult = { removed: 0, bytes: 0, by: {} };
  const deadline = Date.now() + budgetMs;
  RULES.forEach(([name, rule], i) => {
    const t: Tally = { removed: 0, bytes: 0 };
    try {
      rule(t, now, Date.now() + Math.max(0, deadline - Date.now()) / (RULES.length - i));
    } catch {
      /* one rule failing must not stop the others */
    }
    if (!t.removed) return;
    res.removed += t.removed;
    res.bytes += t.bytes;
    res.by[name] = t.removed;
  });
  return res;
}
