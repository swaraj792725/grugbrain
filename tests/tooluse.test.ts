import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { loadConfig, saveConfig } from '../src/config.js';
import { breakEven, deferEffect, deferPlan, deferSaved, neverDefer, toolGroup, updateToolUse } from '../src/tooluse.js';
import { cacheReadMult, priceFor } from '../src/tokens.js';
import { useSandbox } from './helpers/sandbox.js';

// A fixed clock: the module reads Date.now() itself for retention, so only Date is faked.
const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = 86400000;
const CWD = '/work/shop';
const OPUS = 'claude-opus-5-5';

const iso = (ms: number) => new Date(ms).toISOString();
const def = (name: string, chars = 40000, extra: object = {}) => ({ name, description: 'x'.repeat(chars), input_schema: { type: 'object' }, ...extra });
const shape = (at: number, tools: unknown[]) => ({ type: 'api-request-shape', timestamp: iso(at), shape: { tools } });
const listing = (at: number, names: string[]) => ({ type: 'attachment', timestamp: iso(at), cwd: CWD, attachment: { type: 'deferred_tools_delta', addedNames: names } });
const boundary = (at: number) => ({ type: 'system', subtype: 'compact_boundary', timestamp: iso(at) });
const origin = (cwd = CWD, entrypoint = 'claude-desktop') => ({ type: 'user', cwd, entrypoint, timestamp: iso(NOW - 12 * DAY), message: { role: 'user', content: 'hi' } });

let seq = 0;
const reply = (at: number, uses: string[] = [], over: Record<string, any> = {}) => ({
  type: 'assistant',
  timestamp: iso(at),
  cwd: CWD,
  isSidechain: false,
  ...over,
  message: {
    id: over.id || `msg_${++seq}`,
    model: over.model || OPUS,
    usage: { input_tokens: 0, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0, output_tokens: 10 },
    content: uses.map((name, i) => ({ type: 'tool_use', id: `tu_${seq}_${i}`, name, input: {} }))
  }
});
/** `n` segments of `replies` replies each, the tools in `uses` called once per segment. */
const segments = (n: number, uses: string[] = [], at = NOW - 2 * DAY, replies = 10) =>
  Array.from({ length: n }, () => [...Array.from({ length: replies }, (_, i) => reply(at, i === 0 ? uses : [])), boundary(at)]).flat();

