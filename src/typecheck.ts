/**
 * Post-edit type check for TypeScript (SWE-agent's lint guardrail, type-aware). Before an Edit/Write of a .ts file
 * the errors already present in that file and the files that import it are noted; after the edit only NEW errors are
 * reported, so pre-existing breakage never sends Claude off course. Uses the project's own TypeScript and tsconfig,
 * checks just the edited file plus its in-project importers (a signature change shows up at the callers), and stays
 * silent when nothing new broke. A project where one check takes too long, or gets killed by the hook timeout, is
 * skipped for a day, in every session (a busy machine or an interrupted edit must not turn the check off for long).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { paths, ensureDir, readJson, writeJsonAtomic } from './config.js';
import { graphIndexFor, projectImports } from './graph.js';

const TS_RE = /\.(ts|tsx|mts|cts)$/i;
const SLOW_MS = 2500;
const SLOW_FOR_MS = 86400000;
const STALE_RUN_MS = 60000; // no hook lives this long: an older marker is a killed run, whatever owns its pid now
const MAX_IMPORTERS = 6;

interface State {
  base?: Record<string, string[]>;
}

function stateFile(sid: string): string {
  return path.join(paths.home(), 'typecheck', `${sid.replace(/[^\w-]/g, '_')}.json`);
}

function loadState(sid: string): State {
  const r = readJson(stateFile(sid));
  return r.ok && r.value && typeof r.value === 'object' ? (r.value as State) : {};
}

function saveState(sid: string, s: State): void {
  const file = stateFile(sid);
  const dir = path.dirname(file);
  ensureDir(dir);
  if (!fs.existsSync(file)) {
    // A new session: drop state files of sessions idle for 2+ days.
    for (const f of fs.readdirSync(dir)) {
      try {
        if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 2 * 86400000) fs.rmSync(path.join(dir, f), { force: true });
      } catch {
        /* best-effort */
      }
    }
  }
  writeJsonAtomic(file, s);
}

/** Read once per call so a loaded machine (or a test) can raise the budget. */
const budget = (): number => Number(process.env.GRUG_TYPECHECK_BUDGET_MS) || SLOW_MS;

interface Slow {
  running?: { pid: number; ts: number };
  slowAt?: number;
}

const slowFile = (): string => path.join(paths.home(), 'typecheck-slow.json');

function loadSlow(): Record<string, Slow> {
  const r = readJson(slowFile());
  return r.ok && r.value && typeof r.value === 'object' ? (r.value as Record<string, Slow>) : {};
}

