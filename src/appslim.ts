/**
 * What grug-live hides in the desktop app. Claude Code there (2.1.345+) ignores `enabledPlugins: false` and
 * `skillOverrides` for plugins synced from claude.ai, so `grug slim` alone changes nothing in the app. The plugin
 * API can: a `tool.list` hook removes tools, a `prompt.attachment` hook rewrites the skill / agent / deferred-tool /
 * MCP-instruction listings. This lists only what grug itself turned off (slim.json) and is still off in settings,
 * so `grug slim --plugins --undo` (or turning the plugin back on in settings) brings it back.
 */
import * as path from 'node:path';
import { loadConfig, paths, readJson, writeJsonAtomic } from './config.js';
import { loadSlimState, settingsFile, SLIM_MODE } from './slim.js';
import { deferPlan } from './tooluse.js';

export interface AppSlim {
  /** Plugin names (no @marketplace) whose tools and listing lines go. */
  plugins: string[];
  /** Skills listed by name only (their description line is cut). */
  skills: string[];
}

export function appSlim(): AppSlim {
  const none = { plugins: [], skills: [] };
  if (!loadConfig().appSlim?.enabled) return none;
  const st = loadSlimState();
  const s = readJson<any>(settingsFile());
  if (!s.ok) return none;
  const enabled = s.value?.enabledPlugins && typeof s.value.enabledPlugins === 'object' ? s.value.enabledPlugins : {};
  const over = s.value?.skillOverrides && typeof s.value.skillOverrides === 'object' ? s.value.skillOverrides : {};
  const plugins = [...new Set(Object.keys(st.plugins).filter((k) => enabled[k] === false).map((k) => k.replace(/@[^@]*$/, '')))]
    .filter((n) => /^[\w.-]+$/.test(n))
    .sort();
  const skills = st.hidden.filter((n) => over[n] === SLIM_MODE && !plugins.includes(n.split(':')[0])).sort();
  return { plugins, skills };
}

/** appSlim() plus the tools to keep behind tool search, as grug-live reads it from disk (no process to spawn). */
export interface AppSlimFile extends AppSlim {
  tools: string[];
  at: number;
}

export const appSlimFile = () => path.join(paths.home(), 'app-slim.json');

/** Never throws and never scans transcripts: the plugin and `grug app-slim` wait on it. */
export function writeAppSlim(now = Date.now()): AppSlimFile {
  const out: AppSlimFile = { plugins: [], skills: [], tools: [], at: now };
  try {
    Object.assign(out, appSlim());
  } catch {
    /* nothing hidden */
  }
  try {
    // deferPlan gates on the config itself, and then also forgets the plan it stored
    out.tools = deferPlan({ save: true, now }).tools;
  } catch {
    /* every tool stays loaded */
  }
  try {
    writeJsonAtomic(appSlimFile(), out);
  } catch {
    /* read-only home: the answer still goes to the caller */
  }
  return out;
}
