import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { configError, defaultConfig, loadConfig, paths, saveConfig, setConfigValue, writeJsonAtomic } from '../src/config.js';
import {
  applyStatusLine,
  applyTuningNow,
  claudeCodeSettingsPath,
  claudeDesktopConfigPath,
  copyPlugin,
  health,
  hookMap,
  install,
  installClaudeCode,
  installDesktop,
  installService,
  missingProgram,
  pluginDir,
  uninstall
} from '../src/install.js';
import { useSandbox } from './helpers/sandbox.js';

const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const saved = () => JSON.parse(fs.readFileSync(paths.config(), 'utf8'));
/** What older installs wrote: every default, including ones since changed. */
const oldDump = () => {
  const c: any = defaultConfig();
  c.autoCompact.windowTokens = 200000;
  c.statusLine.refreshSeconds = 2;
  Object.assign(c.proxy, { trimThresholdChars: 24000, trimKeepHeadChars: 10000, trimKeepTailChars: 6000 });
  return c;
};

describe('atomic writes (install-3)', () => {
  const sb = useSandbox();

  it('keeps a symlink and the mode of its target', () => {
    const real = path.join(sb.dir(), 'dotfiles', 'settings.json');
    const link = path.join(sb.dir(), '.claude', 'settings.json');
    put(real, '{}');
    fs.chmodSync(real, 0o600);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(real, link);
    writeJsonAtomic(link, { a: 1 });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ a: 1 });
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
  });

  it('writes through a dangling relative link and keeps it', () => {
    const link = path.join(sb.dir(), 'settings.json');
    fs.symlinkSync('dotfiles/settings.json', link);
    writeJsonAtomic(link, { a: 1 });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(sb.dir(), 'dotfiles', 'settings.json'), 'utf8'))).toEqual({ a: 1 });
  });
});

describe('config.json (install-4, -5, -8, -10)', () => {
  const sb = useSandbox();

  it('is not overwritten when it does not parse', () => {
    expect(sb.dir()).toBeTruthy();
    expect(configError()).toBeNull();
    const broken = '{ "upstream": "https://gw.example", }';
    put(paths.config(), broken);
    expect(configError()).toBeTruthy();
    expect(loadConfig().upstream).toBe(defaultConfig().upstream);
    expect(() => setConfigValue('terse', 'full')).toThrow(/does not parse/);
    expect(() => saveConfig(defaultConfig())).toThrow(/nothing was saved/);
    expect(fs.readFileSync(paths.config(), 'utf8')).toBe(broken);
  });

  it('saves only what differs from the defaults', () => {
    setConfigValue('terse', 'full');
    setConfigValue('safety.riskyCommands', 'false');
    expect(saved()).toEqual({ terse: 'full', safety: { riskyCommands: false } });
    expect(loadConfig().safety.riskyCommands).toBe(false);
  });

  it('drops retired defaults from an old full file and shrinks it', () => {
    put(paths.config(), JSON.stringify(oldDump()));
    const cfg = loadConfig();
    expect(cfg.autoCompact.windowTokens).toBe(150000);
    expect(cfg.statusLine.refreshSeconds).toBe(30);
    expect(cfg.proxy).toEqual(defaultConfig().proxy);
    saveConfig(cfg);
    expect(saved()).toEqual({});
  });

  it('keeps a retired number that the user chose', () => {
    setConfigValue('autoCompact.windowTokens', '200000');
    setConfigValue('statusLine.refreshSeconds', '2');
    expect(loadConfig().autoCompact.windowTokens).toBe(200000);
    expect(loadConfig().statusLine.refreshSeconds).toBe(2);
  });

  it('puts refreshInterval 30 in the settings, also over a materialised 2', () => {
    put(paths.config(), JSON.stringify(oldDump()));
    const settings: any = {};
    applyStatusLine(settings, loadConfig(), {} as any);
    expect(settings.statusLine.refreshInterval).toBe(30);
  });

  it('never saves GRUG_SET overrides', () => {
    process.env.GRUG_SET = 'autoRecall.enabled=false';
    expect(loadConfig().autoRecall.enabled).toBe(false);
    setConfigValue('terse', 'full');
    delete process.env.GRUG_SET;
    expect(loadConfig().autoRecall.enabled).toBe(true);
    expect(loadConfig().terse).toBe('full');
  });
});

