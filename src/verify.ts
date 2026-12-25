/**
 * Verify before done (Stop hook). Claude Code's own guidance: the biggest quality lever is a pass/fail
 * check that Claude must satisfy. grug runs the project's own check once when files changed this turn and,
 * if it fails, sends Claude back with only the failing lines. Costs tokens only when something is broken.
 *
 *  - Change-gated: no edits this turn (or the same edits already checked) -> nothing runs.
 *  - Bounded: at most `verifyMaxRounds` send-backs per prompt, a hard timeout, and any doubt -> stay silent.
 *  - Contained: the check runs in its own process group at low priority, one at a time, and the whole group
 *    is killed on timeout or exit. A project whose check once ran past the timeout is skipped from then on.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { GrugConfig, grugHome } from './config.js';
import { BufferEvent, appendBuffer, readBuffer } from './memory/store.js';
import { recordActivity } from './stats.js';
import { estimateTokens } from './tokens.js';

const NON_CODE = /\.(md|mdx|txt|rst|lock|log|png|jpe?g|gif|webp|svg|ico|pdf|csv)$/i;
const FAIL_LINE = /\b(error|fail(ed|ure|ing)?|assert(ion)?|expected|received|exception|traceback|panic|cannot|not found|undefined|TS\d{4}|E\d{4})\b|✗|✖|×|^\s*at .+:\d+|^\s*File ".+", line \d+/i;
const MAX_CHARS = 1800;
/** Below the Stop hook's own 120 s, with room for the metering that runs first: a killed hook records nothing. */
const MAX_TIMEOUT_SEC = 100;
/** How long a project's known failure is still treated as "already failing before this session". */
const KNOWN_FAIL_MS = 7 * 24 * 3600 * 1000;
/** The check never got to judge the code (no interpreter, runner or tests). */
const ENV_ERROR = /No module named pytest|command not found/;

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * A solution-style tsconfig (`files: []` plus references) makes `tsc --noEmit` check nothing and exit 0.
 * `tsc -b --noEmit` checks the references but needs TypeScript 5.6; older: no type check rather than a fake pass.
 */
function tscCheck(cwd: string): string | null {
  let cfg: any = null;
  try {
    // tsconfig is JSON with comments and trailing commas; strings are matched first so "@/*" survives.
    const raw = fs.readFileSync(path.join(cwd, 'tsconfig.json'), 'utf8');
    cfg = JSON.parse(
      raw
        .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str || '')
        .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, str) => str || '')
    );
  } catch {
    /* unreadable: tsc itself will say so */
  }
  const solution = Array.isArray(cfg?.files) && !cfg.files.length && Array.isArray(cfg.references) && cfg.references.length > 0 && !cfg.include;
  if (!solution) return 'node_modules/.bin/tsc --noEmit';
  const [major, minor] = String(readJson(path.join(cwd, 'node_modules', 'typescript', 'package.json'))?.version || '').split('.').map(Number);
  return major > 5 || (major === 5 && minor >= 6) ? 'node_modules/.bin/tsc -b --noEmit' : null;
}

/** The command that checks this project, or null. Only fast, standard checks; `quality.verifyCommand` overrides. */
export function detectCheck(cwd: string, override = ''): string | null {
  if (override.trim()) return override.trim();
  const has = (f: string) => fs.existsSync(path.join(cwd, f));
  const pkg = has('package.json') ? readJson(path.join(cwd, 'package.json')) : null;
  if (pkg) {
    const scripts = pkg.scripts || {};
    // Monorepos: the root check walks every package (minutes, GBs of RAM). Only an explicit verifyCommand runs there.
    if (pkg.workspaces || ['pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json', 'rush.json'].some(has)) return null;
    if (/(^|\s)(-r|--recursive)(\s|$)|\bturbo run\b|\bnx run-many\b|\blerna run\b/.test(`${scripts.typecheck || ''} ${scripts.test || ''}`)) return null;
    const parts: string[] = [];
    if (scripts.typecheck) parts.push('npm run -s typecheck');
    else if (has('tsconfig.json') && has('node_modules/.bin/tsc')) {
      const tsc = tscCheck(cwd);
      if (tsc) parts.push(tsc);
    }
    const test = String(scripts.test || '');
    if (test && !/no test specified/.test(test)) parts.push('npm test --silent');
    if (parts.length) return parts.join(' && ');
    return null;
  }
  if (has('Cargo.toml')) return 'cargo check -q';
  if (has('go.mod')) return 'go vet ./...';
  if (has('pytest.ini') || has('tox.ini') || has('conftest.py') || (has('pyproject.toml') && /pytest/.test(fs.readFileSync(path.join(cwd, 'pyproject.toml'), 'utf8')))) {
    // The project's own venv first; plain `python` does not exist on a stock macOS.
    const venv = ['.venv/bin/python', 'venv/bin/python'].find(has);
    return `${venv || 'python3'} -m pytest -x -q`;
  }
  return null;
}

