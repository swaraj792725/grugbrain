#!/usr/bin/env node
/**
 * grug: command-line entry point for grugbrain.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { configError, loadConfig, paths, readJson, setConfigValue, VERSION, writeFileAtomic } from './config.js';
import { cavemanCompress } from './compress/caveman.js';
import { repoMap } from './compress/repomap.js';
import { skeletonize } from './compress/skeleton.js';
import { runDaemon } from './daemon.js';
import { readStdinJson, readStdinText, runHook, spawnDetached } from './hooks.js';
import { health, install, pluginDir, Step, uninstall } from './install.js';
import { runMcpServer } from './mcp.js';
import { buildBrief, recall } from './memory/brief.js';
import { maintain, withMemoryLock } from './memory/maintain.js';
import { addNote, loadMemory, projectKey, saveMemory } from './memory/store.js';
import { proxyHealth, startProxy } from './proxy/server.js';
import { advice, openPath, runDashboard } from './tui/dashboard.js';
import { recordActivity, trafficCheck } from './stats.js';
import { searchHistory } from './history.js';
import { estimateTokens } from './tokens.js';

const argv = process.argv.slice(2).filter((a) => a !== '--from=grugbrain');
const flags = new Set(argv.filter((a) => a.startsWith('--')));
// Flags that take a value: `--dir path` must not leak `path` into the positional words.
const VALUE_FLAGS = new Set(['--dir', '--port', '--budget', '--model', '--runs', '--tasks', '--days', '--sid', '--compare', '--app', '--from']);
const pos = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(argv[i - 1])));
const cmd = pos[0] || 'help';

const flagValue = (name: string): string | undefined => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.split('=').slice(1).join('=');
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

function printSteps(steps: Step[]) {
  for (const s of steps) console.log(`${s.ok ? '✅' : '⚠️ '} ${s.target.padEnd(16)} ${s.message}`);
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Print, then exit once the pipe has taken it all: process.exit() right after write() cuts a pipe at 64 KB on macOS. */
function emit(s: string, code = 0): Promise<never> {
  process.stdout.on('error', () => process.exit(code)); // the reader went away (EPIPE)
  if (s) process.stdout.write(s, () => process.exit(code));
  else process.exit(code);
  return new Promise<never>(() => {});
}

const HELP = `
🪨 grugbrain v${VERSION}: grug make Claude use few token.

  grug install [--no-proxy] [--no-desktop] [--no-code] [--no-service] [--no-platforms]
                                  one-time setup; then grug works alone forever. A part left out stays out
                                  on later installs: --proxy, --desktop, --code, --service, --platforms add it back
  grug dash [--once]              live TUI dashboard: what grug did, what it would do
  grug doctor [--fix]             check everything, say how to fix (--fix: remove broken leftovers of uninstalled tools, put back lost slim settings)
  grug uninstall [--purge]        remove from Claude Code/Desktop (keeps memory unless --purge)

  grug graph [--no-open]          open the interactive memory graph
  grug vault                      rebuild + show the Obsidian-compatible memory vault
  grug brief [dir]                show what grug would tell Claude about a project
  grug recall <query> [--dir d]   search memory
  grug history <words> [--dir d]  search this project's earlier conversations
  grug remember <text> [--dir d]  pin a note for a project
  grug context [transcript]       what fills the context of the current session (by kind and biggest items)
  grug platforms [--apply|--remove] grug on other AI apps (Antigravity) + workflow skills: what works where
  grug slim [--apply | --undo] [--days 30] [--include-new]
  grug slim --plugins [--apply [--force] | --undo] [--days 30] [--include-new]
                                  list unused plugin skills by name only (smaller context every reply; they still work)
  grug discover [--days 7]        which commands and MCP tools put the most output into context, and how much grug shortened
  grug maintain                   ingest + consolidate memory now (normally automatic)
  grug warm [dir] [--graph]       refresh code-graph + history caches for a project (normally automatic)

  grug map [dir] [--budget 1500]  ranked repo map under a token budget
  grug outline <file>             skeleton of a source file
  grug compress <text | ->        strip filler from text (stdin with -)

  grug bench [--model sonnet] [--runs 1] [--tasks a,b] [--compare key=value,...] --yes
                                  A/B real Claude Code runs: grug off vs on, graded (spends usage)
  grug update [--check]           install the newest GitHub release (--check: only look)

  grug config [path | get <k> | set <k> <v>]
  grug savings                    one-line spend/savings summary
  grug bridge [send <to> <text> | inbox]
                                  Claude chat <-> Code sessions: open sessions, send one a message, read replies

  grug exec -- '<command>'        run a command, print its output shortened (errors kept)

  (internal) daemon · proxy · mcp · hook <event> · hook-ag / hook-codex <Event> · agent-end
`;

