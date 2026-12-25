/**
 * Installer for Claude Code (hooks + proxy + MCP) and Claude Desktop (MCP), plus the
 * background service (launchd on macOS, systemd --user on Linux).
 *
 * Safety rules:
 *  - Every config file is backed up to ~/.grug/backups before it is touched.
 *  - A config that fails to parse is NEVER overwritten; that target is skipped with a warning.
 *  - Writes are atomic (temp file + rename).
 *  - Commands use absolute paths (GUI apps on macOS don't inherit your shell PATH).
 *  - A pre-existing ANTHROPIC_BASE_URL is kept as grug's upstream, not clobbered.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { backupFile, userHome, grugHome, ensureDir, configError, defaultConfig, loadConfig, loadSavedConfig, paths, readJson, saveConfig, writeFileAtomic, writeJsonAtomic } from './config.js';
import { recordActivity } from './stats.js';
import { writeAppSlim } from './appslim.js';
import { stripSlimOverrides } from './slim.js';
import { stripPluginSlim } from './pluginslim.js';
import { effectiveWindow, updateFloor } from './floor.js';
import { copySkills, installPlatforms, uninstallPlatforms } from './platforms.js';
import { grugStage } from './grugart.js';
import { bridgeDir } from './bridge.js';

export const MARK = '--from=grugbrain';
const LEGACY_KEYS = ['token-diet', 'claude-token-saver'];
const SERVICE_LABEL = 'com.grugbrain.daemon';
/** An entry a development build wrote for a short time; removed wherever it is met. */
const RETIRED_DESKTOP_SERVER = 'grugbrain-chat';
const hasDesktopServer = (desk: any): boolean => !!desk?.mcpServers?.grugbrain;

export interface Step {
  target: string;
  ok: boolean;
  message: string;
}

export interface InstallOptions {
  code?: boolean;
  desktop?: boolean;
  proxy?: boolean;
  service?: boolean;
  /** Workflow skills + other AI apps (Antigravity). */
  platforms?: boolean;
}

interface InstallState {
  installedAt?: string;
  node?: string;
  cli?: string;
  prevBaseUrl?: string | null;
  /** Values that existed before grug managed them (restored on uninstall / when turned off). */
  tuning?: Record<string, { managed: boolean; prev: any }>;
  proxyInstalled?: boolean;
  /** The ANTHROPIC_BASE_URL grug last wrote: grug's own even after `port` changes. */
  proxyUrl?: string;
  /** The status line the user had before grug took it over (run inside ours via statusLine.wrap). */
  prevStatusLine?: any;
  service?: 'launchd' | 'systemd' | 'none';
  /** What the last install set up: a plain `grug update` must not turn a declined part back on. */
  options?: InstallOptions;
}

const statePath = () => path.join(paths.home(), 'install.json');
const loadState = (): InstallState => {
  const r = readJson<InstallState>(statePath());
  return r.ok ? r.value : {};
};

