import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { useSandbox } from './helpers/sandbox.js';

const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const noColor = process.env.NO_COLOR;
/** The dashboard only colours a real terminal, and decides it on import: pretend before importing. */
beforeAll(() => {
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  delete process.env.NO_COLOR;
});
afterAll(() => {
  if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
  else delete (process.stdout as any).isTTY;
  if (noColor !== undefined) process.env.NO_COLOR = noColor;
});

const strip = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, '');
const dash = () => import('../src/tui/dashboard.js');

async function seed(models = ['claude-opus-5-5']) {
  const { recordActivity, recordRequest } = await import('../src/stats.js');
  for (let i = 0; i < 24; i++)
    recordRequest({ ts: Date.now() - i * 1000, model: models[i % models.length], usage: { input_tokens: 10, cache_read_input_tokens: 200000, output_tokens: 500 }, status: 200, trimmedTokens: 4000, cacheBreakpointsAdded: 0, ctxCutTokens: 90000 });
  recordActivity({ kind: 'handoff', msg: 'restored', tokens: 5000 });
  recordActivity({ kind: 'cmdrules', msg: 'Dropped a very long line of progress noise '.repeat(6), tokens: 800 });
}

describe('line cutting keeps colour codes whole', () => {
  it('clips visible columns only and wraps prose without losing words', async () => {
    const { clip, visibleWidth, wrap } = await import('../src/tui/visual.js');
    const c = '\x1b[38;5;114mabcdef\x1b[0m\x1b[2mghij\x1b[0m';
    expect(clip(c, 20)).toBe(c);
    expect(strip(clip(c, 8))).toBe('abcdefgh');
    expect(clip(c, 8).endsWith('\x1b[0m')).toBe(true);
    const long = `  \x1b[36m${'word '.repeat(30)}end\x1b[0m ${'x'.repeat(100)}`;
    const lines = wrap(long, 40);
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(40);
    expect(strip(lines.join('')).replace(/ /g, '')).toBe(strip(long).replace(/ /g, ''));
    expect(lines[1]).toContain('\x1b[36m');
  });
});