/** Index of the event that opened this turn (a typed prompt or a turn the app started), or -1. */
export function turnStart(events: BufferEvent[]): number {
  let i = events.length - 1;
  while (i >= 0 && events[i].t !== 'prompt' && events[i].t !== 'turn') i--;
  return i;
}

/** Files edited in this turn, inside the project, that are code. */
export function editedThisTurn(events: BufferEvent[], cwd: string): string[] {
  const i = turnStart(events);
  const root = path.resolve(cwd) + path.sep;
  const out = new Set<string>();
  for (const e of events.slice(i + 1)) {
    if (e.t === 'file' && e.op === 'edit') {
      const abs = path.resolve(e.path);
      if (abs.startsWith(root) && !NON_CODE.test(abs) && !abs.includes(`${path.sep}node_modules${path.sep}`)) out.add(abs);
    }
  }
  return [...out];
}

function signature(files: string[]): string {
  const h = createHash('sha1');
  for (const f of files.sort()) {
    try {
      const st = fs.statSync(f);
      h.update(`${f}|${st.mtimeMs}|${st.size};`);
    } catch {
      h.update(`${f}|gone;`);
    }
  }
  return h.digest('hex').slice(0, 12);
}

/** Only the lines that say what is wrong, with a little context; falls back to the tail. */
export function failureExcerpt(raw: string, maxChars = MAX_CHARS): string {
  const lines = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n').split('\n');
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (FAIL_LINE.test(l)) {
      keep.add(i);
      if (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) keep.add(i + 1);
    }
  });
  let picked = [...keep].sort((a, b) => a - b).map((i) => lines[i].trimEnd());
  if (!picked.length) picked = lines.filter((l) => l.trim()).slice(-25);
  // Drop exact repeats (a failing suite prints the same frame many times).
  picked = picked.filter((l, i) => picked.indexOf(l) === i);
  let text = picked.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars * 0.6) + '\n…\n' + text.slice(-maxChars * 0.35);
  return text;
}

export interface RunResult {
  status: number | null;
  output: string;
  timedOut: boolean;
}
export type CheckRunner = (cmd: string, cwd: string, timeoutMs: number) => RunResult | Promise<RunResult>;

export interface VerifyResult {
  block: boolean;
  reason?: string;
  /** A line for the user only: the check is red but Claude is not sent back. */
  notice?: string;
}

/**
 * Decide at Stop. Returns {block:true, reason} only when the check ran, failed, and rounds remain.
 * `run` is injectable for tests.
 */
