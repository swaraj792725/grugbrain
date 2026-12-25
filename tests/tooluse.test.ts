import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { loadConfig, saveConfig } from '../src/config.js';
import { breakEven, deferEffect, deferPlan, deferSaved, neverDefer, toolGroup, updateToolUse } from '../src/tooluse.js';
import { cacheReadMult, priceFor } from '../src/tokens.js';
import { useSandbox } from './helpers/sandbox.js';

// Lets a test act while a scan is listing the transcripts.
const listHook = vi.hoisted(() => ({ run: undefined as undefined | (() => void) }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const readdirSync = (...args: any[]) => {
    const run = listHook.run;
    listHook.run = undefined;
    run?.();
    return (real.readdirSync as any)(...args);
  };
  return { ...real, readdirSync };
});

// A fixed clock: the module reads Date.now() itself for retention, so only Date is faked.
const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = 86400000;
const CWD = '/work/shop';
const OPUS = 'claude-opus-5-5';

const iso = (ms: number) => new Date(ms).toISOString();
const def = (name: string, chars = 40000, extra: object = {}) => ({ name, description: 'x'.repeat(chars), input_schema: { type: 'object' }, ...extra });
/** a request with tool search on; `bare` is one without it */
const bare = (at: number, tools: unknown[]) => ({ type: 'api-request-shape', timestamp: iso(at), shape: { tools } });
const shape = (at: number, tools: unknown[]) => bare(at, [def('ToolSearch', 10), ...tools]);
const delta = (at: number, extra: object) => ({ type: 'attachment', timestamp: iso(at), attachment: { type: 'deferred_tools_delta', ...extra } });
const loadedBy = (at: number, loaded: string[]) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: loaded.map((tool_name) => ({ type: 'tool_reference', tool_name })) }] } });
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
  const groupOf = (name: string, opts = {}) => deferPlan({ force: true, ...opts }).groups.find((g) => g.group === name)!;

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

    describe('a plan stored while the scan runs', () => {
      const file = () => path.join(sb.dir(), '.grug', 'tooluse.json');
      const P1 = { at: NOW - 3 * DAY, tools: ['mcp__big__a'], shared: [] };
      const P2 = { at: NOW - 1000, tools: ['mcp__big__b'], shared: [] };
      const write = (over: object) => fs.writeFileSync(file(), JSON.stringify({ ...index(), ...over }));
      /** an index holding P1, and one more reply for the next scan to read */
      function start(): string {
        const f = append('s1', [origin(), reply(NOW - DAY)]);
        updateToolUse();
        write({ plan: P1 });
        append('s1', [reply(NOW - DAY)]);
        return f;
      }

      it('is kept, with its dropped record and the scan results', () => {
        const f = start();
        listHook.run = () => write({ plan: P2, dropped: { mcp__big__a: NOW - 1000 } });
        updateToolUse();
        expect(index().plan).toEqual(P2);
        expect(index().dropped).toEqual({ mcp__big__a: NOW - 1000 });
        expect(repliesIn(f)).toBe(2);
      });

      it('stays removed when it was switched off', () => {
        start();
        listHook.run = () => write({ plan: undefined, dropped: { mcp__big__a: NOW - 1000 } });
        updateToolUse();
        expect(index().plan).toBeUndefined();
        expect(index().dropped).toEqual({ mcp__big__a: NOW - 1000 });
      });

      it('still loses expired dropped records', () => {
        start();
        listHook.run = () => write({ dropped: { old: NOW - 400 * DAY } });
        updateToolUse();
        expect(index().dropped?.old).toBeUndefined();
      });

      it.each([
        ['missing', () => fs.rmSync(file())],
        ['unreadable', () => fs.writeFileSync(file(), '{half')],
        ['of another version', () => fs.writeFileSync(file(), '{"v":-1}')]
      ])('keeps the plan in memory when the file is %s', (_, damage) => {
        start();
        listHook.run = damage;
        updateToolUse();
        expect(index().plan).toEqual(P1);
      });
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
      expect(index().tools).toEqual({});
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

        it('a half-written last line is not work that waits for another pass', () => {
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
        expect(deferPlan({ force: true })).toMatchObject({ tools: [], off: 'off' });
      }
    });

    it('needs tool search for certain, or force', () => {
      project();
      updateToolUse();
      expect(deferPlan()).toMatchObject({ tools: [], off: 'no tool search' });
      process.env.ENABLE_TOOL_SEARCH = 'auto';
      expect(deferPlan().off).toBe('no tool search');
      for (const v of ['true', 'force']) {
        process.env.ENABLE_TOOL_SEARCH = v;
        expect(deferPlan().off, v).toBeUndefined();
      }
      delete process.env.ENABLE_TOOL_SEARCH;
      expect(deferPlan({ force: true }).off).toBeUndefined();
      forceSearch();
      expect(deferPlan().off).toBeUndefined();
    });

    it('says no data before any tool was seen', () => {
      expect(deferPlan({ force: true })).toMatchObject({ tools: [], off: 'no data' });
    });

    it('plans the unused server, keeps used, core, kept and tiny ones', () => {
      project();
      updateToolUse();
      const plan = deferPlan({ force: true });
      expect(plan.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      const why = Object.fromEntries(plan.groups.map((g) => [g.group, g.why]));
      expect(why).toMatchObject({ Read: 'core', Bash: 'core', Tiny: 'small', mcp__used: 'used' });
      expect(plan.basis).toMatchObject({ segs: 20, replies: 10, ctx: 100000, model: OPUS });
      expect(plan.tokens).toBeGreaterThan(19000);
      const cfg = loadConfig();
      cfg.appSlim.keepTools = ' mcp__big , Other';
      saveConfig(cfg);
      expect(deferPlan({ force: true }).tools).toEqual([]);
      expect(groupOf('mcp__big').why).toBe('kept');
    });

    it('waits 5 days before judging a new group', () => {
      append('s1', [origin(), shape(NOW - 4 * DAY, [def('mcp__big__a')]), ...segments(20)]);
      updateToolUse();
      expect(groupOf('mcp__big').why).toBe('new');
      expect(groupOf('mcp__big', { now: NOW + 2 * DAY }).defer).toBe(true);
    });

    it('dates a group by its earliest request, not the last one of a pass', () => {
      append('s1', [origin(), shape(NOW - 10 * DAY, [def('mcp__big__a')]), ...segments(20), shape(NOW - DAY, [def('mcp__big__a')])]);
      updateToolUse();
      expect(groupOf('mcp__big').why).toBeUndefined();
    });

    it('keeps a planned group until its use reaches the full break-even', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      append('s1', segments(3, ['mcp__big__a', 'mcp__used__go']));
      updateToolUse();
      const later = { now: NOW + 4 * DAY };
      const row = groupOf('mcp__big', later);
      const even = breakEven(row.tokens, 10, 100000, OPUS);
      expect(row.p).toBeGreaterThan(even * 0.5);
      expect(row.p).toBeLessThan(even);
      expect(row.defer).toBe(true);
      // without the saved plan the same use is not rare enough
      const db = index();
      delete db.plan;
      fs.writeFileSync(path.join(sb.dir(), '.grug', 'tooluse.json'), JSON.stringify(db));
      expect(groupOf('mcp__big', later).why).toBe('used');
      fs.writeFileSync(path.join(sb.dir(), '.grug', 'tooluse.json'), JSON.stringify({ ...db, plan: { at: NOW, tools: ['mcp__big__a', 'mcp__big__b'] } }));
      append('s1', segments(10, ['mcp__big__a']));
      updateToolUse();
      expect(groupOf('mcp__big', later).why).toBe('used');
    });

    it('stores the plan only with save, and restamps it only when the tools change', () => {
      project();
      updateToolUse();
      deferPlan({ force: true });
      expect(index().plan).toBeUndefined();
      deferPlan({ force: true, save: true });
      expect(index().plan).toEqual({ at: NOW, tools: ['mcp__big__a', 'mcp__big__b'], shared: [] });
      deferPlan({ force: true, save: true, now: NOW + 1000 });
      expect(index().plan.at).toBe(NOW);
      const cfg = loadConfig();
      cfg.appSlim.keepTools = 'mcp__big';
      saveConfig(cfg);
      deferPlan({ force: true, save: true, now: NOW + 2000 });
      expect(index().plan).toEqual({ at: NOW + 2000, tools: [], shared: [] });
    });

    it('holds a fresh plan for 3 days, but keeps a kept tool at once', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      // the planned server is now used everywhere, and another big one is never used
      append('s1', [shape(NOW - 9 * DAY, [def('mcp__other__a')]), ...segments(30, ['mcp__big__a'], NOW)]);
      updateToolUse();
      const inside = deferPlan({ force: true, save: true, now: NOW + 2 * DAY });
      expect(inside.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      expect(groupOf('mcp__other', { now: NOW + 2 * DAY }).why).toBe('held');
      expect(index().plan.at).toBe(NOW);
      expect(groupOf('mcp__big', { now: NOW + 4 * DAY }).why).toBe('used');
      expect(groupOf('mcp__other', { now: NOW + 4 * DAY }).defer).toBe(true);
      const cfg = loadConfig();
      cfg.appSlim.keepTools = 'mcp__big';
      saveConfig(cfg);
      expect(deferPlan({ force: true, now: NOW + DAY }).tools).toEqual([]);
      expect(groupOf('mcp__big', { now: NOW + DAY }).why).toBe('kept');
    });

    it('plans a tool the app sometimes defers by itself, marks it shared and books no saving for it', () => {
      project();
      // one chat sends both tools inline, a newer one lists `a` as deferred with no plan behind it
      append('s2', [origin(), shape(NOW - 2 * DAY, [def('Read'), def('mcp__big__a'), def('mcp__big__b')])]);
      append('s3', [origin(), listing(NOW - DAY, ['mcp__big__a']), shape(NOW - DAY, [def('Read'), def('mcp__big__b')])]);
      updateToolUse();
      const plan = deferPlan({ force: true, save: true });
      expect(plan.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      expect(plan.shared).toEqual(['mcp__big__a']);
      expect(plan.sharedTokens).toBeGreaterThan(9000);
      expect(plan.sharedTokens).toBeLessThan(plan.tokens);
      expect(index().plan.shared).toEqual(['mcp__big__a']);
      // a chat after the plan leaves both out: only the one grug alone defers is booked
      append('s5', [origin(), listing(NOW + 1000, ['mcp__big__a', 'mcp__big__b']), shape(NOW + 1000, [def('Read')]), reply(NOW + 2000)], NOW + 3000);
      vi.setSystemTime(NOW + 3000);
      updateToolUse();
      expect(stateOf(fileOf('s5')).cut).toEqual(['mcp__big__b']);
      // shared for as long as it stays planned, also once the app's own deferral is two weeks old
      expect(deferPlan({ force: true, now: NOW + 20 * DAY }).shared).toEqual(['mcp__big__a']);
    });

    it("keeps a tool only an older chat still lists out of today's figure", () => {
      project();
      // three days back a resumed chat still carried `Old`; the chats of the last day carry everything but that one
      append('s2', [origin(), shape(NOW - 3 * DAY, [def('Read'), def('Bash'), def('Old', 80000), def('mcp__big__a'), def('mcp__big__b'), def('mcp__used__go')])]);
      append('s3', [origin(), shape(NOW - 3600000, [def('Read'), def('Bash'), def('mcp__big__a'), def('mcp__big__b'), def('mcp__used__go')])]);
      updateToolUse();
      const plan = deferPlan({ force: true, now: NOW + 6 * DAY });
      // still planned, so the old chat gets it deferred when it is opened again
      expect(plan.tools).toContain('Old');
      expect(plan.tools).toContain('mcp__big__a');
      // but what a chat of today can carry leaves it out
      expect(plan.tokens - plan.liveTokens).toBeGreaterThan(19000);
      expect(plan.tokens - plan.liveTokens).toBeLessThan(21000);
      expect(plan.liveTokens).toBeGreaterThan(19000);
    });

    it('does not count a tool the app no longer sends', () => {
      project();
      append('s1', [shape(NOW - 10 * DAY, [def('Gone', 80000)])]);
      // the newest requests carry everything but that one
      append('s2', [origin(), shape(NOW - DAY, [def('Read'), def('Bash'), def('mcp__big__a'), def('mcp__big__b'), def('mcp__used__go')])]);
      updateToolUse();
      const plan = deferPlan({ force: true });
      expect(index().tools.Gone[0]).toBeGreaterThan(80000);
      expect(plan.groups.map((g) => g.group)).not.toContain('Gone');
      expect(plan.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      expect(plan.inlineTokens).toBeLessThan(60000);
    });

    it('lets a planned tool go once the app has dropped it', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      // ten days of requests that neither carry nor list the planned tools
      append('s2', [origin(), shape(NOW + 10 * DAY, [def('Read'), def('Bash'), def('mcp__used__go')])], NOW + 10 * DAY);
      vi.setSystemTime(NOW + 10 * DAY);
      updateToolUse();
      expect(deferPlan({ force: true, save: true }).tools).toEqual([]);
      expect(index().plan.tools).toEqual([]);
    });

    it('moves nothing in or out while the plan is held', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      append('s2', [origin(), shape(NOW - DAY, [def('Read'), def('mcp__big__c')])]);
      updateToolUse();
      expect(deferPlan({ force: true, save: true, now: NOW + DAY }).tools).toEqual(['mcp__big__a', 'mcp__big__b']);
      expect(index().plan.at).toBe(NOW);
      expect(deferPlan({ force: true, save: true, now: NOW + 4 * DAY }).tools).toEqual(['mcp__big__a', 'mcp__big__b', 'mcp__big__c']);
      expect(index().plan.at).toBe(NOW + 4 * DAY);
    });

    it('leaves out what no request ever carried inline', () => {
      project();
      append('s2', [origin(), shape(NOW - 10 * DAY, [def('mcp__lazy__a', 40000, { defer_loading: true })])]);
      updateToolUse();
      expect(deferPlan({ force: true }).groups.map((g) => g.group)).not.toContain('mcp__lazy');
    });

    it('learns nothing from a request without ToolSearch, nor from a subagent or a terminal chat', () => {
      project();
      append('s2', [origin(), listing(NOW - DAY, ['mcp__big__a']), bare(NOW - DAY, [def('mcp__bare__a')])]);
      append('cli', [origin(CWD, 'cli'), shape(NOW - DAY, [def('mcp__term__a')]), reply(NOW - DAY)]);
      const sub = path.join(path.dirname(fileOf('s1')), 's1', 'subagents', 'agent-1.jsonl');
      fs.mkdirSync(path.dirname(sub), { recursive: true });
      fs.writeFileSync(sub, text([origin(), shape(NOW - DAY, [def('mcp__sub__a')])]));
      updateToolUse();
      updateToolUse([sub]);
      expect(Object.keys(index().tools)).not.toEqual(expect.arrayContaining(['mcp__bare__a']));
      expect(index().tools.mcp__term__a).toBeUndefined();
      expect(index().tools.mcp__sub__a).toBeUndefined();
      expect(groupOf('mcp__big').why).toBeUndefined();
    });

    it('makes no plan before one pass has read everything', () => {
      const f = project();
      process.env.ENABLE_TOOL_SEARCH = 'true';
      expect(updateToolUse(undefined, { maxBytes: Math.floor(fs.statSync(f).size / 2) }).more).toBe(true);
      expect(deferPlan()).toMatchObject({ tools: [], off: 'still reading' });
      expect(index().full).toBeUndefined();
      updateToolUse();
      expect(index().full).toBe(NOW);
      expect(deferPlan().off).toBeUndefined();
    });

    it('lets the stored plan stand when this process cannot see tool search, and drops it when placement is switched off', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      expect(deferPlan({ save: true })).toMatchObject({ off: 'no tool search', tools: ['mcp__big__a', 'mcp__big__b'] });
      expect(index().plan).toEqual({ at: NOW, tools: ['mcp__big__a', 'mcp__big__b'], shared: [] });
      const cfg = loadConfig();
      cfg.appSlim.tools = false;
      saveConfig(cfg);
      expect(deferPlan({ save: true })).toMatchObject({ off: 'off', tools: [] });
      expect(index().plan).toBeUndefined();
    });

    it('does not take a tool it dropped from the plan for one the app defers by itself', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      const cfg = loadConfig();
      cfg.appSlim.keepTools = 'mcp__big';
      saveConfig(cfg);
      expect(deferPlan({ force: true, save: true }).tools).toEqual([]);
      expect(Object.keys(index().dropped)).toEqual(['mcp__big__a', 'mcp__big__b']);
      const names = ['mcp__big__a', 'mcp__big__b'];
      // new chats carry them again, a chat that loaded the old plan goes on leaving them out
      append('fresh', [origin(), shape(NOW + 500, names.map((n) => def(n)))], NOW + 500);
      append('old', [origin(), listing(NOW + 1000, names), shape(NOW + 1000, [def('Read')])], NOW + 1000);
      vi.setSystemTime(NOW + 1000);
      updateToolUse();
      cfg.appSlim.keepTools = '';
      saveConfig(cfg);
      const again = deferPlan({ force: true, save: true, now: NOW + 4 * DAY });
      expect(again.tools).toEqual(names);
      expect(again.shared).toEqual([]);
      expect(index().dropped).toEqual({});
      const at = NOW + 4 * DAY + 1000;
      vi.setSystemTime(at);
      append('new', [origin(), listing(at, names), shape(at, [def('Read')]), reply(at)], at);
      updateToolUse();
      expect(deferSaved().tokens).toBeGreaterThan(19000);
    });

    it('remembers the names of a plan deleted by switching placement off', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      const cfg = loadConfig();
      cfg.appSlim.tools = false;
      saveConfig(cfg);
      deferPlan({ save: true });
      expect(index().dropped).toEqual({ mcp__big__a: NOW, mcp__big__b: NOW });
    });

    it('keeps the plan across a change of the index format', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      const file = path.join(sb.dir(), '.grug', 'tooluse.json');
      fs.writeFileSync(file, JSON.stringify({ ...index(), v: 1 }));
      process.env.ENABLE_TOOL_SEARCH = 'true';
      // the index starts over, the plan does not
      expect(deferPlan({ save: true })).toMatchObject({ off: 'still reading', tools: ['mcp__big__a', 'mcp__big__b'] });
      updateToolUse();
      expect(index().plan).toEqual({ at: NOW, tools: ['mcp__big__a', 'mcp__big__b'], shared: [] });
    });

    it('prices with the model of most replies, not of the newest chat', () => {
      project('s1');
      append('new', [origin(), reply(NOW - 100, [], { model: 'claude-fable-5-2' })], NOW);
      append('old', [origin(), reply(NOW - 9 * DAY), reply(NOW - 9 * DAY)], NOW - 9 * DAY);
      fs.utimesSync(fileOf('s1'), new Date(NOW - 1000), new Date(NOW - 1000));
      updateToolUse();
      expect(deferPlan({ force: true }).basis.model).toBe('claude-opus-5-5');
    });

    it('keeps a plan in daily use however long it has not changed', () => {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
      const later = NOW + 31 * DAY;
      vi.setSystemTime(later);
      append('s1', [listing(later, ['mcp__big__a', 'mcp__big__b']), shape(later, [def('Read')]), reply(later)]);
      updateToolUse();
      expect(deferEffect().planned).toBe(2);
    });
  });

  describe('R6 deferEffect and deferSaved', () => {
    const planned = ['mcp__big__a', 'mcp__big__b'];
    function withPlan() {
      project();
      updateToolUse();
      deferPlan({ force: true, save: true });
    }
    const cutRequest = (at: number) => [listing(at, planned), shape(at, [def('Read'), def('Bash'), def('mcp__used__go')])];

    it('claims nothing before a request after the plan', () => {
      withPlan();
      expect(deferEffect()).toEqual({ planned: 2, plannedAt: NOW, cut: 0, cutTokens: 0, seenAt: 0 });
      expect(deferSaved()).toEqual({ replies: 0, tokens: 0, usd: 0 });
    });

    it('counts a tool as cut only when a later request no longer carries it', () => {
      withPlan();
      append('s1', [listing(NOW + 1000, planned), shape(NOW + 1000, [def('mcp__big__a'), def('mcp__big__b')])]);
      updateToolUse();
      expect(deferEffect()).toMatchObject({ cut: 0, cutTokens: 0, seenAt: NOW + 1000 });
      append('s1', cutRequest(NOW + 2000));
      updateToolUse();
      const e = deferEffect();
      expect(e).toMatchObject({ cut: 2, seenAt: NOW + 2000 });
      expect(e.cutTokens).toBeGreaterThan(19000);
    });

    it('books replies that left tools out, at the chat model price, net of loading one back', () => {
      withPlan();
      append('s1', cutRequest(NOW));
      updateToolUse();
      const { cutTokens } = deferEffect();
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

    it('credits nothing to replies whose requests carried the tools again', () => {
      withPlan();
      append('s1', cutRequest(NOW));
      updateToolUse();
      append('s1', [shape(NOW + 1000, planned.map((n) => def(n))), reply(NOW + 1000), reply(NOW + 1000)]);
      updateToolUse();
      expect(deferSaved().replies).toBe(0);
    });

    it('charges a tool loaded through ToolSearch once and credits nothing for it afterwards', () => {
      withPlan();
      append('s1', [...cutRequest(NOW), reply(NOW)]);
      updateToolUse();
      const { cutTokens } = deferEffect();
      const before = deferSaved().tokens;
      append('s1', [reply(NOW, ['ToolSearch']), loadedBy(NOW, ['mcp__big__a']), reply(NOW)]);
      updateToolUse();
      const afterLoad = deferSaved().tokens;
      // one full credit for the searching reply, then the charge and half a credit
      const half = cutTokens / 2;
      expect(afterLoad - before).toBeLessThan(cutTokens + half - 100000);
      append('s1', [reply(NOW, ['mcp__big__a'])]);
      updateToolUse();
      expect(deferSaved().tokens - afterLoad).toBeCloseTo(half, -1);
    });

    it('charges one extra reply for several tools loaded together', () => {
      withPlan();
      append('s1', [...cutRequest(NOW), reply(NOW)]);
      updateToolUse();
      const { cutTokens } = deferEffect();
      const before = deferSaved().tokens;
      append('s1', [loadedBy(NOW, planned), reply(NOW)]);
      updateToolUse();
      const price = priceFor(OPUS, 100000);
      const read = cacheReadMult(OPUS);
      const charge = 100000 + (90 * price.output) / (price.input * read) + (2 / read) * cutTokens;
      expect(deferSaved().tokens - before).toBeCloseTo(-charge, -2);
    });

    it('takes only planned tools off the saving when the app puts definitions back', () => {
      withPlan();
      append('s1', [listing(NOW, planned), shape(NOW, [def('Read'), def('WebFetch')]), delta(NOW, { loadedBeforeSummaryNames: ['WebFetch'] }), reply(NOW)]);
      updateToolUse();
      const { cutTokens } = deferEffect();
      expect(cutTokens).toBeGreaterThan(19000);
      expect(deferSaved().tokens).toBe(cutTokens);
    });

    it('counts only the hours inside the window', () => {
      withPlan();
      const HOUR = 3600000;
      append('s1', [...cutRequest(NOW - 30 * HOUR), reply(NOW - 30 * HOUR), reply(NOW - 2 * HOUR)]);
      updateToolUse();
      expect(deferSaved().replies).toBe(2);
      expect(deferSaved(NOW - DAY).replies).toBe(1);
      expect(deferSaved(NOW - DAY).tokens).toBe(deferSaved().tokens / 2);
      // an hour that began before the window is left out whole
      expect(deferSaved(NOW - 2 * HOUR + 1).replies).toBe(0);
    });

    it.each(['readdedNames', 'surfacedNames', 'loadedBeforeSummaryNames'])('treats %s as loaded: no charge, no credit', (key) => {
      withPlan();
      append('s1', [...cutRequest(NOW), delta(NOW, { [key]: planned }), reply(NOW, ['mcp__big__a'])]);
      updateToolUse();
      expect(deferSaved()).toMatchObject({ replies: 1, tokens: 0 });
      // gone again after a compaction
      append('s1', [boundary(NOW), reply(NOW)]);
      updateToolUse();
      expect(deferSaved().tokens).toBeGreaterThan(19000);
    });

    it('earns nothing in a chat first seen in its middle, until a compaction', () => {
      withPlan();
      const pad = 'z'.repeat(17 * 1024 * 1024);
      const f = append('big', [origin(), pad, origin(), ...cutRequest(NOW), reply(NOW)]);
      updateToolUse();
      expect(stateOf(f).part).toBe(true);
      expect(deferEffect().cut).toBe(2);
      expect(deferSaved().replies).toBe(0);
      expect(deferPlan({ force: true }).basis.segs).toBe(20);
      append('big', [boundary(NOW), reply(NOW)]);
      updateToolUse();
      expect(stateOf(f).segs).toEqual([]);
      expect(deferSaved().replies).toBe(1);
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
      const plan = deferPlan({ force: true, save: true });
      expect([...plan.tools].sort()).toEqual([...free].sort());
      expect(plan.tools.filter((n) => neverDefer(n, ['Workflow', 'mcp__Claude*']))).toEqual([]);
    });
  });

  describe('bad input never throws', () => {
    const calls = () => {
      updateToolUse();
      deferPlan({ force: true, save: true });
      deferEffect();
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
      const known = Object.keys(index().tools);
      expect(known).toContain('toString');
      expect(known).not.toContain('constructor');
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

    it('a null or segs-less entry in tooluse.json is dropped', () => {
      const db = path.join(sb.dir(), '.grug', 'tooluse.json');
      fs.mkdirSync(path.dirname(db), { recursive: true });
      for (const bad of [{ v: 3, files: { a: null }, tools: {} }, { v: 3, files: { a: { v: 3 } }, tools: { T: [1, 1, 1], U: null }, plan: {} }]) {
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
