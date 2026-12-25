/** The tool plan as the rest of grug sees it: app-slim.json, install, maintain, doctor and the savings figure. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appSlimFile, writeAppSlim } from '../src/appslim.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { claudeDesktopConfigPath, copyPlugin, pluginDir } from '../src/install.js';
import { maintain } from '../src/memory/maintain.js';
import { computeSavings } from '../src/savings.js';
import { summarize } from '../src/stats.js';
import { updateToolUse } from '../src/tooluse.js';
import { useSandbox } from './helpers/sandbox.js';

const root = path.resolve(__dirname, '..');
const DAY = 86400000;

describe('tool plan wiring', () => {
  const sb = useSandbox();
  let build = '';
  let cli = '';

  beforeAll(() => {
    build = fs.mkdtempSync(path.join(os.tmpdir(), 'grug-cli-'));
    const req = createRequire(__filename);
    const esbuild = createRequire(req.resolve('tsup'))('esbuild');
    cli = path.join(build, 'cli.cjs');
    esbuild.buildSync({ entryPoints: [path.join(root, 'src', 'cli.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: cli, logLevel: 'silent' });
  }, 60_000);
  afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

  const grug = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, GRUG_NO_APP_DETECT: '1', GRUG_NO_SPAWN: '1', ENABLE_TOOL_SEARCH: '' } }).stdout;
  const put = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const app = () => fs.mkdirSync(path.join(path.dirname(claudeDesktopConfigPath()), 'claude-code'), { recursive: true });
  const force = () => fs.writeFileSync(process.env.GRUG_MANAGED_SETTINGS!, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'force' } }));

  /** A chat history with a big server nobody calls. */
  function history() {
    const at = (ago: number) => new Date(Date.now() - ago * DAY).toISOString();
    const def = (name: string, chars: number) => ({ name, description: 'x'.repeat(chars), input_schema: { type: 'object' } });
    const rows: unknown[] = [
      { type: 'user', cwd: '/work/shop', entrypoint: 'claude-desktop', timestamp: at(12), message: { role: 'user', content: 'hi' } },
      { type: 'api-request-shape', timestamp: at(10), shape: { tools: [def('ToolSearch', 10), def('Read', 4000), def('mcp__big__a', 40000), def('mcp__big__b', 40000)] } }
    ];
    for (let s = 0; s < 20; s++) {
      for (let i = 0; i < 10; i++)
        rows.push({ type: 'assistant', timestamp: at(2), isSidechain: false, message: { id: `m${s}_${i}`, model: 'claude-opus-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 100000, output_tokens: 10 }, content: [] } });
      rows.push({ type: 'system', subtype: 'compact_boundary', timestamp: at(2) });
    }
    put(path.join(sb.dir(), '.claude', 'projects', 'p', 's1.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  }

  it('writes app-slim.json with the planned tools, and an empty list when placement is off', () => {
    force();
    history();
    updateToolUse();
    const out = writeAppSlim(Date.now());
    expect(out.tools).toEqual(['mcp__big__a', 'mcp__big__b']);
    expect(json(appSlimFile())).toEqual(out);
    expect(JSON.parse(grug('app-slim')).tools).toEqual(out.tools);
    grug('config', 'set', 'appSlim.tools', 'false');
    expect(json(appSlimFile()).tools).toEqual([]);
    grug('config', 'set', 'appSlim.tools', 'true');
    expect(json(appSlimFile()).tools).toEqual(out.tools);
  });

  it('slim apply and undo rewrite the file', () => {
    put(path.join(sb.dir(), '.claude', 'settings.json'), JSON.stringify({ skillOverrides: { 'p:a': 'name-only' } }));
    put(path.join(sb.dir(), '.grug', 'slim.json'), JSON.stringify({ hidden: ['p:a'], plugins: {} }));
    writeAppSlim();
    expect(json(appSlimFile()).skills).toEqual(['p:a']);
    grug('slim', '--undo');
    expect(json(appSlimFile()).skills).toEqual([]);
  });

  it('install tells the plugin where the file is and writes it', () => {
    expect(copyPlugin(path.join(root, 'dist'))).toBe(true);
    expect(json(path.join(pluginDir(), 'grug.json')).home).toBe(path.dirname(appSlimFile()));
    expect(json(appSlimFile()).tools).toEqual([]);
  });

  it('maintain writes the file on every run and indexes tool use at most hourly once complete', () => {
    history();
    maintain();
    expect(json(appSlimFile()).tools).toEqual([]); // no desktop app: nothing indexed
    app();
    force();
    maintain();
    expect(json(appSlimFile()).tools).toEqual(['mcp__big__a', 'mcp__big__b']);
    const stamp = path.join(path.dirname(appSlimFile()), 'maintain-tools');
    const read = new Date(Date.now() - 60_000);
    fs.utimesSync(stamp, read, read);
    fs.rmSync(appSlimFile());
    maintain();
    expect(fs.existsSync(appSlimFile())).toBe(true); // rewritten from the index as it is
    expect(fs.statSync(stamp).mtimeMs).toBeLessThan(Date.now() - 30_000); // index not read again
    maintain({ force: true });
    expect(fs.statSync(stamp).mtimeMs).toBeGreaterThan(Date.now() - 30_000);
  });

  it('doctor reports the plan, what is missing, and why there is none', () => {
    app();
    history();
    expect(grug('doctor')).toContain('tool placement: waits for tool search');
    force();
    expect(grug('doctor')).toContain('index is still being built');
    updateToolUse();
    const out = grug('doctor');
    expect(out).toContain('tool placement: 2 tool(s) go behind tool search, up to ~20.');
    expect(out).toContain('not seen in a chat yet: restart the Claude app once');
    expect(out).toContain('ignores listing filters from user plugins');
    expect(out).not.toContain('not re-read');
    const cfg = loadConfig();
    cfg.appSlim.tools = false;
    saveConfig(cfg);
    expect(grug('doctor')).toContain('grug config set appSlim.tools true');
  }, 60_000);

  it('doctor says when name-only skills are still listed in full in the newest chat', () => {
    put(path.join(sb.dir(), '.claude', 'settings.json'), JSON.stringify({ skillOverrides: { 'p:a': 'name-only', 'p:b': 'name-only' } }));
    put(path.join(sb.dir(), '.grug', 'slim.json'), JSON.stringify({ hidden: ['p:a', 'p:b'], plugins: {} }));
    const chat = (file: string, ago: number, content: string) =>
      put(path.join(sb.dir(), '.claude', 'projects', 'p', file), JSON.stringify({ timestamp: new Date(Date.now() - ago).toISOString(), attachment: { type: 'skill_listing', names: ['p:a', 'p:b'], content } }) + '\n');
    chat('old.jsonl', 7200_000, '- p:a: one\n- p:b: two');
    chat('new.jsonl', 3600_000, '- p:a: one\n- p:b');
    expect(grug('doctor')).toContain('1 skill(s) set to name-only are still listed with their descriptions');
    chat('newest.jsonl', 60_000, '- p:a\n- p:b');
    expect(grug('doctor')).not.toContain('still listed with their descriptions');
  }, 60_000);

  it('counts tools behind search, but never on top of the smaller-chat figure', () => {
    const tools = { replies: 40, tokens: 400000, usd: 0.5 };
    const s = summarize(Date.now() - DAY);
    const alone = computeSavings(0, s, 0, tools);
    expect(alone.parts.find((p) => p.key === 'tools')).toMatchObject({ label: 'tools behind search', tier: 'derived', usd: 0.5, tokens: 400000, count: 40 });
    expect(alone.netUsd).toBeCloseTo(0.5);
    const inside = computeSavings(0, { ...s, ctxCutTokens: 1000000, ctxCutUsd: 2 }, 0, tools);
    expect(inside.parts.map((p) => p.key)).toEqual(['context', 'tools']);
    expect(inside.parts[1].ofWhich).toBe(true);
    expect(inside.netUsd).toBeCloseTo(2);
    expect(computeSavings(0, s, 0, { replies: 3, tokens: -10, usd: -1 }).parts).toEqual([]);
  });
});