export function claudeDesktopConfigPath(): string {
  const home = userHome();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

export const claudeCodeSettingsPath = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), '.claude'), 'settings.json');
export const claudeCodeUserConfigPath = () => path.join(userHome(), '.claude.json');
const launchdPlistPath = () => path.join(userHome(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
const systemdUnitPath = () => path.join(userHome(), '.config', 'systemd', 'user', 'grugbrain.service');

export function installedCli(): string {
  return path.join(paths.app(), 'cli.js');
}

function q(s: string): string {
  return `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

function hookCommand(event: string): string {
  return `${q(process.execPath)} ${q(installedCli())} hook ${event} ${MARK}`;
}

/** Copy the built CLI into ~/.grug/app so hooks keep working after the npx cache is cleared. */
export function copyApp(): Step {
  const src = path.dirname(fs.realpathSync(process.argv[1]));
  const cli = path.join(src, 'cli.js');
  if (!fs.existsSync(cli)) return { target: 'app', ok: false, message: `Built cli.js not found next to ${process.argv[1]} (run npm run build).` };
  const dest = paths.app();
  ensureDir(dest);
  if (path.resolve(src) !== path.resolve(dest)) {
    for (const f of fs.readdirSync(src)) {
      if (/\.(js|cjs|mjs|map)$/.test(f) && !/\.d\./.test(f)) fs.copyFileSync(path.join(src, f), path.join(dest, f));
    }
  }
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name: 'grugbrain-app', private: true, type: 'commonjs' }) + '\n');
  copyPlugin(src);
  copySkills(src);
  return { target: 'app', ok: true, message: `Copied runtime to ${dest}` };
}

export const pluginDir = (): string => path.join(grugHome(), 'plugins', 'grug-live');

/** Copy the grug-live app plugin (grug in the footer below the prompt) next to the runtime and point it at the installed CLI. */
export function copyPlugin(builtDir: string): boolean {
  const from = [path.join(builtDir, '..', 'plugin', 'grug-live'), path.join(builtDir, 'plugin', 'grug-live')].find((d) => fs.existsSync(path.join(d, 'hooks', 'register.tsx')));
  if (!from) return false;
  const to = pluginDir();
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
  fs.writeFileSync(path.join(to, 'grug.json'), JSON.stringify({ argv: [process.execPath, installedCli(), 'app-status'], bridge: loadConfig().bridge.enabled ? bridgeDir() : '', home: grugHome() }) + '\n');
  // grug asleep in his cave: the band draws it the moment a session opens, before the first status arrives
  fs.writeFileSync(path.join(to, 'stage-sleep.svg'), grugStage('sleep'));
  try {
    writeAppSlim(); // <home>/app-slim.json: the plugin reads it before it spawns the cli
  } catch {
    /* the plugin asks the cli */
  }
  return true;
}

/** Read a JSON config for modification. Returns null (and a failed Step) if corrupt. */
function openConfig(file: string): { value: any; step?: Step } {
  const r = readJson(file);
  if (!r.ok && r.exists) {
    return { value: null, step: { target: file, ok: false, message: `Skipped: ${file} is not valid JSON (${r.error}). Fix it, then re-run install. Nothing was changed.` } };
  }
  return { value: r.ok ? r.value || {} : {} };
}

function stripOurHooks(hooks: any): any {
  if (!hooks || typeof hooks !== 'object') return {};
  const out: any = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept = groups
      .map((g: any) => ({ ...g, hooks: (g.hooks || []).filter((h: any) => !(typeof h.command === 'string' && h.command.includes(MARK))) }))
      .filter((g: any) => g.hooks.length > 0);
    if (kept.length) out[event] = kept;
  }
  return out;
}

/** MCP tools pre-tool can act on (mediaguard's screenshot dedupe); any other call would start node for nothing. */
const PRE_TOOL_MATCHER = '^(Read|Grep|Edit|Write|MultiEdit|Agent|Task|Bash)$|^mcp__.*(screenshot|screen_shot|capture_screen|take_snapshot_image|computer|control)';

/** grug's Claude Code hooks; `command` builds each one (bench points it at the build under test). */
export function hookMap(command: (event: string) => string): Record<string, any[]> {
  const h = (event: string, timeout: number) => ({ type: 'command', command: command(event), timeout });
  return {
    SessionStart: [{ hooks: [h('session-start', 10)] }],
    UserPromptSubmit: [{ hooks: [h('user-prompt', 10)] }],
    PreToolUse: [{ matcher: PRE_TOOL_MATCHER, hooks: [h('pre-tool', 8)] }],
    PostToolUse: [{ matcher: 'Read|Edit|Write|MultiEdit|NotebookEdit|Bash|Grep|Glob|mcp__.*', hooks: [h('post-tool', 10)] }],
    Stop: [{ hooks: [h('stop', 120)] }],
    SubagentStart: [{ hooks: [h('subagent-start', 5)] }],
    PreCompact: [{ hooks: [h('pre-compact', 10)] }],
    SessionEnd: [{ hooks: [h('session-end', 5)] }]
  };
}

function ourHooks(): Record<string, any[]> {
  return hookMap(hookCommand);
}

function statusLineCommand(): string {
  return `${q(process.execPath)} ${q(installedCli())} statusline ${MARK}`;
}

/** Put grug's status line in, keeping the user's own (it runs inside ours). Off or uninstall restores it. */
export function applyStatusLine(settings: any, cfg: ReturnType<typeof loadConfig>, state: InstallState): void {
  if (configError()) return; // the wrapped command could not be saved
  const cur = settings.statusLine;
  const ours = typeof cur?.command === 'string' && cur.command.includes(MARK);
  if (!cfg.statusLine.enabled) {
    if (ours) {
      if (state.prevStatusLine) settings.statusLine = state.prevStatusLine;
      else delete settings.statusLine;
      delete state.prevStatusLine;
      cfg.statusLine.wrap = '';
      saveConfig(cfg);
    }
    return;
  }
  if (!ours && cur) {
    state.prevStatusLine = cur;
    if (cur.type === 'command' && typeof cur.command === 'string') {
      cfg.statusLine.wrap = cur.command;
      saveConfig(cfg);
    }
  }
  settings.statusLine = { type: 'command', command: statusLineCommand(), padding: 0 };
  if (cfg.statusLine.refreshSeconds >= 1) settings.statusLine.refreshInterval = Math.round(cfg.statusLine.refreshSeconds);
}

export function installClaudeCode(withProxy: boolean): Step[] {
  const steps: Step[] = [];
  const file = claudeCodeSettingsPath();
  const { value: settings, step } = openConfig(file);
  if (step) return [step];
  const broken = configError();
  if (broken) return [configStep(broken)];
  const cfg = loadSavedConfig();
  const state = loadState();
  const ours = `http://127.0.0.1:${cfg.port}`;

  const merged = stripOurHooks(settings.hooks);
  for (const [event, groups] of Object.entries(ourHooks())) merged[event] = [...(merged[event] || []), ...groups];
  settings.hooks = merged;

  let proxyOk = false;
  if (withProxy) {
    settings.env = settings.env || {};
    const usesCloud = settings.env.CLAUDE_CODE_USE_BEDROCK || settings.env.CLAUDE_CODE_USE_VERTEX || process.env.CLAUDE_CODE_USE_BEDROCK || process.env.CLAUDE_CODE_USE_VERTEX;
    if (usesCloud) {
      steps.push({ target: 'proxy', ok: false, message: 'Skipped proxy: Claude Code is configured for Bedrock/Vertex. Hooks + memory still active.' });
    } else {
      const prev = settings.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL;
      const isDefault = !prev || /^https:\/\/api\.anthropic\.com\/?$/.test(prev);
      // grug's URL from before a port change is not a gateway: chaining to it forwards to a port nothing serves.
      // Installs that did not record it: a bare loopback URL where grug had put its proxy, unless something that
      // is not grug answers there (the user's own local gateway, which stays the upstream).
      const legacy = () =>
        !!state.proxyInstalled && prev !== ours && /^http:\/\/127\.0\.0\.1:\d+$/.test(prev!) && probePort(Number(prev!.split(':').pop())).who !== 'other';
      const old = !!prev && (state.proxyUrl ? prev === state.proxyUrl : legacy());
      if (cfg.upstream === ours || cfg.upstream === state.proxyUrl || (old && cfg.upstream === prev)) {
        steps.push({ target: 'proxy', ok: true, message: `Upstream reset: ${cfg.upstream} was grug itself` });
        cfg.upstream = defaultConfig().upstream;
        saveConfig(cfg);
      }
      if (prev && prev !== ours && !isDefault && !old) {
        // Chain: keep the user's gateway as grug's upstream.
        cfg.upstream = prev;
        saveConfig(cfg);
        state.prevBaseUrl = settings.env.ANTHROPIC_BASE_URL ?? null;
        steps.push({ target: 'proxy', ok: true, message: `Existing ANTHROPIC_BASE_URL kept as upstream: ${prev}` });
      } else if (settings.env.ANTHROPIC_BASE_URL !== ours && !(old && settings.env.ANTHROPIC_BASE_URL)) {
        state.prevBaseUrl = settings.env.ANTHROPIC_BASE_URL ?? null;
      }
      settings.env.ANTHROPIC_BASE_URL = ours;
      state.proxyUrl = ours;
      proxyOk = true;
    }
  }
  try {
    updateFloor(); // measure how big sessions start before choosing the window
  } catch {
    /* best-effort */
  }
  applyTuning(settings, cfg, state);
  applyStatusLine(settings, cfg, state);
  const bak = backupFile(file);
  writeJsonAtomic(file, settings);
  state.proxyInstalled = proxyOk;
  writeJsonAtomic(statePath(), state);
  steps.push({
    target: 'claude-code',
    ok: true,
    message: `Hooks${proxyOk ? ' + proxy' : ''} written to ${file}${bak ? ` (backup: ${path.basename(bak)})` : ''}`
  });
  steps.push(installClaudeCodeMcp());
  return steps;
}

function installClaudeCodeMcp(): Step {
  const args = ['mcp', 'add', '--scope', 'user', 'grugbrain', '--', process.execPath, installedCli(), 'mcp'];
  spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'grugbrain'], { stdio: 'ignore', timeout: 20000 });
  const r = spawnSync('claude', args, { stdio: 'ignore', timeout: 20000 });
  if (r.status === 0) return { target: 'claude-code-mcp', ok: true, message: 'MCP server registered with `claude mcp add --scope user`' };
  // Fallback: edit ~/.claude.json directly.
  const file = claudeCodeUserConfigPath();
  if (!fs.existsSync(file)) return { target: 'claude-code-mcp', ok: false, message: 'Claude Code CLI not found; MCP not registered (hooks still work).' };
  const { value, step } = openConfig(file);
  if (step) return step;
  value.mcpServers = value.mcpServers || {};
  value.mcpServers.grugbrain = { type: 'stdio', command: process.execPath, args: [installedCli(), 'mcp'], env: {} };
  backupFile(file);
  writeJsonAtomic(file, value);
  return { target: 'claude-code-mcp', ok: true, message: `MCP server added to ${file}` };
}

