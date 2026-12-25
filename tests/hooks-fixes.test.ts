import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { runHook, shrinkToolText } from '../src/hooks.js';
import { loadConfig, setConfigValue } from '../src/config.js';
import { appendBuffer, loadMemory, projectKey, readBuffer } from '../src/memory/store.js';
import { readActivity } from '../src/stats.js';
import { loadHandoff, saveHandoff } from '../src/handoff.js';
import { summarizeTestOutput } from '../src/compress/testsum.js';
import { BATCH_RULE } from '../src/batching.js';

describe('hook fixes', () => {
  const sb = useSandbox();

  const project = () => {
    const cwd = path.join(sb.dir(), 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    // Sandboxed folders are temp folders: without GRUG_HOME set hooks would skip them; it is set.
    return cwd;
  };
  const prompt = (sid: string, text: string, extra: object = {}) => runHook('user-prompt', { session_id: sid, cwd: project(), prompt: text, ...extra });
  const notes = () => Object.values(loadMemory().nodes).filter((n) => n.type === 'note').map((n) => n.label);
  const pre = (sid: string, tool_input: object) => runHook('pre-tool', { session_id: sid, cwd: project(), tool_name: 'Read', tool_input });
  const post = (tool_name: string, extra: object) => runHook('post-tool', { session_id: 'p', cwd: project(), tool_name, tool_input: {}, ...extra });
  const lines = (chars: number) => {
    let out = '';
    for (let i = 0; out.length < chars; i++) out += `paragraph ${i} of the quarterly document, item ${i * 7}\n`;
    return out;
  };

  it('pins only the explicit remember form', async () => {
    await prompt('r1', 'Remember to run the tests after you change it');
    await prompt('r1', 'remember when we fixed the login bug? do the same here');
    expect(notes()).toEqual([]);
    await prompt('r1', 'remember: we deploy this app with fly');
    expect(notes()).toEqual(['we deploy this app with fly']);
  });

  it('keeps private text of a remember prompt out of the activity log', async () => {
    await prompt('r2', 'remember: prod key is <private>sk-SECRET123</private> ok');
    expect(notes().length).toBe(1);
    expect(JSON.stringify([readActivity(), loadMemory()])).not.toContain('SECRET123');
  });

  it('records an app-started turn as a turn, with no prompt, notice or recall', async () => {
    expect(await prompt('s1', '<task-notification>remember: the background job finished</task-notification>')).toBeNull();
    expect(readBuffer('s1').map((e) => e.t)).toEqual(['turn']);
    expect(notes()).toEqual([]);
  });

  it('gives a resumed or forked chat no other handoff and leaves it for a new one', async () => {
    const cwd = project();
    appendBuffer('B', { t: 'end', ts: Date.now() });
    saveHandoff({ ts: Date.now(), sessionId: 'B', project: projectKey(cwd), contextTokens: 90000, text: '[handoff] goal: ship the billing page' }, 'clear');
    for (const source of ['resume', 'fork']) expect(JSON.stringify(await runHook('session-start', { session_id: 'A', cwd, source }))).not.toContain('billing page');
    expect(JSON.stringify(await runHook('session-start', { session_id: 'C', cwd, source: 'startup' }))).toContain('billing page');
  });

  it('does not send the start blocks again to a fork that carries them', async () => {
    const cwd = project();
    const tr = path.join(sb.dir(), 'fork.jsonl');
    fs.writeFileSync(tr, JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [`Output style (set by grugbrain)\n${BATCH_RULE}`] } }) + '\n');
    const fresh = JSON.stringify(await runHook('session-start', { session_id: 'f0', cwd, source: 'startup' }));
    expect(fresh).toContain('Output style (set by grugbrain');
    const fork = JSON.stringify(await runHook('session-start', { session_id: 'f1', cwd, source: 'fork', transcript_path: tr }));
    expect(fork).not.toContain('Output style (set by grugbrain');
  });

  it('sends no app summary when the grug band already shows it', async () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
    const without: any = await prompt('a1', 'please add a button to the settings page');
    expect(without?.systemMessage).toBeTruthy();
    fs.mkdirSync(path.join(sb.dir(), '.grug', 'plugins', 'grug-live'), { recursive: true });
    // the folder alone is no band: the plugin must have pinged lately
    expect(((await prompt('a0', 'please add a button to the settings page')) as any)?.systemMessage).toBeTruthy();
    const heartbeat = path.join(sb.dir(), '.grug', 'live-heartbeat.json');
    fs.writeFileSync(heartbeat, JSON.stringify({ sessionAt: Date.now() - 13 * 3600 * 1000 }));
    expect(((await prompt('a00', 'please add a button to the settings page')) as any)?.systemMessage).toBeTruthy();
    fs.writeFileSync(heartbeat, JSON.stringify({ sessionAt: 1, bandAt: Date.now() }));
    const withBand: any = await prompt('a2', 'please add a button to the settings page');
    expect(withBand?.systemMessage).toBeUndefined();
    const start: any = await runHook('session-start', { session_id: 'a3', cwd: project(), source: 'startup' });
    expect(start?.systemMessage).toBeUndefined();
  });

  it('credits a ranged re-read with the range, not the file', async () => {
    setConfigValue('rereadGuard.enabled', 'true');
    const file = path.join(project(), 'big.txt');
    fs.writeFileSync(file, lines(200_000));
    const ti = { file_path: file, offset: 100, limit: 20 };
    await runHook('post-tool', { session_id: 'rr', cwd: project(), tool_name: 'Read', tool_input: ti });
    const d: any = await pre('rr', ti);
    expect(d.hookSpecificOutput.permissionDecision).toBe('deny');
    const got = readActivity().filter((a) => a.kind === 'reread');
    expect(got.length).toBe(1);
    expect(got[0].tokens).toBeGreaterThan(0);
    expect(got[0].tokens).toBeLessThan(1000);
  });

  it('credits a redirected full read once, capped at what a Read can return', async () => {
    const file = path.join(project(), 'min.js');
    fs.writeFileSync(file, 'var a=1;'.repeat(250_000));
    const credited = () => readActivity().filter((a) => a.kind === 'read-guard');
    for (let i = 0; i < 3; i++) {
      const d: any = await pre('g1', { file_path: file });
      expect(d.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(d.hookSpecificOutput.permissionDecisionReason).toContain('Find what you need first (Grep), then Read with offset/limit.');
      expect(d.hookSpecificOutput.permissionDecisionReason).not.toMatch(/outline/);
    }
    expect(credited().length).toBe(1);
    expect(credited()[0].tokens).toBeLessThanOrEqual(25_000);
    appendBuffer('g1', { t: 'compact', ts: Date.now() });
    await pre('g1', { file_path: file });
    expect(credited().length).toBe(2);
  });

  it('keeps an MCP document whole up to the content limit and never cuts grug results', async () => {
    const reply = (tool: string, chars: number) => post(tool, { tool_response: [{ type: 'text', text: lines(chars) }] }) as Promise<any>;
    expect((await reply('mcp__docs__read', 21_000))?.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    expect((await reply('mcp__docs__read', 40_000))?.hookSpecificOutput?.updatedToolOutput).toBeTruthy();
    expect((await reply('mcp__grugbrain__history', 40_000))?.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    expect((await reply('mcp__plugin_grugbrain_grugbrain__history', 40_000))?.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
  });

  it('leaves image output alone', async () => {
    const stdout = 'data:image/png;base64,' + 'A'.repeat(60_000);
    for (const tool_response of [{ stdout, stderr: '', isImage: true }, { stdout, stderr: '' }, { stdout: 'B'.repeat(60_000), stderr: '', isImage: true }]) {
      const out: any = await post('Bash', { tool_input: { command: 'node shot.js' }, tool_response });
      expect(out?.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
    }
  });

  it('never rewrites content a command only prints', () => {
    const cfg = loadConfig();
    const shown = 'commit abc\nAuthor: a\n\n    Tests: 353 passed\n\n' + Array.from({ length: 300 }, (_, i) => `+const value${i} = compute(${i});`).join('\n');
    expect(['testsum', 'cmdrules']).not.toContain(shrinkToolText(cfg, 'Bash', 'git show HEAD', shown).kind);
    const run = Array.from({ length: 300 }, (_, i) => `  ✓ case ${i} works as expected (${i} ms)`).join('\n') + '\nTests:       300 passed, 300 total\n';
    expect(shrinkToolText(cfg, 'Bash', 'ls && npm test', run).kind).toBe('testsum');
  });

  it('keeps a long test summary whole instead of trimming it again', () => {
    const cfg = loadConfig();
    const fail = (i: number) => ` FAIL  tests/a.test.ts > case ${i}\nAssertionError: expected ${i} to be ${i + 1}\n    at tests/a.test.ts:${i}:5\n    detail line for case ${i} with some more words\n\n\n`;
    const raw =
      Array.from({ length: 200 }, (_, i) => fail(i)).join('') +
      Array.from({ length: 600 }, (_, i) => `  ✓ ok case ${i} works as expected`).join('\n') +
      '\n Test Files  1 failed (1)\n      Tests  200 failed | 600 passed (800)\n';
    const summary = summarizeTestOutput(raw, cfg.testSummary.minChars);
    expect(summary.text.length).toBeGreaterThan(cfg.proxy.trimThresholdChars);
    const out = shrinkToolText(cfg, 'Bash', 'npm test', raw);
    expect(out.kind).toBe('testsum');
    expect(out.text.startsWith(summary.text)).toBe(true);
  });

  it('keeps every field of data a command reads, and still compacts MCP and run output', () => {
    const cfg = loadConfig();
    const data = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item ${i}`, note: null, text: 'x'.repeat(80) })));
    expect(shrinkToolText(cfg, 'Bash', 'cat data.json | jq .', data).kind).not.toBe('json');
    expect(shrinkToolText(cfg, 'Bash', 'node list.js', data).kind).toBe('json');
    expect(shrinkToolText(cfg, 'mcp__docs__list', '', data).kind).toBe('json');
  });

  it('freshens a saved full output when its pointer is given out again', () => {
    const cfg = loadConfig();
    const pad = path.join(project(), 'pad');
    fs.mkdirSync(pad);
    const big = lines(40_000);
    shrinkToolText(cfg, 'Bash', 'node run.js', big, pad);
    const file = path.join(pad, fs.readdirSync(pad)[0]);
    const old = new Date('2020-01-01');
    fs.utimesSync(file, old, old);
    expect(shrinkToolText(cfg, 'Bash', 'node run.js', big, pad).text).toContain(file);
    expect(fs.statSync(file).mtime.getFullYear()).toBeGreaterThan(2020);
  });

  it('claims no pinned note while the memory lock is held', async () => {
    fs.mkdirSync(path.join(sb.dir(), '.grug'), { recursive: true });
    const lock = path.join(sb.dir(), '.grug', 'memory.lock');
    fs.writeFileSync(lock, String(process.pid));
    await prompt('l1', 'remember: we deploy this app with fly');
    expect(readActivity().filter((a) => a.kind === 'remember')).toEqual([]);
    expect(readBuffer('l1').some((e) => e.t === 'prompt')).toBe(true);
    fs.unlinkSync(lock);
    await prompt('l1', 'remember: we deploy this app with fly');
    expect(readActivity().filter((a) => a.kind === 'remember').length).toBe(1);
  });

  it('counts a browser or test tool as a check, never a grug tool', async () => {
    const reply = [{ type: 'text', text: 'ok' }];
    for (const tool of ['mcp__Claude_Browser__computer', 'mcp__grugbrain__history', 'mcp__plugin_grugbrain_grugbrain__recall', 'mcp__dailybuz__list_records']) await post(tool, { tool_response: reply });
    // a "test" or "preview" in a tool's own name is no check: only the server counts
    for (const tool of ['mcp__dailybuz__studio_room_map_starter', 'mcp__someserver__run_tests', 'mcp__plugin_small-business_shopify__theme_screenshot']) await post(tool, { tool_response: reply });
    const checks = ['mcp__Claude_Browser__computer', 'mcp__claude-in-chrome__navigate', 'mcp__Claude_Code_iOS_Simulator__control', 'mcp__computer-use__screenshot'];
    for (const tool of checks.slice(1)) await post(tool, { tool_response: reply });
    expect(readBuffer('p').flatMap((e) => (e.t === 'check' ? [e.tool] : []))).toEqual(checks);
  });

  it('tells the user a check is still red when Claude is not sent back', async () => {
    setConfigValue('quality.verifyCommand', 'echo boom; exit 1');
    const cwd = project();
    const file = path.join(cwd, 'a.ts');
    fs.writeFileSync(file, 'export const a = 1;\n');
    appendBuffer('v1', { t: 'prompt', ts: Date.now(), text: 'change a' });
    appendBuffer('v1', { t: 'file', ts: Date.now(), path: file, op: 'edit' });
    const first: any = await runHook('stop', { session_id: 'v1', cwd });
    expect(first?.decision).toBe('block');
    const second: any = await runHook('stop', { session_id: 'v1', cwd });
    expect(second?.decision).toBeUndefined();
    expect(second?.systemMessage).toContain('still fails');
    expect(readActivity().some((a) => a.kind === 'verify' && a.msg.includes('still fails'))).toBe(true);
  });

  it('records why a handoff was saved, so a chat that is only compacting keeps its own', async () => {
    const cwd = project();
    const tr = path.join(sb.dir(), 'work.jsonl');
    fs.writeFileSync(
      tr,
      [
        { type: 'user', message: { role: 'user', content: 'build the billing page with invoices' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Added the billing page skeleton.' }] } }
      ].map((l) => JSON.stringify(l)).join('\n') + '\n'
    );
    await prompt('h1', 'build the billing page with invoices');
    await runHook('session-end', { session_id: 'h1', cwd, transcript_path: tr, reason: 'clear' });
    expect(loadHandoff(projectKey(cwd))?.reason).toBe('clear');
    await prompt('h2', 'build the billing page with invoices');
    await runHook('pre-compact', { session_id: 'h2', cwd, transcript_path: tr });
    expect(loadHandoff(projectKey(cwd))?.reason).toBe('pre-compact');
    await runHook('session-start', { session_id: 'h1b', cwd, source: 'startup' }); // takes h1's
    const other = JSON.stringify(await runHook('session-start', { session_id: 'h3', cwd, source: 'startup' }));
    expect(other).not.toContain('billing page');
    const own = JSON.stringify(await runHook('session-start', { session_id: 'h2', cwd, source: 'compact' }));
    expect(own).toContain('billing page');
  });
});