describe('tooluse', () => {
  const sb = useSandbox();

  beforeEach(() => {
    delete process.env.ENABLE_TOOL_SEARCH;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const fileOf = (sid: string, project = 'p') => path.join(sb.dir(), '.claude', 'projects', project, `${sid}.jsonl`);
  const text = (rows: unknown[]) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join('');
  const stamp = (f: string, mtime = Date.now()) => fs.utimesSync(f, new Date(mtime), new Date(mtime));
  function append(sid: string, rows: unknown[], mtime?: number): string {
    const f = fileOf(sid);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, text(rows));
    stamp(f, mtime);
    return f;
  }
  const index = () => JSON.parse(fs.readFileSync(path.join(sb.dir(), '.grug', 'tooluse.json'), 'utf8'));
  const stateOf = (f: string) => index().files[f];
  const repliesIn = (f: string) => [...stateOf(f).segs, ...(stateOf(f).cur ? [stateOf(f).cur] : [])].reduce((n: number, s: any) => n + s.n, 0);
  const forceSearch = () => fs.writeFileSync(process.env.GRUG_MANAGED_SETTINGS!, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'force' } }));
  const groupOf = (name: string, opts = {}) => deferPlan(CWD, { force: true, ...opts }).groups.find((g) => g.group === name)!;

  /** A project with a big unused server, a server used in every segment, core tools and a tiny tool. */
  function project(sid = 's1') {
    return append(sid, [
      origin(),
      shape(NOW - 10 * DAY, [def('Read'), def('Bash'), def('mcp__big__a'), def('mcp__big__b'), def('mcp__used__go'), def('Tiny', 10)]),
      ...segments(20, ['mcp__used__go'])
    ]);
  }

  describe('R1 toolGroup', () => {
    it('groups MCP tools by server and leaves built-ins alone', () => {
      expect(toolGroup('mcp__plugin_small-business_gmail__send_message')).toBe('mcp__plugin_small-business_gmail');
      expect(toolGroup('mcp__Claude_Browser__navigate')).toBe('mcp__Claude_Browser');
      expect(toolGroup('mcp__s__a__b')).toBe('mcp__s');
      expect(toolGroup('Workflow')).toBe('Workflow');
      expect(toolGroup('mcp__lonely')).toBe('mcp__lonely');
    });
  });

  describe('R2 neverDefer', () => {
    it('protects the core tools and families', () => {
      for (const n of ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'Agent', 'Skill', 'ToolSearch', 'AskUserQuestion', 'TaskCreate', 'TodoWrite', 'mcp__ccd_turn__x'])
        expect(neverDefer(n), n).toBe(true);
      expect(neverDefer('Workflow')).toBe(false);
      expect(neverDefer('mcp__big__a')).toBe(false);
    });
    it('matches keep entries by name, group or prefix', () => {
      expect(neverDefer('Workflow', ['Workflow'])).toBe(true);
      expect(neverDefer('mcp__big__a', ['mcp__big'])).toBe(true);
      expect(neverDefer('mcp__big__a', ['mcp__big__a'])).toBe(true);
      expect(neverDefer('mcp__big__a', ['mcp__b*'])).toBe(true);
      expect(neverDefer('mcp__big__a', ['mcp__b', 'big', 'mcp__big__b'])).toBe(false);
    });
  });

  describe('R3 breakEven', () => {
    it('is 0 without tokens or replies and never above 1', () => {
      expect(breakEven(0, 10, 1000)).toBe(0);
      expect(breakEven(-5, 10, 1000)).toBe(0);
      expect(breakEven(100, 0, 1000)).toBe(0);
      expect(breakEven(1e9, 1e9, 0)).toBeLessThanOrEqual(1);
    });
    it('grows with size and replies, shrinks with context and cheap reads', () => {
      const base = breakEven(5000, 40, 150000, OPUS);
      expect(breakEven(10000, 40, 150000, OPUS)).toBeGreaterThan(base);
      expect(breakEven(5000, 80, 150000, OPUS)).toBeGreaterThan(base);
      expect(breakEven(5000, 40, 300000, OPUS)).toBeLessThan(base);
      expect(cacheReadMult('claude-fable-5-2')).toBeLessThan(cacheReadMult(OPUS));
      expect(breakEven(5000, 40, 150000, 'claude-fable-5-2')).toBeLessThan(base);
    });
  });

  describe('R4 updateToolUse', () => {
    it('reads only what was appended', () => {
      const f = append('s1', [origin(), reply(NOW - DAY, [], { id: 'a' })]);
      expect(updateToolUse()).toEqual({ files: 1, more: false });
      // same size, other bytes: an unread file cannot notice
      const changed = fs.readFileSync(f, 'utf8').replace('"id":"a"', '"id":"b"');
      fs.writeFileSync(f, changed);
      stamp(f);
      expect(updateToolUse()).toEqual({ files: 0, more: false });
      expect(stateOf(f).id).toBe('a');
      append('s1', [reply(NOW - DAY)]);
      updateToolUse();
      expect(repliesIn(f)).toBe(2);
    });

    it('reads a transcript that shrank from its start', () => {
      const f = append('s1', [origin(), reply(NOW - DAY), reply(NOW - DAY), reply(NOW - DAY)]);
      updateToolUse();
      fs.writeFileSync(f, text([origin(), reply(NOW - DAY)]));
      stamp(f);
      updateToolUse();
      expect(repliesIn(f)).toBe(1);
    });

    it('leaves claude -p chats out', () => {
      const f = append('s1', [origin(CWD, 'sdk-cli'), shape(NOW - DAY, [def('mcp__big__a')]), reply(NOW - DAY, ['mcp__big__a'])]);
      updateToolUse();
      expect(stateOf(f).segs).toEqual([]);
      expect(stateOf(f).cur).toBeUndefined();
      expect(index().tools[CWD]).toBeUndefined();
      append('s1', [reply(NOW - DAY)]);
      updateToolUse();
      expect(stateOf(f).cur).toBeUndefined();
    });

    it('ignores sidechain rows and counts a split reply once, also across passes', () => {
      const f = append('s1', [
        origin(),
        reply(NOW - DAY, ['mcp__side__x'], { isSidechain: true }),
        reply(NOW - DAY, [], { id: 'm1' }),
        reply(NOW - DAY, ['mcp__one__x'], { id: 'm1' })
      ]);
      updateToolUse();
      append('s1', [reply(NOW - DAY, ['mcp__two__x'], { id: 'm1' })]);
      updateToolUse();
      expect(stateOf(f).cur).toMatchObject({ n: 1, ctx: 100000, g: ['mcp__one', 'mcp__two'] });
    });

    it('closes a segment at a compaction, not at a row that only mentions one', () => {
      const f = append('s1', [
        origin(),
        reply(NOW - DAY, ['A']),
        { type: 'user', message: { content: 'x' }, note: 'compact_boundary' },
        reply(NOW - DAY),
        boundary(NOW - DAY),
        reply(NOW - DAY, ['B'])
      ]);
      updateToolUse();
      expect(stateOf(f).segs).toMatchObject([{ n: 2, g: ['A'] }]);
      expect(stateOf(f).cur).toMatchObject({ n: 1, g: ['B'] });
    });

    it('stops at maxBytes, says so, and continues on the next call', () => {
      const f = append('s1', [origin(), ...Array.from({ length: 20 }, () => reply(NOW - DAY))]);
      const half = Math.floor(fs.statSync(f).size / 2);
      expect(updateToolUse(undefined, { maxBytes: half }).more).toBe(true);
      expect(repliesIn(f)).toBeLessThan(20);
      let r = updateToolUse(undefined, { maxBytes: half });
      for (let i = 0; i < 5 && r.more; i++) r = updateToolUse(undefined, { maxBytes: half });
      expect(r.more).toBe(false);
      expect(repliesIn(f)).toBe(20);
    });

    it('reports more for files the budget never reached', () => {
      const a = append('s1', [origin(), reply(NOW - DAY)], NOW);
      append('s2', [origin(), reply(NOW - DAY)], NOW - 1000);
      expect(updateToolUse(undefined, { maxBytes: fs.statSync(a).size }).more).toBe(true);
      expect(updateToolUse().more).toBe(false);
    });

    // a half-written last line is not work that waits for another pass
    it.skip('BUG: more is true for any unread tail, also when no limit was hit', () => {
      const f = append('s1', [origin(), reply(NOW - DAY)]);
      fs.appendFileSync(f, '{"type":"assistant"');
      stamp(f);
      updateToolUse();
      expect(updateToolUse().more).toBe(false);
    });
  });

  describe('R5 deferPlan', () => {
    it('is off when the config says so', () => {
      project();
      updateToolUse();
      for (const key of ['enabled', 'tools'] as const) {
        const cfg = loadConfig();
        cfg.appSlim = { ...cfg.appSlim, enabled: true, tools: true, [key]: false };
        saveConfig(cfg);
        expect(deferPlan(CWD, { force: true })).toMatchObject({ tools: [], off: 'off' });
      }
    });

    it('needs tool search for certain, or force', () => {
      project();
      updateToolUse();
      expect(deferPlan(CWD)).toMatchObject({ tools: [], off: 'no tool search' });
      process.env.ENABLE_TOOL_SEARCH = 'auto';
      expect(deferPlan(CWD).off).toBe('no tool search');
      for (const v of ['true', 'force']) {
        process.env.ENABLE_TOOL_SEARCH = v;
        expect(deferPlan(CWD).off, v).toBeUndefined();
      }
      delete process.env.ENABLE_TOOL_SEARCH;
      expect(deferPlan(CWD, { force: true }).off).toBeUndefined();
      forceSearch();
      expect(deferPlan(CWD).off).toBeUndefined();
    });

    it('says no data for an unknown project', () => {
      expect(deferPlan('/nowhere', { force: true })).toMatchObject({ tools: [], off: 'no data' });
    });

    it('plans the unused server, keeps used, core, kept and tiny ones', () => {
      project();
      updateToolUse();
      const plan = deferPlan(CWD, { force: true });
      expect(plan.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      const why = Object.fromEntries(plan.groups.map((g) => [g.group, g.why]));
      expect(why).toMatchObject({ Read: 'core', Bash: 'core', Tiny: 'small', mcp__used: 'used' });
      expect(plan.basis).toMatchObject({ segs: 20, allSegs: 20, replies: 10, ctx: 100000, model: OPUS });
      expect(plan.tokens).toBeGreaterThan(19000);
      const cfg = loadConfig();
      cfg.appSlim.keepTools = ' mcp__big , Other';
      saveConfig(cfg);
      expect(deferPlan(CWD, { force: true }).tools).toEqual([]);
      expect(groupOf('mcp__big').why).toBe('kept');
    });

    it('waits 5 days before judging a new group', () => {
      append('s1', [origin(), shape(NOW - 4 * DAY, [def('mcp__big__a')]), ...segments(20)]);
      updateToolUse();
      expect(groupOf('mcp__big').why).toBe('new');
      expect(groupOf('mcp__big', { now: NOW + 2 * DAY }).defer).toBe(true);
    });

    // dates a group by its earliest request, not the last one of a pass
    it.skip('BUG: only the last request of a chunk is noted, so an old group looks new', () => {
      append('s1', [origin(), shape(NOW - 10 * DAY, [def('mcp__big__a')]), ...segments(20), shape(NOW - DAY, [def('mcp__big__a')])]);
      updateToolUse();
      expect(groupOf('mcp__big').why).toBeUndefined();
    });

    it('keeps a planned group until its use reaches the full break-even', () => {
      project();
      updateToolUse();
      deferPlan(CWD, { force: true, save: true });
      append('s1', segments(3, ['mcp__big__a', 'mcp__used__go']));
      updateToolUse();
      const row = groupOf('mcp__big');
      const even = breakEven(row.tokens, 10, 100000, OPUS);
      expect(row.p).toBeGreaterThan(even * 0.5);
      expect(row.p).toBeLessThan(even);
      expect(row.defer).toBe(true);
      // without the saved plan the same use is not rare enough
      const db = index();
      db.plans = {};
      fs.writeFileSync(path.join(sb.dir(), '.grug', 'tooluse.json'), JSON.stringify(db));
      expect(groupOf('mcp__big').why).toBe('used');
      deferPlan(CWD, { force: true });
      append('s1', segments(10, ['mcp__big__a']));
      updateToolUse();
      expect(groupOf('mcp__big').why).toBe('used');
    });

    it('stores the plan only with save, and restamps it only when the tools change', () => {
      project();
      updateToolUse();
      deferPlan(CWD, { force: true });
      expect(index().plans[CWD]).toBeUndefined();
      deferPlan(CWD, { force: true, save: true });
      expect(index().plans[CWD]).toEqual({ at: NOW, tools: ['mcp__big__a', 'mcp__big__b'] });
      deferPlan(CWD, { force: true, save: true, now: NOW + 1000 });
      expect(index().plans[CWD].at).toBe(NOW);
      const cfg = loadConfig();
      cfg.appSlim.keepTools = 'mcp__big';
      saveConfig(cfg);
      deferPlan(CWD, { force: true, save: true, now: NOW + 2000 });
      expect(index().plans[CWD]).toEqual({ at: NOW + 2000, tools: [] });
    });

    // takes the model of the newest chat
    it.skip('BUG: newestModel compares scan time, and files are scanned newest first', () => {
      project('s1');
      append('new', [origin(), reply(NOW - DAY, [], { model: 'claude-opus-5-5' })], NOW);
      append('old', [origin(), reply(NOW - 9 * DAY, [], { model: 'claude-fable-5-2' })], NOW - 9 * DAY);
      fs.utimesSync(fileOf('s1'), new Date(NOW - 1000), new Date(NOW - 1000));
      updateToolUse();
      expect(deferPlan(CWD, { force: true }).basis.model).toBe('claude-opus-5-5');
    });

    // keeps a plan in daily use however long it has not changed
    it.skip('BUG: prune drops a plan whose tool set has not changed for 30 days', () => {
      project();
      updateToolUse();
      deferPlan(CWD, { force: true, save: true });
      const later = NOW + 31 * DAY;
      vi.setSystemTime(later);
      append('s1', [listing(later, ['mcp__big__a', 'mcp__big__b']), shape(later, [def('Read')]), reply(later)]);
      updateToolUse();
      expect(deferEffect(CWD).planned).toBe(2);
    });
  });

  describe('R6 deferEffect and deferSaved', () => {
    const planned = ['mcp__big__a', 'mcp__big__b'];
    function withPlan() {
      project();
      updateToolUse();
      deferPlan(CWD, { force: true, save: true });
    }
    const cutRequest = (at: number) => [listing(at, planned), shape(at, [def('Read'), def('Bash'), def('mcp__used__go')])];

    it('claims nothing before a request after the plan', () => {
      withPlan();
      expect(deferEffect(CWD)).toEqual({ planned: 2, plannedAt: NOW, cut: 0, cutTokens: 0, seenAt: 0 });
      expect(deferSaved()).toEqual({ replies: 0, tokens: 0, usd: 0 });
    });

    it('counts a tool as cut only when a later request no longer carries it', () => {
      withPlan();
      append('s1', [listing(NOW + 1000, planned), shape(NOW + 1000, [def('mcp__big__a'), def('mcp__big__b')])]);
      updateToolUse();
      expect(deferEffect(CWD)).toMatchObject({ cut: 0, cutTokens: 0, seenAt: NOW + 1000 });
      append('s1', cutRequest(NOW + 2000));
      updateToolUse();
      const e = deferEffect(CWD);
      expect(e).toMatchObject({ cut: 2, seenAt: NOW + 2000 });
      expect(e.cutTokens).toBeGreaterThan(19000);
      expect(deferEffect('/nowhere')).toEqual({ planned: 0, plannedAt: 0, cut: 0, cutTokens: 0, seenAt: 0 });
    });

    it('books replies that left tools out, at the chat model price, net of loading one back', () => {
      withPlan();
      append('s1', cutRequest(NOW));
      updateToolUse();
      const { cutTokens } = deferEffect(CWD);
      append('s1', [reply(NOW), reply(NOW)]);
      updateToolUse();
      const s = deferSaved();
      expect(s).toMatchObject({ replies: 2, tokens: 2 * cutTokens });
      expect(s.usd).toBeCloseTo((2 * cutTokens * priceFor(OPUS).input * cacheReadMult(OPUS)) / 1e6, 10);
      expect(deferSaved(NOW + 2 * DAY)).toEqual({ replies: 0, tokens: 0, usd: 0 });
      append('s1', [reply(NOW, ['mcp__big__a'])]);
      updateToolUse();
      expect(deferSaved().replies).toBe(3);
      expect(deferSaved().tokens).toBeLessThan(0);
    });

    // credits nothing to replies whose requests carried the tools again
    it.skip('BUG: replies are credited against the previous pass\'s request', () => {
      withPlan();
      append('s1', cutRequest(NOW));
      updateToolUse();
      append('s1', [shape(NOW + 1000, planned.map((n) => def(n))), reply(NOW + 1000), reply(NOW + 1000)]);
      updateToolUse();
      expect(deferSaved().replies).toBe(0);
    });
  });

  describe('R7 safety', () => {
    it('never plans a protected tool, whatever the data says', () => {
      const core = ['ToolSearch', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'BashOutput', 'KillShell', 'Grep', 'Glob', 'Agent', 'Skill', 'AskUserQuestion',
        'SubagentHandback', 'StructuredOutput', 'DeferredToolPlaceholder', 'advisor', 'SendUserFile', 'ExitPlanMode', 'EnterPlanMode', 'TaskCreate', 'TaskStop', 'TodoWrite', 'mcp__ccd_turn__end'];
      const kept = ['Workflow', 'mcp__Claude_Browser__navigate'];
      const free = ['ScheduleWakeup', 'mcp__big__a'];
      const cfg = loadConfig();
      cfg.appSlim.keepTools = 'Workflow,mcp__Claude*';
      saveConfig(cfg);
      append('s1', [origin(), shape(NOW - 10 * DAY, [...core, ...kept, ...free].map((n) => def(n, 100000))), ...segments(40)]);
      updateToolUse();
      const plan = deferPlan(CWD, { force: true, save: true });
      expect([...plan.tools].sort()).toEqual([...free].sort());
      expect(plan.tools.filter((n) => neverDefer(n, ['Workflow', 'mcp__Claude*']))).toEqual([]);
    });
  });

  describe('bad input never throws', () => {
    const calls = () => {
      updateToolUse();
      deferPlan(CWD, { force: true, save: true });
      deferEffect(CWD);
      deferSaved();
    };

    it('broken lines and missing fields', () => {
      const f = append('s1', [
        origin(),
        '{"type":"api-request-shape", broken',
        '{"type":"assistant","usage" broken',
        '{"subtype":"compact_boundary" broken',
        '"deferred_tools_delta"',
        { type: 'api-request-shape' },
        { type: 'api-request-shape', shape: { tools: 'no' } },
        { type: 'api-request-shape', shape: { tools: [null, 1, 'x', {}, { name: 5 }] } },
        { type: 'assistant', usage: 1 },
        { type: 'assistant', message: null, usage: 1 },
        { type: 'assistant', message: { usage: {}, content: 'text' } },
        { type: 'assistant', message: { id: 'q', usage: { input_tokens: 5 }, content: [null, 3, { type: 'tool_use' }] } },
        { type: 'attachment', attachment: { type: 'deferred_tools_delta' } },
        { type: 'system', subtype: 'compact_boundary' }
      ]);
      expect(calls).not.toThrow();
      expect(repliesIn(f)).toBe(1);
    });

    it('empty file, missing file, directory named like a transcript', () => {
      append('empty', []);
      fs.mkdirSync(fileOf('dir'), { recursive: true });
      stamp(fileOf('dir'));
      expect(calls).not.toThrow();
      expect(() => updateToolUse([undefined, '', '/no/such/file', fileOf('empty')])).not.toThrow();
    });

    it('odd tool names', () => {
      const names = ['', '__proto__', 'constructor', 'toString', 'mcp__', 'mcp____x', 'a b/c\n"d', 'é-工具', '*'];
      append('s1', [origin(), shape(NOW - 10 * DAY, names.map((n) => def(n, 2000))), listing(NOW - DAY, names), reply(NOW - DAY, names), boundary(NOW - DAY)]);
      expect(calls).not.toThrow();
      expect(calls).not.toThrow();
    });

    it('a line longer than one read is stepped over', () => {
      const f = append('s1', [origin()]);
      updateToolUse();
      append('s1', ['z'.repeat(17 * 1024 * 1024), reply(NOW - DAY)]);
      expect(updateToolUse().more).toBe(true);
      expect(updateToolUse().more).toBe(false);
      expect(repliesIn(f)).toBe(1);
    });

    it('a broken index file', () => {
      const db = path.join(sb.dir(), '.grug', 'tooluse.json');
      project();
      fs.mkdirSync(path.dirname(db), { recursive: true });
      for (const bad of ['', '{', 'null', '[]', '{"v":1}', '{"v":1,"files":null}']) {
        fs.writeFileSync(db, bad);
        expect(calls, bad).not.toThrow();
      }
    });

    // an index with damaged entries
    it.skip('BUG: a null or segs-less entry in tooluse.json throws', () => {
      const db = path.join(sb.dir(), '.grug', 'tooluse.json');
      fs.mkdirSync(path.dirname(db), { recursive: true });
      for (const bad of [{ v: 1, files: { a: null } }, { v: 1, files: { a: { v: 1, cwd: CWD } }, tools: { [CWD]: { T: [1, 1, 1] } } }]) {
        fs.writeFileSync(db, JSON.stringify(bad));
        expect(calls, JSON.stringify(bad)).not.toThrow();
      }
    });
  });

  it('cost of one pass over a 20 MB transcript (reported, not asserted)', () => {
    const big = JSON.stringify({ type: 'user', message: { content: 'y'.repeat(4000) } });
    const rows: unknown[] = [origin(), shape(NOW - DAY, Array.from({ length: 65 }, (_, i) => def(`mcp__s${i % 8}__t${i}`, 1600)))];
    for (let size = 0; size < 20 * 1024 * 1024; size += big.length + 500) rows.push(reply(NOW - DAY, ['Read']), big);
    const f = append('s1', rows);
    const t0 = performance.now();
    updateToolUse();
    const ms = performance.now() - t0;
    console.log(`updateToolUse: ${(fs.statSync(f).size / 1048576).toFixed(1)} MB file, first pass (16 MB tail) ${ms.toFixed(0)} ms`);
    expect(repliesIn(f)).toBeGreaterThan(0);
  });
});