export function installDesktop(): Step {
  const file = claudeDesktopConfigPath();
  if (!fs.existsSync(path.dirname(file))) return { target: 'claude-desktop', ok: false, message: 'Claude Desktop not found (skipped).' };
  const { value, step } = openConfig(file);
  if (step) return step;
  value.mcpServers = value.mcpServers || {};
  for (const k of LEGACY_KEYS) delete value.mcpServers[k];
  // GRUG_CLIENT: the chat gets the chat tools (bridge to Code sessions, grug's card), not file tools.
  // The name stays 'grugbrain': a new name would reset the approvals the user gave these tools in the app, and
  // Code sessions there would list both servers. Under one name the app's tools replace the Code set in those
  // sessions, so nothing grug says to the model may name a tool only one of the two sets has.
  delete value.mcpServers[RETIRED_DESKTOP_SERVER];
  value.mcpServers.grugbrain = { command: process.execPath, args: [installedCli(), 'mcp'], env: { GRUG_CLIENT: 'claude-desktop' } };
  const bak = backupFile(file);
  writeJsonAtomic(file, value);
  return { target: 'claude-desktop', ok: true, message: `MCP server added to ${file}${bak ? ` (backup: ${path.basename(bak)})` : ''}. Restart Claude Desktop.` };
}

function run(cmd: string, args: string[]): boolean {
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 15000 });
  return r.status === 0;
}

// Run with `node -e`: install is synchronous and proxyHealth is not. Exit 0: a grug daemon answers (its pid on
// stdout when it says); 2: nothing listens there; 1: something else answers, or it hangs.
const HEALTH_PROBE = `require('http').get({host:'127.0.0.1',port:+process.argv[1],path:'/__grug/health',timeout:2000},(r)=>{let b='';r.on('data',(d)=>(b+=d)).on('end',()=>{let j={};try{j=JSON.parse(b)||{}}catch{}if(j.name!=='grugbrain')process.exit(1);process.stdout.write(String(j.pid||''),()=>process.exit(0))})}).on('error',(e)=>process.exit(e&&e.code==='ECONNREFUSED'?2:1)).on('timeout',()=>process.exit(1))`;