describe('daemon under a service manager (install-1)', () => {
  const sb = useSandbox();
  const mocked = ['../src/proxy/server.js', '../src/meter.js', '../src/update.js', '../src/memory/maintain.js', '../src/hooks.js'];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const m of mocked) vi.doUnmock(m);
    vi.resetModules();
  });

  /** runDaemon over a fake port: no sockets, no signal handlers, no upkeep timers left behind. */
  async function daemon(health: Array<object | null>, listen: Array<Error | null> = []) {
    const proxyHealth = vi.fn(async () => health.shift() ?? null);
    const startProxy = vi.fn(async () => {
      const err = listen.shift();
      if (err) throw err;
      return { port: 4747, close: async () => {} };
    });
    vi.resetModules();
    vi.doMock('../src/proxy/server.js', () => ({ proxyHealth, startProxy }));
    vi.doMock('../src/meter.js', () => ({ meterRecent: () => {} }));
    vi.doMock('../src/update.js', () => ({ cachedUpdate: () => null, checkForUpdate: async () => ({}) }));
    vi.doMock('../src/memory/maintain.js', () => ({ maintainDue: () => false }));
    vi.doMock('../src/hooks.js', () => ({ spawnDetached: () => {} }));
    const { runDaemon } = await import('../src/daemon.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'on').mockReturnValue(process);
    const run = async (opts: { service?: boolean; retryMs?: number }) => {
      const real = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
      const timers: NodeJS.Timeout[] = [];
      for (const name of ['setTimeout', 'setInterval'] as const)
        vi.spyOn(globalThis, name).mockImplementation(((fn: () => void, ms?: number) => {
          const t = real[name](fn, ms);
          timers.push(t);
          return t;
        }) as any);
      await runDaemon(opts);
      timers.forEach((t) => clearTimeout(t));
    };
    return { run, proxyHealth, startProxy };
  }
  const grug = { name: 'grugbrain' };
  const inUse = () => Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });

  it('waits while another daemon holds the port, then takes over', async () => {
    const d = await daemon([grug, grug, grug], [inUse()]);
    await d.run({ service: true, retryMs: 1 });
    expect(d.proxyHealth).toHaveBeenCalledTimes(5);
    expect(d.startProxy).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(paths.pid(), 'utf8')).toBe(String(process.pid));
    expect(sb.dir()).toBeTruthy();
  }, 60_000);

  it('still just returns when started by hand', async () => {
    const d = await daemon([grug]);
    await d.run({});
    expect(d.startProxy).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.pid())).toBe(false);
  }, 60_000);
});

/**
 * A sandbox install can run: a built cli.js to copy, and stubs for the service managers.
 * launchctl sits in /bin, so without the stub a test would unload the machine's real grug daemon.
 */
