import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { defaultConfig } from '../src/config.js';
import { appendBuffer } from '../src/memory/store.js';
import { detectCheck, editedThisTurn, verifyAtStop } from '../src/verify.js';
import { claimIn, proofCheck } from '../src/proof.js';

describe('verify and proof fixes', () => {
  const sb = useSandbox();

  const proj = (files: Record<string, string> = { 'package.json': '{"scripts":{"test":"x"}}', 'a.js': 'x' }) => {
    const cwd = fs.mkdtempSync(path.join(sb.dir(), 'q-'));
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
      fs.writeFileSync(path.join(cwd, f), c);
    }
    return cwd;
  };
  const prompt = (sid: string) => appendBuffer(sid, { t: 'prompt', ts: Date.now(), text: 'go' });
  const edit = (sid: string, cwd: string, f = 'a.js') => appendBuffer(sid, { t: 'file', ts: Date.now(), path: path.join(cwd, f), op: 'edit' });
  const change = (cwd: string) => fs.appendFileSync(path.join(cwd, 'a.js'), 'x');
  const result = (status: number, output = '') => () => ({ status, output, timedOut: false });
  const red = result(1, 'AssertionError: expected 3 to be 4\n');
  const check = (sid: string, cwd: string, run = red, now = Date.now(), cfg = defaultConfig()) => verifyAtStop(cfg, sid, cwd, now, run);

  it('gates-3: every non-blocking red path returns a notice naming the check', async () => {
    const cwd = proj();
    prompt('n');
    edit('n', cwd);
    expect((await check('n', cwd)).block).toBe(true);
    const still = { block: false, notice: "grugbrain: `npm test --silent` still fails after this turn's edits" };
    expect(await check('n', cwd)).toEqual(still); // same edits
    expect(await check('n', cwd)).toEqual({ block: false }); // told once per turn
    // each other non-blocking red path still tells the next turn
    const next = () => (prompt('n'), edit('n', cwd), change(cwd));
    next();
    expect(await check('n', cwd)).toEqual(still); // same failure as before
    next();
    const none = defaultConfig();
    none.quality.verifyMaxRounds = 0;
    expect(await check('n', cwd, red, Date.now(), none)).toEqual(still); // max rounds
  });

  it('gates-4: an environment error is not a failure; detectCheck avoids bare python', async () => {
    const cwd = proj();
    const cases: Array<[number, string]> = [[127, 'sh: python: command not found'], [126, 'denied'], [1, '/usr/bin/python3: No module named pytest']];
    for (const [i, [status, out]] of cases.entries()) {
      edit(`e${i}`, cwd);
      expect(await check(`e${i}`, cwd, result(status, out))).toEqual({ block: false });
    }
    const py = proj({ 'conftest.py': '', 'a.py': 'x' });
    expect(detectCheck(py)).toBe('python3 -m pytest -x -q');
    edit('e5', py, 'a.py');
    expect(await check('e5', py, result(5, 'no tests ran'))).toEqual({ block: false });
    expect(detectCheck(proj({ 'conftest.py': '', '.venv/bin/python': '' }))).toBe('.venv/bin/python -m pytest -x -q');
    expect(detectCheck(proj({ 'pytest.ini': '', 'venv/bin/python': '' }))).toBe('venv/bin/python -m pytest -x -q');
    edit('e6', cwd);
    expect((await check('e6', cwd, result(5, 'boom'))).block).toBe(true); // 5 only means "no tests" for pytest
  });

  it('gates-10: a failure known from an earlier session is noted, not sent back, until it passes or expires', async () => {
    const cwd = proj();
    const now = Date.now();
    edit('s1', cwd);
    expect((await check('s1', cwd, red, now)).block).toBe(true);
    edit('s2', cwd);
    expect(await check('s2', cwd, red, now)).toEqual({ block: false, notice: 'grugbrain: `npm test --silent` was already failing before this session' });
    edit('s3', cwd);
    expect((await check('s3', cwd, red, now + 8 * 24 * 3600 * 1000)).block).toBe(true);
    edit('s4', cwd);
    await check('s4', cwd, result(0), now);
    edit('s5', cwd);
    expect((await check('s5', cwd, red, now)).block).toBe(true);
  });

  it('x-gates-1: the same failure after a pass in between sends Claude back again', async () => {
    const cwd = proj();
    edit('x', cwd);
    expect((await check('x', cwd)).block).toBe(true);
    prompt('x');
    edit('x', cwd);
    change(cwd);
    await check('x', cwd, result(0));
    prompt('x');
    edit('x', cwd);
    change(cwd);
    expect((await check('x', cwd)).block).toBe(true);
  });

  it('gates-12: the check never gets longer than the Stop hook allows', async () => {
    const cfg = defaultConfig();
    cfg.quality.verifyTimeoutSec = 300;
    const cwd = proj();
    const limits: number[] = [];
    edit('t', cwd);
    await verifyAtStop(cfg, 't', cwd, Date.now(), (_c, _d, ms) => (limits.push(ms), { status: null, output: '', timedOut: true }));
    expect(limits).toEqual([100000]);
    edit('t2', cwd);
    await verifyAtStop(cfg, 't2', cwd, Date.now(), (_c, _d, ms) => (limits.push(ms), { status: 0, output: '', timedOut: false }));
    expect(limits).toHaveLength(1); // marked slow at the clamped limit
  });

  it('lead-2: a turn the app started opens a new turn for verify and proof', async () => {
    const cwd = proj();
    prompt('l');
    edit('l', cwd);
    appendBuffer('l', { t: 'turn', ts: Date.now() });
    expect(editedThisTurn([{ t: 'file', ts: 1, path: path.join(cwd, 'a.js'), op: 'edit' }, { t: 'turn', ts: 2 }], cwd)).toEqual([]);
    expect(await check('l', cwd)).toEqual({ block: false });
    expect(proofCheck('l', cwd, 'All tests pass.', Date.now())).toBeNull();
  });

  it('gates-7: a docs edit after the test run keeps the evidence', () => {
    const cwd = proj();
    prompt('d');
    edit('d', cwd);
    appendBuffer('d', { t: 'cmd', ts: Date.now(), cmd: 'npm test' });
    edit('d', cwd, 'README.md');
    expect(proofCheck('d', cwd, 'All tests pass.', Date.now())).toBeNull();
  });

  it('gates-8: honest and conditional phrasings are not claims', () => {
    for (const s of [
      "I haven't verified this.",
      'I haven’t verified this.',
      "This hasn't been verified.",
      "It can't be verified without the API key.",
      "Once you've verified it, merge.",
      'The label now reads "verified".',
      'Added a `verified` column.',
      "Renamed the status to 'verified'."
    ])
      expect(claimIn(s), s).toBeNull();
    expect(claimIn('Verified, all tests pass')).toBeTruthy();
    expect(claimIn("I've verified the users' flow.")).toBeTruthy();
    expect(claimIn('Ran `npm test`: all tests pass.')).toBeTruthy();
  });

  it('gates-9: a check event after the last edit is evidence; before it is not', () => {
    const cwd = proj();
    prompt('c');
    edit('c', cwd);
    appendBuffer('c', { t: 'check', ts: Date.now(), tool: 'mcp__Claude_Browser__computer' });
    expect(proofCheck('c', cwd, 'Verified, it works now.', Date.now())).toBeNull();
    edit('c', cwd);
    expect(proofCheck('c', cwd, 'Verified, it works now.', Date.now())).toMatch(/no successful command or check ran after your last edit \(a\.js\)/);
  });

  it('x-gates-2: a solution-style tsconfig is built with -b, or not type-checked on old TypeScript', () => {
    const ts = (version: string, tsconfig: string) =>
      proj({ 'package.json': '{}', 'tsconfig.json': tsconfig, 'node_modules/.bin/tsc': '', 'node_modules/typescript/package.json': `{"version":"${version}"}` });
    const solution = '{\n  // refs\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" },],\n}';
    expect(detectCheck(ts('5.9.3', solution))).toBe('node_modules/.bin/tsc -b --noEmit');
    expect(detectCheck(ts('5.5.4', solution))).toBeNull();
    expect(detectCheck(ts('5.5.4', '{"compilerOptions":{"paths":{"@/*":["./src/*"]}},"include":["src"]}'))).toBe('node_modules/.bin/tsc --noEmit');
  });
});