export async function verifyAtStop(cfg: GrugConfig, sid: string, cwd: string, now: number, run: CheckRunner = runCheck): Promise<VerifyResult> {
  const q = cfg.quality;
  if (!q.verify) return { block: false };
  const events = readBuffer(sid);
  const files = editedThisTurn(events, cwd);
  if (!files.length) return { block: false };
  const sig = signature(files);
  const turn = events.slice(turnStart(events) + 1).filter((e): e is Extract<BufferEvent, { t: 'verify' }> => e.t === 'verify');
  // Told once per turn: a turn can stop many times, and the same line each time is noise.
  const told = events.slice(turnStart(events) + 1).some((e) => e.t === 'nudge' && e.k === 'verify');
  const stillRed = (c: string | null): VerifyResult => {
    if (!c || told) return { block: false };
    appendBuffer(sid, { t: 'nudge', ts: now, k: 'verify' });
    return { block: false, notice: `grugbrain: \`${c}\` still fails after this turn's edits` };
  };
  const lastRed = turn[turn.length - 1]?.ok === false;
  // These exact edits were already checked.
  if (turn.some((v) => v.sig === sig)) return lastRed ? stillRed(detectCheck(cwd, q.verifyCommand)) : { block: false };
  const failedRounds = turn.filter((v) => v.ok === false).length;
  if (failedRounds >= q.verifyMaxRounds) return stillRed(detectCheck(cwd, q.verifyCommand));
  const cmd = detectCheck(cwd, q.verifyCommand);
  if (!cmd) return { block: false };
  const limit = Math.min(q.verifyTimeoutSec, MAX_TIMEOUT_SEC);
  if (isSlow(cwd, cmd, limit, q.verifySlowSec)) return { block: false };
  const release = acquireLock(now, limit);
  if (!release) return { block: false }; // another session's check is running: never stack them
  const t0 = Date.now();
  let r: RunResult;
  try {
    r = await run(cmd, cwd, limit * 1000);
  } finally {
    release();
  }
  const ms = Date.now() - t0;
  if (r.timedOut || r.status === null) {
    appendBuffer(sid, { t: 'verify', ts: now, sig, ok: null, ms });
    if (r.timedOut) {
      markSlow(cwd, cmd, limit, now);
      recordActivity({ kind: 'verify', msg: `Check \`${cmd}\` ran past ${limit}s; stopped it and will skip it in this project (set quality.verifyCommand to a faster check)`, tokens: 0, project: path.basename(cwd) });
    }
    return { block: false };
  }
  // pytest exits 5 when it collected no tests.
  if (r.status !== 0 && (r.status === 126 || r.status === 127 || ENV_ERROR.test(r.output) || (r.status === 5 && cmd.includes('pytest')))) {
    appendBuffer(sid, { t: 'verify', ts: now, sig, ok: null, ms });
    recordActivity({ kind: 'verify', msg: `Check \`${cmd}\` could not run here (exit ${r.status}); not counted (set quality.verifyCommand)`, tokens: 0, project: path.basename(cwd) });
    return { block: false };
  }
  if (noteDuration(cwd, cmd, ms, q.verifySlowSec, now))
    recordActivity({
      kind: 'verify',
      msg: `Check \`${cmd}\` took over ${q.verifySlowSec}s twice in a row; skipping it in this project so turns end quickly (quality.verifySlowSec, or set quality.verifyCommand to a faster check)`,
      tokens: 0,
      project: path.basename(cwd)
    });
  if (r.status === 0) {
    appendBuffer(sid, { t: 'verify', ts: now, sig, ok: true, ms });
    forgetFailure(cwd);
    recordActivity({ kind: 'verify', msg: `Checked the edits before finishing: \`${cmd}\` passed (${(ms / 1000).toFixed(1)}s)`, tokens: 0, project: path.basename(cwd) });
    return { block: false };
  }
  const excerpt = failureExcerpt(r.output);
  // Same failure as one already shown since the check last passed (any earlier round or prompt): Claude has seen it, it
  // is most likely not caused by these edits. Sending it back again would only burn a full-context turn.
  const fp = createHash('sha1').update(excerpt.replace(/\d+(\.\d+)?\s*(ms|s)\b/g, '').replace(/\d+/g, '#')).digest('hex').slice(0, 12);
  let passed = events.length - 1;
  while (passed >= 0) {
    const e = events[passed];
    if (e.t === 'verify' && e.ok === true) break;
    passed--;
  }
  const seen = events.slice(passed + 1).some((e) => e.t === 'verify' && e.ok === false && e.fp === fp);
  appendBuffer(sid, { t: 'verify', ts: now, sig, ok: false, ms, fp });
  if (seen) {
    recordActivity({ kind: 'verify', msg: `Check \`${cmd}\` fails the same way as before; not sending Claude back again`, tokens: 0, project: path.basename(cwd) });
    return stillRed(cmd);
  }
  if (knownFailure(cwd, cmd, fp, now)) {
    recordActivity({ kind: 'verify', msg: `Check \`${cmd}\` was already failing before this session; not sending Claude back`, tokens: 0, project: path.basename(cwd) });
    return { block: false, notice: `grugbrain: \`${cmd}\` was already failing before this session` };
  }
  rememberFailure(cwd, cmd, fp, now);
  const round = failedRounds + 1;
  const reason =
    `grugbrain verify: \`${cmd}\` FAILED after your edits (round ${round}/${q.verifyMaxRounds}). Failing output:\n${excerpt}\n` +
    `Fix the cause, not the check (do not skip or weaken tests). If this failure is unrelated to your edits, say so in one line and finish.`;
  recordActivity({ kind: 'verify', msg: `Sent Claude back: \`${cmd}\` failed after edits (round ${round})`, tokens: -estimateTokens(reason), project: path.basename(cwd) });
  return { block: true, reason };
}

const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Run the check in its own process group at low priority; on timeout, when the shell exits, or when this hook
 * process is killed, the whole group is killed. A plain spawnSync timeout kills only the shell: pnpm/vitest and
 * their workers lived on as orphans at 1-2 GB each and piled up until the machine swapped.
 */
