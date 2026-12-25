/**
 * Turn off plugins that are never used. A loaded plugin costs on every session even when nothing of it is called:
 * its skills in the skill listing, its agents in the agent listing, its MCP servers' tool names and instructions,
 * and a "needs authentication" notice for each server that was never signed in (one synced plugin can bring 20).
 * Plugins with no skill call, `/command`, MCP tool call or agent run in the last N days get
 * `enabledPlugins["name@marketplace"] = false` in ~/.claude/settings.json (checked live in Claude Code 2.1.286:
 * the plugin, its servers, skills and agents are gone from the session). Every change is recorded in ~/.grug/slim.json
 * with the value it replaced, so `grug slim --plugins --undo` and uninstall put exactly that back.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { backupFile, paths, readJson, userHome, writeJsonAtomic } from './config.js';
import { SLIM_MODE, linesWith, loadSlimState, saveSlimState, settingsFile, transcripts, tsOf } from './slim.js';

export interface InstalledPlugin {
  /** The enabledPlugins key, `name@marketplace` (`name@synced` for plugins synced from claude.ai). */
  key: string;
  name: string;
}

export interface PluginRow extends InstalledPlugin {
  uses: number;
  /** Rough tokens this plugin adds to the start of a session (listings, tool names, notices), largest seen. */
  tokens: number;
  /** `kept`: grug turned it off and the user turned it back on. */
  status: 'used' | 'disable' | 'new' | 'unseen' | 'off' | 'off-by-grug' | 'kept';
}

export interface PluginPlan {
  days: number;
  observedDays: number;
  transcripts: number;
  plugins: PluginRow[];
  disable: PluginRow[];
  savedTokens: number;
}

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), '.claude');

function manifestName(dir: string): string | undefined {
  for (const f of [path.join(dir, '.claude-plugin', 'plugin.json'), path.join(dir, 'plugin.json')]) {
    const r = readJson<any>(f);
    if (r.ok && typeof r.value?.name === 'string' && /^[\w.-]+$/.test(r.value.name)) return r.value.name;
  }
  return undefined;
}

/** Plugins installed for the user: synced from claude.ai, and user-scope marketplace installs. Project-scope ones live in project settings and are left alone. */
export function installedPlugins(): InstalledPlugin[] {
  const out = new Map<string, InstalledPlugin>();
  const synced = path.join(claudeDir(), 'plugins', 'synced');
  let rounds: string[] = [];
  try {
    rounds = fs.readdirSync(synced);
  } catch {
    /* none */
  }
  for (const r of rounds) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(synced, r));
    } catch {
      continue;
    }
    for (const f of names) {
      const m = /^(.+)\.meta\.json$/.exec(f);
      if (!m || !names.includes(m[1])) continue;
      // The folder can be an id (seen 2026-12: small-business synced as dab4db2f-...): the plugin's own name is in its manifest.
      const name = manifestName(path.join(synced, r, m[1])) || m[1];
      out.set(`${name}@synced`, { key: `${name}@synced`, name });
    }
  }
  const inst = readJson<any>(path.join(claudeDir(), 'plugins', 'installed_plugins.json'));
  const list = inst.ok && inst.value?.plugins && typeof inst.value.plugins === 'object' ? inst.value.plugins : {};
  for (const [key, entries] of Object.entries<any>(list)) {
    if (!key.includes('@') || !Array.isArray(entries) || !entries.some((e) => e?.scope === 'user')) continue;
    out.set(key, { key, name: key.slice(0, key.lastIndexOf('@')) });
  }
  return [...out.values()];
}