/** What answers on a local port: a grug daemon (with its pid, when it reports one), nothing, or something else. */
function probePort(port: number): { who: 'grug' | 'nothing' | 'other'; pid: number } {
  const r = spawnSync(process.execPath, ['-e', HEALTH_PROBE, String(port)], { encoding: 'utf8', timeout: 8000 });
  return { who: r.status === 0 ? 'grug' : r.status === 2 ? 'nothing' : 'other', pid: Number(r.stdout) || 0 };
}

/** Stop a daemon started outside the service (by hand, a hook, the old version): it holds the port with old code. */
function stopStrayDaemon(): void {
  const probe = probePort(loadConfig().port);
  if (probe.who !== 'grug') return;
  let pid = probe.pid; // the holder of the port says who it is
  if (!pid) {
    // An older daemon does not say. The pid file may be stale and its number someone else's by now: only a
    // process that runs `daemon` is taken for it.
    try {
      pid = Number(fs.readFileSync(paths.pid(), 'utf8'));
    } catch {
      return;
    }
    const cmd = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout || '';
    if (!/(^|\s)daemon(\s|$)/.test(cmd)) return;
  }
  if (!(pid > 1) || pid === process.pid) return;
  try {
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 20; i++) {
      process.kill(pid, 0); // throws once it is gone and the port is free
      run('sleep', ['0.25']);
    }
  } catch {
    /* gone */
  }
}

