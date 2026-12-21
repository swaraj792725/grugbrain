/**
 * One maintenance pass: ingest pending sessions -> consolidate -> export vault -> render graph.
 * Runs after every session end (detached) and every 30 min in the daemon. Guarded by a lock
 * file so concurrent hooks/daemon never clobber memory.json.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureDir, loadConfig, paths } from '../config.js';
import { recordActivity } from '../stats.js';
import { writeGraphHtml } from './graphhtml.js';
import { consolidate, ingestPending, loadMemory, MemoryDB, saveMemory } from './store.js';
import { exportVault } from './vault.js';

// A maintain run on a big history takes a minute or more. Breaking the lock on age alone (it was 60 s) let a second run
// start next to a live one; both slowed down, more broke in, and ~40 piled up for hours, each saving over the others
// (2026-12-14). A lock is stale only when its holder is gone, or after LOCK_MAX_MS as a last resort. 20 min was still
// too short for a slow run: 18 copies piled up again (2026-12-21), each ~550 MB.
const LOCK_MAX_MS = 3 * 60 * 60 * 1000;
const lockFile = () => path.join(paths.home(), 'memory.lock');
const lastFile = () => path.join(paths.home(), 'maintain-last');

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
}

export function maintain(opts: { quietMs?: number } = {}): MaintainResult | null {
  const cfg = loadConfig();
  return withMemoryLock(() => {
    const db: MemoryDB = loadMemory();
    const ingested = ingestPending(db, opts.quietMs ?? 0);
    const rep = consolidate(db, cfg.memory);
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
    try {
      fs.writeFileSync(lastFile(), String(Date.now()));
    } catch {
      /* best-effort */
    }
    return { ingested, ...rep, vaultDir, graph: paths.graphHtml() };
  });
}
