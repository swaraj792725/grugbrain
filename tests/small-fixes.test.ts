import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { runHook } from '../src/hooks.js';
import { defaultConfig, paths, setConfigValue } from '../src/config.js';
import { appendBuffer, readBuffer } from '../src/memory/store.js';
import { saveHandoff, takeHandoff } from '../src/handoff.js';
import { appStatus } from '../src/statusline.js';
import { recordActivity } from '../src/stats.js';
import { verifyAtStop } from '../src/verify.js';

/** Run cli.ts in this process (it runs main() on import) until `done`. */
async function runCli(args: string[], done: (out: string) => boolean): Promise<string> {
  let out = '';
  const argv = process.argv;
  vi.resetModules();
  process.argv = ['node', 'cli.js', ...args];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => void (out += `[exit ${code}]\n`)) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void (out += a.join(' ') + '\n'));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void (out += a.join(' ') + '\n'));
  try {
    await import('../src/cli.js');
    await vi.waitFor(() => expect(done(out), out).toBe(true), { timeout: 60_000, interval: 20 });
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
  }
  return out;
}

describe('small fixes', () => {
  const sb = useSandbox();
  const project = () => {
    const cwd = path.join(sb.dir(), 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    return cwd;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../src/discover.js');
  });

  it('a system-started turn counts as a new turn for the screenshot guard', async () => {
    const shot = () => runHook('pre-tool', { session_id: 'ss', cwd: project(), tool_name: 'mcp__browser__take_screenshot', tool_input: {} }) as Promise<any>;
    await runHook('post-tool', { session_id: 'ss', cwd: project(), tool_name: 'mcp__browser__take_screenshot', tool_input: {}, tool_response: { content: [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAABQAAAALQCAYAAAA=', mimeType: 'image/png' }] } });
    expect(readBuffer('ss').some((e) => e.t === 'shot')).toBe(true);
    appendBuffer('ss', { t: 'turn', ts: Date.now() });
    expect((await shot())?.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it('a chat that went on through a system turn after an end event is not ended', () => {
    const now = Date.now();
    const give = (sid: string, ts: number) => saveHandoff({ ts, sessionId: sid, project: 'p~1', contextTokens: 90000, text: `goal of ${sid}` }, 'stop');
    appendBuffer('over', { t: 'end', ts: now - 3600_000 });
    give('over', now - 7200_000);
    appendBuffer('went-on', { t: 'end', ts: now - 1000 });
    appendBuffer('went-on', { t: 'turn', ts: now });
    give('went-on', now);
    // the live one is left alone, though newer
    expect(takeHandoff('p~1', 'new', 24)?.sessionId).toBe('over');
    expect(takeHandoff('p~1', 'newer', 24)).toBeNull();
  });

  it('the app scene says an estimated saving is an estimate', () => {
    fs.mkdirSync(paths.cache(), { recursive: true });
    fs.writeFileSync(path.join(paths.cache(), 'statusline.json'), JSON.stringify({ ts: Date.now(), pct: 0.2, netUsd: 5, estimated: true }));
    const s = appStatus(undefined, Date.now());
    expect(s.estimated).toBe(true);
    expect(s.grug?.act).toBe('proud');
    expect(s.grug?.say).toContain('est.');
  });

  it('alerts while the newest check of this project is red and recent', () => {
    const project_ = path.basename(process.cwd());
    const now = Date.now();
    const red = () => appStatus(undefined, now).alerts.some((a) => a.startsWith('check still fails'));
    recordActivity({ kind: 'verify', msg: 'Sent Claude back: `npm test` failed after edits (round 1)', project: project_, ts: now - 200_000 });
    expect(red()).toBe(false); // old
    recordActivity({ kind: 'verify', msg: '`npm test` still fails after this turn\'s edits', project: project_, ts: now - 5000 });
    recordActivity({ kind: 'verify', msg: 'Check `npm test` passed', project: 'other', ts: now - 1000 });
    expect(red()).toBe(true);
    recordActivity({ kind: 'verify', msg: 'Checked the edits before finishing: `npm test` passed (1.0s)', project: project_, ts: now });
    expect(red()).toBe(false);
  });

  it('says a check is still red once per turn', async () => {
    const cwd = project();
    fs.writeFileSync(path.join(cwd, 'a.js'), 'x');
    const cfg = defaultConfig();
    cfg.quality.verifyCommand = 'npm test';
    const red = () => ({ status: 1, output: 'AssertionError: 3 != 4\n', timedOut: false });
    const stop = () => verifyAtStop(cfg, 'v', cwd, Date.now(), red);
    const turn = () => {
      appendBuffer('v', { t: 'prompt', ts: Date.now(), text: 'go' });
      appendBuffer('v', { t: 'file', ts: Date.now(), path: path.join(cwd, 'a.js'), op: 'edit' });
    };
    turn();
    expect((await stop()).block).toBe(true);
    expect((await stop()).notice).toContain('still fails');
    expect((await stop()).notice).toBeUndefined();
    fs.appendFileSync(path.join(cwd, 'a.js'), 'y');
    expect((await stop()).notice).toBeUndefined(); // seen failure, same turn
    turn();
    fs.appendFileSync(path.join(cwd, 'a.js'), 'z');
    expect((await stop()).notice).toContain('still fails'); // a new turn is told again
  });

  it('reads --days through the real command line', async () => {
    let days: number | undefined;
    vi.doMock('../src/discover.js', () => ({ discover: (o: { days: number }) => ((days = o.days), { totalTokens: 0, transcripts: 0, rows: [] }) }));
    for (const args of [['discover', '--days', '3'], ['discover', '--days=4']]) {
      await runCli(args, (o) => o.includes('tool output'));
      expect(days).toBe(Number(args.join('=').split('=').pop()));
    }
    const out = await runCli(['slim', '--plugins', '--days', '45'], (o) => /day\(s\) of history/.test(o));
    expect(out).toContain('uses counted over 45 days');
  }, 120_000);

  it('rejects bad --runs and --tasks before quoting a session count', async () => {
    for (const bad of [['--runs', '0'], ['--runs', 'two'], ['--runs=1.5'], ['--runs'], ['--tasks', 'nope'], ['--tasks=']]) {
      const out = await runCli(['bench', ...bad], (o) => o.includes('[exit'));
      expect(out, bad.join(' ')).toContain('[exit 1]');
      expect(out).toContain('wants');
      expect(out).not.toContain('Re-run with --yes');
    }
    expect(await runCli(['bench', '--runs', '2', '--tasks', 'find-threshold'], (o) => o.includes('--yes'))).toContain('runs 4 real');
  }, 120_000);
});

describe('read guard promise: an identical repeat goes through', () => {
  const sb = useSandbox();
  const setup = () => {
    const cwd = path.join(sb.dir(), 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    const file = path.join(cwd, 'orders.ts');
    let body = '';
    for (let i = 0; body.length < 30_000; i++) body += `export function orderHelper${i}(a: number, b: number) {\n  const total = a * ${i + 2} + b;\n  const rounded = Math.round(total * 100) / 100;\n  if (rounded < 0) throw new Error('negative total ${i}');\n  return { rounded, total };\n}\n\n`;
    fs.writeFileSync(file, body);
    const pre = async (sid: string, ti: object = {}) => ((await runHook('pre-tool', { session_id: sid, cwd, tool_name: 'Read', tool_input: { file_path: file, ...ti } })) as any)?.hookSpecificOutput?.permissionDecision;
    const post = (sid: string, ti: object) => runHook('post-tool', { session_id: sid, cwd, tool_name: 'Read', tool_input: { file_path: file, ...ti } });
    return { file, pre, post };
  };

  for (const reread of [false, true]) {
    it(`denies once per session (reread guard ${reread ? 'on' : 'off'})`, async () => {
      if (reread) setConfigValue('rereadGuard.enabled', 'true');
      const { pre, post } = setup();
      expect(await pre('s1')).toBe('deny');
      expect(await pre('s1')).toBeUndefined();
      expect(await pre('s2')).toBe('deny'); // each session is asked once
      await post('s2', { offset: 10, limit: 20 });
      expect(await pre('s2', { offset: 40, limit: 5 })).toBeUndefined();
      expect(await pre('s2')).toBeUndefined();
      expect(await pre('s2')).toBeUndefined();
    });
  }

  it('does not deny when the ask cannot be recorded, or every repeat would be denied', async () => {
    const { pre } = setup();
    fs.mkdirSync(path.dirname(paths.sessions()), { recursive: true });
    fs.writeFileSync(paths.sessions(), 'not a folder');
    expect(await pre('s3')).toBeUndefined();
  });
});