function updateSlow(project: string, change: (e: Slow) => void): void {
  const all = loadSlow();
  const e = all[project] || {};
  change(e);
  if (e.running || e.slowAt) all[project] = e;
  else delete all[project];
  writeJsonAtomic(slowFile(), all);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** A marker whose process is gone means the check was killed before it could say it was slow. */
function isSlow(project: string): boolean {
  const e = loadSlow()[project];
  if (!e) return false;
  if (e.slowAt && Date.now() - e.slowAt < SLOW_FOR_MS) return true;
  const run = e.running;
  if (!run || (alive(run.pid) && Date.now() - run.ts < STALE_RUN_MS)) return false;
  updateSlow(project, (x) => {
    delete x.running;
    x.slowAt = Date.now();
  });
  return true;
}

/** typeErrors with the project marked as being checked, so a kill by the hook timeout still leaves a trace. */
function timedErrors(cwd: string, abs: string, budgetMs: number): ReturnType<typeof typeErrors> {
  const project = path.resolve(cwd);
  const owner = !loadSlow()[project]?.running; // another session is checking: leave its marker alone
  if (owner) updateSlow(project, (e) => (e.running = { pid: process.pid, ts: Date.now() }));
  const r = typeErrors(cwd, abs);
  const slow = !!r && r.ms > budgetMs;
  if (owner || slow) {
    updateSlow(project, (e) => {
      if (owner) delete e.running;
      if (slow) e.slowAt = Date.now();
    });
  }
  return r;
}

/** The tsconfig that compiles this file: the found one, or in a solution-style root (Vite) one it references. */
function configFor(ts: any, cfgPath: string, abs: string): any {
  const parse = (p: string) => ts.getParsedCommandLineOfConfigFile(p, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
  const has = (c: any) => !!c && c.fileNames.some((f: string) => path.resolve(f) === abs);
  const root = parse(cfgPath);
  if (has(root)) return root;
  for (const ref of root?.projectReferences || []) {
    const c = parse(ts.resolveProjectReferencePath(ref));
    if (has(c)) return c;
  }
  // An ordinary config's options still fit a file it leaves out (tests, scripts). A solution-style root has none
  // of its own: default options would only invent errors.
  return root && root.fileNames.length ? root : null;
}

/** In-project files that import this file (code graph cache, or a quick build for a small repo). */
export function importersOf(cwd: string, abs: string): string[] {
  const { index } = graphIndexFor(cwd, 120);
  if (!index) return [];
  const rel = path.relative(index.root, abs).split(path.sep).join('/');
  return index.files
    .filter((f) => f.rel !== rel && projectImports(index, f, 8).includes(rel))
    .slice(0, MAX_IMPORTERS)
    .map((f) => path.join(index.root, f.rel));
}

/** Error fingerprints (file + message, no line numbers: lines move with edits) for `abs` and its importers. */
export function typeErrors(cwd: string, abs: string): { errors: { file: string; line: number; text: string; fp: string }[]; ms: number } | null {
  let ts: any;
  try {
    ts = createRequire(path.join(cwd, 'noop.js'))('typescript');
  } catch {
    return null; // no TypeScript in this project
  }
  const t0 = Date.now();
  try {
    const cfgPath = ts.findConfigFile(path.dirname(abs), ts.sys.fileExists);
    if (!cfgPath || !path.resolve(cfgPath).startsWith(path.resolve(cwd) + path.sep)) return null; // no tsconfig of this project
    const parsed = configFor(ts, cfgPath, abs);
    if (!parsed) return null;
    const files = [abs, ...importersOf(cwd, abs)].filter((f) => fs.existsSync(f));
    // The project's ambient declarations are roots too (errors are still collected only for `files`).
    const ambient = parsed.fileNames.filter((f: string) => /\.d\.[mc]?ts$/i.test(f));
    const program = ts.createProgram([...files, ...ambient], { ...parsed.options, noEmit: true, skipLibCheck: true, incremental: false, composite: false });
    const errors: { file: string; line: number; text: string; fp: string }[] = [];
    for (const f of files) {
      const sf = program.getSourceFile(f);
      if (!sf) continue;
      for (const d of [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        const line = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
        const rel = path.relative(cwd, f);
        errors.push({ file: rel, line, text, fp: `${rel}\u0000TS${d.code}\u0000${text}` });
      }
    }
    return { errors, ms: Date.now() - t0 };
  } catch {
    return null;
  }
}

function eligible(cwd: string, file: string): string | null {
  if (!file || !TS_RE.test(file) || /\.d\.[mc]?ts$/i.test(file)) return null;
  const abs = path.resolve(cwd, file);
  return abs.startsWith(path.resolve(cwd) + path.sep) && !abs.includes(`${path.sep}node_modules${path.sep}`) ? abs : null;
}

/** PreToolUse: remember the errors that exist before this edit. */
export function typeBaseline(sid: string, cwd: string, file: string, budgetMs = budget()): void {
  const abs = eligible(cwd, file);
  if (!abs || isSlow(path.resolve(cwd))) return;
  const s = loadState(sid);
  const r = fs.existsSync(abs) ? timedErrors(cwd, abs, budgetMs) : { errors: [], ms: 0 };
  if (!r) return;
  s.base = s.base || {};
  s.base[abs] = r.errors.map((e) => e.fp);
  saveState(sid, s);
}

/** PostToolUse: text for Claude about errors this edit introduced, or null. */
export function typeCheckMessage(sid: string, cwd: string, file: string, budgetMs = budget()): string | null {
  const abs = eligible(cwd, file);
  if (!abs) return null;
  const s = loadState(sid);
  const before = s.base?.[abs];
  if (!before || isSlow(path.resolve(cwd))) return null; // no baseline: cannot tell new from old
  const r = timedErrors(cwd, abs, budgetMs);
  if (!r) return null;
  const seen = new Set(before);
  const fresh = r.errors.filter((e) => !seen.has(e.fp));
  // The new state is the baseline for the next edit of this file, so an error is reported once.
  s.base![abs] = r.errors.map((e) => e.fp);
  saveState(sid, s);
  if (!fresh.length) return null;
  const lines = fresh.slice(0, 6).map((e) => `${e.file}:${e.line} ${e.text.length > 220 ? e.text.slice(0, 220) + '…' : e.text}`);
  const more = fresh.length > 6 ? `\n(+${fresh.length - 6} more)` : '';
  return `grugbrain type check: this edit introduced ${fresh.length} new type error${fresh.length > 1 ? 's' : ''} (errors that were already there are not listed):\n${lines.join('\n')}${more}`;
}