export function installService(): Step {
  ensureDir(paths.logs());
  const log = path.join(paths.logs(), 'daemon.log');
  const env = process.env.GRUG_HOME ? { GRUG_HOME: process.env.GRUG_HOME } : {};
  const state = loadState();
  if (process.platform === 'darwin') {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${installedCli()}</string><string>daemon</string><string>--service</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict>
</dict></plist>
`;
    writeFileAtomic(launchdPlistPath(), plist);
    const uid = String(process.getuid ? process.getuid() : 501);
    const target = `gui/${uid}/${SERVICE_LABEL}`;
    run('launchctl', ['bootout', target]);
    // bootout returns before launchd has removed the job (a busy daemon can take seconds to die), and bootstrap
    // fails while it is still there: 2.35.2's update left the service unloaded and the proxy down (2026-12-14).
    for (let i = 0; i < 40 && run('launchctl', ['print', target]); i++) run('sleep', ['0.25']);
    stopStrayDaemon();
    let ok = false;
    for (let i = 0; i < 5 && !ok; i++) {
      if (i) run('sleep', ['1']);
      ok = run('launchctl', ['bootstrap', `gui/${uid}`, launchdPlistPath()]) || run('launchctl', ['print', target]);
    }
    if (!ok) ok = run('launchctl', ['load', '-w', launchdPlistPath()]);
    state.service = 'launchd';
    writeJsonAtomic(statePath(), state);
    return { target: 'service', ok, message: ok ? 'launchd agent installed (starts at login, auto-restarts)' : `Wrote ${launchdPlistPath()} but launchctl failed; run: launchctl load -w "${launchdPlistPath()}"` };
  }
  if (process.platform === 'linux') {
    const unit = `[Unit]
Description=grugbrain token saver daemon

[Service]
ExecStart=${q(process.execPath)} ${q(installedCli())} daemon --service
Restart=always
RestartSec=3
${Object.entries(env).map(([k, v]) => `Environment=${k}=${v}`).join('\n')}

[Install]
WantedBy=default.target
`;
    writeFileAtomic(systemdUnitPath(), unit);
    let ok = run('systemctl', ['--user', 'daemon-reload']);
    stopStrayDaemon(); // the unit's own old process too: Restart=always brings it back on the new code
    ok = ok && run('systemctl', ['--user', 'enable', '--now', 'grugbrain.service']);
    state.service = ok ? 'systemd' : 'none';
    writeJsonAtomic(statePath(), state);
    return { target: 'service', ok, message: ok ? 'systemd --user service enabled' : 'systemd unavailable; the daemon will be started on demand by the SessionStart hook.' };
  }
  state.service = 'none';
  writeJsonAtomic(statePath(), state);
  return { target: 'service', ok: false, message: 'No service manager support on this OS; daemon starts on demand from hooks.' };
}

// ---------- `grug` command on PATH ----------

const RC_MARK = '# added by grugbrain';
const binDir = () => path.join(paths.home(), 'bin');

/** npx/npm put temporary .bin folders on PATH while a package runs; they vanish afterwards. */
function isEphemeral(p: string): boolean {
  return /[\\/](_npx|\.npm[\\/]_cacache|npm-cache)[\\/]|[\\/]node_modules[\\/]\.bin$/.test(p);
}

function pathDirs(): string[] {
  return (process.env.PATH || '').split(path.delimiter).filter((d) => d && !isEphemeral(d));
}

function writable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function rcFiles(): string[] {
  const home = userHome();
  const shell = path.basename(process.env.SHELL || (process.platform === 'darwin' ? 'zsh' : 'bash'));
  const files: string[] = [];
  if (shell === 'zsh' || fs.existsSync(path.join(home, '.zshrc'))) files.push(path.join(home, '.zshrc'));
  if (shell === 'bash' || fs.existsSync(path.join(home, '.bashrc'))) files.push(path.join(home, '.bashrc'));
  if (process.platform === 'darwin' && fs.existsSync(path.join(home, '.bash_profile'))) files.push(path.join(home, '.bash_profile'));
  return [...new Set(files)];
}

/** Put `grug` / `grugbrain` on PATH: symlink into a writable PATH dir, else add ~/.grug/bin to shell rc files. */
export function installCommand(): Step {
  if (process.platform === 'win32') return { target: 'command', ok: false, message: 'On Windows run: node %USERPROFILE%\\.grug\\app\\cli.js <command>' };
  ensureDir(binDir());
  const names = ['grug', 'grugbrain'];
  for (const n of names) {
    const f = path.join(binDir(), n);
    fs.writeFileSync(f, `#!/bin/sh\n# grugbrain launcher\nexec ${q(process.execPath)} ${q(installedCli())} "$@"\n`);
    fs.chmodSync(f, 0o755);
  }
  const home = userHome();
  const onPath = pathDirs();
  // Already provided (e.g. `npm install -g grugbrain`)? Leave that one in charge.
  for (const dir of onPath) {
    try {
      const real = fs.realpathSync(path.join(dir, 'grug'));
      if (isEphemeral(real)) continue;
      if (/grugbrain[\\/]dist[\\/]cli\.js$/.test(real) || real === path.join(binDir(), 'grug'))
        return { target: 'command', ok: true, message: `\`grug\` already on PATH (${path.join(dir, 'grug')})` };
    } catch {
      /* not in this dir */
    }
  }
  const preferred = ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'), path.join(home, 'bin')];
  for (const dir of preferred) {
    if (!onPath.includes(dir) || !writable(dir)) continue;
    let linked = 0;
    for (const n of names) {
      const link = path.join(dir, n);
      const target = path.join(binDir(), n);
      try {
        const cur = fs.lstatSync(link);
        if (cur.isSymbolicLink() && fs.readlinkSync(link) === target) {
          linked++;
          continue;
        }
        continue; // someone else's file: never overwrite
      } catch {
        /* free */
      }
      fs.symlinkSync(target, link);
      linked++;
    }
    if (linked) return { target: 'command', ok: true, message: `\`grug\` command linked in ${dir}` };
  }
  // Fallback: add ~/.grug/bin to PATH in shell startup files.
  const line = `export PATH="${binDir()}:$PATH" ${RC_MARK}`;
  const touched: string[] = [];
  for (const rc of rcFiles()) {
    let text = '';
    try {
      text = fs.readFileSync(rc, 'utf8');
    } catch {
      /* new file */
    }
    if (text.includes(RC_MARK)) {
      touched.push(rc);
      continue;
    }
    if (text) backupFile(rc);
    fs.appendFileSync(rc, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
    touched.push(rc);
  }
  return {
    target: 'command',
    ok: touched.length > 0,
    message: touched.length
      ? `Added ${binDir()} to PATH in ${touched.map((f) => path.basename(f)).join(', ')}. Open a new terminal (or run: source ${touched[0]})`
      : `Run grug with: ${binDir()}/grug`
  };
}

function uninstallCommand(): void {
  const home = userHome();
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'), path.join(home, 'bin')]) {
    for (const n of ['grug', 'grugbrain']) {
      const link = path.join(dir, n);
      try {
        if (fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === path.join(binDir(), n)) fs.unlinkSync(link);
      } catch {
        /* not there */
      }
    }
  }
  for (const rc of [path.join(home, '.zshrc'), path.join(home, '.bashrc'), path.join(home, '.bash_profile')]) {
    try {
      const text = fs.readFileSync(rc, 'utf8');
      if (!text.includes(RC_MARK)) continue;
      fs.writeFileSync(rc, text.split('\n').filter((l) => !l.includes(RC_MARK)).join('\n'));
    } catch {
      /* no file */
    }
  }
}

/** Is a `grug` launcher reachable on PATH (or queued via a shell rc file)? */
export function commandStatus(): 'on-path' | 'rc' | 'missing' {
  for (const dir of pathDirs()) {
    try {
      fs.accessSync(path.join(dir, 'grug'), fs.constants.X_OK);
      return 'on-path';
    } catch {
      /* next */
    }
  }
  for (const rc of rcFiles()) {
    try {
      if (fs.readFileSync(rc, 'utf8').includes(RC_MARK)) return 'rc';
    } catch {
      /* next */
    }
  }
  return 'missing';
}

const configStep = (error: string): Step => ({
  target: 'config',
  ok: false,
  message: `${paths.config()} does not parse (${error}). Fix or delete it, then re-run install. Hooks and settings were left as they are.`
});

/** Installs made before the choices were saved: read what was declined from what they left behind. */
function inferOptions(state: InstallState): InstallOptions {
  if (!state.installedAt) return {};
  const out: InstallOptions = {};
  if (state.proxyInstalled === false) out.proxy = false;
  if (!state.service) out.service = false;
  const desk = readJson(claudeDesktopConfigPath());
  if (desk.ok && !hasDesktopServer(desk.value)) out.desktop = false;
  return out;
}

