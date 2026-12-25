/**
 * Throwaway sessions: Claude Code runs whose working folder is inside the OS temp folder. Scripts start these
 * (`claude -p` in a mkdtemp dir); nobody reads grug's style or memory there, and their buffers filled grug's memory with
 * thousands of one-off "projects" (Prajna's engine: 15k of 16.8k session buffers, 193 of 267 projects, 2026-12-21).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GrugConfig } from './config.js';

let roots: string[] | undefined;
function tempRoots(): string[] {
  if (roots) return roots;
  const set = new Set<string>(['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']);
  for (const d of [os.tmpdir(), process.env.TMPDIR || '']) {
    if (!d) continue;
    set.add(path.resolve(d));
    try {
      set.add(fs.realpathSync(d));
    } catch {
      /* gone */
    }
  }
  return (roots = [...set].map((r) => r.replace(/[\\/]+$/, '')));
}

/** Is `dir` inside a temp folder? */
export function isTempDir(dir: string | undefined): boolean {
  if (!dir) return false;
  const d = path.resolve(dir);
  return tempRoots().some((r) => d === r || d.startsWith(r + path.sep) || d.startsWith(r + '/'));
}

/** Should grug treat a session in `cwd` as throwaway (no injected context, nothing kept in memory)? */
export function throwaway(cfg: Pick<GrugConfig, 'memory'>, cwd: string | undefined): boolean {
  const mode = cfg.memory?.tempDirs || 'auto';
  if (mode === 'keep') return false;
  if (mode === 'auto' && process.env.GRUG_HOME) return false;
  return isTempDir(cwd);
}