async function main() {
  switch (cmd) {
    case 'install': {
      console.log('🪨 grug install. grug set up once, then grug work alone.\n');
      // neither flag: undefined, so install() keeps what the last install chose
      const opt = (n: string) => (flags.has(`--no-${n}`) ? false : flags.has(`--${n}`) ? true : undefined);
      const steps = install({ code: opt('code'), desktop: opt('desktop'), proxy: opt('proxy'), service: opt('service'), platforms: opt('platforms') });
      printSteps(steps);
      if (!steps[0].ok) process.exit(1);
      const cfg = loadConfig();
      // a service that was just (re)started brings the daemon itself: a second one would only race it for the port
      const service = steps.some((s) => s.target === 'service' && s.ok);
      if (!service && !(await proxyHealth(cfg.port, 400))) spawnDetached(['daemon']);
      const up = await waitForProxy(cfg.port, 5000);
      console.log(`\n${up ? '✅' : '⚠️ '} proxy            ${up ? `running on http://127.0.0.1:${cfg.port}` : 'not answering yet: run `grug doctor`'}`);
      console.log('\nDone. Restart Claude Code / Claude Desktop once. Watch grug work: grug dash');
      break;
    }
    case 'uninstall':
      printSteps(uninstall(flags.has('--purge')));
      break;

    case 'status':
    case 'doctor': {
      const h = health();
      const cfg = loadConfig();
      const up = await proxyHealth(cfg.port);
      const ok = (b: boolean) => (b ? '✅' : '❌');
      console.log(`🪨 grugbrain v${VERSION}  (data: ${paths.home()})\n`);
      const broken = configError();
      if (broken) console.log(`❌ ${paths.config()} is not valid JSON (${broken}): grug runs on defaults until it is fixed`);
      console.log(`${ok(h.appInstalled)} runtime copied to ${paths.app()}`);
      console.log(`${ok(h.nodeExists)} node binary still exists`);
      console.log(`${ok(h.hooks)} Claude Code hooks in ${h.settingsPath}`);
      console.log(`${ok(h.statusLine)} Claude Code status line (/clear and cache notices)`);
      if (cfg.appPlugin.enabled) {
        let dirs = '';
        try {
          dirs = JSON.parse(fs.readFileSync(h.settingsPath, 'utf8')).env?.CLAUDE_CODE_PLUGIN_DIRS || '';
        } catch {
          /* no settings */
        }
        console.log(`${ok(dirs.includes('grug-live') && fs.existsSync(pluginDir()))} grug-live footer entry below the prompt (app plugin; needs a new session)`);
        let hb: any = {};
        try {
          hb = JSON.parse(fs.readFileSync(path.join(paths.home(), 'live-heartbeat.json'), 'utf8'));
        } catch {
          /* never loaded */
        }
        const ago = (t?: number) => (t ? `${Math.max(1, Math.round((Date.now() - t) / 60000))} min ago` : 'never');
        console.log(`   plugin loaded by Claude Code: ${ago(hb.sessionAt)}; status drawn: ${hb.renders ? `${ago(hb.renderAt)} (${hb.renders} pings)` : 'never'}; stage above the prompt: ${hb.bandAt ? ago(hb.bandAt) : 'never'}${hb.bandCols ? ` (${hb.bandCols[0]} cells wide)` : ''}`);
        for (const [dir, c] of Object.entries<any>(hb.cwds || {}).slice(0, 6))
          console.log(`   ${path.basename(dir)}: loaded ${c.sessionAt ? ago(c.sessionAt) : 'earlier'}, stage ${c.bandAt ? ago(c.bandAt) : 'never'}${c.skipAt ? `, skipped ${ago(c.skipAt)} (${c.skip})` : ''}`);
        if (!hb.sessionAt) console.log('   → never loaded: start a NEW session after install/update (existing ones keep the old plugin list)');
        else if (!hb.renders) console.log('   → loaded but never drawn: this Claude Code surface (the desktop Code tab may be one) does not draw plugin status entries; use `grug dash` or the terminal `claude` to see it');
      }
      {
        // Claude desktop chat: grug's MCP server notes each client that starts it (mcp.ts noteClient).
        const { liveSessions } = await import('./bridge.js');
        let clients: any = {};
        try {
          clients = JSON.parse(fs.readFileSync(path.join(paths.home(), 'mcp-clients.json'), 'utf8'));
        } catch {
          /* never started */
        }
        const chat = clients['claude-ai'];
        const on = loadConfig().bridge.enabled;
        console.log(`${ok(!!chat)} Claude chat (desktop app): ${chat ? `grug's tools connected ${Math.max(1, Math.round((Date.now() - chat.at) / 60000))} min ago, card ${chat.ui ? 'can draw' : 'not offered by the app (text only)'}` : 'never connected: restart Claude Desktop after install/update'}`);
        console.log(`   chat <-> Code bridge: ${on ? `on, ${liveSessions().length} Code session(s) reachable now` : 'off (grug config set bridge.enabled true)'}`);
      }
      {
        // slim.json says what grug changed; settings.json says what is really in effect (a Claude data reset wipes it).
        const { checkSlim, restoreSlim, settingsFile } = await import('./slim.js');
        let sc = checkSlim();
        if (flags.has('--fix') && (sc.missingSkills.length || sc.missingPlugins.length)) {
          const ts = await import('./toolsearch.js');
          const plugins = !ts.desktopCodePresent() || ts.toolSearchForced(); // same guard as `grug slim --plugins --apply`
          const r = restoreSlim({ plugins });
          (await import('./appslim.js')).writeAppSlim();
          printSteps([{ target: 'slim', ok: r.ok, message: r.ok ? `put back ${r.skills} skill override(s), ${r.plugins.length} plugin(s) off. ${r.message}` : r.message }]);
          if (sc.missingPlugins.length && !plugins) console.log('   plugins left on: tool search is not forced for the desktop app (see `grug slim --plugins --apply`)');
          sc = checkSlim();
        }
        if (sc.error) console.log(`❌ slim state unknown: ${sc.error}`);
        else {
          const lost = (n: number, what: string) => `❌ ${what}: ${n} change(s) grug made are missing from ${settingsFile()} (reset or edited)\n   → put them back: grug doctor --fix`;
          if (sc.missingSkills.length) console.log(lost(sc.missingSkills.length, 'skill list slimming lost'));
          else console.log(sc.skills ? `✅ skill list slimmed: ${sc.skills} unused plugin skill(s) listed by name only (grug slim --undo to restore)` : `ℹ️  skill list not slimmed: \`grug slim\` shows which unused plugin skills could be listed by name only`);
          // Off in settings is not proof: the desktop app (2.1.345) still loads plugins synced from claude.ai. Ask the transcripts.
          const described = new Set<string>();
          const ignored = (await import('./pluginslim.js')).stillLoaded(3, described);
          if (ignored.length)
            console.log(
              `❌ plugins off in settings but still loaded: ${ignored.map((p) => p.name).join(', ')} (seen in ${Math.max(...ignored.map((p) => p.seen))} session(s) of the last 3 days)\n` +
                `   the app ignores the settings switch for plugins it syncs from your account: turn them off in the Claude app (Settings > plugins) or on claude.ai`
            );
          if (described.size)
            console.log(
              `❌ ${described.size} skill(s) set to name-only are still listed with their descriptions in the newest chat: the app is not honouring the setting\n` +
                `   turn their plugins off in the Claude app (Settings > plugins) or on claude.ai`
            );
          if (sc.missingPlugins.length) console.log(lost(sc.missingPlugins.length, `unused plugins back on (${sc.missingPlugins.join(', ')})`));
          else if (!ignored.length) console.log(sc.plugins.length ? `✅ unused plugins off: ${sc.plugins.join(', ')} (grug slim --plugins --undo to restore)` : `ℹ️  no plugins turned off: \`grug slim --plugins\` shows which installed plugins were never used`);
        }
      }
      {
        // What every reply carries before any work: listings and re-added skills after the last compaction.
        const { latestTranscript } = await import('./ctxbreak.js');
        const t = latestTranscript(process.cwd()) || latestTranscript();
        const { baggage, baggageFixes } = await import('./baggage.js');
        const b = t ? baggage(t) : null;
        if (b) {
          const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
          const big = [...b.parts].sort((x, y) => y.tokens - x.tokens).slice(0, 3).map((p) => `${p.label} ${k(p.tokens)}`).join(', ');
          const fixes = baggageFixes(b);
          console.log(`${fixes.length ? 'ℹ️ ' : '✅'} start of context (${path.basename(path.dirname(t!)).replace(/^-Users-[^-]+-/, '')}): ${k(b.total)} on the first reply after ${b.after === 'compaction' ? 'compaction' : 'start'}; listings ${k(b.listed)} (${big})`);
          for (const f of fixes) console.log(`   → ${f}`);
          if (fixes.length) console.log('   details: grug context');
        }
      }
      {
        const pl = await import('./platforms.js');
        let rows = pl.platformStatus();
        if (flags.has('--fix') && rows.some((r) => r.present && !r.installed)) {
          printSteps(pl.installPlatforms());
          rows = pl.platformStatus();
        }
        for (const r of rows) {
          if (!r.present) continue;
          console.log(`${r.installed ? '✅' : '❌'} ${r.name}: ${r.detail}${r.installed ? '' : '\n   → put it in: grug doctor --fix'}`);
        }
      }
      if (cfg.autoCompact.windowTokens > 0) {
        const { updateFloor, effectiveWindow, projectFloors, autoWindowModel, floorNeed, dataDays } = await import('./floor.js');
        const { appliedWindow, applyTuningNow } = await import('./install.js');
        try {
          updateFloor(); // new transcript bytes of the last 14 days
        } catch {
          /* best-effort */
        }
        const k = (n: number) => `${Math.round(n / 1000)}k`;
        const eff = effectiveWindow(cfg);
        const floors = projectFloors();
        const thrash = floors.reduce((n, p) => n + p.thrash, 0);
        if (appliedWindow() < eff.window && flags.has('--fix')) printSteps([applyTuningNow()]);
        const applied = appliedWindow();
        const short = !cfg.autoCompact.guard && eff.floor + 80000 > eff.configured;
        console.log(
          `${applied >= eff.window && !short ? '✅' : '❌'} auto-compact window ${k(applied)} in Claude Code settings${
            eff.auto ? ` (auto: cheapest for how you work${eff.raised ? `, raised because sessions in ${eff.project} start at ~${k(eff.floor)}` : ''})` : eff.raised ? ` (you set ${k(eff.configured)}; raised because sessions in ${eff.project} start at ~${k(eff.floor)})` : ''
          }`
        );
        const days = dataDays();
        if (floors.length) console.log(`   sessions start at (${days} days): ${floors.slice(0, 4).map((p) => `${p.project} ~${k(p.floor)}`).join(', ')}`);
        const am = eff.auto || autoWindowModel();
        if (am) {
          const usd = (w: number) => am.unitsPerReply(w) * am.inputUsd;
          const target = cfg.autoCompact.guard ? Math.max(am.best, floorNeed(eff.floor)) : am.best;
          const now = applied || eff.window;
          const perWeek = ((usd(now) - usd(target)) * am.replies * 7) / am.days;
          console.log(
            `   context after compaction ~${k(am.base)}${am.fresh ? ` (a new chat starts at ~${k(am.fresh)})` : ''}, +${(am.growth / 1000).toFixed(1)}k per reply, one compaction ≈ $${(am.compactUnits * am.inputUsd).toFixed(2)}, cheapest window ~${k(am.best)} (${am.compactions} compactions, ${am.replies} replies in ${Math.round(am.days)} days)`
          );
          if (!cfg.autoCompact.auto && Math.abs(target - now) >= 20000)
            console.log(
              `   → cheapest window for that is ~${k(target)}${perWeek > 0 ? ` (estimate: ~$${Math.round(perWeek)}/week less on context reads + compactions than ${k(now)})` : ''}: grug config set autoCompact.auto true`
            );
        } else if (cfg.autoCompact.auto) console.log(`   auto window: not enough data yet (needs 3 compactions; ${days} days so far); using the set window`);
        if (thrash) console.log(`   ${thrash} session(s) stopped with "Autocompact is thrashing" (context window full) in ${days} days`);
        if (applied < eff.window) console.log('   → apply the raised window: grug doctor --fix   (new sessions use it)');
        if (short) console.log(`   → guard is off and sessions start within 80k of the window: grug config set autoCompact.guard true`);
      }
      {
        const { desktopCodePresent, toolSearchForced, forceToolSearchCommands, managedSettingsPath } = await import('./toolsearch.js');
        if (desktopCodePresent()) {
          const { projectFloors } = await import('./floor.js');
          const full = projectFloors().reduce((n, p) => n + p.full, 0);
          if (toolSearchForced()) console.log('✅ tool search forced on for the desktop app (managed settings ENABLE_TOOL_SEARCH=force)');
          else {
            console.log(
              `❌ tool search is "auto" in the desktop app: when MCP tools total under 10% of the model's window, every tool schema (~100k tokens) goes into every request${full ? ` (seen ${full} time(s) in 14 days)` : ''}`
            );
            console.log(`   → force it on (you run these; needs your password${fs.existsSync(managedSettingsPath()) ? `; ${managedSettingsPath()} exists, so add the env key to it instead of replacing it` : ''}), then quit and reopen the app:`);
            for (const c of forceToolSearchCommands()) console.log(`     ${c}`);
          }
          const { deferPlan, deferEffect, deferSaved } = await import('./tooluse.js');
          const slim = loadConfig().appSlim;
          const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
          const plan = deferPlan();
          if (!slim.enabled || !slim.tools)
            console.log(`➖ tool placement off: every tool definition stays in every request (grug config set ${slim.enabled ? 'appSlim.tools' : 'appSlim.enabled'} true)`);
          else if (plan.off === 'still reading') console.log('ℹ️  tool placement: the tool-use index is still being built, so there is no plan yet');
          else if (plan.off === 'no data') console.log('ℹ️  tool placement: no tool use seen yet, so there is no plan');
          else if (plan.off === 'no tool search') console.log('ℹ️  tool placement: waits for tool search (above); without it a deferred tool could not be loaded');
          else if (!plan.tools.length) console.log('✅ tool placement: no tool worth putting behind tool search');
          else {
            console.log(`✅ tool placement: ${plan.tools.length} tool(s) go behind tool search, up to ~${k(plan.liveTokens)} tokens per reply in a chat that carries them all`);
            if (plan.tokens - plan.liveTokens >= 500)
              console.log(`   ~${k(plan.tokens - plan.liveTokens)} more only in older chats: tools that no chat has listed in the last day of requests`);
            if (plan.shared.length)
              console.log(`   ${plan.shared.length} of them (~${k(plan.sharedTokens)} tokens) the app also leaves out by itself in some chats: not counted as grug's saving`);
            const e = deferEffect();
            console.log(
              e.cut
                ? `   the newest chat really leaves out ${e.cut} of them (~${k(e.cutTokens)} tokens)`
                : '   not seen in a chat yet: restart the Claude app once; new chats are expected to take the plan at once, a running chat at its next compaction or after /clear (timing not confirmed live)'
            );
          }
          const saved = deferSaved(Date.now() - 7 * 864e5);
          if (saved.tokens > 0) console.log(`   tools behind search, last 7 days: ~${k(saved.tokens)} tokens not re-read, ~$${saved.usd.toFixed(2)} (estimate)`);
          if (fs.existsSync(managedSettingsPath()))
            console.log('ℹ️  with a managed settings file the app ignores listing filters from user plugins (skills, agents): turn off plugins that are still loaded in the Claude app (Settings > plugins) or on claude.ai');
        }
      }
      console.log(`${ok(h.proxyConfigured)} Claude Code ANTHROPIC_BASE_URL → proxy`);
      console.log(`${ok(!!up)} proxy answering on :${cfg.port}${up ? ` (up ${Math.round(up.uptimeMs / 60000)} min, ${up.served} requests)` : ''}`);
      {
        try {
          const { meterRecent } = await import('./meter.js');
          meterRecent(); // catch up on recent transcripts before judging
        } catch {
          /* best-effort */
        }
        const t = trafficCheck();
        if (t.requests > 0) console.log(`✅ ${t.requests} Claude API call(s) went through grug's proxy in the last 24h`);
        if (t.metered > 0)
          console.log(`✅ ${t.metered} Claude reply(ies) measured from session transcripts in the last 24h${t.requests === 0 ? ' (sessions that bypass the proxy, e.g. the Claude app Code tab)' : ''}`);
        if (h.proxyConfigured && t.sessions > 0 && t.requests === 0 && t.metered === 0)
          console.log(`❌ Claude Code ran ${t.sessions} session(s) in the last 24h but no usage reached grug (no proxied calls, nothing measured).\n   Update grug (grug update) and start a new session; if it persists, something else points Claude Code at another URL.`);
      }
      {
        const { readActivity } = await import('./stats.js');
        const week = readActivity(20000).filter((a) => !a.tag && a.ts > Date.now() - 7 * 86400000);
        const stat = (kind: string) => {
          const xs = week.filter((a) => a.kind === kind);
          return { n: xs.length, avg: xs.length ? Math.round(xs.reduce((s, a) => s + Math.abs(a.tokens || 0), 0) / xs.length) : 0 };
        };
        const r = stat('auto-recall');
        const g = stat('graph');
        const f = stat('facts');
        const on = (b: boolean) => (b ? '✅' : '➖');
        console.log(`${on(cfg.autoRecall.enabled)} auto-recall ${cfg.autoRecall.enabled ? `on (≤${cfg.autoRecall.maxTokens} tok): ${r.n} injection(s) in 7 days${r.n ? `, avg ${r.avg} tok` : ''}` : 'off (grug config set autoRecall.enabled true)'}`);
        console.log(`${on(cfg.graphContext.enabled)} graph context ${cfg.graphContext.enabled ? `on: ${g.n} code map(s)/hint(s) in 7 days${g.n ? `, avg ${g.avg} tok` : ''}` : 'off (grug config set graphContext.enabled true)'}`);
        {
          const { loadAdoption } = await import('./adoption.js');
          const a = loadAdoption();
          const total = a.grug + a.read + a.grep + a.glob;
          if (total >= 5)
            console.log(`ℹ️  navigation: grug tools ${a.grug}, Read ${a.read}, Grep ${a.grep}, Glob ${a.glob} (${Math.round((a.grug / total) * 100)}% grug); graph hints followed ${a.navShown ? Math.round((a.navFollowed / a.navShown) * 100) + '%' : 'n/a'} of ${a.navShown}`);
        }
        {
          const { hasTool } = await import('./media.js');
          const m = cfg.mediaGuard;
          const tools = ['pdftotext', 'ffmpeg', 'sips', 'magick'].map((x) => `${x} ${hasTool(x) || (x === 'magick' && hasTool('convert')) ? '✓' : '✗'}`).join('  ');
          const n = week.filter((a) => a.kind === 'media').length;
          console.log(
            `${m.enabled ? '✅' : '➖'} media guard ${m.enabled ? `on: ${n} action(s) in 7 days; shrink images over ${m.imageMaxEdge || 'never'}px, PDFs over ${m.pdfPages} pages go text-first` : 'off (grug config set mediaGuard.enabled true)'}`
          );
          console.log(`   optional helpers: ${tools}   (PNG shrinking works without any; PDF text needs pdftotext, video needs ffmpeg)`);
        }
        {
          const { loadTune } = await import('./recalltune.js');
          const tu = loadTune();
          if (tu.codeShown >= 1) console.log(`ℹ️  code hints used: ${Math.round((tu.codeHit / tu.codeShown) * 100)}% of recent hints (recall strictness ×${tu.strictness.toFixed(2)}, adjusts itself)`);
        }
        if (cfg.memory.enabled) console.log(`✅ memory capture: ${f.n} handoff(s) with durable facts in 7 days`);
      }
      console.log(`${ok(h.codeMcp)} Claude Code MCP server`);
      console.log(`${ok(h.desktopMcp)} Claude Desktop MCP server (${h.desktopPath})`);
      const inst = readJson<any>(path.join(paths.home(), 'install.json'));
      if (inst.ok && inst.value?.options?.desktop === false)
        console.log('➖ Claude chat tools left out (a saved install choice): `grug install --desktop` adds them');
      console.log(`${h.service !== 'none' ? '✅' : '➖'} background service: ${h.service}`);
      console.log(`${h.command === 'missing' ? '❌' : '✅'} \`grug\` command ${h.command === 'on-path' ? 'on PATH' : h.command === 'rc' ? 'added to shell startup (open a new terminal)' : 'not on PATH (re-run install)'}`);
      {
        const { checkForUpdate } = await import('./update.js');
        const u = await checkForUpdate();
        console.log(
          u.newer
            ? `⬆️  grugbrain ${u.latest} is available (you have ${u.current}) → run: grug update`
            : `✅ grugbrain up to date${u.latest ? ` (latest release ${u.latest})` : ''}${u.error ? ` (couldn't check GitHub: ${u.error})` : ''}`
        );
      }
      {
        const { brokenIntegrations, fixBrokenIntegrations } = await import('./install.js');
        const broken = brokenIntegrations();
        if (broken.length && flags.has('--fix')) printSteps(fixBrokenIntegrations());
        else if (broken.length) {
          console.log(`❌ ${broken.length} leftover(s) from an uninstalled tool (their program no longer exists; they error in every session):`);
          for (const b of broken) console.log(`   - ${b.label}: ${b.command.slice(0, 110)}`);
          console.log('   → remove them: grug doctor --fix   (backups kept in ~/.grug/backups)');
        } else console.log('✅ no broken hooks / MCP servers left by other tools');
      }
      const upOk = await reachable(cfg.upstream);
      console.log(`${upOk ? '✅' : '❌'} upstream ${cfg.upstream} ${upOk ? 'reachable' : 'NOT reachable (Claude Code requests will fail until it is up)'}`);
      if (!upOk && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(cfg.upstream))
        console.log('   → upstream is a local gateway and nothing answers there: start it, or `grug config set upstream https://api.anthropic.com`');
      {
        // typecheck.ts keeps a project whose check ran too long out of the post-edit check for a day
        const marks = readJson<any>(path.join(paths.home(), 'typecheck-slow.json'));
        const slow = Object.entries<any>((marks.ok && marks.value) || {})
          .filter(([, e]) => Date.now() - (e?.slowAt || 0) < 86400000)
          .map(([p]) => path.basename(p));
        if (cfg.quality.typeCheck && slow.length) console.log(`ℹ️  type check paused for a day (too slow): ${slow.join(', ')}`);
      }
      console.log('');
      for (const a of advice(!!up)) console.log(`${a.level === 'fix' ? '🔧' : a.level === 'save' ? '💰' : 'ℹ️ '} ${a.text}${a.cmd ? `\n     → ${a.cmd}` : ''}`);
      break;
    }

    case 'dash':
    case 'dashboard':
    case 'tui':
      await runDashboard({ once: flags.has('--once') });
      break;

    case 'daemon':
      await runDaemon({ service: flags.has('--service') });
      break;

    case 'proxy': {
      const cfg = loadConfig();
      const port = Number(flagValue('port') || cfg.port);
      const h = await startProxy(cfg, port);
      console.log(`grugbrain proxy on http://127.0.0.1:${h.port} -> ${cfg.upstream}`);
      break;
    }

    case 'mcp':
    case 'server':
      runMcpServer();
      break;

    case 'hook': {
      let out: any = null;
      try {
        out = await runHook(pos[1] || '', await readStdinJson());
      } catch {
        out = null; // never break Claude Code
      }
      return emit(out ? JSON.stringify(out) : '');
    }

    case 'hook-ag':
    case 'hook-codex': {
      let out: any = null;
      try {
        const raw = await readStdinJson();
        if (cmd === 'hook-ag') out = await (await import('./agents/antigravity.js')).runAntigravityHook(pos[1] || '', raw);
        else out = await (await import('./agents/codex.js')).runCodexHook(pos[1] || '', raw);
      } catch {
        out = null; // never break the app
      }
      // Antigravity: no output at all means "no opinion" (an empty object would deny a tool).
      return emit(out ? JSON.stringify(out) : '');
    }

    case 'exec': {
      // grug exec [--app <name>] -- '<command>': the command is everything after `--`, untouched.
      const raw = process.argv.slice(2);
      const dd = raw.indexOf('--');
      const command = (dd >= 0 ? raw.slice(dd + 1) : raw.slice(raw.indexOf('exec') + 1)).join(' ');
      if (!command.trim()) {
        console.error("usage: grug exec [--app <name>] -- '<command>'");
        process.exit(2);
      }
      const { runExec } = await import('./agents/exec.js');
      process.exit(await runExec(command, flagValue('app') || 'another app'));
    }

    case 'agent-end': {
      try {
        const client = pos[1] === 'codex' ? 'codex' : 'antigravity';
        await (await import('./agents/common.js')).agentEnd(client, pos[2] || '', pos[3] || process.cwd(), pos[4], pos[5]);
      } catch {
        /* background upkeep is best-effort */
      }
      process.exit(0);
    }

    case 'statusline': {
      let line = '';
      try {
        const { renderStatusLine } = await import('./statusline.js');
        line = renderStatusLine(await readStdinText());
      } catch {
        /* never break the status line */
      }
      return emit(line);
    }

    case 'live-ping': {
      try {
        const kind = ['render', 'band', 'skip'].includes(process.argv[3]) ? process.argv[3] : 'session';
        const f = path.join(paths.home(), 'live-heartbeat.json');
        let j: any = {};
        try {
          j = JSON.parse(fs.readFileSync(f, 'utf8'));
        } catch {
          /* first ping */
        }
        j[`${kind}At`] = Date.now();
        if (kind === 'render') j.renders = (j.renders || 0) + 1;
        if (kind === 'band' && Number(process.argv[4]) > 0) j.bandCols = [Number(process.argv[4]), Number(process.argv[5]) || 0];
        // per folder (the plugin runs grug in the session's cwd): which sessions drew the stage, which skipped it and why
        const cwds: Record<string, any> = (j.cwds = j.cwds || {});
        const c = (cwds[process.cwd()] = cwds[process.cwd()] || {});
        c[`${kind}At`] = Date.now();
        if (kind === 'skip') c.skip = process.argv[4] || '?';
        const last = (v: any) => Math.max(0, ...Object.values(v).filter((x): x is number => typeof x === 'number'));
        for (const k of Object.keys(cwds).sort((a, b) => last(cwds[b]) - last(cwds[a])).slice(12)) delete cwds[k];
        fs.writeFileSync(f, JSON.stringify(j));
      } catch {
        /* best effort */
      }
      process.exit(0);
    }

    case 'app-slim': {
      let out = '{"plugins":[],"skills":[],"tools":[]}';
      try {
        const { writeAppSlim } = await import('./appslim.js');
        out = JSON.stringify(writeAppSlim());
      } catch {
        /* nothing hidden */
      }
      return emit(out);
    }

    case 'app-status': {
      let out = '{}';
      try {
        const { appStatus } = await import('./statusline.js');
        const { latestTranscript, transcriptFor } = await import('./ctxbreak.js');
        const fi = process.argv.indexOf('--from');
        const from = fi > 0 ? process.argv[fi + 1] : undefined;
        // With a session id, only that session's transcript: the newest one in the folder can be a neighbour's.
        const sid = flagValue('sid');
        const t = sid ? transcriptFor(sid, process.cwd()) : latestTranscript(process.cwd());
        out = JSON.stringify(appStatus(t || undefined, Date.now(), process.argv.includes('--busy'), from, process.argv.includes('--start')));
      } catch {
        /* the plugin shows nothing */
      }
      return emit(out);
    }

    case 'maintain': {
      // --daemon: started by the daemon in its own process (so the proxy never waits on it); skips sessions still active.
      const r = maintain({ ...(flags.has('--daemon') ? { quietMs: 10 * 60 * 1000 } : {}), force: flags.has('--force') });
      if (!r) console.log('memory busy (another maintenance is running)');
      else if (!process.env.GRUG_QUIET)
        console.log(`memory: +${r.ingested} sessions · folded ${r.folded} · merged ${r.merged} · pruned ${r.pruned} · ${r.nodes} nodes\ngraph: ${r.graph}\nvault: ${r.vaultDir}`);
      break;
    }

    case 'context': {
      // What is filling this session's context? (latest transcript of the current project, or a path)
      const { analyzeTranscript, latestTranscript } = await import('./ctxbreak.js');
      const target = pos[1] && fs.existsSync(pos[1]) ? pos[1] : latestTranscript(flags.has('--all') ? undefined : process.cwd()) || latestTranscript();
      if (!target) throw new Error('no Claude Code transcript found (run inside a project, or pass a transcript path)');
      const b = analyzeTranscript(target);
      const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      console.log(`🪨 context of ${path.basename(target)}: ~${k(b.total)} tokens in ${b.messages} messages (estimate)\n`);
      for (const x of b.buckets.slice(0, 10)) console.log(`  ${String(Math.round((x.tokens / Math.max(1, b.total)) * 100)).padStart(3)}%  ${k(x.tokens).padStart(7)}  ${x.label} (${x.count})`);
      if (b.biggest.length) {
        console.log('\nbiggest single items:');
        for (const x of b.biggest) console.log(`  ${k(x.tokens).padStart(7)}  ${x.label}`);
      }
      const { baggage, baggageLines, baggageFixes } = await import('./baggage.js');
      const bg = baggage(target);
      if (bg) {
        console.log('\nwhat every reply carries before any work (' + (bg.after === 'compaction' ? 'right after the last compaction' : 'at session start') + '):');
        for (const l of baggageLines(bg)) console.log(`  ${l}`);
      }
      const fixes = bg ? baggageFixes(bg) : [];
      console.log('\nfix: /clear between tasks; grug trims big command output and skips repeat reads/screenshots.');
      for (const f of fixes) console.log(`     ${f}`);
      break;
    }

    case 'discover': {
      // Where tool output tokens go: biggest command groups first, with what grug already shortened.
      const { discover } = await import('./discover.js');
      const days = Math.max(1, Number(flagValue('days')) || 7);
      const r = discover({ days });
      const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      console.log(`🪨 tool output in the last ${days} day(s): ~${k(r.totalTokens)} tokens from ${r.transcripts} transcript(s) (estimate: characters / 3.6)`);
      if (!r.rows.length) break;
      console.log(`\n${'command'.padEnd(36)}${'runs'.padStart(6)}${'tokens'.padStart(9)}${'biggest'.padStart(9)}  shortened by grug`);
      for (const x of r.rows)
        console.log(`${x.key.slice(0, 35).padEnd(36)}${String(x.runs).padStart(6)}${k(x.tokens).padStart(9)}${k(x.maxTokens).padStart(9)}  ${x.tokens ? Math.round((x.shortenedTokens / x.tokens) * 100) : 0}%`);
      console.log('\nEach result stays in the chat until compaction, so it is re-read on every later reply. File reads (sed, cat, grep) are content Claude asked for; big repeated runs of other commands are candidates for an output rule (open an issue with the command).');
      break;
    }
    case 'platforms': {
      // Other AI apps: what grug can do there, and what is installed.
      const pl = await import('./platforms.js');
      if (flags.has('--apply')) printSteps(pl.installPlatforms());
      else if (flags.has('--remove')) printSteps(pl.uninstallPlatforms());
      console.log('🪨 grug on other AI apps\n');
      for (const r of pl.platformStatus()) console.log(`${!r.present ? '·' : r.installed ? '✅' : '❌'} ${r.name.padEnd(20)} ${r.present ? r.detail : 'not found on this machine'}`);
      console.log(`
What works where (✓ yes, ~ partly, · not possible there):
  app                 MCP tools  rules  skills  context hooks  output trim  meter
  Claude Code         ✓          ✓      ✓       ✓              ✓            ✓
  Antigravity         ✓          ✓      ✓       ✓              ~ exec       ✓
  Codex (CLI/app)     ✓          ✓      ✓       ✓              ~ exec       ✓
  Cursor / Copilot    ✓ planned  ✓      ✓       ~              ·            ·
  ChatGPT app/web     ~ remote   ·      ·       ·              ·            ·
~ exec: those apps cannot change a tool's output, so noisy commands are run through grug exec (shortened, errors kept).
ChatGPT runs the chat on OpenAI's servers: no hooks, no local transcript, only remote MCP connectors.
grug install sets up every app it finds; grug platforms --apply redoes just this part, --remove takes it out.`);
      break;
    }
    case 'slim': {
      // Hide unused plugin skills from the per-reply skill listing (reversible).
      const { applySlim, planSlim, undoSlim } = await import('./slim.js');
      const { writeAppSlim } = await import('./appslim.js'); // after every change: the app reads the file
      if (flags.has('--plugins')) {
        // Turn off plugins with no use at all (reversible).
        const { applyPlugins, planPlugins, undoPlugins } = await import('./pluginslim.js');
        if (flags.has('--undo')) {
          const r = undoPlugins();
          writeAppSlim();
          console.log(r.ok ? `✅ turned back on: ${r.restored.join(', ') || 'none'}. ${r.message}` : `❌ ${r.message}`);
          break;
        }
        const days = Math.max(7, Number(flagValue('days')) || 30);
        const plan = planPlugins({ days, minObservedDays: flags.has('--include-new') ? 0 : 7 });
        const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
        console.log(`🪨 plugins: ${plan.plugins.length} installed (${plan.transcripts} transcripts, ${plan.observedDays} day(s) of history, uses counted over ${days} days)`);
        const label = { kept: 'keep (you turned it back on)', used: 'keep (used)', disable: 'turn off (never used)', new: 'keep (too new to judge)', unseen: 'keep (never loaded)', off: 'off (by you)', 'off-by-grug': 'off (by grug)' };
        for (const p of [...plan.plugins].sort((a, b) => b.tokens - a.tokens))
          console.log(`  ${p.key.padEnd(34)}${String(p.uses).padStart(5)} uses  ~${k(p.tokens).padStart(5)} tokens/session  ${label[p.status]}`);
        if (!plan.disable.length) {
          if (flags.has('--apply') && plan.plugins.some((p) => p.status === 'kept')) {
            applyPlugins(plan); // records the choice
            writeAppSlim();
          }
          console.log('  nothing to turn off (plugins first seen under 7 days ago wait; --include-new skips the wait).');
          break;
        }
        console.log(`  turning off ${plan.disable.length} saves ~${k(plan.savedTokens)} tokens at the start of every session (estimate: its share of the largest session start seen; servers that connect add tools and instructions on top)`);
        if (!flags.has('--apply')) {
          console.log('\nrun `grug slim --plugins --apply` to do it; `grug slim --plugins --undo` turns them back on. A turned-off plugin\'s skills, agents and tools are gone until then (`claude plugin enable <name>` for one).');
          break;
        }
        const ts = await import('./toolsearch.js');
        if (ts.desktopCodePresent() && !ts.toolSearchForced() && !flags.has('--force')) {
          console.log('\n❌ not turned off: the desktop app runs tool search in "auto" mode, and fewer MCP tools can drop it under its bar, which puts EVERY tool schema (~100k tokens) into every request.');
          console.log('   Force tool search on first (you run these, then quit and reopen the app), or pass --force:');
          for (const c of ts.forceToolSearchCommands()) console.log(`     ${c}`);
          process.exitCode = 1;
          break;
        }
        const r = applyPlugins(plan);
        writeAppSlim();
        console.log(r.ok ? `✅ turned off ${plan.disable.map((p) => p.key).join(', ')}. ${r.message}` : `❌ ${r.message}`);
        break;
      }
      if (flags.has('--undo')) {
        const r = undoSlim();
        writeAppSlim();
        console.log(r.ok ? `✅ ${r.restored} skill(s) listed in full again. ${r.message}` : `❌ ${r.message}`);
        break;
      }
      const days = Math.max(7, Number(flagValue('days')) || 30);
      const plan = planSlim({ days, minObservedDays: flags.has('--include-new') ? 0 : 7 });
      const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      console.log(`🪨 skill listing: ${plan.listed} skills, ~${k(Math.round(plan.listingChars / 4))} tokens sent with every reply (${plan.transcripts} transcripts, ${plan.observedDays} day(s) of history)`);
      const usedNames = Object.entries(plan.used).sort((a, b) => b[1] - a[1]);
      if (usedNames.length) console.log(`  used in the last ${days} days: ${usedNames.slice(0, 12).map(([n, c]) => `${n} (${c})`).join(', ')}`);
      if (plan.alreadyHidden) console.log(`  already slimmed by grug: ${plan.alreadyHidden}`);
      if (plan.unhide.length) console.log(`  used again, description comes back: ${plan.unhide.join(', ')}`);
      if (!plan.hide.length) console.log('  nothing unused to slim (skills listed for under 7 days wait; --include-new skips the wait).');
      else {
        const byPlugin: Record<string, number> = {};
        for (const h of plan.hide) byPlugin[h.name.split(':')[0]] = (byPlugin[h.name.split(':')[0]] || 0) + 1;
        console.log(`  never used, can list by name only: ${plan.hide.length} skills (${Object.entries(byPlugin).map(([p, n]) => `${p} ${n}`).join(', ')})`);
        console.log(`  saves up to ~${k(plan.savedTokens)} tokens on every reply (estimate; Claude Code may use freed room to un-truncate the skills you do use)`);
      }
      if (!flags.has('--apply')) {
        if (plan.hide.length || plan.unhide.length) console.log('\nrun `grug slim --apply` to do it; `grug slim --undo` puts everything back. Slimmed skills still work (Claude sees the name; /name too).');
        break;
      }
      if (!plan.hide.length && !plan.unhide.length) break;
      const r = applySlim(plan);
      writeAppSlim();
      console.log(r.ok ? `✅ slimmed ${plan.hide.length}, restored ${plan.unhide.length}. ${r.message}` : `❌ ${r.message}`);
      break;
    }

    case 'warm': {
      // Background refresh started by SessionStart: code graph + parsed-history caches.
      const dir = path.resolve(pos[1] || process.cwd());
      const cfg = loadConfig();
      const { buildGraphIndex, isCodeProject, loadGraphIndex, STALE_MS } = await import('./graph.js');
      const { warmHistory } = await import('./history.js');
      let files = 0;
      if (cfg.graphContext.enabled && isCodeProject(dir)) {
        // --graph follows an edit; a session start can use an index built minutes ago (a scan reads the whole repo).
        const old = flags.has('--graph') ? null : loadGraphIndex(dir);
        const g = old && Date.now() - old.built < STALE_MS ? old : buildGraphIndex(dir);
        files = g?.files.length || 0;
      }
      const items = cfg.autoRecall.enabled && !flags.has('--graph') ? warmHistory(dir) : 0;
      if (!process.env.GRUG_QUIET) console.log(`warm: ${files} files in code graph, ${items} history items cached for ${dir}`);
      break;
    }

    case 'graph': {
      const r = maintain();
      console.log(`memory graph: ${paths.graphHtml()}${r ? ` (${r.nodes} nodes)` : ''}`);
      if (!flags.has('--no-open')) openPath(paths.graphHtml());
      break;
    }

    case 'vault': {
      const r = maintain();
      console.log(`Obsidian vault: ${r?.vaultDir || path.join(loadConfig().memory.vaultDir, 'grugbrain')}`);
      console.log('Open it in Obsidian → "Open folder as vault". Grug rewrites it automatically; no upkeep needed.');
      console.log('Put it inside your own vault: grug config set memory.vaultDir ~/path/to/YourVault');
      break;
    }

    case 'brief': {
      const cfg = loadConfig();
      const dir = path.resolve(pos[1] || process.cwd());
      const b = buildBrief(loadMemory(), projectKey(dir), cfg.memory.briefTokens, cfg.memory.halfLifeDays);
      console.log(b.text ? `${b.text}\n\n(${b.tokens} tokens)` : 'No memory for this project yet.');
      break;
    }

    case 'recall': {
      const cfg = loadConfig();
      const dir = path.resolve(flagValue('dir') || process.cwd());
      const q = pos.slice(1).join(' ');
      const r = recall(loadMemory(), projectKey(dir), q, cfg.memory.recallTokens * 3, cfg.memory.halfLifeDays);
      console.log(r.text || 'Nothing relevant in memory.');
      break;
    }

    case 'history': {
      const q = pos.slice(1).join(' ');
      if (!q) throw new Error("usage: grug history <words> [--dir <project>]");
      const dir = path.resolve(flagValue('dir') || process.cwd());
      const out = searchHistory(dir, q);
      recordActivity({ kind: 'history', msg: `History lookup: ${q.slice(0, 60)}`, tokens: -estimateTokens(out) });
      console.log(out);
      break;
    }

    case 'remember': {
      const text = pos.slice(1).join(' ');
      if (!text) throw new Error('usage: grug remember <text>');
      const dir = path.resolve(flagValue('dir') || process.cwd());
      const saved = withMemoryLock(() => {
        const db = loadMemory();
        addNote(db, projectKey(dir), text, Date.now(), { pinned: true });
        saveMemory(db);
        return true;
      });
      if (saved === null) throw new Error('memory is busy, note not saved, try again');
      console.log(`📌 remembered for ${path.basename(dir)}`);
      break;
    }

    case 'map':
    case 'graphify': {
      const m = repoMap(pos[1] || '.', Number(flagValue('budget') || 1500));
      console.log(m.text);
      console.error(`(~${m.tokens} tokens for ${m.files.length} files)`);
      break;
    }

    case 'outline': {
      if (!pos[1]) throw new Error('usage: grug outline <file>');
      const r = skeletonize(fs.readFileSync(pos[1], 'utf8'), pos[1]);
      console.log(r.skeleton);
      console.error(`(~${r.originalTokens} → ~${r.skeletonTokens} tokens, ${r.percentSaved}% smaller)`);
      break;
    }

    case 'compress': {
      const input = pos[1] === '-' || (!pos[1] && !process.stdin.isTTY) ? await readAllStdin() : pos.slice(1).join(' ');
      if (!input) throw new Error('usage: grug compress <text>   (or pipe text with -)');
      const r = cavemanCompress(input);
      console.log(r.text);
      console.error(`(~${r.originalTokens} → ~${r.compressedTokens} tokens, ${r.percentSaved}% saved)`);
      break;
    }

    case 'config': {
      const sub = pos[1];
      if (sub === 'path') console.log(paths.config());
      else if (sub === 'set') {
        if (!pos[2] || pos[3] === undefined) throw new Error('usage: grug config set <key> <value>');
        setConfigValue(pos[2], pos.slice(3).join(' '));
        console.log(`set ${pos[2]} = ${pos.slice(3).join(' ')}`);
        if (pos[2] === 'bridge.enabled') {
          // the app plugin learns of the bridge from its grug.json, written at install
          const file = path.join(pluginDir(), 'grug.json');
          const j = readJson<any>(file);
          if (j.ok && j.value) {
            const { bridgeDir } = await import('./bridge.js');
            writeFileAtomic(file, JSON.stringify({ ...j.value, bridge: loadConfig().bridge.enabled ? bridgeDir() : '' }) + '\n');
          }
        }
        if (/^appSlim\./.test(pos[2])) (await import('./appslim.js')).writeAppSlim();
        if (/^(autoCompact|routing)\./.test(pos[2])) {
          const { applyTuningNow } = await import('./install.js');
          printSteps([applyTuningNow()]);
        }
      } else if (sub === 'get') {
        const v = pos[2].split('.').reduce((o: any, k) => (o ? o[k] : undefined), loadConfig());
        console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
      } else console.log(JSON.stringify(loadConfig(), null, 2));
      break;
    }

    case 'bench': {
      const { runBench, formatBench, TASKS } = await import('./bench.js');
      const model = flagValue('model') || 'sonnet';
      // A bad value fails here, before the preview quotes a session count for it.
      const given = (name: string) => flagValue(name) ?? (flags.has(`--${name}`) ? '' : undefined);
      const rawRuns = given('runs') ?? '1';
      if (!/^[1-9]\d*$/.test(rawRuns)) throw new Error(`--runs wants a positive whole number, got "${rawRuns}"`);
      const runs = Number(rawRuns);
      const rawTasks = given('tasks');
      const ids = (rawTasks || '').split(',').filter(Boolean);
      const unknown = ids.filter((id) => !TASKS.some((t) => t.id === id));
      if (unknown.length || (rawTasks !== undefined && !ids.length))
        throw new Error(`--tasks wants task ids (${TASKS.map((t) => t.id).join(', ')}), got "${unknown.join(', ') || rawTasks}"`);
      const compare = flagValue('compare') || undefined;
      if (compare) {
        // Check the overrides before spending usage: GRUG_SET ignores bad ones silently.
        const { assignConfigValue } = await import('./config.js');
        const probe = loadConfig();
        for (const pair of compare.split(',')) {
          const i = pair.indexOf('=');
          if (i <= 0) throw new Error(`--compare wants key=value pairs, got "${pair}"`);
          assignConfigValue(probe, pair.slice(0, i).trim(), pair.slice(i + 1));
        }
      }
      const n = (ids.length || TASKS.filter((t) => !t.steps).length) * runs * 2;
      if (!flags.has('--yes')) {
        console.log(`grug bench runs ${n} real Claude Code sessions (model: ${model}). That spends real usage (roughly $0.05–0.40 per session; long-session about $1–2 per run, only with --tasks long-session).`);
        console.log(`Tasks: ${TASKS.map((t) => `${t.id} (${t.exercises})`).join(', ')}`);
        console.log('Re-run with --yes to start.');
        break;
      }
      console.log(`🪨 grug bench: ${n} sessions, model ${model}${compare ? `, grug vs grug with ${compare}` : ''}\n`);
      const { results, file } = await runBench({ model, runs, taskIds: ids, compare, log: (l) => console.log(l) });
      console.log('\n' + formatBench(results, compare));
      console.log(`\nreport: ${file}`);
      break;
    }

    case 'update': {
      const { checkForUpdate, installRelease } = await import('./update.js');
      const info = await checkForUpdate(true);
      if (info.error) console.log(`Could not check GitHub: ${info.error}`);
      console.log(`installed: ${info.current}   latest release: ${info.latest ?? 'unknown'}${info.url ? `  (${info.url})` : ''}`);
      if (!info.newer) {
        console.log('Grug up to date.');
        break;
      }
      if (flags.has('--check')) {
        console.log(`Update available. Run: grug update`);
        break;
      }
      console.log(`Updating ${info.current} → ${info.latest} …\n`);
      process.exit(installRelease(info));
    }

    case 'bridge': {
      const b = await import('./bridge.js');
      if (pos[1] === 'send') {
        const r = b.sendToCode(pos[2] || '', pos.slice(3).join(' '), 'terminal');
        if ('error' in r) throw new Error(r.error);
        console.log(`sent to ${path.basename(r.msg.cwd)} (id ${r.msg.id}); waiting up to ${loadConfig().bridge.waitSec} s for the reply…`);
        const reply = await b.waitReply(r.msg.id, loadConfig().bridge.waitSec * 1000);
        console.log(reply ? b.replyText(reply) : 'still working: `grug bridge inbox` shows the reply later');
      } else if (pos[1] === 'inbox') {
        const rs = b.inbox(flags.has('--all'));
        console.log(rs.length ? rs.map((r) => b.replyText(r)).join('\n\n') : 'no new replies');
      } else {
        console.log(`bridge ${loadConfig().bridge.enabled ? 'on' : 'off'} · ${b.bridgeDir()}\n${b.sessionsText()}`);
        const out = b.outstanding();
        if (out.length) console.log(`${out.length} message(s) waiting for a reply (${out.filter((o) => o.delivered).length} taken)`);
      }
      break;
    }

    case 'savings': {
      const { callTool } = await import('./mcp.js');
      console.log(callTool('savings', {}));
      break;
    }

    case 'version':
    case '--version':
    case '-v': {
      console.log(VERSION);
      if (flags.has('--check')) {
        const { checkForUpdate } = await import('./update.js');
        const u = await checkForUpdate(true);
        console.log(u.newer ? `newer release: ${u.latest} (run: grug update)` : `latest release: ${u.latest ?? 'unknown'}`);
      }
      break;
    }

    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      break;

    default:
      console.error(`Unknown command: ${cmd}\n${HELP}`);
      process.exit(1);
  }
}

function reachable(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
      const req = mod.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname || '/', method: 'HEAD', timeout: 3000 }, (res: any) => {
        res.resume();
        resolve(true); // any HTTP answer means the gateway is up
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    } catch {
      resolve(false);
    }
  });
}

async function waitForProxy(port: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await proxyHealth(port, 400)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

main().catch((err) => {
  console.error(`grug error: ${err?.message || err}`);
  process.exit(1);
});
