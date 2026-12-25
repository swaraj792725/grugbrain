import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { appSlimFile, writeAppSlim } from '../src/appslim.js';
import { paths, saveConfig } from '../src/config.js';
import { toolUpkeep } from '../src/memory/maintain.js';
import { stillLoaded } from '../src/pluginslim.js';

const sb = useSandbox();
const put = (file: string, rows: unknown[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
};
const settings = (v: unknown) => put(path.join(sb.dir(), '.claude', 'settings.json'), [v]);
const slimState = (v: unknown) => put(path.join(paths.home(), 'slim.json'), [v]);
const transcript = () => path.join(sb.dir(), '.claude', 'projects', '-p', 'a.jsonl');
const listing = (content: string, isInitial = true) => ({ type: 'attachment', timestamp: new Date().toISOString(), attachment: { type: 'skill_listing', isInitial, content } });
const at = (ms: number, row: object) => ({ ...row, timestamp: new Date(Date.now() + ms).toISOString() });
const filler = (mb: number) => Array.from({ length: mb * 10 }, () => JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), text: 'z'.repeat(100 * 1024) }));

describe('app-slim.json upkeep', () => {
  it('drops a plugin turned back on, also with tool placement off', () => {
    saveConfig({ appSlim: { enabled: true, tools: false } } as any);
    slimState({ hidden: [], plugins: { 'p@synced': null } });
    settings({ enabledPlugins: { 'p@synced': false } });
    writeAppSlim();
    const plugins = () => JSON.parse(fs.readFileSync(appSlimFile(), 'utf8')).plugins;
    expect(plugins()).toEqual(['p']);
    settings({ enabledPlugins: { 'p@synced': true } });
    toolUpkeep();
    expect(plugins()).toEqual([]);
  });
});

describe('what still loads', () => {
  const hidden = () => {
    slimState({ hidden: ['q:x', 'q:y'], plugins: {} });
    settings({ skillOverrides: { 'q:x': 'name-only', 'q:y': 'name-only' } });
  };
  const described = () => {
    const d = new Set<string>();
    stillLoaded(3, d);
    return [...d].sort();
  };

  it('a delta listing adds to the full one and does not replace it', () => {
    hidden();
    put(transcript(), [listing('- q:x: does things\n- q:y: more'), listing('- z:new: other\n- q:y', false)]);
    expect(described()).toEqual(['q:x']);
  });

  it('a chat with only a later delta does not outrank a chat with a full listing', () => {
    hidden();
    put(transcript(), [listing('- q:x: does things')]);
    put(path.join(path.dirname(transcript()), 'b.jsonl'), [at(60_000, listing('- z:n: other', false))]);
    expect(described()).toEqual(['q:x']);
  });

  it('nor when its own full listing is from before the switch', () => {
    hidden();
    const backup = new Date(Date.now() - 3600_000).toISOString().replace(/[:.]/g, '-');
    put(path.join(paths.backups(), `settings.json.${backup}.bak`), [{}]);
    put(transcript(), [listing('- q:x: does things')]);
    put(path.join(path.dirname(transcript()), 'b.jsonl'), [at(-7200_000, listing('- q:y: more')), at(60_000, listing('- z:n: other', false))]);
    expect(described()).toEqual(['q:x']);
  });

  it('a delta that lists a skill without its description takes it off the chat own full listing', () => {
    hidden();
    put(transcript(), [listing('- q:x: does things'), listing('- q:x', false)]);
    expect(described()).toEqual([]);
  });

  it('a later full listing still replaces the earlier one', () => {
    hidden();
    put(transcript(), [listing('- q:x: does things'), listing('- q:x\n- q:y')]);
    expect(described()).toEqual([]);
  });

  it('finds a listing in the middle of a long chat', () => {
    hidden();
    put(transcript(), [...filler(3), listing('- q:x: does things'), ...filler(3)]);
    expect(described()).toEqual(['q:x']);
  });

  it('finds a switched-off plugin listed only in the middle of a long chat', () => {
    const synced = path.join(sb.dir(), '.claude', 'plugins', 'synced', 'r1');
    fs.mkdirSync(path.join(synced, 'mid'), { recursive: true });
    fs.writeFileSync(path.join(synced, 'mid.meta.json'), '{}');
    settings({ enabledPlugins: { 'mid@synced': false } });
    put(transcript(), [...filler(3), { type: 'attachment', timestamp: new Date().toISOString(), attachment: { type: 'skill_listing', names: ['mid:x'], content: '' } }, ...filler(5)]);
    expect(stillLoaded().map((p) => p.name)).toEqual(['mid']);
  });
});
