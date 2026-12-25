import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';

// Counted so a test can say how much of a log was read without timing anything.
vi.mock('node:fs', async (original) => {
  const a = await original<typeof import('node:fs')>();
  return { ...a, readFileSync: vi.fn(a.readFileSync), readSync: vi.fn(a.readSync) };
});

const strip = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, '');
const usage = (ctx: number, out = 10) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 10, cache_creation_input_tokens: 0, output_tokens: out });
const zero = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };

const reply = (id: string, u: object, model = 'claude-opus-5-5', ts = Date.now()) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(ts).toISOString(), message: { id, model, usage: u } });

const row = (extra: object = {}) => ({ ts: Date.now(), model: 'claude-opus-5-5', usage: usage(100000), status: 200, trimmedTokens: 0, cacheBreakpointsAdded: 0, ...extra });

describe('metering fixes', { timeout: 60000 }, () => {
  const sb = useSandbox();
  const write = (name: string, lines: string[]) => {
    const t = path.join(sb.dir(), name);
    fs.writeFileSync(t, lines.join('\n') + '\n');
    return t;
  };

  it('meter-2: an all-zero synthetic reply is not a row and not a compaction', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { readRequests } = await import('../src/stats.js');
    const now = Date.now();
    const t = write('a.jsonl', [
      reply('a1', usage(150000), undefined, now - 3000),
      reply('a2', zero, '<synthetic>', now - 2000),
      reply('a3', usage(150000), undefined, now - 1000)
    ]);
    expect(meterTranscript('s', t).recorded).toBe(2);
    expect(readRequests().some((r) => r.ctxCutTokens || r.compaction)).toBe(false);
  });

  it('x-meter-1: zero totals take the numbers from usage.iterations', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { readRequests } = await import('../src/stats.js');
    const t = write('b.jsonl', [reply('b1', { ...zero, iterations: [{ type: 'message', ...usage(90000, 7) }] })]);
    expect(meterTranscript('s', t).recorded).toBe(1);
    expect(readRequests()[0].usage).toMatchObject({ cache_read_input_tokens: 89990, output_tokens: 7 });
  });

  it('x-meter-1: the start baseline reads a zero-total first reply', async () => {
    const dir = path.join(sb.dir(), '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'x.jsonl'), reply('b1', { ...zero, iterations: [usage(40000)] }) + '\n' + reply('b2', usage(90000)) + '\n');
    const { measureBaseline } = await import('../src/baseline.js');
    expect(measureBaseline(7, 1)?.medianTokens).toBe(40000);
  });

  it('meter-9: a reply copied into a resumed transcript counts once', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { summarize, recordRequest } = await import('../src/stats.js');
    const line = reply('dup', usage(100000));
    meterTranscript('s', write('c.jsonl', [line]));
    meterTranscript('s', write('d.jsonl', [line]));
    expect(summarize().requests).toBe(1);
    // Rows from before ids were stored, and proxy rows that happen to look alike.
    const old = row({ source: 'transcript', ts: 1000 });
    recordRequest(old);
    recordRequest(old);
    recordRequest(row({ ts: 2000 }));
    recordRequest(row({ ts: 2000 }));
    expect(summarize().requests).toBe(4);
  });

  it('meter-12: only the reply the proxy logged is skipped', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { recordRequest } = await import('../src/stats.js');
    recordRequest(row({ model: 'claude-haiku-4-5', usage: usage(3000) }));
    recordRequest(row({ usage: usage(50000) }));
    const t = write('e.jsonl', [reply('e1', usage(50000)), reply('e2', usage(70000))]);
    expect(meterTranscript('s', t)).toMatchObject({ recorded: 1, skippedProxy: 1 });
  });

  it('meter-8: compactions are flagged and their cost comes off the smaller-chat part', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { readRequests, summarize } = await import('../src/stats.js');
    const { computeSavings } = await import('../src/savings.js');
    const now = Date.now();
    const t = write('f.jsonl', [reply('f1', usage(150000), undefined, now - 2000), reply('f2', usage(60000), undefined, now - 1000)]);
    meterTranscript('s', t);
    expect(readRequests().map((r) => !!r.compaction)).toEqual([false, true]);
    const s = summarize();
    expect(s.compactions).toBe(1);
    const context = (units: number) => computeSavings(0, s, units).parts.find((p) => p.key === 'context')?.usd ?? 0;
    expect(context(0)).toBeCloseTo(s.ctxCutUsd, 9);
    expect(context(1000)).toBeCloseTo(s.ctxCutUsd - (1000 * 4) / 1e6, 9);
    expect(context(1e9)).toBe(0);
  });

  it('meter-1: a haiku 4.5 chat is not credited past its own window', async () => {
    const { meterTranscript } = await import('../src/meter.js');
    const { readRequests } = await import('../src/stats.js');
    const now = Date.now();
    const m = 'claude-haiku-4-5-20251001';
    meterTranscript('s', write('g.jsonl', [reply('g1', usage(150000), m, now - 2000), reply('g2', usage(60000), m, now - 1000)]));
    const last = readRequests()[1];
    expect(60000 + (last.ctxCutTokens || 0)).toBeLessThanOrEqual(200000);
  });

  it('meter-11: cache reads are priced per model', async () => {
    const { recordRequest, summarize } = await import('../src/stats.js');
    recordRequest(row({ ctxCutTokens: 1e6 }));
    expect(summarize().ctxCutUsd).toBeCloseTo(4 * 0.05, 9);
  });

  it('meter-1: a mostly derived headline says est. everywhere; measured cuts do not', async () => {
    const { recordRequest, recordActivity } = await import('../src/stats.js');
    const { cachedSaved, composeAppLine, composeLine, composePanel, appStatus } = await import('../src/statusline.js');
    recordRequest(row({ ctxCutTokens: 300000 }));
    const saved = cachedSaved(Date.now())!;
    expect(saved.estimated).toBe(true);
    expect(appStatus(undefined).estimated).toBe(true);
    const base = { model: 'claude-opus-5-5', idleMs: 0, oneHour: false, windowTokens: 200000, firstTokens: 150000, tips: false, now: 1, tokens: 20000 };
    const lines = (estimated: boolean) => [
      strip(composeLine({ ...base, savedPct: 0.4, estimated })),
      strip(composePanel({ now: 1, active: false, savedPct: 0.4, estimated, tokens: 0, limit: 1 })),
      composeAppLine({ savedPct: 0.4, netUsd: 20, estimated, tokens: 0, limit: 1 })
    ];
    for (const l of lines(true)) expect(l).toContain('est.');
    for (const l of lines(false)) expect(l).not.toContain('est.');
    fs.rmSync(path.join(sb.dir(), '.grug'), { recursive: true });
    recordActivity({ kind: 'cmdrules', msg: 'x', tokens: 50000 });
    expect(cachedSaved(Date.now())!.estimated).toBe(false);
  });

  it('meter-4: a saved figure five minutes old is reused', async () => {
    const { paths } = await import('../src/config.js');
    const { cachedSaved } = await import('../src/statusline.js');
    fs.mkdirSync(paths.cache(), { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(paths.cache(), 'statusline.json'), JSON.stringify({ ts: now - 5 * 60000, pct: 0.5, netUsd: 123, spendUsd: 1 }));
    expect(cachedSaved(now)?.netUsd).toBe(123);
    expect(cachedSaved(now + 6 * 60000)?.netUsd).toBe(0);
  });

  it('meter-3: a few activity rows are read from the tail, with the old file only when short', async () => {
    const { paths } = await import('../src/config.js');
    const { readActivity } = await import('../src/stats.js');
    fs.mkdirSync(paths.home(), { recursive: true });
    const act = (i: number) => JSON.stringify({ ts: i, kind: 'trim', msg: `m${i}` });
    const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => act(from + i)).join('\n') + '\n';
    fs.writeFileSync(paths.activity() + '.1', many(0, 100));
    fs.writeFileSync(paths.activity(), 'x'.repeat(2_000_000) + '\n' + many(100, 100));
    vi.mocked(fs.readFileSync).mockClear();
    vi.mocked(fs.readSync).mockClear();
    const got = readActivity(20);
    expect(got.map((a) => a.ts)).toEqual(Array.from({ length: 20 }, (_, i) => 180 + i));
    const bytes = vi.mocked(fs.readSync).mock.calls.reduce((n, c) => n + Number(c[3]), 0);
    expect(bytes).toBeLessThanOrEqual(128 * 1024);
    expect(vi.mocked(fs.readFileSync).mock.calls.some((c) => String(c[0]).includes('activity.jsonl'))).toBe(false);
    // Current file shorter than asked: the rotated one fills the rest.
    fs.writeFileSync(paths.activity(), many(100, 5));
    expect(readActivity(8).map((a) => a.ts)).toEqual([97, 98, 99, 100, 101, 102, 103, 104]);
  });

  it('review: with no proxy rows the request log is read from its end, up to a row written before the asked time', async () => {
    const { paths } = await import('../src/config.js');
    const { readRequestsSince } = await import('../src/stats.js');
    fs.mkdirSync(paths.home(), { recursive: true });
    const now = Date.now();
    // One transcript row a second for 5000 s, each written at its own time.
    const rows = (withAt: boolean) =>
      Array.from({ length: 5000 }, (_, i) => JSON.stringify(row({ source: 'transcript', ts: now - (5000 - i) * 1000, ...(withAt ? { at: now - (5000 - i) * 1000 } : {}) }))).join('\n') + '\n';
    fs.writeFileSync(paths.events(), rows(true));
    const size = fs.statSync(paths.events()).size;
    vi.mocked(fs.readSync).mockClear();
    const got = readRequestsSince(now - 60000);
    const bytes = vi.mocked(fs.readSync).mock.calls.reduce((n, c) => n + Number(c[3]), 0);
    expect(bytes).toBeLessThan(size / 4);
    expect(got.length).toBeGreaterThan(60);
    // Rows of an older version say nothing about when they were written: all of the log is read, as before.
    fs.writeFileSync(paths.events(), rows(false));
    expect(readRequestsSince(now - 60000)).toHaveLength(5000);
  });

  it('dash-3: summarize works from logs the caller already read', async () => {
    const { summarize } = await import('../src/stats.js');
    const s = summarize(5000, { requests: [row({ ts: 1000 }), row({ ts: 6000 })], activity: [{ ts: 6000, kind: 'trim', msg: 'x', tokens: 9 }] });
    expect(s.requests).toBe(1);
    expect(s.savedByKind.trim).toBe(9);
  });
});

