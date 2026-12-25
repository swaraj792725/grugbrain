/**
 * One maintenance pass: ingest pending sessions -> consolidate -> export vault -> render graph.
 * Runs after every session end (detached) and every 30 min in the daemon. Guarded by a lock
 * file so concurrent hooks/daemon never clobber memory.json.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureDir, loadConfig, paths } from '../config.js';
import { recordActivity } from '../stats.js';
import { pruneAll } from '../prune.js';
import { writeGraphHtml } from './graphhtml.js';
import { consolidate, ingestPending, loadMemory, MemoryDB, saveMemory } from './store.js';
import { exportVault } from './vault.js';
import { throwaway } from '../throwaway.js';
import { writeAppSlim } from '../appslim.js';
import { updateToolUse } from '../tooluse.js';
import { desktopCodePresent } from '../toolsearch.js';

// A maintain run on a big history takes a minute or more. Breaking the lock on age alone (it was 60 s) let a second run
// start next to a live one; both slowed down, more broke in, and ~40 piled up for hours, each saving over the others
// (2026-12-14). A lock is stale only when its holder is gone, or after LOCK_MAX_MS as a last resort. 20 min was still
// too short for a slow run: 18 copies piled up again (2026-12-21), each ~550 MB.
const LOCK_MAX_MS = 3 * 60 * 60 * 1000;
const lockFile = () => path.join(paths.home(), 'memory.lock');
const lastFile = () => path.join(paths.home(), 'maintain-last');
const fullFile = () => path.join(paths.home(), 'maintain-full');
/** With nothing new to read, the consolidate + vault + graph pass (seconds on a big memory) runs at most this often. */
const FULL_EVERY_MS = 6 * 60 * 60 * 1000;
const pruneFile = () => path.join(paths.home(), 'prune-last');
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** Disk housekeeping (prune.ts) at most hourly; `force` runs it now. */
function prune(force?: boolean): void {
  try {
    if (!force && Date.now() - fs.statSync(pruneFile()).mtimeMs < PRUNE_EVERY_MS) return;
  } catch {
    /* never ran */
  }
  try {
    fs.writeFileSync(pruneFile(), String(Date.now()));
    pruneAll();
  } catch {
    /* best-effort */
  }
}

const toolsFile = () => path.join(paths.home(), 'maintain-tools');
const TOOLS_EVERY_MS = 60 * 60 * 1000;
const TOOLS_BUDGET_MS = 3000;
const TOOLS_BUILD_MS = 25000;

/**
 * Bring the tool-use index up to date and rewrite app-slim.json. Outside the memory lock: it has its own file.
 * The index is read hourly once it is complete ('done' in the stamp), every run while there is more to read.
 * The file is rewritten on every run: settings can change without a grug command, and the app trusts the file.
 */
export function toolUpkeep(force?: boolean): void {
  try {
    const slim = loadConfig().appSlim;
    if (!slim?.enabled) return;
    if (slim.tools && desktopCodePresent()) indexToolUse(force);
    writeAppSlim();
  } catch {
    /* never fails maintain */
  }
}

function indexToolUse(force?: boolean): void {
  try {
    if (!force) {
      try {
        if (fs.readFileSync(toolsFile(), 'utf8') === 'done' && Date.now() - fs.statSync(toolsFile()).mtimeMs < TOOLS_EVERY_MS) return;
      } catch {
        /* never ran */
      }
    }
    // The first build reads two weeks of transcripts (about two minutes of work on a busy machine): longer turns
    // until it is complete, so the first plan comes within the hour and not within the day. After that one short pass.
    let building = true;
    try {
      building = fs.readFileSync(toolsFile(), 'utf8') !== 'done';
    } catch {
      /* never ran */
    }
    const start = Date.now();
    let more = true;
    while (more && Date.now() - start < (building ? TOOLS_BUILD_MS : TOOLS_BUDGET_MS)) more = updateToolUse().more;
    fs.writeFileSync(toolsFile(), more ? 'more' : 'done');
  } catch {
    /* the file is still rewritten from the index as it is */
  }
}