/** An option left undefined keeps what the last install chose (all on the first time). */
export function install(opts: InstallOptions = {}): Step[] {
  const before = loadState();
  const o: Required<InstallOptions> = { code: true, desktop: true, proxy: true, service: true, platforms: true, ...(before.options ?? inferOptions(before)) };
  const keys = Object.keys(o) as (keyof InstallOptions)[];
  for (const k of keys) o[k] = opts[k] ?? o[k];
  const kept = keys.filter((k) => !o[k] && opts[k] === undefined);
  ensureDir(paths.home());
  const steps: Step[] = [copyApp()];
  if (!steps[0].ok) return steps;
  const broken = configError();
  if (broken) return [...steps, configStep(broken)];
  saveConfig(loadSavedConfig()); // shrinks an old full dump to the user's own choices
  if (kept.length)
    steps.push({ target: 'options', ok: true, message: `Left out, as before: ${kept.join(', ')}. To add: grug install ${kept.map((k) => `--${k}`).join(' ')}` });
  if (o.code) steps.push(...installClaudeCode(o.proxy));
  if (o.desktop) steps.push(installDesktop());
  if (o.service) steps.push(installService());
  if (o.platforms) steps.push(...installPlatforms());
  steps.push(installCommand());
  const state = loadState();
  state.installedAt = new Date().toISOString();
  state.node = process.execPath;
  state.cli = installedCli();
  state.options = o;
  writeJsonAtomic(statePath(), state);
  recordActivity({ kind: 'install', msg: `Installed: ${steps.filter((s) => s.ok).map((s) => s.target).join(', ')}` });
  return steps;
}

export function uninstall(purge = false): Step[] {
  const steps: Step[] = [];
  const state = loadState();
  const cfg = loadConfig();

  const code = claudeCodeSettingsPath();
  let skippedSettings = false;
  if (fs.existsSync(code)) {
    const { value, step } = openConfig(code);
    if (step) {
      skippedSettings = true; // still to be restored: keep what we remember
      steps.push(step);
    } else {
      value.hooks = stripOurHooks(value.hooks);
      if (!Object.keys(value.hooks).length) delete value.hooks;
      removeTuning(value, state);
      stripSlimOverrides(value);
      stripPluginSlim(value);
      if (typeof value.statusLine?.command === 'string' && value.statusLine.command.includes(MARK)) {
        if (state.prevStatusLine) value.statusLine = state.prevStatusLine;
        else delete value.statusLine;
      }
      if (value.env && [`http://127.0.0.1:${cfg.port}`, state.proxyUrl].includes(value.env.ANTHROPIC_BASE_URL ?? '')) {
        if (state.prevBaseUrl) value.env.ANTHROPIC_BASE_URL = state.prevBaseUrl;
        else delete value.env.ANTHROPIC_BASE_URL;
        if (!Object.keys(value.env).length) delete value.env;
      }
      backupFile(code);
      writeJsonAtomic(code, value);
      steps.push({ target: 'claude-code', ok: true, message: `Removed hooks/proxy from ${code}` });
    }
  }
  const r = spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'grugbrain'], { stdio: 'ignore', timeout: 20000 });
  const userCfg = claudeCodeUserConfigPath();
  if (r.status !== 0 && fs.existsSync(userCfg)) {
    const { value } = openConfig(userCfg);
    if (value?.mcpServers?.grugbrain) {
      delete value.mcpServers.grugbrain;
      backupFile(userCfg);
      writeJsonAtomic(userCfg, value);
    }
  }
  steps.push({ target: 'claude-code-mcp', ok: true, message: 'MCP server removed' });
  steps.push(...uninstallPlatforms());
  uninstallCommand();
  steps.push({ target: 'command', ok: true, message: '`grug` command removed' });

  const desk = claudeDesktopConfigPath();
  if (fs.existsSync(desk)) {
    const { value, step } = openConfig(desk);
    if (step) steps.push(step);
    else if (value.mcpServers) {
      for (const k of ['grugbrain', RETIRED_DESKTOP_SERVER, ...LEGACY_KEYS]) delete value.mcpServers[k];
      backupFile(desk);
      writeJsonAtomic(desk, value);
      steps.push({ target: 'claude-desktop', ok: true, message: `Removed from ${desk}` });
    }
  }

  if (process.platform === 'darwin' && fs.existsSync(launchdPlistPath())) {
    const uid = String(process.getuid ? process.getuid() : 501);
    run('launchctl', ['bootout', `gui/${uid}/${SERVICE_LABEL}`]) || run('launchctl', ['unload', '-w', launchdPlistPath()]);
    fs.unlinkSync(launchdPlistPath());
    steps.push({ target: 'service', ok: true, message: 'launchd agent removed' });
  } else if (process.platform === 'linux' && fs.existsSync(systemdUnitPath())) {
    run('systemctl', ['--user', 'disable', '--now', 'grugbrain.service']);
    fs.unlinkSync(systemdUnitPath());
    steps.push({ target: 'service', ok: true, message: 'systemd service removed' });
  }
  try {
    const pid = Number(fs.readFileSync(paths.pid(), 'utf8'));
    if (pid) process.kill(pid, 'SIGTERM');
  } catch {
    /* not running */
  }
  // Restored (or nothing to restore into): forget it, or a later uninstall puts stale values over the user's own.
  if (!purge && !skippedSettings && fs.existsSync(statePath())) {
    for (const k of ['installedAt', 'prevStatusLine', 'prevBaseUrl', 'proxyInstalled', 'proxyUrl', 'tuning', 'service', 'options'] as const) delete state[k];
    writeJsonAtomic(statePath(), state);
  }
  if (purge) {
    fs.rmSync(paths.home(), { recursive: true, force: true });
    steps.push({ target: 'data', ok: true, message: `Deleted ${paths.home()}` });
  } else {
    steps.push({ target: 'data', ok: true, message: `Kept memory/stats in ${paths.home()} (use --purge to delete)` });
  }
  return steps;
}

