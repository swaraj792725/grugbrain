import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSandbox } from './helpers/sandbox.js';

const root = path.resolve(__dirname, '..');
const put = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Run cli.ts in this process (it runs main() on import). `done` says when it got where the test wants it. */
async function runCli(args: string[], done: (out: string) => boolean): Promise<string> {
  let out = '';
  const argv = process.argv;
  vi.resetModules();
  process.argv = ['node', 'cli.js', ...args];
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void (out += a.join(' ') + '\n'));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void (out += a.join(' ') + '\n'));
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string, cb?: () => void) => {
    out += s;
    cb?.();
    return true;
  }) as never);
  try {
    await import('../src/cli.js');
    await vi.waitFor(() => expect(done(out), out).toBe(true), { timeout: 60_000, interval: 20 });
  } finally {
    process.argv = argv;
  }
  return out;
}

describe('command line, MCP server and slim fixes', () => {
  const sb = useSandbox();
  const cwd = process.cwd();
  afterEach(() => {
    vi.restoreAllMocks();
    for (const m of ['../src/install.js', '../src/hooks.js', '../src/daemon.js', '../src/proxy/server.js', '../src/statusline.js', '../src/update.js', '../src/graph.js']) vi.doUnmock(m);
    process.chdir(cwd);
  });

  it('app-status --sid reads that session, never the newest one in the folder', async () => {
    const seen: (string | undefined)[] = [];
    vi.doMock('../src/statusline.js', () => ({ appStatus: (t?: string) => (seen.push(t), {}) }));
    const work = fs.realpathSync(sb.dir());
    process.chdir(work);
    const dir = path.join(sb.dir(), '.claude', 'projects', work.replace(/[^a-zA-Z0-9-]/g, '-'));
    put(path.join(dir, 'aaa.jsonl'), '{}\n');
    put(path.join(dir, 'bbb.jsonl'), '{}\n');
    fs.utimesSync(path.join(dir, 'aaa.jsonl'), new Date(1000), new Date(1000));
    for (const args of [['app-status', '--sid', 'aaa'], ['app-status', '--sid', 'gone'], ['app-status']]) await runCli(args, (o) => o === '{}');
    expect(seen.map((t) => t && path.basename(t))).toEqual(['aaa.jsonl', undefined, 'bbb.jsonl']);
  });

  it('remember says so when memory is busy (MCP and command line)', async () => {
    put(path.join(sb.dir(), '.grug', 'memory.lock'), String(process.pid));
    const { handleMessage } = await import('../src/mcp.js');
    const r: any = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: { text: 'use pnpm' } } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/not saved/);
    const out = await runCli(['remember', 'use pnpm'], (o) => /busy|remembered/.test(o));
    expect(out).toMatch(/not saved/);
    const { loadMemory } = await import('../src/memory/store.js');
    expect(Object.keys(loadMemory().nodes)).toHaveLength(0);
  });

  it('history from "/" without dir names the projects instead of searching "/"', async () => {
    const { emptyDB, saveMemory } = await import('../src/memory/store.js').then((m: any) => ({ emptyDB: m.loadMemory, saveMemory: m.saveMemory }));
    const db = emptyDB();
    db.nodes.p = { id: 'p', type: 'project', label: 'shop', project: 'shop~1', created: 1, updated: 2, weight: 1, touches: 0, data: { path: '/work/shop' } };
    saveMemory(db);
    const { callTool } = await import('../src/mcp.js');
    process.chdir('/');
    const out = callTool('history', { query: 'discount' });
    expect(out).toContain('/work/shop');
    expect(out).toContain('dir');
    expect(callTool('history', { query: 'discount', dir: '/work/shop' })).toContain('/work/shop');
  });

  it('a plugin or skill the user turned back on stays on', async () => {
    const settings = path.join(sb.dir(), '.claude', 'settings.json');
    put(settings, '{}');
    const { applyPlugins, planPlugins, undoPlugins } = await import('../src/pluginslim.js');
    put(path.join(sb.dir(), '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@m': [{ scope: 'user' }] } }));
    applyPlugins({ disable: [{ key: 'p@m', name: 'p', uses: 0, tokens: 0, status: 'disable' }] });
    put(settings, JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    let plan = planPlugins();
    expect(plan.plugins[0].status).toBe('kept');
    applyPlugins(plan);
    plan = planPlugins(); // still remembered once the old record is gone
    expect(plan.plugins[0].status).toBe('kept');
    undoPlugins();
    expect(json(settings).enabledPlugins).toEqual({ 'p@m': true });
  });

  it('a skill override the user removed is not planned again', async () => {
    const settings = path.join(sb.dir(), '.claude', 'settings.json');
    put(settings, '{}');
    const old = new Date(Date.now() - 20 * 864e5).toISOString();
    put(
      path.join(sb.dir(), '.claude', 'projects', 'x', 's.jsonl'),
      JSON.stringify({ timestamp: old, attachment: { type: 'skill_listing', names: ['p:a', 'p:b'], content: '- p:a: one\n- p:b: two' } }) + '\n'
    );
    const { planSlim, saveSlimState } = await import('../src/slim.js');
    expect(planSlim().hide.map((h) => h.name)).toEqual(['p:a', 'p:b']);
    saveSlimState({ hidden: ['p:a'] });
    expect(planSlim().hide.map((h) => h.name)).toEqual(['p:b']);
  });

  it('prints more than 64 KB through a pipe before exiting', () => {
    const names = Array.from({ length: 6000 }, (_, i) => `plugin:skill-number-${i}`);
    put(path.join(sb.dir(), '.grug', 'slim.json'), JSON.stringify({ hidden: names, plugins: {} }));
    put(path.join(sb.dir(), '.claude', 'settings.json'), JSON.stringify({ skillOverrides: Object.fromEntries(names.map((n) => [n, 'name-only'])) }));
    // the real CLI in a real process: only there is stdout a pipe that process.exit() can cut
    const req = createRequire(__filename);
    const esbuild = createRequire(req.resolve('tsup'))('esbuild');
    const cli = path.join(sb.dir(), 'cli.cjs');
    esbuild.buildSync({ entryPoints: [path.join(root, 'src', 'cli.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: cli, logLevel: 'silent' });
    const r = spawnSync(process.execPath, [cli, 'app-slim'], { encoding: 'utf8', env: process.env, maxBuffer: 1 << 24 });
    expect(r.stdout.length).toBeGreaterThan(100_000);
    expect(JSON.parse(r.stdout).skills).toHaveLength(6000);
  }, 120_000);

  it('install passes only the flags given, and leaves the daemon to a started service', async () => {
    const calls: any[] = [];
    const spawned: string[][] = [];
    let service = true;
    vi.doMock('../src/install.js', () => ({
      install: (o: any) => (calls.push(o), [{ target: 'app', ok: true, message: '' }, { target: 'service', ok: service, message: '' }]),
      health: () => ({}),
      pluginDir: () => '',
      uninstall: () => []
    }));
    vi.doMock('../src/hooks.js', () => ({ spawnDetached: (a: string[]) => spawned.push(a), runHook: () => null, readStdinJson: () => ({}), readStdinText: () => '' }));
    let ups = 0;
    vi.doMock('../src/proxy/server.js', () => ({ proxyHealth: async () => (++ups > 1 ? { name: 'grugbrain' } : null), startProxy: () => null }));
    await runCli(['install'], (o) => o.includes('Done.'));
    expect(calls[0]).toEqual({ code: undefined, desktop: undefined, proxy: undefined, service: undefined, platforms: undefined });
    expect(spawned).toEqual([]);
    service = false;
    ups = 0;
    await runCli(['install', '--no-desktop', '--proxy'], (o) => o.includes('Done.'));
    expect(calls[1]).toMatchObject({ desktop: false, proxy: true, code: undefined });
    expect(spawned).toEqual([['daemon']]);
  });

  it('daemon --service tells runDaemon', async () => {
    const seen: any[] = [];
    vi.doMock('../src/daemon.js', () => ({ runDaemon: async (o: any) => void seen.push(o) }));
    await runCli(['daemon', '--service'], () => seen.length === 1);
    await runCli(['daemon'], () => seen.length === 2);
    expect(seen).toEqual([{ service: true }, { service: false }]);
  });

  it('config set bridge.enabled rewrites the plugin grug.json', async () => {
    const file = path.join(sb.dir(), '.grug', 'plugins', 'grug-live', 'grug.json');
    put(file, JSON.stringify({ argv: ['node'], bridge: '' }));
    await runCli(['config', 'set', 'bridge.enabled', 'true'], () => json(file).bridge !== '');
    expect(json(file)).toEqual({ argv: ['node'], bridge: path.join(sb.dir(), '.grug', 'bridge') });
    await runCli(['config', 'set', 'bridge.enabled', 'false'], () => json(file).bridge === '');
  });

  it('doctor names a broken config, a skipped desktop install, a dead local gateway and a slow type check', async () => {
    vi.doMock('../src/update.js', () => ({ checkForUpdate: async () => ({ newer: false, current: 'x', latest: 'x' }) }));
    vi.doMock('../src/proxy/server.js', () => ({ proxyHealth: async () => null, startProxy: () => null }));
    const grug = path.join(sb.dir(), '.grug');
    put(path.join(grug, 'install.json'), JSON.stringify({ options: { desktop: false } }));
    put(path.join(grug, 'typecheck-slow.json'), JSON.stringify({ '/work/bigrepo': { slowAt: Date.now() } }));
    put(path.join(grug, 'config.json'), '{ broken');
    process.env.GRUG_SET = 'upstream=http://127.0.0.1:1';
    process.chdir(sb.dir());
    try {
      const out = await runCli(['doctor'], (o) => /upstream http.*reachable/i.test(o)).catch(async (e) => {
        fs.writeFileSync('/private/tmp/claude-501/s/090323918277/scratchpad/tmp-cli/doc.txt', String(e));
        throw e;
      });
      expect(out).toContain('is not valid JSON');
      expect(out).toContain('grug install --desktop');
      expect(out).toContain('local gateway');
      expect(out).toContain('bigrepo');
    } finally {
      delete process.env.GRUG_SET;
    }
  }, 90_000);

  it('warm reuses a fresh code index unless --graph asks', async () => {
    let built = 0;
    let at = Date.now();
    vi.doMock('../src/graph.js', () => ({ STALE_MS: 600_000, isCodeProject: () => true, loadGraphIndex: () => ({ built: at, files: [1] }), buildGraphIndex: () => (built++, { files: [1, 2] }) }));
    expect(await runCli(['warm', sb.dir()], (o) => o.includes('warm:'))).toContain('1 files');
    expect(built).toBe(0);
    await runCli(['warm', sb.dir(), '--graph'], (o) => o.includes('warm:'));
    at = Date.now() - 700_000;
    await runCli(['warm', sb.dir()], (o) => o.includes('warm:'));
    expect(built).toBe(2);
  });

  it('the chat card marks an estimated saving', async () => {
    const { cardText } = await import('../src/chatcard.js');
    const { grugScene } = await import('../src/grugart.js');
    const d = { act: 'proud', say: 'x', svg: '', savedPct: 0.3, estimated: true, sessions: [], waiting: 0 };
    expect(cardText(d)).toContain('30% saved this week est.');
    expect(cardText({ ...d, estimated: false })).not.toContain('est.');
    expect(grugScene({ alerts: [], idleMs: 0, savedPct: 0.3, netUsd: 5, estimated: true }).say).toContain('est.');
  });
});