describe('metering fixes, stage B', { timeout: 60000 }, () => {
  const sb = useSandbox();
  const write = (name: string, lines: string[]) => {
    const t = path.join(sb.dir(), name);
    fs.writeFileSync(t, lines.join('\n') + '\n');
    return t;
  };
  const user = (content: unknown) => JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content } });
  const hand = (sessionId: string, ts = Date.now()) => ({ ts, sessionId, project: 'p~1', contextTokens: 0, text: `handoff ${sessionId}` });

  it('meter-2: context size walks past a synthetic reply and reads zero totals from iterations', async () => {
    const { contextSize } = await import('../src/handoff.js');
    expect(contextSize(write('a.jsonl', [reply('a1', usage(150000)), reply('a2', zero, '<synthetic>')])).tokens).toBe(150010);
    const steps = { ...zero, iterations: [{ type: 'message', ...usage(80000, 500) }, { type: 'message', ...usage(90000, 7) }] };
    expect(contextSize(write('b.jsonl', [reply('b1', steps)])).tokens).toBe(90007);
  });

  it('meter-2: the start floor reads a zero-total first reply from iterations', async () => {
    const { updateFloor } = await import('../src/floor.js');
    const t = write('f.jsonl', [reply('f0', zero, '<synthetic>'), reply('f1', { ...zero, iterations: [usage(120000)] })]);
    expect(updateFloor([t]).tokens).toBe(120000);
  });

  it('meter-5: an image in a tool result is counted as an image, not as its base64', async () => {
    const { contextSize } = await import('../src/handoff.js');
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(600000) } };
    const t = write('c.jsonl', [reply('c1', usage(50000)), user([{ type: 'tool_result', tool_use_id: 'x', content: [img] }])]);
    expect(contextSize(t).tokens).toBeLessThan(60000);
    expect(contextSize(t).tokens).toBeGreaterThan(51000);
  });

  it('meter-6: two chats keep their own handoffs; a compacted one gets its own back', async () => {
    const { saveHandoff, takeHandoff, loadHandoff } = await import('../src/handoff.js');
    saveHandoff(hand('A', Date.now() - 2000), 'pre-compact');
    saveHandoff(hand('B', Date.now() - 1000), 'idle');
    expect(loadHandoff('p~1')?.sessionId).toBe('B');
    expect(takeHandoff('p~1', 'A', 48, true)?.sessionId).toBe('A');
    expect(takeHandoff('p~1', 'A', 48, true)).toBeNull();
  });

  it('meter-6: a new chat takes an ended session first and never a running one', async () => {
    const { saveHandoff, takeHandoff } = await import('../src/handoff.js');
    const { appendBuffer } = await import('../src/memory/store.js');
    const now = Date.now();
    appendBuffer('live', { t: 'prompt', ts: now, text: 'still working' });
    appendBuffer('quiet', { t: 'prompt', ts: now - 3600000, text: 'left open' });
    appendBuffer('done', { t: 'prompt', ts: now - 3600000, text: 'bye' });
    appendBuffer('done', { t: 'end', ts: now - 3600000, reason: 'other' } as any);
    saveHandoff(hand('done', now - 3000));
    saveHandoff(hand('quiet', now - 2000), 'idle');
    saveHandoff(hand('live', now - 1000), 'context alert');
    expect(takeHandoff('p~1', 'n1', 48)?.sessionId).toBe('done');
    expect(takeHandoff('p~1', 'n2', 48)?.sessionId).toBe('quiet');
    expect(takeHandoff('p~1', 'n3', 48)).toBeNull();
  });

  it('meter-6: the old one-file handoff is still read and used once', async () => {
    const { takeHandoff, loadHandoff } = await import('../src/handoff.js');
    fs.mkdirSync(path.join(sb.dir(), '.grug', 'handoffs'), { recursive: true });
    fs.writeFileSync(path.join(sb.dir(), '.grug', 'handoffs', 'p~1.json'), JSON.stringify(hand('old')));
    expect(loadHandoff('p~1')?.sessionId).toBe('old');
    expect(takeHandoff('p~1', 'n', 48)?.sessionId).toBe('old');
    expect(takeHandoff('p~1', 'm', 48)).toBeNull();
  });

  it('review: one restore per new chat; older open handoffs are passed over, a running chat keeps its own', async () => {
    const { saveHandoff, takeHandoff } = await import('../src/handoff.js');
    const { appendBuffer } = await import('../src/memory/store.js');
    const now = Date.now();
    for (const s of ['older', 'old', 'newest']) {
      appendBuffer(s, { t: 'prompt', ts: now - 3600000, text: 'work' });
      appendBuffer(s, { t: 'end', ts: now - 3600000, reason: 'other' } as any);
    }
    appendBuffer('busy', { t: 'prompt', ts: now, text: 'still working' });
    saveHandoff(hand('older', now - 9000), 'end');
    saveHandoff(hand('old', now - 8000), 'end');
    saveHandoff(hand('busy', now - 7000), 'context alert');
    saveHandoff(hand('newest', now - 1000), 'end');
    expect(takeHandoff('p~1', 'n1', 48)?.sessionId).toBe('newest');
    expect(takeHandoff('p~1', 'n2', 48)).toBeNull();
    expect(takeHandoff('p~1', 'busy', 48, true)?.sessionId).toBe('busy');
  });

  it('review: a chat that is compacting is not another chat\'s to take, even after a long pause', async () => {
    const { saveHandoff, takeHandoff } = await import('../src/handoff.js');
    const { appendBuffer } = await import('../src/memory/store.js');
    const now = Date.now();
    appendBuffer('slow', { t: 'prompt', ts: now - 3600000, text: 'asked an hour ago' });
    saveHandoff(hand('slow', now - 5000), 'pre-compact');
    expect(takeHandoff('p~1', 'n1', 48)).toBeNull();
    expect(takeHandoff('p~1', 'slow', 48, true)?.sessionId).toBe('slow');
  });

  it('review: a PDF block is counted by its size, not as base64 text', async () => {
    const { contextSize } = await import('../src/handoff.js');
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(800000) } };
    const t = write('d.jsonl', [reply('d1', usage(50000)), user([{ type: 'tool_result', tool_use_id: 'x', content: [pdf] }])]);
    expect(contextSize(t).tokens).toBeGreaterThan(51000);
    expect(contextSize(t).tokens).toBeLessThan(80000);
  });

  it('meter-10: background, rejected and blocked runs give no verdict', async () => {
    const { lastCheck } = await import('../src/handoff.js');
    const call = (id: string, extra: object = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test', ...extra } }] } });
    const res = (id: string, content: string, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
    const no = [
      call('b', { run_in_background: true }),
      res('b', 'Command running in background with ID: x1'),
      call('r'),
      res('r', "The user doesn't want to proceed with this tool use.", true),
      call('h'),
      res('h', 'Command blocked by PreToolUse hook: no', true),
      call('g'),
      res('g', 'Command was manually backgrounded by user with ID: x2')
    ];
    expect(lastCheck(no)).toBeNull();
    expect(lastCheck([call('a'), res('a', 'Tests 2 failed | 3 passed', true), ...no])).toContain('FAILED (Tests 2 failed');
  });

  it('lead-1: system turns are never the goal or an earlier request', async () => {
    const { buildHandoff, pendingQuestion } = await import('../src/handoff.js');
    const { appendBuffer } = await import('../src/memory/store.js');
    const note = '<task-notification> <task-id>abc123</task-id> the background agent finished its long job</task-notification>';
    const now = Date.now();
    appendBuffer('s', { t: 'prompt', ts: now - 5000, text: 'add retries to the payment webhook handler' });
    appendBuffer('s', { t: 'prompt', ts: now - 4000, text: '<cross-session-message from="x">please report your status to me now</cross-session-message>' });
    appendBuffer('s', { t: 'prompt', ts: now, text: note });
    const text = buildHandoff('s', undefined, sb.dir(), 1200, false)!.text;
    expect(text).toContain('Goal: add retries to the payment webhook handler');
    expect(text).not.toMatch(/task-notification|cross-session|Earlier requests|Latest message/);
    const ask = { type: 'assistant', message: { content: [{ type: 'text', text: 'Shall I merge it?' }] } };
    expect(pendingQuestion([ask, { type: 'user', message: { content: note } }])).toBe('Shall I merge it?');
  });

  it('meter-11: reply and idle costs use the model\'s cache-read share', async () => {
    const { costPerReply, coldCacheCost } = await import('../src/handoff.js');
    expect(costPerReply(1e6, 'claude-opus-5-5')).toBeCloseTo(0.2);
    expect(coldCacheCost(1e6, 'claude-opus-5-5', true).warm).toBeCloseTo(0.2);
  });

  it('meter-8/11: the window model prices reads by the reply-weighted model mix', async () => {
    const { autoWindowModel } = await import('../src/floor.js');
    const day = String(Math.floor(Date.now() / 86400000));
    // [replies, growth steps, growth tokens, compactions, ctx after, rewrite, summary chars, 1h, 5m]
    const agg = [300, 300, 300000, 3, 300000, 0, 0, 1, 0];
    const file = (model: string) => ({ offset: 0, pending: false, project: 'p', at: Date.now(), samples: [], thrash: [], model, agg: { [day]: agg } });
    const units = (models: string[]) => {
      const am = autoWindowModel({ files: Object.fromEntries(models.map((m, i) => [String(i), file(m)])), tokens: 0, project: '' })!;
      return am.compactUnits / (am.best - 33000);
    };
    expect(units(['claude-opus-5-5'])).toBeCloseTo(0.05);
    expect(units(['claude-opus-5-5', 'claude-opus-4-6'])).toBeCloseTo(0.075);
  });

  it('meter-11: a cache miss is priced against the model\'s read price', async () => {
    const { CacheWatch } = await import('../src/proxy/cachewatch.js');
    const w = new CacheWatch();
    const body = (system: string) => ({ model: 'claude-opus-5-5', system, messages: [{ role: 'user', content: 'hi' }] });
    w.observe(body('a'), {});
    const miss = w.observe(body('b'), { cache_creation_input_tokens: 1e6 })!;
    expect(miss.wastedUsd).toBeCloseTo(4 * (1.25 - 0.05));
  });

  it('plugin-4: a session id resolves to its transcript, the cwd project first', async () => {
    const { transcriptFor } = await import('../src/ctxbreak.js');
    const root = path.join(sb.dir(), '.claude', 'projects');
    const cwd = path.join(sb.dir(), 'app');
    const put = (dir: string) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, 'sid-1.jsonl'), '{}\n');
      return path.join(root, dir, 'sid-1.jsonl');
    };
    const other = put('other');
    expect(transcriptFor('sid-1', cwd)).toBe(other);
    const own = put(path.resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-'));
    expect(transcriptFor('sid-1', cwd)).toBe(own);
    expect(transcriptFor('nope')).toBeNull();
    expect(transcriptFor('../sid-1')).toBeNull();
  });
});