function alive(pid: number): boolean {
  if (!pid || pid === process.pid) return pid === process.pid;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Is the memory lock held by a live process (and not ancient)? */
export function memoryLockHeld(now = Date.now()): boolean {
  try {
    const st = fs.statSync(lockFile());
    if (now - st.mtimeMs > LOCK_MAX_MS) return false;
    const pid = parseInt(fs.readFileSync(lockFile(), 'utf8'), 10);
    return Number.isFinite(pid) ? alive(pid) : now - st.mtimeMs < 60000;
  } catch {
    return false;
  }
}

/**
 * Should a hook / the daemon start a background maintain now? Not while one runs, and not within `gapMs` of the last
 * finished one: sessions end and compact many times an hour across parallel chats.
 */
export function maintainDue(gapMs = 10 * 60 * 1000, now = Date.now()): boolean {
  if (memoryLockHeld(now)) return false;
  try {
    return now - fs.statSync(lastFile()).mtimeMs >= gapMs;
  } catch {
    return true;
  }
}

export function withMemoryLock<T>(fn: () => T): T | null {
  ensureDir(paths.home());
  const lock = lockFile();
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      try {
        return fn();
      } finally {
        // Only remove our own lock: if it was broken meanwhile, the file now belongs to another run.
        try {
          if (parseInt(fs.readFileSync(lock, 'utf8'), 10) === process.pid) fs.unlinkSync(lock);
        } catch {
          /* ignore */
        }
      }
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (!memoryLockHeld()) fs.unlinkSync(lock);
      } catch {
        /* raced */
      }
      const until = Date.now() + 50;
      while (Date.now() < until) {
        /* brief spin: hooks are short-lived, no event loop to yield to */
      }
    }
  }
  return null;
}

export interface MaintainResult {
  ingested: number;
  folded: number;
  merged: number;
  pruned: number;
  nodes: number;
  vaultDir: string;
  graph: string;
  /** Nothing new was read and a full pass ran recently: consolidate, vault and graph were left alone. */
  skipped?: boolean;
}

export function maintain(opts: { quietMs?: number; force?: boolean } = {}): MaintainResult | null {
  const cfg = loadConfig();
  const result = withMemoryLock((): MaintainResult => {
    const db: MemoryDB = loadMemory();
    const skipCwd = (cwd: string) => throwaway(cfg, cwd);
    const sig = () => Object.entries(db.ingested || {}).reduce((a, [k, v]) => a + k.length + v, 0);
    const ledgerBefore = sig();
    const ingested = ingestPending(db, opts.quietMs ?? 0, { skipCwd, keepDays: cfg.memory.foldAfterDays });
    const stamp = (f: string) => {
      try {
        fs.writeFileSync(f, String(Date.now()));
      } catch {
        /* best-effort */
      }
    };
    let lastFull = 0;
    try {
      lastFull = fs.statSync(fullFile()).mtimeMs;
    } catch {
      /* never */
    }
    prune(opts.force);
    // Nothing new: decay-driven pruning and the vault can wait (the daemon asks every 20 min, hooks after every session).
    if (!ingested && !opts.force && Date.now() - lastFull < FULL_EVERY_MS) {
      if (sig() !== ledgerBefore) saveMemory(db);
      stamp(lastFile());
      return { ingested, folded: 0, merged: 0, pruned: 0, nodes: Object.keys(db.nodes).length, vaultDir: '', graph: paths.graphHtml(), skipped: true };
    }
    const rep = consolidate(db, cfg.memory, Date.now(), skipCwd);
    saveMemory(db);
    let vaultDir = '';
    try {
      vaultDir = exportVault(db, cfg.memory.vaultDir, cfg.memory.halfLifeDays).dir;
    } catch {
      /* vault is best-effort */
    }
    try {
      writeGraphHtml(db, paths.graphHtml(), cfg.memory.halfLifeDays);
    } catch {
      /* best-effort */
    }
    if (ingested || rep.folded || rep.merged || rep.pruned) {
      recordActivity({
        kind: 'consolidate',
        msg: `Memory: +${ingested} session(s), folded ${rep.folded}, merged ${rep.merged}, pruned ${rep.pruned} → ${rep.nodes} nodes`
      });
    }
    stamp(lastFile());
    stamp(fullFile());
    return { ingested, ...rep, vaultDir, graph: paths.graphHtml() };
  });
  // null = another run holds the lock, and it does this too
  if (result) toolUpkeep(opts.force);
  return result;
}