function installable(sb: { dir: () => string }) {
  let argv1 = '';
  beforeEach(() => {
    const bin = path.join(sb.dir(), 'stubs');
    for (const name of ['launchctl', 'systemctl']) {
      put(path.join(bin, name), '#!/bin/sh\nexit 0\n');
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    // `launchctl print` must say the job is gone, else installService waits for it
    put(path.join(bin, 'launchctl'), '#!/bin/sh\n[ "$1" = print ] && exit 1\nexit 0\n');
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.GRUG_NO_APP_DETECT = '1';
    put(path.join(sb.dir(), 'dist', 'cli.js'), '');
    argv1 = process.argv[1];
    process.argv[1] = path.join(sb.dir(), 'dist', 'cli.js');
  });
  afterEach(() => {
    process.argv[1] = argv1;
  });
}

/** A stand-in server in its own process (install blocks this one): answers every request with `body`. */
async function serve(body: string, ...argv: string[]): Promise<{ port: string; pid: number; exited: Promise<unknown>; kill: () => void }> {
  const child = spawn(
    process.execPath,
    ['-e', `const s=require('http').createServer((q,r)=>r.end(${body}));s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`, ...argv],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const exited = new Promise((resolve) => child.on('exit', (_code, signal) => resolve(signal ?? 'exit')));
  const port = await new Promise<string>((resolve) => child.stdout!.once('data', (d) => resolve(String(d).trim())));
  return { port, pid: child.pid!, exited, kill: () => child.kill('SIGKILL') };
}

const settings = () => JSON.parse(fs.readFileSync(claudeCodeSettingsPath(), 'utf8'));
const state = () => JSON.parse(fs.readFileSync(path.join(paths.home(), 'install.json'), 'utf8'));
const desktopServers = () => JSON.parse(fs.readFileSync(claudeDesktopConfigPath(), 'utf8')).mcpServers ?? {};

describe('install keeps the user choices (install-2, -4, -10)', () => {
  const sb = useSandbox();
  installable(sb);
  const none = { proxy: false, service: false, desktop: false, platforms: false };

  it('leaves declined parts off when run again without options', () => {
    fs.mkdirSync(path.dirname(claudeDesktopConfigPath()), { recursive: true });
    install(none);
    const steps = install({ proxy: undefined, service: undefined });
    expect(settings().env?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(state().service).toBeUndefined();
    expect(fs.existsSync(claudeDesktopConfigPath())).toBe(false);
    expect(steps.find((s) => s.target === 'options')?.message).toMatch(/--proxy/);
    install({ proxy: true });
    expect(settings().env.ANTHROPIC_BASE_URL).toMatch(/127\.0\.0\.1/);
    expect(state().options).toMatchObject({ proxy: true, service: false });
  }, 120_000);

  it('infers them for an install made before they were saved', () => {
    put(claudeDesktopConfigPath(), '{"mcpServers":{}}');
    put(path.join(paths.home(), 'install.json'), JSON.stringify({ installedAt: '2026-01-01', proxyInstalled: false }));
    install({ platforms: false });
    expect(settings().env?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(state().service).toBeUndefined();
    expect(desktopServers().grugbrain).toBeUndefined();
  }, 120_000);

  it('leaves a corrupt config.json and the settings alone', () => {
    put(paths.config(), '{ "port": 1, }');
    const steps = install(none);
    expect(steps.find((s) => s.target === 'config')?.ok).toBe(false);
    expect(installClaudeCode(true)[0].target).toBe('config');
    const s: any = { statusLine: { type: 'command', command: 'mine' } };
    applyStatusLine(s, loadConfig(), {} as any);
    expect(s.statusLine.command).toBe('mine');
    expect(fs.readFileSync(paths.config(), 'utf8')).toBe('{ "port": 1, }');
    expect(fs.existsSync(claudeCodeSettingsPath())).toBe(false);
  }, 60_000);

  it('does not save GRUG_SET overrides', () => {
    put(claudeCodeSettingsPath(), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    process.env.GRUG_SET = 'autoRecall.enabled=false';
    install(none);
    delete process.env.GRUG_SET;
    expect(saved().autoRecall).toBeUndefined();
    expect(saved().statusLine.wrap).toBe('mine');
  }, 60_000);
});

describe('settings the user also edits (install-6, -7)', () => {
  const sb = useSandbox();
  installable(sb);

  it('keeps plugin dirs added after install, through re-apply and uninstall', () => {
    fs.mkdirSync(pluginDir(), { recursive: true });
    installClaudeCode(false);
    const s = settings();
    s.env.CLAUDE_CODE_PLUGIN_DIRS = [s.env.CLAUDE_CODE_PLUGIN_DIRS, '/users/own'].join(path.delimiter);
    put(claudeCodeSettingsPath(), JSON.stringify(s));
    applyTuningNow();
    expect(settings().env.CLAUDE_CODE_PLUGIN_DIRS.split(path.delimiter)).toEqual(['/users/own', pluginDir()]);
    setConfigValue('appPlugin.enabled', 'false');
    applyTuningNow();
    expect(settings().env.CLAUDE_CODE_PLUGIN_DIRS).toBe('/users/own');
    setConfigValue('appPlugin.enabled', 'true');
    applyTuningNow();
    uninstall();
    expect(settings().env.CLAUDE_CODE_PLUGIN_DIRS).toBe('/users/own');
    expect(sb.dir()).toBeTruthy();
  }, 60_000);

  it('forgets restored values on uninstall', () => {
    put(claudeCodeSettingsPath(), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    const off = { proxy: false, service: false, desktop: false, platforms: false };
    install(off);
    uninstall();
    expect(state().tuning).toBeUndefined();
    expect(state().prevStatusLine).toBeUndefined();
    expect(state().options).toBeUndefined();
    put(claudeCodeSettingsPath(), JSON.stringify({ autoCompactWindow: 300000 }));
    install(off);
    uninstall();
    expect(settings().autoCompactWindow).toBe(300000);
    expect(settings().statusLine).toBeUndefined();
  }, 120_000);
});

describe('hooks and service (hooks-7, install-1)', () => {
  const sb = useSandbox();
  installable(sb);

  it('runs pre-tool only for tools it can act on', () => {
    const map = hookMap((event) => `run ${event}`);
    const re = new RegExp(map.PreToolUse[0].matcher);
    for (const t of ['Read', 'Bash', 'Task', 'mcp__x__take_screenshot', 'mcp__claude-in-chrome__computer']) expect(re.test(t), t).toBe(true);
    for (const t of ['mcp__x__find', 'TaskCreate', 'NotebookEdit', 'BashOutput']) expect(re.test(t), t).toBe(false);
    expect(map.PreToolUse[0].hooks[0]).toEqual({ type: 'command', command: 'run pre-tool', timeout: 8 });
    expect(sb.dir()).toBeTruthy();
  });

  it('runs the service with --service and stops a daemon started outside it', async () => {
    // a stand-in daemon in its own process: installService blocks this one
    const stray = spawn(
      process.execPath,
      ['-e', "const s=require('http').createServer((q,r)=>r.end(JSON.stringify({name:'grugbrain',pid:process.pid})));s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const exited = new Promise((resolve) => stray.on('exit', (_code, signal) => resolve(signal)));
    try {
      const port = await new Promise<string>((resolve) => stray.stdout!.once('data', (d) => resolve(String(d).trim())));
      setConfigValue('port', port);
      put(paths.pid(), String(stray.pid));
      expect(installService().ok).toBe(true);
      expect(await exited).toBe('SIGTERM');
      const file =
        process.platform === 'darwin'
          ? path.join(sb.dir(), 'Library', 'LaunchAgents', 'com.grugbrain.daemon.plist')
          : path.join(sb.dir(), '.config', 'systemd', 'user', 'grugbrain.service');
      expect(fs.readFileSync(file, 'utf8')).toMatch(process.platform === 'darwin' ? /<string>daemon<\/string><string>--service<\/string>/ : /daemon --service\n/);
    } finally {
      stray.kill('SIGKILL');
    }
  }, 120_000);

  it('an older daemon that does not say its pid: only a process running `daemon` is stopped', async () => {
    const still = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // The pid file names a process that is not a daemon (a stale file whose number was given to someone else).
    const other = await serve("'x'");
    const quiet = await serve("JSON.stringify({name:'grugbrain'})");
    try {
      setConfigValue('port', quiet.port);
      put(paths.pid(), String(other.pid));
      expect(installService().ok).toBe(true);
      expect(still(other.pid)).toBe(true);
      expect(still(quiet.pid)).toBe(true);
    } finally {
      other.kill();
      quiet.kill();
    }
    const old = await serve("JSON.stringify({name:'grugbrain'})", 'daemon');
    try {
      setConfigValue('port', old.port);
      put(paths.pid(), String(old.pid));
      expect(installService().ok).toBe(true);
      expect(await old.exited).toBe('SIGTERM');
    } finally {
      old.kill();
    }
  }, 120_000);
});

describe('leftover detection (install-11, x-install-1)', () => {
  const sb = useSandbox();

  it('reads an escaped space and stops at shell metacharacters', () => {
    const prog = path.join(sb.dir(), 'My Tools', 'run.sh');
    put(prog, '');
    expect(missingProgram(`${prog.replace(/ /g, '\\ ')} --x`)).toBe(false);
    const plain = path.join(sb.dir(), 'run.sh');
    put(plain, '');
    for (const tail of ['; other', '&&y', '||y', '|cat', '>log', '<in']) expect(missingProgram(plain + tail), tail).toBe(false);
    expect(missingProgram(`${sb.dir()}/gone\\ dir/run.sh; other`)).toBe(true);
    expect(missingProgram(path.join(sb.dir(), 'gone.sh'))).toBe(true);
    expect(missingProgram(`${sb.dir()}/$TOOL_DIR/run.sh`)).toBe(false);
  });
});

describe('proxy URL after a port change (install-12, x-install-2)', () => {
  const sb = useSandbox();
  installable(sb);
  beforeEach(() => {
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.CLAUDE_CODE_USE_VERTEX;
  });
  const base = () => settings().env?.ANTHROPIC_BASE_URL;

  it("does not chain to grug's own old port", () => {
    installClaudeCode(true);
    expect(state().proxyUrl).toBe('http://127.0.0.1:4747');
    setConfigValue('port', '4800');
    installClaudeCode(true);
    expect(base()).toBe('http://127.0.0.1:4800');
    expect(loadConfig().upstream).toBe(defaultConfig().upstream);
    expect(state().prevBaseUrl ?? null).toBeNull();
    expect(sb.dir()).toBeTruthy();
  }, 60_000);

  it('recognises an install made before the URL was recorded, and resets an upstream pointing at it', () => {
    put(claudeCodeSettingsPath(), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4747' } }));
    put(path.join(paths.home(), 'install.json'), JSON.stringify({ proxyInstalled: true }));
    setConfigValue('upstream', 'http://127.0.0.1:4747');
    setConfigValue('port', '4800');
    const steps = installClaudeCode(true);
    expect(loadConfig().upstream).toBe(defaultConfig().upstream);
    expect(steps.some((s) => s.target === 'proxy' && /upstream reset/i.test(s.message))).toBe(true);
    expect(base()).toBe('http://127.0.0.1:4800');
  }, 60_000);

  it("an install made before the URL was recorded keeps the user's own local gateway", async () => {
    const gateway = await serve("'{}'"); // answers, and is not grug
    try {
      const url = `http://127.0.0.1:${gateway.port}`;
      put(claudeCodeSettingsPath(), JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }));
      put(path.join(paths.home(), 'install.json'), JSON.stringify({ proxyInstalled: true }));
      installClaudeCode(true);
      expect(loadConfig().upstream).toBe(url);
      expect(base()).toBe('http://127.0.0.1:4747');
    } finally {
      gateway.kill();
    }
  }, 60_000);

  it("still keeps the user's gateway as upstream", () => {
    put(claudeCodeSettingsPath(), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9000' } }));
    installClaudeCode(true);
    expect(loadConfig().upstream).toBe('http://127.0.0.1:9000');
    uninstall();
    expect(base()).toBe('http://127.0.0.1:9000');
  }, 60_000);

  it('uninstall removes the URL written before the port was changed', () => {
    installClaudeCode(true);
    setConfigValue('port', '4800');
    uninstall();
    expect(base()).toBeUndefined();
    expect(state().proxyUrl).toBeUndefined();
  }, 60_000);
});

describe('chat bridge and server names (plugin-1, hooks-13)', () => {
  const sb = useSandbox();
  installable(sb);

  it('tells the app plugin when the bridge is off', () => {
    const built = path.join(sb.dir(), 'dist');
    put(path.join(built, 'plugin', 'grug-live', 'hooks', 'register.tsx'), '');
    const bridge = () => JSON.parse(fs.readFileSync(path.join(pluginDir(), 'grug.json'), 'utf8')).bridge;
    expect(copyPlugin(built)).toBe(true);
    expect(bridge()).toMatch(/bridge$/);
    setConfigValue('bridge.enabled', 'false');
    copyPlugin(built);
    expect(bridge()).toBe('');
  });

  it('keeps the chat server under the name the app already trusts', () => {
    put(claudeDesktopConfigPath(), JSON.stringify({ mcpServers: { grugbrain: { command: 'old' }, 'grugbrain-chat': { command: 'dev' }, other: { command: 'x' } } }));
    expect(health().desktopMcp).toBe(true);
    expect(installDesktop().ok).toBe(true);
    expect(Object.keys(desktopServers()).sort()).toEqual(['grugbrain', 'other']);
    expect(desktopServers().grugbrain.env).toEqual({ GRUG_CLIENT: 'claude-desktop' });
    expect(health().desktopMcp).toBe(true);
    uninstall();
    expect(Object.keys(desktopServers())).toEqual(['other']);
  }, 60_000);
});
