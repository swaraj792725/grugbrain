import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { useSandbox } from './helpers/sandbox.js';
import { pruneAll } from '../src/prune.js';
import * as bridge from '../src/bridge.js';
import { maintain } from '../src/memory/maintain.js';
import { meterTranscript } from '../src/meter.js';
import { offSince } from '../src/pluginslim.js';

const DAY = 24 * 3600_000;
const BUDGET = 10 * 60_000; // never the limit on a loaded machine
const sha = (p: string, n: number) => createHash('sha1').update(path.resolve(p)).digest('hex').slice(0, n);

describe('disk housekeeping', () => {
  const sb = useSandbox();
  const grug = (...p: string[]) => path.join(sb.dir(), '.grug', ...p);
  const put = (file: string, body = 'x', ageDays = 0) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const t = (Date.now() - ageDays * DAY) / 1000;
    fs.utimesSync(file, t, t);
    return file;
  };
  const has = (f: string) => fs.existsSync(f);
  const transcript = (name: string) => path.join(sb.dir(), '.claude', 'projects', '-p', name);

  it('full outputs and frame sheets: a week, then oldest first above 20 MB', () => {
    const old = put(grug('cache', 'outputs', 'grug-out-old.txt'), 'x', 8);
    const fresh = put(grug('cache', 'outputs', 'grug-out-new.txt'), 'x', 1);
    const sheet = put(grug('cache', 'media', 'frames-old.jpg'), 'x', 90);
    const big = 'x'.repeat(11 * 1024 * 1024);
    const first = put(grug('cache', 'media', 'frames-a.jpg'), big, 3);
    const second = put(grug('cache', 'media', 'frames-b.jpg'), big, 2);
    const r = pruneAll(Date.now(), BUDGET);
    expect([old, fresh, sheet, first, second].map(has)).toEqual([false, true, false, false, true]);
    expect(r.by).toEqual({ outputs: 1, media: 2 });
    expect(r.removed).toBe(3);
  });

  it('history caches go only when their transcript is gone', () => {
    const live = put(transcript('live.jsonl'));
    const sub = put(transcript(path.join('s', 'subagents', 'agent-1.jsonl')));
    const foreign = put(grug('foreign', 'codex-a.jsonl'));
    const archived = put(grug('archive', '-p', 'gone.jsonl'));
    const kept = [live, sub, foreign, archived].map((f) => put(grug('cache', 'history', `${sha(f, 16)}.json`), '{}', 90));
    const orphan = put(grug('cache', 'history', `${sha(transcript('deleted.jsonl'), 16)}.json`), '{}', 2);
    const justNow = put(grug('cache', 'history', `${sha(transcript('other.jsonl'), 16)}.json`), '{}');
    pruneAll(Date.now(), BUDGET);
    expect(kept.map(has)).toEqual([true, true, true, true]);
    expect([orphan, justNow].map(has)).toEqual([false, true]);
  });

  it('code graphs of missing folders or a month old go, with their refresh markers', () => {
    const root = path.join(sb.dir(), 'repo "x"');
    fs.mkdirSync(root);
    const idx = (name: string, r: string, age = 0) => put(grug('cache', 'graph', `${name}.json`), JSON.stringify({ v: 1, root: r, built: 0, files: [] }), age);
    const live = idx('live', root);
    const gone = idx('gone', path.join(sb.dir(), 'no-such'));
    const marker = put(grug('cache', 'graph', 'gone.refresh'));
    const stale = idx('stale', root, 31);
    pruneAll(Date.now(), BUDGET);
    expect([live, gone, marker, stale].map(has)).toEqual([true, false, false, false]);
  });

  it('logs over 1 MB are copied to .1 and emptied in place', () => {
    const body = 'l'.repeat(2 * 1024 * 1024);
    const warm = put(grug('logs', 'warm.log'), body);
    const small = put(grug('logs', 'daemon.log'), 'small');
    const inode = fs.statSync(warm).ino;
    pruneAll(Date.now(), BUDGET);
    expect(fs.statSync(warm).size).toBe(0);
    expect(fs.statSync(warm).ino).toBe(inode);
    expect(fs.readFileSync(`${warm}.1`, 'utf8')).toBe(body);
    expect(fs.readFileSync(small, 'utf8')).toBe('small');
    expect(has(`${small}.1`)).toBe(false);
  });

  it('backups keep a week, the newest 10 and the oldest; hand-named files stay', () => {
    const now = Date.now();
    const name = (days: number) => `settings.json.${new Date(now - days * DAY).toISOString().replace(/[:.]/g, '-')}.bak`;
    const ages = [1, 2, ...Array.from({ length: 28 }, (_, i) => 10 + i)];
    // switched off 2 days ago: every older backup has the plugin on
    for (const d of ages) put(grug('backups', name(d)), JSON.stringify({ enabledPlugins: { 'a@synced': d < 2 ? false : true } }));
    const hand = put(grug('backups', 'settings.json.before-grug.bak'), '{}', 400);
    const before = offSince(['a@synced'], grug('backups'));
    pruneAll(now, BUDGET);
    const left = fs.readdirSync(grug('backups')).sort();
    expect(left).toEqual([...ages.slice(0, 10).map(name), name(37), path.basename(hand)].sort());
    expect(offSince(['a@synced'], grug('backups'))).toEqual(before);
  });

  it('a foreign conversation goes whole, and only when all of it is two months old', () => {
    const group = (sid: string, ages: number[]) => ['.jsonl', '.state.json', '.meta.json', '.notes.json'].map((s, i) => put(grug('foreign', `codex-${sid}${s}`), 'x', ages[i]));
    const old = group('old.1', [61, 61, 70, 90]);
    const part = group('part', [90, 90, 90, 1]);
    pruneAll(Date.now(), BUDGET);
    expect(old.map(has)).toEqual([false, false, false, false]);
    expect(part.map(has)).toEqual([true, true, true, true]);
  });

  it('meter state goes only for a deleted transcript, so nothing is recorded twice', () => {
    const reply = { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 5 } } };
    const live = put(transcript('live.jsonl'), JSON.stringify(reply) + '\n');
    expect(meterTranscript('s', live).recorded).toBe(1);
    const state = grug('meter', `${sha(live, 20)}.json`);
    put(state, fs.readFileSync(state, 'utf8'), 90);
    const orphan = put(grug('meter', `${sha(transcript('deleted.jsonl'), 20)}.json`), '{}', 31);
    const recent = put(grug('meter', `${sha(transcript('recent.jsonl'), 20)}.json`), '{}', 29);
    pruneAll(Date.now(), BUDGET);
    expect([state, orphan, recent].map(has)).toEqual([true, false, true]);
    expect(meterTranscript('s', live).recorded).toBe(0);
  });

  it('with no projects folder to list, meter and history files stay', () => {
    const meter = put(grug('meter', `${sha('/a.jsonl', 20)}.json`), '{}', 90);
    const hist = put(grug('cache', 'history', `${sha('/a.jsonl', 16)}.json`), '{}', 90);
    pruneAll(Date.now(), BUDGET);
    expect([meter, hist].map(has)).toEqual([true, true]);
  });

  it('never follows a symlink out of grug home', () => {
    const outside = put(path.join(sb.dir(), 'mine', 'keep.txt'), 'x', 90);
    fs.mkdirSync(grug('cache'), { recursive: true });
    fs.symlinkSync(path.dirname(outside), grug('cache', 'outputs'));
    fs.mkdirSync(grug('bridge'), { recursive: true });
    fs.symlinkSync(path.dirname(outside), grug('bridge', 'sessions'));
    fs.mkdirSync(grug('cache', 'media'), { recursive: true });
    fs.symlinkSync(outside, grug('cache', 'media', 'link.jpg'));
    pruneAll(Date.now() + 100 * DAY, BUDGET);
    expect(has(outside)).toBe(true);
  });

  it('history and graph caches: a total size cap, oldest first', () => {
    // sparse files: the size counts, the disk and the clock are spared
    const sized = (f: string, mb: number, age: number) => {
      put(f, '', age);
      fs.truncateSync(f, mb * 1024 * 1024);
      const t = (Date.now() - age * DAY) / 1000;
      fs.utimesSync(f, t, t);
      return f;
    };
    const archived = (n: string) => put(grug('archive', '-p', `${n}.jsonl`));
    const hist = [3, 2, 1].map((age) => sized(grug('cache', 'history', `${sha(archived(`s${age}`), 16)}.json`), 60, age));
    const graph = [3, 2, 1].map((age) => sized(grug('cache', 'graph', `p${age}.json`), 25, age));
    const marker = put(grug('cache', 'graph', 'p3.refresh'));
    pruneAll(Date.now(), BUDGET);
    expect(hist.map(has)).toEqual([false, true, true]);
    expect(graph.map(has)).toEqual([false, true, true]);
    expect(has(marker)).toBe(false);
  });

  it('old heartbeats drain even when the rules before used up the time', () => {
    for (let i = 0; i < 80; i++) put(grug('bridge', 'sessions', `dead-${i}.json`), '{}', 3);
    const live = put(grug('bridge', 'sessions', 'live.json'), '{}');
    expect(pruneAll(Date.now(), 0).by.bridge).toBeGreaterThan(25);
    expect(has(live)).toBe(true);
  });

  it('out of time: a batch goes now, the rest next run', () => {
    for (let i = 0; i < 80; i++) put(grug('cache', 'outputs', `grug-out-${i}.txt`), 'x', 8);
    expect(pruneAll(Date.now(), 0).removed).toBe(25);
    expect(pruneAll(Date.now(), BUDGET).removed).toBe(55);
  });

  it('maintain prunes, at most once an hour unless forced', () => {
    const beat = () => put(grug('bridge', 'sessions', 'dead.json'), '{}', 3);
    let f = beat();
    maintain();
    expect(has(f)).toBe(false);
    f = beat();
    maintain();
    expect(has(f)).toBe(true);
    const stamp = (Date.now() - 2 * 3600_000) / 1000;
    fs.utimesSync(grug('prune-last'), stamp, stamp);
    maintain();
    expect(has(f)).toBe(false);
    f = beat();
    maintain({ force: true });
    expect(has(f)).toBe(false);
  });

  it('live sessions are picked by file time before any file is read', () => {
    const now = Date.now();
    const beat = (sid: string, ageDays: number) => put(grug('bridge', 'sessions', `${sid}.json`), JSON.stringify({ sid, cwd: '/p', seen: now }), ageDays);
    beat('live', 0);
    beat('dead', 3); // its `seen` would pass: only the file time rules it out
    expect(bridge.liveSessions(now).map((s) => s.sid)).toEqual(['live']);
  });

  it('cleanup stops at its deadline', () => {
    for (let i = 0; i < 60; i++) put(grug('bridge', 'sessions', `s${i}.json`), '{}', 3);
    expect(bridge.cleanup(Date.now(), 0).removed).toBe(24);
    expect(bridge.cleanup().removed).toBe(36);
  });

  it('a failed submit counts as not delivered, up to three tries', () => {
    bridge.heartbeat({ sid: 's1', cwd: '/p', seen: Date.now() });
    const sent = bridge.sendToCode('', 'do it');
    if (!('msg' in sent)) throw new Error('not sent');
    const failed = (tries: number) => put(grug('bridge', 'delivered', `${sent.msg.id}.json`), JSON.stringify({ id: sent.msg.id, sid: '', failed: true, tries }));
    failed(1);
    expect(bridge.pendingFor('s1').map((m) => m.id)).toEqual([sent.msg.id]);
    expect(bridge.outstanding()[0].delivered).toBe(false);
    expect(bridge.recordReplies('s1', '/p', 'unrelated reply')).toBe(0);
    failed(bridge.MAX_TRIES);
    expect(bridge.pendingFor('s1')).toEqual([]);
    bridge.markDelivered(sent.msg, 'turn');
    expect(bridge.outstanding()[0].delivered).toBe(true);
  });
});
