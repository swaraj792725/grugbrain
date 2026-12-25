import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { paths } from '../src/config.js';
import { meterRecent } from '../src/meter.js';
import { stillLoaded } from '../src/pluginslim.js';
import { recordRequest, trafficCheck } from '../src/stats.js';

/** What grug itself costs: the shortcuts that keep `doctor` and the meter cheap must not change their answers. */
describe('cheap reads of big files', () => {
  const sb = useSandbox();
  const projects = (...p: string[]) => path.join(sb.dir(), '.claude', 'projects', '-p', ...p);
  const put = (file: string, rows: unknown[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  };

  it('finds a plugin that still loads at the start or the end of a long transcript', () => {
    const synced = path.join(sb.dir(), '.claude', 'plugins', 'synced', 'r1');
    for (const n of ['head', 'late', 'tail']) {
      fs.mkdirSync(path.join(synced, n), { recursive: true });
      fs.writeFileSync(path.join(synced, `${n}.meta.json`), '{}');
    }
    fs.writeFileSync(path.join(sb.dir(), '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'head@synced': false, 'late@synced': false, 'tail@synced': false } }));
    const listing = (name: string, pad = 0) => ({ type: 'attachment', timestamp: new Date().toISOString(), attachment: { type: 'skill_listing', names: [`${name}:x`], content: 'y'.repeat(pad) } });
    const filler = Array.from({ length: 80 }, () => JSON.stringify({ type: 'user', text: 'z'.repeat(100 * 1024) })); // 8 MB
    // `head` is one line longer than the first step, `late` sits past it
    put(projects('a.jsonl'), [listing('head', 400 * 1024), ...filler.slice(0, 5), listing('late'), ...filler, listing('tail'), filler[0]]);
    expect(Object.fromEntries(stillLoaded().map((p) => [p.name, p.seen]))).toEqual({ head: 1, late: 1, tail: 1 });
  });

  it('one read of the request log serves every transcript, older ones included', () => {
    const usage = (n: number) => ({ input_tokens: n, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    const now = Date.now();
    // newest file first, so the second needs rows from further back than the first read
    for (const [name, n, ago] of [['a', 11, 3600e3], ['b', 22, 3 * 3600e3]] as const) {
      const ts = now - ago;
      recordRequest({ ts, model: 'claude-opus-5-5', usage: usage(n), status: 200, trimmedTokens: 0, cacheBreakpointsAdded: 0 });
      put(projects(`${name}.jsonl`), [{ type: 'assistant', timestamp: new Date(ts).toISOString(), message: { id: `m-${name}`, model: 'claude-opus-5-5', usage: usage(n) } }]);
    }
    expect(meterRecent()).toMatchObject({ replies: 2, recorded: 0, skippedProxy: 2 });
  });

  it('counts the last day of traffic from the end of a long log', () => {
    const now = Date.now();
    const row = (ts: number, source?: 'transcript') => JSON.stringify({ ts, at: ts, model: 'm', usage: {}, pad: 'p'.repeat(200), ...(source ? { source } : {}) });
    fs.mkdirSync(paths.home(), { recursive: true });
    const old = Array.from({ length: 2000 }, () => row(now - 3 * 86400e3));
    const recent = [...Array.from({ length: 700 }, () => row(now - 1000)), row(now - 500, 'transcript')];
    fs.writeFileSync(paths.events(), [...old, ...recent].join('\n') + '\n');
    expect(trafficCheck()).toMatchObject({ requests: 700, metered: 1 });
  });
});