export function runCheck(cmd: string, cwd: string, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const env = { ...process.env, CI: '1', FORCE_COLOR: '0', GRUG_DISABLE: '1' };
    const child = spawn(cmd, { cwd, shell: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    try {
      if (child.pid) os.setPriority(child.pid, 10);
    } catch {
      /* best-effort */
    }
    let out = '';
    let timedOut = false;
    let settled = false;
    const killAll = () => {
      if (!child.pid) return;
      try {
        if (win) child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const onSignal = (sig: NodeJS.Signals) => {
      killAll();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };
    process.once('exit', killAll);
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    const add = (b: Buffer) => {
      if (out.length < MAX_OUTPUT) out += b.toString('utf8');
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      killAll();
    }, timeoutMs);
    let status: number | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      process.removeListener('exit', killAll);
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
      resolve({ status: timedOut ? null : status, output: out, timedOut });
    };
    let grace: NodeJS.Timeout | undefined;
    child.on('error', () => {
      status = null;
      finish();
    });
    child.on('exit', (code) => {
      status = code;
      killAll(); // leftovers in the group (workers, watchers) go too, which also closes their pipes
      grace = setTimeout(finish, 2000);
    });
    child.on('close', finish);
  });
}

function slowFile(): string {
  return path.join(grugHome(), 'verify-slow.json');
}

/**
 * A check that once ran past the timeout here, or took over slowSec twice in a row, is skipped until
 * that limit is raised or the command changes. The turn does not end until the check does.
 */
function isSlow(cwd: string, cmd: string, timeoutSec: number, slowSec: number): boolean {
  const e = (readJson(slowFile()) || {})[path.resolve(cwd)];
  if (!e || e.cmd !== cmd) return false;
  if (e.timeoutSec) return timeoutSec <= e.timeoutSec;
  return !!e.slowSec && slowSec > 0 && slowSec <= e.slowSec;
}

/** Count slow runs in a row; true when this one marks the check slow (2 in a row over slowSec). A fast run resets it. */
function noteDuration(cwd: string, cmd: string, ms: number, slowSec: number, now: number): boolean {
  if (slowSec <= 0) return false;
  try {
    const all = readJson(slowFile()) || {};
    const key = path.resolve(cwd);
    const e = all[key]?.cmd === cmd ? all[key] : undefined;
    if (ms <= slowSec * 1000) {
      if (!e?.over) return false;
      delete all[key];
    } else {
      const over = (e?.over || 0) + 1;
      all[key] = over >= 2 ? { cmd, slowSec, ms, ts: now } : { cmd, over, ts: now };
    }
    fs.mkdirSync(grugHome(), { recursive: true });
    fs.writeFileSync(slowFile(), JSON.stringify(all, null, 2));
    return !!all[key]?.slowSec;
  } catch {
    return false;
  }
}

function markSlow(cwd: string, cmd: string, timeoutSec: number, now: number): void {
  try {
    const all = readJson(slowFile()) || {};
    all[path.resolve(cwd)] = { cmd, timeoutSec, ts: now };
    fs.mkdirSync(grugHome(), { recursive: true });
    fs.writeFileSync(slowFile(), JSON.stringify(all, null, 2));
  } catch {
    /* best-effort */
  }
}

function failFile(): string {
  return path.join(grugHome(), 'verify-fail.json');
}

/** The last failure Claude was sent back for in each project, so a new session is not sent back for it again. */
function knownFailure(cwd: string, cmd: string, fp: string, now: number): boolean {
  const e = (readJson(failFile()) || {})[path.resolve(cwd)];
  return !!e && e.cmd === cmd && e.fp === fp && now - e.ts < KNOWN_FAIL_MS;
}

function writeFailures(all: Record<string, unknown>): void {
  try {
    fs.mkdirSync(grugHome(), { recursive: true });
    fs.writeFileSync(failFile(), JSON.stringify(all, null, 2));
  } catch {
    /* best-effort */
  }
}

function rememberFailure(cwd: string, cmd: string, fp: string, now: number): void {
  writeFailures({ ...(readJson(failFile()) || {}), [path.resolve(cwd)]: { cmd, fp, ts: now } });
}

function forgetFailure(cwd: string): void {
  const all = readJson(failFile());
  const key = path.resolve(cwd);
  if (!all?.[key]) return;
  delete all[key];
  writeFailures(all);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** One check at a time on this machine (parallel sessions each running a full suite is what eats the RAM). */
function acquireLock(now: number, timeoutSec: number): (() => void) | null {
  const file = path.join(grugHome(), 'verify.lock');
  try {
    fs.mkdirSync(grugHome(), { recursive: true });
    const held = readJson(file);
    if (held && alive(held.pid) && now - held.ts < (timeoutSec + 60) * 1000) return null;
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ts: now }), { flag: 'wx' });
  } catch {
    return null;
  }
  return () => {
    try {
      if (readJson(file)?.pid === process.pid) fs.rmSync(file, { force: true });
    } catch {
      /* best-effort */
    }
  };
}