describe('dashboard fits the terminal', () => {
  const sb = useSandbox();

  it('no torn escapes, no over-wide lines, and LIVE and the legend keep their text', async () => {
    expect(sb.dir()).toBeTruthy();
    await seed();
    const { renderOnce } = await dash();
    const { visibleWidth } = await import('../src/tui/visual.js');
    for (const w of [80, 120, 140])
      for (let tab = 0; tab < 5; tab++) {
        const out = renderOnce({ tab, proxyUp: null } as any, w, 45);
        for (const l of out.split('\n')) {
          expect(l).not.toMatch(/\x1b(\[[0-9;]*)?$/);
          expect(l.replace(/\x1b\[[0-9;]*m/g, '')).not.toContain('\x1b');
          expect(visibleWidth(l)).toBeLessThanOrEqual(w);
        }
        const flat = strip(out).replace(/\s+/g, ' ');
        if (tab === 0) {
          expect(flat).toContain('grug actions per minute, last 30 min');
          expect(flat).toMatch(/Smaller chat \(auto-compaction\) +\d+% +\$/);
        }
        // x-dash-2: a label longer than the old column must not run into the bar
        if (tab === 1) expect(flat).toMatch(/Kept the work after \/clear or compact /);
      }
  });

  it('a live frame is never taller than the terminal and scrolls', async () => {
    await seed();
    const { frame } = await dash();
    const st: any = { tab: 0, proxyUp: null };
    const top = strip(frame(st, 120, 30)).split('\n');
    expect(top.length).toBeLessThanOrEqual(30);
    expect(top.join('\n')).toContain('GRUG SAVED');
    st.scroll = 9999;
    const end = strip(frame(st, 120, 30)).split('\n');
    expect(end.length).toBeLessThanOrEqual(30);
    expect(end.join('\n')).toContain('IF THIS CONTINUES');
    expect(end.join('\n')).not.toContain('GRUG SAVED');
    expect(end[0]).toContain('grugbrain');
    expect(st.scroll).toBeLessThan(9999);
  });
});

describe('frames reuse what was loaded', () => {
  const sb = useSandbox();

  it('reads the logs and memory once until a reload', async () => {
    expect(sb.dir()).toBeTruthy();
    await seed();
    const { recordActivity } = await import('../src/stats.js');
    const { renderOnce, logStamp } = await dash();
    const activity: any = { tab: 2, proxyUp: null };
    const memory: any = { tab: 3, proxyUp: null };
    const advice: any = { tab: 4, proxyUp: null };
    renderOnce(activity, 120, 40);
    const mem = strip(renderOnce(memory, 120, 40)).split('\n').find((l) => l.includes('MEMORY GRAPH'));
    renderOnce(advice, 120, 40);
    const list = advice.data.advice.list;
    const before = logStamp();
    recordActivity({ kind: 'json', msg: 'arrived after the load' });
    fs.writeFileSync(path.join(process.env.GRUG_HOME!, 'memory.json'), JSON.stringify({ nodes: { a: { id: 'a', type: 'project', project: '/p', label: 'p', updated: Date.now() } }, edges: {} }));
    expect(logStamp()).not.toBe(before);
    expect(strip(renderOnce(activity, 120, 40))).not.toContain('arrived after the load');
    expect(strip(renderOnce(memory, 120, 40))).toContain(mem!);
    renderOnce(advice, 120, 40);
    expect(advice.data.advice.list).toBe(list);
    advice.proxyUp = false;
    renderOnce(advice, 120, 40);
    expect(advice.data.advice.list).not.toBe(list);
    activity.data = undefined;
    expect(strip(renderOnce(activity, 120, 40))).toContain('arrived after the load');
  });
});

describe('dashboard claims', () => {
  const sb = useSandbox();
  const row = (arm: 'on' | 'off', costUsd: number, error?: string) => ({ task: 't', arm, pass: !error, costUsd, error });
  const report = (name: string, body: object) => {
    const dir = path.join(sb.dir(), '.grug', 'bench');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
  };

  it('leaves failed bench pairs out, names a compare run and labels estimates', async () => {
    await seed();
    report('2026-01-01.json', { model: 'sonnet', compare: 'graphContext.enabled=false', results: [row('off', 1), row('on', 1), row('off', 1), row('on', 0, '')] });
    report('2026-01-02.json', { model: 'sonnet', results: [row('off', 1), row('on', 0, 'timeout')] });
    report('2026-01-03.json', { model: 'sonnet', results: [] });
    const { renderOnce } = await dash();
    const o = strip(renderOnce({ tab: 0, proxyUp: null } as any, 140, 60)).replace(/\s+/g, ' ');
    expect(o).toContain('vs grug with graphContext.enabled=false 1/1');
    expect(o).toContain('cost -0%');
    expect(o).toContain('1 failed run pair(s) left out');
    expect(o).toMatch(/IF THIS CONTINUES.*\(estimate\)/);
    expect(o).toContain('kept logs');
    expect(o).not.toContain('all time');
    expect(o).toContain('(overall, last 7 days, est.)');
    const sv = strip(renderOnce({ tab: 1, proxyUp: null } as any, 140, 60)).replace(/\s+/g, ' ');
    expect(sv).toContain('IN CLAUDE CODE');
    expect(sv).toContain('terminal only; the desktop app uses grug-live');
    expect(sv).toContain('WHAT GRUG DID kept logs');
  });

  it('advice states the configured window and only halves the re-read', async () => {
    await seed();
    const { advice } = await dash();
    const a = advice(null).find((x) => x.text.startsWith('Average context is'))!;
    expect(a.text + a.cmd).not.toMatch(/200k\)|below 200k|halves the bill/);
    expect(a.cmd).toContain('at 150.0k');
    expect(a.cmd).toContain('raises it by itself');
    // 24 replies x 200k read at Opus 5.5 cache-read price, halved
    const { priceFor, cacheReadMult, fmtUsd } = await import('../src/tokens.js');
    const half = (24 * 200000 * priceFor('claude-opus-5-5').input * cacheReadMult('claude-opus-5-5')) / 1e6 / 2;
    expect(a.text).toContain(`${fmtUsd(half)}/week (estimate`);
  });

  it('prices the model switch per model, whatever the order', async () => {
    const { advice } = await dash();
    const { summarize } = await import('../src/stats.js');
    const { priceFor, fmtUsd } = await import('../src/tokens.js');
    await seed(['claude-opus-5-5', 'claude-fable-5-2']);
    const sonnet = priceFor('claude-sonnet-5-5').input;
    const est = Object.entries(summarize(0).byModel).reduce((s, [m, v]) => s + v.costUsd * 0.3 * (1 - sonnet / priceFor(m).input), 0);
    expect(advice(null).find((x) => x.text.includes('top-tier'))!.text).toContain(`${fmtUsd(est)}/week`);
  });
});

// ---------------------------------------------------------------- bench and README
const row = (arm: 'off' | 'on', costUsd: number, extra: any = {}) => ({ task: 't', arm, pass: true, why: '', costUsd, inputTokens: 100, freshTokens: 100, cacheReadTokens: 0, outputTokens: 10, turns: 2, ms: 1, ...extra });

describe('bench verdict counts finished pairs only', () => {
  it('leaves a failed run out of cost and tokens, and says so', async () => {
    const { formatBench } = await import('../src/bench.js');
    const failed = { pass: false, inputTokens: 0, freshTokens: 0, outputTokens: 0, turns: 0, error: '' };
    const out = formatBench([row('off', 0.1), row('on', 0.1), row('off', 0.1), row('on', 0, failed), row('off', 0.1), row('on', 0.1)]);
    expect(out).toContain('(0% saved)');
    expect(out).toContain('excluded: 1 run pair');
    expect(out).toContain('quality : grug 2/3 vs baseline 3/3');
  });

  it('prints no verdict when nothing can be compared', async () => {
    const { formatBench } = await import('../src/bench.js');
    for (const rows of [[], [row('off', 0, { pass: false, error: 'x' }), row('on', 0, { pass: false, error: 'x' })]]) {
      const out = formatBench(rows);
      expect(out).toContain('nothing to compare');
      expect(out).not.toContain('% saved');
      expect(out).not.toContain('no quality regressions');
    }
  });
});

describe('bench arms', () => {
  const sb = useSandbox();

  it('refuses bad tasks, run counts and proxy overrides before spending anything', async () => {
    expect(sb.dir()).toBeTruthy();
    const { runBench } = await import('../src/bench.js');
    await expect(runBench({ model: 'sonnet', runs: 1, taskIds: ['typo'] })).rejects.toThrow(/unknown bench task: typo/);
    for (const runs of [NaN, 0, 1.5]) await expect(runBench({ model: 'sonnet', runs })).rejects.toThrow(/whole number/);
    for (const compare of ['proxy.dedupeReads=false', 'terse=off,upstream=http://x'])
      await expect(runBench({ model: 'sonnet', runs: 1, compare })).rejects.toThrow(/reads its own config/);
  });

  it('keeps grug on in temp folders and injects the installer hook table (stub claude)', async () => {
    const { runBench } = await import('../src/bench.js');
    const { startProxy } = await import('../src/proxy/server.js');
    const { defaultConfig, loadConfig, saveConfig } = await import('../src/config.js');
    const { throwaway } = await import('../src/throwaway.js');
    const { hookMap } = await import('../src/install.js');
    const cfg = defaultConfig();
    const proxy = await startProxy(cfg, 0);
    cfg.port = proxy.port;
    saveConfig(cfg);
    const bin = path.join(sb.dir(), 'bin');
    const seen = path.join(sb.dir(), 'calls.jsonl');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'claude'),
      `#!${process.execPath}\nconst a = process.argv;\nrequire('fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ set: process.env.GRUG_SET || null, off: process.env.GRUG_DISABLE || null, settings: JSON.parse(a[a.indexOf('--settings') + 1]) }) + '\\n');\nconsole.log(JSON.stringify({ result: '7350', total_cost_usd: 0.01, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } }));\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const calls = () => fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    try {
      await runBench({ model: 'sonnet', runs: 1, taskIds: ['find-threshold'] });
      const plain = calls();
      fs.rmSync(seen);
      await runBench({ model: 'sonnet', runs: 1, taskIds: ['find-threshold'], compare: 'graphContext.enabled=false' });
      const ablation = calls();

      for (const c of plain.filter((c) => !c.off)) expect([c.set, c.settings.env.GRUG_SET]).toEqual(['memory.tempDirs=keep', 'memory.tempDirs=keep']);
      for (const c of plain.filter((c) => c.off)) expect(c.set).toBeNull();
      expect(new Set(ablation.map((c) => c.set))).toEqual(new Set(['memory.tempDirs=keep', 'graphContext.enabled=false,memory.tempDirs=keep']));

      const hooks = plain.find((c) => !c.off).settings.hooks;
      const shape = (h: any) => Object.entries(h).map(([event, g]: [string, any]) => [event, g[0].matcher, g[0].hooks[0].timeout]);
      expect(shape(hooks)).toEqual(shape(hookMap((e) => e)));
      expect(Object.keys(hooks)).toEqual(expect.arrayContaining(['PreCompact', 'SessionEnd']));

      // What the arm's env does to the throwaway rule when the user has no GRUG_HOME set.
      const home = process.env.GRUG_HOME;
      delete process.env.GRUG_HOME;
      try {
        const cwd = path.join(sb.dir(), 'grug-bench-x');
        expect(throwaway(loadConfig(), cwd)).toBe(true);
        process.env.GRUG_SET = 'memory.tempDirs=keep';
        expect(throwaway(loadConfig(), cwd)).toBe(false);
      } finally {
        process.env.GRUG_HOME = home;
        delete process.env.GRUG_SET;
      }
    } finally {
      await proxy.close();
    }
  });
});

describe('library entry and README', () => {
  const sb = useSandbox();
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');

  it('src/index.ts exports what it promises', async () => {
    expect(sb.dir()).toBeTruthy();
    const lib: any = await import('../src/index.js');
    for (const name of ['loadConfig', 'priceFor', 'recordActivity', 'startProxy', 'proxyHealth', 'handleMessage', 'callTool', 'install', 'uninstall', 'health', 'applyCommandRules', 'compactJson'])
      expect(typeof lib[name], name).toBe('function');
  });

  it('README states the real defaults, no dead footer table and no pinned old version', async () => {
    const d = (await import('../src/config.js')).defaultConfig();
    const cell = (key: string) => readme.split('\n').find((l) => l.startsWith(`| \`${key}`))?.split('|')[2].trim();
    expect(cell('proxy.trimThresholdChars')).toBe(`\`${d.proxy.trimThresholdChars}\``);
    expect(cell('proxy.trimContentChars')).toBe(`\`${d.proxy.trimContentChars}\``);
    expect(cell('rereadGuard.enabled')).toBe(`\`${d.rereadGuard.enabled}\` / \`${d.rereadGuard.windowMinutes}\``);
    expect(cell('statusLine.panel')).toBe(`\`${d.statusLine.panel}\` / \`${d.statusLine.refreshSeconds}\``);
    expect(readme).not.toMatch(/2\.2\.0|0\.45 s|redraws every 2 s|\n--- \| --- \|/);
  });
});

describe('narrow terminal', () => {
  useSandbox();

  it('cuts every printed line to a 40-column terminal', async () => {
    const { renderOnce, frame } = await import('../src/tui/dashboard.js');
    const { visibleWidth } = await import('../src/tui/visual.js');
    for (const tab of [0, 1, 2, 3, 4]) {
      const st = { tab, proxyUp: null } as any;
      for (const out of [renderOnce(st, 40, 45), frame(st, 40, 20)])
        for (const l of out.split('\n')) expect(visibleWidth(l), l).toBeLessThanOrEqual(40);
    }
  });
});