export interface Health {
  appInstalled: boolean;
  nodeExists: boolean;
  hooks: boolean;
  proxyConfigured: boolean;
  desktopMcp: boolean;
  codeMcp: boolean;
  statusLine: boolean;
  service: string;
  command: 'on-path' | 'rc' | 'missing';
  settingsPath: string;
  desktopPath: string;
}

export function health(): Health {
  const state = loadState();
  const cfg = loadConfig();
  const settings = readJson(claudeCodeSettingsPath());
  const desk = readJson(claudeDesktopConfigPath());
  const user = readJson(claudeCodeUserConfigPath());
  const s = settings.ok ? settings.value : {};
  const hooks = JSON.stringify(s.hooks || {}).includes(MARK);
  return {
    appInstalled: fs.existsSync(installedCli()),
    nodeExists: !!state.node && fs.existsSync(state.node),
    hooks,
    proxyConfigured: s.env?.ANTHROPIC_BASE_URL === `http://127.0.0.1:${cfg.port}`,
    desktopMcp: !!(desk.ok && hasDesktopServer(desk.value)),
    codeMcp: !!(user.ok && user.value?.mcpServers?.grugbrain),
    statusLine: JSON.stringify(s.statusLine || {}).includes(MARK),
    service: state.service || 'none',
    command: commandStatus(),
    settingsPath: claudeCodeSettingsPath(),
    desktopPath: claudeDesktopConfigPath()
  };
}

// ---------- leftovers from uninstalled tools ----------

export interface Broken {
  where: 'hook' | 'statusLine' | 'mcp';
  file: string;
  label: string;
  command: string;
  name?: string;
}