/** Which installed plugin a namespaced name belongs to (`plugin:skill`, `plugin:server:x`, `mcp__plugin_<name>_<server>__tool`). */
function ownerOf(names: string[], s: string, mcp = false): string | undefined {
  // most listing items are no plugin's at all: say so before building a string per installed name
  if (mcp ? !s.startsWith('mcp__plugin_') : !s.includes(':')) return undefined;
  let best: string | undefined;
  for (const n of names) {
    const hit = mcp ? s.startsWith(`mcp__plugin_${n}_`) : s.startsWith(`${n}:`) || s.startsWith(`plugin:${n}:`);
    if (hit && (!best || n.length > best.length)) best = n;
  }
  return best;
}

export function planPlugins(opts: { days?: number; minObservedDays?: number } = {}): PluginPlan {
  const days = opts.days ?? 30;
  const minObserved = opts.minObservedDays ?? 7;
  const installed = installedPlugins();
  const names = installed.map((p) => p.name);
  const files = transcripts(days);
  const since = Date.now() - days * 864e5;
  const uses: Record<string, number> = {};
  const firstSeen: Record<string, number> = {};
  const skillsOf: Record<string, string> = {}; // bare skill name -> plugin, for `/skill` typed without the prefix
  const use = (p: string | undefined) => p && (uses[p] = (uses[p] || 0) + 1);
  const skillUses: string[] = []; // resolved after the scan, once every listing has been seen
  const seen = (p: string | undefined, ts: number) => p && (firstSeen[p] = Math.min(firstSeen[p] ?? Infinity, ts || Date.now()));
  let oldest = Date.now();
  // Cost of a plugin when loaded: its share of a session start's listings, the largest seen (a session where it
  // was turned off, or a resumed one, shows less).
  const cost: Record<string, number> = {};

  for (const f of files) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const nl = text.indexOf('\n');
    try {
      const t = tsOf(JSON.parse(text.slice(0, nl < 0 ? undefined : nl)));
      if (t) oldest = Math.min(oldest, t);
    } catch {
      /* first line not an entry */
    }
    const chars: Record<string, number> = {};
    const add = (p: string | undefined, n: number) => p && (chars[p] = (chars[p] || 0) + n);
    const firstOfType = new Set<string>();
    for (const line of linesWith(text, '"attachment"')) {
      if (!/"(skill_listing|deferred_tools_delta|agent_listing_delta|mcp_instructions_delta)"/.test(line)) continue;
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const a = e.attachment;
      const ts = tsOf(e);
      const first = !firstOfType.has(a?.type);
      if (a?.type) firstOfType.add(a.type);
      if (a?.type === 'skill_listing' && Array.isArray(a.names)) {
        for (const n of a.names) if (typeof n === 'string') {
          const p = ownerOf(names, n);
          seen(p, ts);
          if (p) skillsOf[n.slice(n.lastIndexOf(':') + 1)] = p;
        }
        if (first) for (const l of String(a.content || '').split('\n')) add(ownerOf(names, l.replace(/^- /, '')), l.length);
      } else if (a?.type === 'deferred_tools_delta') {
        for (const k of ['pendingMcpServers', 'needsAuthMcpServers', 'failedMcpServers'])
          for (const n of Array.isArray(a[k]) ? a[k] : []) if (typeof n === 'string') {
            seen(ownerOf(names, n), ts);
            if (first && k === 'needsAuthMcpServers') add(ownerOf(names, n), n.length + 2);
          }
        if (first) for (const l of Array.isArray(a.addedLines) ? a.addedLines : []) if (typeof l === 'string') add(ownerOf(names, l, true), l.length);
      } else if (a?.type === 'agent_listing_delta') {
        for (const n of Array.isArray(a.addedTypes) ? a.addedTypes : []) if (typeof n === 'string') seen(ownerOf(names, n), ts);
        if (first) for (const l of Array.isArray(a.addedLines) ? a.addedLines : []) if (typeof l === 'string') add(ownerOf(names, l.replace(/^- /, '')), l.length);
      } else if (a?.type === 'mcp_instructions_delta' && first) {
        for (const b of Array.isArray(a.addedBlocks) ? a.addedBlocks : []) if (typeof b === 'string') add(ownerOf(names, b.replace(/^## /, '')), b.length);
      }
    }
    for (const [p, n] of Object.entries(chars)) cost[p] = Math.max(cost[p] || 0, n);

    // Uses inside the window: Skill calls, plugin MCP tool calls, plugin agents.
    for (const needle of ['"name":"Skill"', '"mcp__plugin_', '"subagent_type"']) {
      for (const line of linesWith(text, needle)) {
        let e: any;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (tsOf(e) && tsOf(e) < since) continue;
        for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
          if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue;
          if (needle === '"name":"Skill"' && b.name === 'Skill' && typeof b.input?.skill === 'string') {
            const s = b.input.skill.replace(/^\//, '');
            skillUses.push(s);
          } else if (needle === '"mcp__plugin_' && b.name.startsWith('mcp__plugin_')) use(ownerOf(names, b.name, true));
          else if (needle === '"subagent_type"' && (b.name === 'Agent' || b.name === 'Task') && typeof b.input?.subagent_type === 'string') use(ownerOf(names, b.input.subagent_type));
        }
      }
    }
    for (const m of text.matchAll(/<command-name>\/?([\w:.-]+)<\/command-name>/g)) skillUses.push(m[1]);
  }
  for (const s of skillUses) use(ownerOf(names, s) || skillsOf[s]);

  const settings = readJson<any>(settingsFile());
  const enabled: Record<string, unknown> = settings.ok && settings.value?.enabledPlugins && typeof settings.value.enabledPlugins === 'object' ? settings.value.enabledPlugins : {};
  const state = loadSlimState();
  const observedDays = Math.max(0, Math.floor((Date.now() - oldest) / 864e5));
  const rows: PluginRow[] = installed.map((p) => {
    const row = { ...p, uses: uses[p.name] || 0, tokens: Math.round((cost[p.name] || 0) / 4) };
    if (enabled[p.key] === false) return { ...row, status: p.key in state.plugins ? 'off-by-grug' : 'off' };
    // the user's answer to an earlier slim: no new evidence may overrule it
    if (state.kept.includes(p.key) || (p.key in state.plugins && enabled[p.key] === true)) return { ...row, status: 'kept' };
    if (row.uses) return { ...row, status: 'used' };
    if (firstSeen[p.name] === undefined) return { ...row, status: 'unseen' };
    if (firstSeen[p.name] > Date.now() - minObserved * 864e5 || observedDays < minObserved) return { ...row, status: 'new' };
    return { ...row, status: 'disable' };
  });
  const disable = rows.filter((r) => r.status === 'disable');
  return { days, observedDays, transcripts: files.length, plugins: rows, disable, savedTokens: disable.reduce((s, r) => s + r.tokens, 0) };
}

function writeEnabled(change: (o: Record<string, unknown>) => void): { ok: boolean; message: string } {
  const file = settingsFile();
  const r = readJson<any>(file);
  if (!r.ok && r.exists) return { ok: false, message: `${file} is not valid JSON (${r.error}); nothing changed.` };
  const value = r.ok && r.value ? r.value : {};
  const o: Record<string, unknown> = value.enabledPlugins && typeof value.enabledPlugins === 'object' ? { ...value.enabledPlugins } : {};
  change(o);
  if (Object.keys(o).length) value.enabledPlugins = o;
  else delete value.enabledPlugins;
  const bak = backupFile(file);
  writeJsonAtomic(file, value);
  return { ok: true, message: `Updated ${file}${bak ? ` (backup: ${path.basename(bak)})` : ''}. New sessions use it.` };
}

/** Turn off the planned plugins, remembering what each setting was. Ones the user turned back on move to `kept`. */
export function applyPlugins(plan: Pick<PluginPlan, 'disable'> & Partial<Pick<PluginPlan, 'plugins'>>): { ok: boolean; message: string } {
  const state = loadSlimState();
  const prev = { ...state.plugins };
  const kept = new Set(state.kept);
  for (const p of plan.plugins || [])
    if (p.status === 'kept') {
      kept.add(p.key);
      delete prev[p.key]; // theirs now: undo and doctor --fix leave it alone
    }
  const res = plan.disable.length
    ? writeEnabled((o) => {
        for (const p of plan.disable) {
          if (!(p.key in prev)) prev[p.key] = typeof o[p.key] === 'boolean' ? (o[p.key] as boolean) : null;
          o[p.key] = false;
        }
      })
    : { ok: true, message: 'Nothing to turn off.' };
  if (res.ok) saveSlimState({ plugins: prev, kept: [...kept] });
  return res;
}

function restore(o: Record<string, unknown>, prev: Record<string, boolean | null>): string[] {
  const back: string[] = [];
  for (const [key, was] of Object.entries(prev)) {
    if (o[key] !== false) continue; // the user changed it since: theirs now
    if (was === null) delete o[key];
    else o[key] = was;
    back.push(key);
  }
  return back;
}

/** Turn back on every plugin grug turned off (left alone if the user changed it since). */
export function undoPlugins(): { ok: boolean; message: string; restored: string[] } {
  const prev = loadSlimState().plugins;
  if (!Object.keys(prev).length) return { ok: true, message: 'Nothing to undo.', restored: [] };
  let restored: string[] = [];
  const res = writeEnabled((o) => {
    restored = restore(o, prev);
  });
  if (res.ok) saveSlimState({ plugins: {} });
  return { ...res, restored };
}

/** Uninstall: put grug's plugin changes back in an already-open settings object. */
export function stripPluginSlim(settings: any): number {
  const prev = loadSlimState().plugins;
  if (!Object.keys(prev).length) return 0;
  const o = settings?.enabledPlugins;
  let n = 0;
  if (o && typeof o === 'object') {
    n = restore(o, prev).length;
    if (!Object.keys(o).length) delete settings.enabledPlugins;
  }
  saveSlimState({ plugins: {} });
  return n;
}

/**
 * When each plugin key was last seen NOT off: grug backs settings.json up before every write it makes
 * (~/.grug/backups/settings.json.<ISO stamp>.bak), so the newest backup where the key is not false is the latest
 * moment the plugin could still have been on. No such backup: off for as long as grug has known (0). Keyed by plugin name.
 */
export function offSince(keys: string[], dir = paths.backups()): Record<string, number> {
  const at = lastOn(keys, (s, key) => s?.enabledPlugins?.[key] !== false, dir);
  return Object.fromEntries(Object.entries(at).map(([key, t]) => [key.replace(/@[^@]*$/, ''), t]));
}

/** For each key, the time of the newest settings backup where `on` still held. */
function lastOn(keys: string[], on: (settings: any, key: string) => boolean, dir = paths.backups()): Record<string, number> {
  const out: Record<string, number> = {};
  let files: { at: number; file: string }[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .map((f) => {
        const m = /^settings\.json\.(\d{4}-\d\d-\d\dT)(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.bak$/.exec(f);
        return m ? { at: Date.parse(`${m[1]}${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`), file: path.join(dir, f) } : undefined;
      })
      .filter((x): x is { at: number; file: string } => !!x && Number.isFinite(x.at))
      .sort((a, b) => b.at - a.at);
  } catch {
    /* no backups */
  }
  const left = new Set(keys);
  for (const b of files) {
    if (!left.size) break;
    const r = readJson<any>(b.file);
    if (!r.ok) continue;
    for (const key of [...left])
      if (on(r.value, key)) {
        out[key] = b.at;
        left.delete(key);
      }
  }
  return out;
}

const HEAD_STEPS = [256 * 1024, 2 * 1024 * 1024];
const TAIL_BYTES = 2 * 1024 * 1024;
/** How far back from its end one of the newest chats is read at most. */
const DEEP_BYTES = 64 * 1024 * 1024;
const LISTINGS = ['skill_listing', 'deferred_tools_delta', 'agent_listing_delta', 'mcp_instructions_delta'];

/**
 * A transcript in whole-line pieces: its start in two steps (where the first listings are), then from its end
 * backwards (listings re-added after a compaction), at most `back` bytes of it. Days of transcripts run to
 * gigabytes (3.2 GB in 3 days, 453 MB in one file), so the caller stops as soon as it knows enough.
 * `at` is the piece's place in the file; `tail` marks the pieces read from the end.
 */
function* headAndTail(file: string, back: number): Generator<{ text: string; at: number; tail: boolean }> {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const read = (from: number, to: number) => {
      const b = Buffer.allocUnsafe(to - from);
      return b.subarray(0, fs.readSync(fd, b, 0, b.length, from));
    };
    let pos = 0;
    for (const step of HEAD_STEPS) {
      if (pos >= size) return;
      const to = Math.min(size, step);
      const b = read(pos, to);
      const end = to < size ? b.lastIndexOf(10) + 1 : b.length;
      if (!end) continue; // one line longer than this step
      yield { text: b.toString('utf8', 0, end), at: pos, tail: false };
      pos += end;
    }
    const floor = Math.max(pos, size - back);
    let to = size;
    let step = TAIL_BYTES;
    while (to > floor) {
      const from = Math.max(floor, to - step);
      const b = read(from, to);
      const start = from > pos ? b.indexOf(10) + 1 : 0; // a jump lands mid-line
      if (from > pos && (!start || start >= b.length)) {
        if (from === floor) return;
        step *= 2; // one line longer than this step
        continue;
      }
      yield { text: b.toString('utf8', start), at: from + start, tail: true };
      to = from + start;
      step = TAIL_BYTES;
    }
  } catch {
    /* gone or unreadable */
  } finally {
    fs.closeSync(fd);
  }
}

/** When the first entry of a piece of transcript was written (0 = it does not say). */
function startedAt(text: string): number {
  const end = text.indexOf('\n');
  try {
    return tsOf(JSON.parse(end < 0 ? text : text.slice(0, end)));
  } catch {
    return 0;
  }
}

/**
 * Plugins set off in settings that still load. Claude Code 2.1.345 in the desktop app ignores
 * `enabledPlugins: false` for plugins synced from claude.ai (seen 2026-12-14: all 8 off in settings, their skills and
 * MCP servers still in every session), so the only proof is the transcript: a session started after the setting
 * changed that still lists the plugin's skills, agents or MCP servers.
 *
 * `described` (filled when given) gets the skills grug set to name-only that the newest chat still lists with a
 * description: the same proof for `skillOverrides`, from the same read of the same transcripts.
 */
export function stillLoaded(days = 3, described?: Set<string>): { key: string; name: string; seen: number }[] {
  const settings = readJson<any>(settingsFile());
  const enabled: Record<string, unknown> = settings.ok && settings.value?.enabledPlugins && typeof settings.value.enabledPlugins === 'object' ? settings.value.enabledPlugins : {};
  const off = installedPlugins().filter((p) => enabled[p.key] === false);
  const over: Record<string, unknown> = (settings.ok && settings.value?.skillOverrides) || {};
  const short = described ? loadSlimState().hidden.filter((n) => over[n] === SLIM_MODE) : [];
  if (!off.length && !short.length) return [];
  const shortSince = lastOn(short, (s, n) => s?.skillOverrides?.[n] !== SLIM_MODE);
  let newest = 0;
  let inNewest: string[] = [];
  // Sessions from before a plugin was switched off prove nothing. settings.json's own mtime is no clock for that:
  // grug update (and the app) rewrite the file, which hid every earlier session (found 2026-12-14 right after updating).
  const since = offSince(off.map((p) => p.key));
  const names = off.map((p) => p.name);
  const seen: Record<string, number> = {};
  const all = transcripts(days);
  // Only the newest chats are read back to their newest listings. Every other file stops as soon as its plugins
  // are settled, or after its start and end: reading 3 days of transcripts whole cost 20 s of CPU.
  const newestMain = new Set(
    all
      .filter((f) => !/[\\/]subagents[\\/]/.test(f)) // a subagent's listing is not the chat's
      .map((f) => {
        try {
          return { f, m: fs.statSync(f).mtimeMs };
        } catch {
          return { f, m: 0 };
        }
      })
      .sort((x, y) => y.m - x.m)
      .slice(0, 3)
      .map((x) => x.f)
  );
  const needed = off.length ? LISTINGS : ['skill_listing'];
  for (const f of all) {
    const hit = new Set<string>();
    const deep = newestMain.has(f);
    const skills = deep && short.length > 0;
    let listedAt = 0;
    const listings: { at: number; ts: number; delta: boolean; lines: string[] }[] = [];
    const newestFound = new Set<string>(); // kinds met on the way back from the end
    for (const { text, at, tail } of headAndTail(f, deep ? DEEP_BYTES : TAIL_BYTES)) {
      let n = 0;
      for (const line of linesWith(text, '"attachment"')) {
        if (!/"(skill_listing|deferred_tools_delta|agent_listing_delta|mcp_instructions_delta)"/.test(line)) continue;
        let e: any;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = tsOf(e) || 0;
        const a = e.attachment || {};
        const delta = a.type === 'skill_listing' && a.isInitial === false;
        if (tail && !delta) newestFound.add(a.type);
        if (skills && a.type === 'skill_listing') {
          if (!delta) listedAt = Math.max(listedAt, ts); // only a full listing can make this chat the answer
          listings.push({ at: at + n++, ts, delta, lines: String(a.content || '').split('\n') });
        }
        const items = [
          ...(Array.isArray(a.names) ? a.names : []),
          ...(a.type === 'deferred_tools_delta' && Array.isArray(a.addedLines) ? a.addedLines : []),
          ...(Array.isArray(a.addedTypes) ? a.addedTypes : []),
          ...(Array.isArray(a.addedNames) ? a.addedNames : []),
          ...(Array.isArray(a.needsAuthMcpServers) ? a.needsAuthMcpServers : []),
          ...(Array.isArray(a.pendingMcpServers) ? a.pendingMcpServers : [])
        ];
        for (const n of items) if (typeof n === 'string') {
          const p = ownerOf(names, n) || ownerOf(names, n, true);
          if (p && ts >= (since[p] || 0)) hit.add(p);
        }
      }
      const allHit = hit.size === off.length;
      if (!skills && allHit) break; // every one found: the rest adds nothing
      if (!deep || !tail) continue;
      if ((!skills || newestFound.has('skill_listing')) && (allHit || needed.every((k) => newestFound.has(k)))) break;
      // nothing written before the switches counts
      const cut = Math.min(...names.filter((p) => !hit.has(p)).map((p) => since[p] || 0), ...(skills ? short.map((s) => shortSince[s] || 0) : []));
      const from = startedAt(text);
      if (from && from < cut) break;
    }
    // The chat's newest full listing is the one that counts (an older one may be from before the app restarted);
    // a later delta holds only what was added since.
    const full = new Set<string>();
    for (const l of listings.sort((x, y) => x.at - y.at)) {
      if (!l.delta) full.clear();
      for (const s of short) {
        if (l.ts >= (shortSince[s] || 0) && l.lines.some((x) => x.startsWith(`- ${s}: `))) full.add(s);
        else if (l.lines.includes(`- ${s}`)) full.delete(s);
      }
    }
    for (const p of hit) seen[p] = (seen[p] || 0) + 1;
    if (listedAt > newest) [newest, inNewest] = [listedAt, [...full]];
  }
  for (const n of inNewest) described?.add(n);
  return off.filter((p) => seen[p.name]).map((p) => ({ key: p.key, name: p.name, seen: seen[p.name] }));
}