function firstToken(cmd: string): string {
  const t = cmd.trim();
  // unquoted: a shell word ends at a space or a metacharacter, unless escaped
  const m = t.match(/^'([^']*)'|^"((?:[^"\\]|\\.)*)"|^((?:\\[ '"()&\\]|[^\s;&|<>])+)/);
  if (!m) return '';
  // only these escapes are undone, and none on Windows, where `\\server` is part of the path
  const bare = process.platform === 'win32' ? m[3] : m[3]?.replace(/\\([ '"()&\\])/g, '$1');
  return m[1] ?? m[2] ?? bare ?? '';
}

function expandHome(p: string): string {
  return p.replace(/^~(?=\/)/, userHome()).replace(/^\$\{?HOME\}?(?=\/)/, userHome());
}

/** Command whose program is an absolute path that no longer exists (tool was uninstalled). */
export function missingProgram(cmd: string): boolean {
  const prog = expandHome(firstToken(cmd || ''));
  // a path still holding shell syntax cannot be checked, so it is never called missing
  return !!prog && !/[$`]/.test(prog) && path.isAbsolute(prog) && !fs.existsSync(prog);
}

export function brokenIntegrations(): Broken[] {
  const out: Broken[] = [];
  const settingsFile = claudeCodeSettingsPath();
  const s = readJson(settingsFile);
  if (s.ok && s.value) {
    for (const [event, groups] of Object.entries<any>(s.value.hooks || {})) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups)
        for (const h of g?.hooks || [])
          if (h?.type === 'command' && typeof h.command === 'string' && missingProgram(h.command))
            out.push({ where: 'hook', file: settingsFile, label: `${event} hook`, command: h.command });
    }
    const sl = s.value.statusLine;
    if (sl?.type === 'command' && typeof sl.command === 'string' && missingProgram(sl.command))
      out.push({ where: 'statusLine', file: settingsFile, label: 'status line', command: sl.command });
  }
  for (const file of [claudeCodeUserConfigPath(), claudeDesktopConfigPath()]) {
    const j = readJson(file);
    if (!j.ok || !j.value?.mcpServers) continue;
    for (const [name, srv] of Object.entries<any>(j.value.mcpServers)) {
      const cmd = typeof srv?.command === 'string' ? srv.command : '';
      if (cmd && missingProgram(cmd.includes(' ') && !cmd.startsWith('"') ? `"${cmd}"` : cmd))
        out.push({ where: 'mcp', file, label: `MCP server "${name}"`, command: cmd, name });
    }
  }
  return out;
}

/** Remove only entries whose program no longer exists. Every file is backed up first. */
export function fixBrokenIntegrations(): Step[] {
  const broken = brokenIntegrations();
  const steps: Step[] = [];
  const byFile = new Map<string, Broken[]>();
  for (const b of broken) byFile.set(b.file, [...(byFile.get(b.file) || []), b]);
  for (const [file, items] of byFile) {
    const { value, step } = openConfig(file);
    if (step) {
      steps.push(step);
      continue;
    }
    for (const b of items) {
      if (b.where === 'hook') {
        for (const [event, groups] of Object.entries<any>(value.hooks || {})) {
          if (!Array.isArray(groups)) continue;
          value.hooks[event] = groups
            .map((g: any) => ({ ...g, hooks: (g.hooks || []).filter((h: any) => h.command !== b.command) }))
            .filter((g: any) => g.hooks.length);
          if (!value.hooks[event].length) delete value.hooks[event];
        }
      } else if (b.where === 'statusLine') delete value.statusLine;
      else if (b.where === 'mcp' && b.name) delete value.mcpServers[b.name];
      steps.push({ target: 'cleanup', ok: true, message: `Removed ${b.label} → ${firstToken(b.command)} (program no longer exists)` });
    }
    const bak = backupFile(file);
    writeJsonAtomic(file, value);
    steps.push({ target: 'cleanup', ok: true, message: `Saved ${file}${bak ? ` (backup: ${path.basename(bak)})` : ''}` });
  }
  return steps;
}

// ---------- Claude Code tuning grug manages (auto-compact window, subagent model) ----------

type Setter = { get: (s: any) => any; set: (s: any, v: any) => void; del: (s: any) => void };
const envKey = (k: string): Setter => ({
  get: (s) => s.env?.[k],
  set: (s, v) => ((s.env = s.env || {}), (s.env[k] = String(v))),
  del: (s) => {
    if (s.env) delete s.env[k];
    if (s.env && !Object.keys(s.env).length) delete s.env;
  }
});
const TUNING: Record<string, Setter> = {
  autoCompactWindow: { get: (s) => s.autoCompactWindow, set: (s, v) => (s.autoCompactWindow = v), del: (s) => delete s.autoCompactWindow },
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: envKey('CLAUDE_CODE_AUTO_COMPACT_WINDOW'),
  CLAUDE_CODE_SUBAGENT_MODEL: envKey('CLAUDE_CODE_SUBAGENT_MODEL'),
  CLAUDE_CODE_PLUGIN_DIRS: envKey('CLAUDE_CODE_PLUGIN_DIRS')
};

function wanted(cfg: ReturnType<typeof loadConfig>): Record<string, any> {
  const w = effectiveWindow(cfg).window;
  return {
    autoCompactWindow: w > 0 ? w : undefined,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: w > 0 ? String(w) : undefined,
    CLAUDE_CODE_SUBAGENT_MODEL: cfg.routing.subagentModel || undefined,
    CLAUDE_CODE_PLUGIN_DIRS: cfg.appPlugin.enabled && fs.existsSync(pluginDir()) ? pluginDir() : undefined
  };
}

/** A list the user edits too: only ever add or drop grug's own dir, never restore an old value over theirs. */
function setPluginDirs(settings: any, add?: string): void {
  const t = TUNING.CLAUDE_CODE_PLUGIN_DIRS;
  const cur = t.get(settings);
  if (cur === undefined && !add) return;
  const next = String(cur ?? '').split(path.delimiter).filter((d) => d && d !== pluginDir());
  if (add) next.push(add);
  if (next.length) t.set(settings, next.join(path.delimiter));
  else t.del(settings);
}

/** Write grug-managed Claude Code settings; remember what was there before so it can be restored. */
export function applyTuning(settings: any, cfg: ReturnType<typeof loadConfig>, state: InstallState): void {
  state.tuning = state.tuning || {};
  for (const [key, value] of Object.entries(wanted(cfg))) {
    const t = TUNING[key];
    const rec = state.tuning[key];
    if (value !== undefined) {
      if (!rec?.managed) state.tuning[key] = { managed: true, prev: t.get(settings) ?? null };
      if (key === 'CLAUDE_CODE_PLUGIN_DIRS') setPluginDirs(settings, value);
      else t.set(settings, value);
    } else if (rec?.managed) {
      if (key === 'CLAUDE_CODE_PLUGIN_DIRS') setPluginDirs(settings);
      else if (rec.prev === null || rec.prev === undefined) t.del(settings);
      else t.set(settings, rec.prev);
      state.tuning[key] = { managed: false, prev: null };
    }
  }
}

function removeTuning(settings: any, state: InstallState): void {
  for (const [key, rec] of Object.entries(state.tuning || {})) {
    if (!rec.managed) continue;
    if (key === 'CLAUDE_CODE_PLUGIN_DIRS') setPluginDirs(settings);
    else if (rec.prev === null || rec.prev === undefined) TUNING[key].del(settings);
    else TUNING[key].set(settings, rec.prev);
  }
  state.tuning = {};
}

/** The auto-compact window currently in ~/.claude/settings.json (0 = none). */
export function appliedWindow(): number {
  try {
    const s = JSON.parse(fs.readFileSync(claudeCodeSettingsPath(), 'utf8'));
    return Number(s.autoCompactWindow) || 0;
  } catch {
    return 0;
  }
}

/** Apply tuning to ~/.claude/settings.json right now (after `grug config set autoCompact.*|routing.*`). */
export function applyTuningNow(): Step {
  const file = claudeCodeSettingsPath();
  const { value, step } = openConfig(file);
  if (step) return step;
  const state = loadState();
  applyTuning(value, loadConfig(), state);
  backupFile(file);
  writeJsonAtomic(file, value);
  writeJsonAtomic(statePath(), state);
  return { target: 'claude-code', ok: true, message: `Updated ${file}. New Claude Code sessions use it.` };
}

