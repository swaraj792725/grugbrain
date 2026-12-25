import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { defaultConfig, paths } from '../src/config.js';
import {
  addNote, appendBuffer, consolidate, extractNotes, ingestSession, isJunkNote, loadMemory, loadNoteIndex, MemoryDB, MemNode,
  parseRemember, projectKey, REMEMBER_RE, saveMemory
} from '../src/memory/store.js';
import { buildBrief, recall } from '../src/memory/brief.js';
import { exportVault } from '../src/memory/vault.js';
import { renderGraphHtml } from '../src/memory/graphhtml.js';
import { conventionHint } from '../src/conventions.js';
import { extractFacts } from '../src/facts.js';
import { buildGraphIndex, GRAPH_FIRST, loadGraphIndex, relevantCode } from '../src/graph.js';
import { historyHits, projectTranscriptDir, searchHistory } from '../src/history.js';
import { archiveDir, archiveSession } from '../src/archive.js';
import { autoRecall } from '../src/recall.js';
import { queryTerms } from '../src/relevance.js';
import { useSandbox } from './helpers/sandbox.js';

const empty = (): MemoryDB => ({ version: 1, nodes: {}, edges: {} });
const notes = (db: MemoryDB) => Object.values(db.nodes).filter((n) => n.type === 'note');
const node = (id: string, type: MemNode['type'], label: string, project = 'p~1'): MemNode => ({ id, type, label, project, created: 1e12, updated: 1e12, weight: 1, touches: 0 });

describe('memory-1: the newer wording of a note wins', () => {
  useSandbox();
  const always = 'always use npm publish for releases in this repo';
  const never = 'never use npm publish for releases in this repo';

  it('takes a newer shorter or equal-length text, ignores an older one', () => {
    for (const [a, b] of [[always, never], ['the dev server listens on port 3000', 'the dev server listens on port 4000']]) {
      const db = empty();
      addNote(db, 'p', a, 1000, { pinned: true });
      addNote(db, 'p', b, 2000, { pinned: true });
      addNote(db, 'p', a, 1500, { pinned: true }); // re-ingest of an older session
      expect(notes(db).map((n) => n.label)).toEqual([b]);
    }
  });

  it('a manual pin is rewritten only by another remember, and a remember clears auto', () => {
    const db = empty();
    addNote(db, 'p', always, 1000, { pinned: true });
    addNote(db, 'p', never, 2000, { kind: 'preference', pinned: true, auto: true });
    expect(notes(db)[0].label).toBe(always);
    const db2 = empty();
    addNote(db2, 'p', always, 1000, { pinned: true, auto: true });
    addNote(db2, 'p', never, 2000, { pinned: true });
    expect(notes(db2)[0]).toMatchObject({ label: never, data: { pinned: true, auto: false } });
  });

  it('consolidate keeps the newer label, or the manual pin', () => {
    const cfg = defaultConfig().memory;
    const run = (aData: any, bData: any) => {
      const db = empty();
      db.nodes.a = { ...node('a', 'note', always), updated: Date.now() - 2000, data: aData };
      db.nodes.b = { ...node('b', 'note', never), updated: Date.now() - 1000, data: bData };
      consolidate(db, cfg);
      return notes(db);
    };
    expect(run({}, {}).map((n) => n.label)).toEqual([never]);
    expect(run({ pinned: true }, {})[0].label).toBe(always);
    expect(run({}, { pinned: true, auto: true })[0].data).toMatchObject({ pinned: true, auto: true });
  });
});

describe('memory-6 / hooks-1: what counts as remember', () => {
  const sb = useSandbox();
  const plain = ['Note that the tests are flaky, rerun them', 'remember when we changed the auth flow? why did it break', 'grug remembers everything I type, why?'];

  it('needs the colon or "grug remember"', () => {
    for (const p of plain) {
      expect(parseRemember(p)).toBeNull();
      expect(REMEMBER_RE.test(p)).toBe(false);
    }
    expect(parseRemember('remember: deploy with fly.io')).toBe('deploy with fly.io');
    expect(parseRemember('grug remember deploy with fly.io')).toBe('deploy with fly.io');
    expect(parseRemember('note: deploy with fly.io')).toBe('deploy with fly.io');
  });

  it('ingest pins only those, and ignores turns nobody typed', () => {
    const cwd = path.join(sb.dir(), 'proj');
    appendBuffer('s', { t: 'start', ts: 1000, cwd });
    appendBuffer('s', { t: 'prompt', ts: 1001, text: '<task-notification> note: background job finished </task-notification>' });
    for (const p of plain) appendBuffer('s', { t: 'prompt', ts: 1002, text: p });
    appendBuffer('s', { t: 'prompt', ts: 1003, text: 'remember: deploy with fly.io only' });
    const db = empty();
    const s = ingestSession(db, 's')!;
    expect(notes(db).map((n) => n.label)).toEqual(['deploy with fly.io only']);
    expect(s.label).toBe(plain[0]);
  });
});

describe('memory-7: vault file names never collide', () => {
  const sb = useSandbox();
  it('writes one file per node', () => {
    const db = empty();
    for (const n of [
      node('session:1', 'session', 'fix the login'),
      node('session:2', 'session', 'fix the login'),
      node('file:A', 'file', 'A.ts'),
      node('file:a', 'file', 'a.ts'),
      node('file:l1', 'file', 'x/'.repeat(60) + 'one.ts'),
      node('file:l2', 'file', 'x/'.repeat(60) + 'two.ts')
    ])
      db.nodes[n.id] = n;
    const r = exportVault(db, path.join(sb.dir(), 'v'));
    const files = (fs.readdirSync(r.dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.md'));
    expect(r.written).toBe(7);
    expect(files.length).toBe(7);
  });
});

describe('memory-8: graph.html stays small', () => {
  useSandbox();
  it('keeps hubs plus the best 800 and no dangling edge', () => {
    const db = empty();
    db.nodes['project:p'] = node('project:p', 'project', 'p');
    db.nodes.d = node('d', 'digest', 'p 2026-01');
    for (let i = 0; i < 3000; i++) {
      db.nodes[`f${i}`] = node(`f${i}`, 'file', `f${i}.ts`);
      db.edges[`f${i}|project:p`] = { a: `f${i}`, b: 'project:p', w: 1 };
    }
    const data = JSON.parse(renderGraphHtml(db, 14).match(/const D=(.*);\n/)![1]);
    const ids = new Set(data.nodes.map((n: any) => n.id));
    expect(ids.size).toBe(802);
    expect(data.total).toBe(3002);
    expect(data.edges.length).toBe(800);
    expect(data.edges.every((e: any) => ids.has(e[0]) && ids.has(e[1]))).toBe(true);
  });
});

describe('hooks-5: edit notes come from the index', () => {
  const sb = useSandbox();
  const cfg = defaultConfig();
  const setup = () => {
    const cwd = path.join(sb.dir(), 'proj');
    const db = empty();
    addNote(db, projectKey(cwd), 'config.ts changes need the validator updated too', 1000, { pinned: true });
    addNote(db, projectKey(cwd), 'an ordinary unpinned note about config.ts wording', 1000);
    saveMemory(db);
    return { cwd, db, hint: (sid: string) => conventionHint(cfg, sid, cwd, path.join(cwd, 'src/config.ts'), 5) };
  };

  it('does not parse memory.json when the index matches', () => {
    const { hint } = setup();
    const at = new Date(1700000000000);
    fs.utimesSync(paths.memory(), at, at);
    expect(loadNoteIndex()).toHaveLength(1); // rebuilt for the new time
    fs.writeFileSync(paths.memory(), 'x'.repeat(fs.statSync(paths.memory()).size));
    fs.utimesSync(paths.memory(), at, at);
    expect(hint('a')).toContain('validator');
  });

  it('sees a memory.json written without the index', () => {
    const { db, cwd, hint } = setup();
    addNote(db, projectKey(cwd), 'never hand edit config.ts defaults without a migration', 2000, { pinned: true });
    fs.writeFileSync(paths.memory(), JSON.stringify(db));
    expect(hint('b')).toContain('migration');
  });
});

describe('lead-3 / x-memory-2: generated turns are not the user', () => {
  const sb = useSandbox();
  const entry = (type: string, content: any, extra: object = {}) => JSON.stringify({ type, timestamp: '2026-01-01T00:00:00Z', message: { role: type, content }, ...extra });
  const facts = (lines: string[]) => {
    const t = path.join(sb.dir(), 't.jsonl');
    fs.writeFileSync(t, lines.join('\n') + '\n');
    return extractFacts(t).map((f) => f.text);
  };

  it('takes no preference from summaries, notices or hook feedback', () => {
    const texts = facts([
      entry('user', "Summary of the work:\nDon't push yet, the user wants to review.", { isCompactSummary: true }),
      entry('user', 'Task finished.\nDo not merge the branch before review.', { origin: { kind: 'task-notification' } }),
      entry('user', '<ci-monitor-event>\nNever rerun the failed job by hand.\n</ci-monitor-event>'),
      entry('user', 'Stop hook feedback:\nAlways run the checks before stopping.'),
      entry('user', "Stop: [h('Stop', 120)]"),
      entry('user', [{ type: 'text', text: '<system-reminder>\nAlways be brief in answers.\n</system-reminder>' }, { type: 'text', text: 'never push to main without asking' }])
    ]);
    expect(texts).toEqual(['User preference: never push to main without asking']);
  });

  it('stores a command without pipes, redirects or ; chains', () => {
    const run = (id: string, command: string) => [
      entry('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]),
      entry('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])
    ];
    const texts = facts([...run('1', 'npm test -- -t "a|b" 2>&1 | tail -5'), ...run('2', 'npm run build; echo done')]);
    expect(texts).toEqual(['Command that works here: `npm test -- -t "a|b"`']);
  });

  it('hides stored code-like preferences from brief and recall', () => {
    const junk = "User preference: Stop: [h('Stop', 120)]";
    expect(isJunkNote({ label: junk, data: { pinned: true, auto: true } })).toBe(true);
    expect(isJunkNote({ label: "User preference: never call fetch('/x') directly" })).toBe(false);
    const db = empty();
    addNote(db, 'p', junk, Date.now(), { kind: 'preference' });
    expect(buildBrief(db, 'p', 500, 14).text).not.toContain('h(');
    expect(recall(db, 'p', 'why does the Stop preference hook time out', 500, 14).text).not.toContain('h(');
  });

  it('does not keep passing state as a note', () => {
    expect(extractNotes("The pull request isn't merged yet because review is pending.")).toEqual([]);
    expect(extractNotes('The release failed because the tag was never pushed to origin.')).toHaveLength(1);
  });

  it('round-trips an empty memory', () => {
    expect(loadMemory().nodes).toEqual({});
    expect(loadNoteIndex()).toEqual([]);
  });
});

function repo(home: string, files: Record<string, string>): string {
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
  for (const [rel, code] of Object.entries(files)) fs.writeFileSync(path.join(cwd, rel), code);
  return cwd;
}

function transcript(cwd: string, name: string, entries: object[]): string {
  const dir = projectTranscriptDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

const said = (type: 'user' | 'assistant', text: string, extra: object = {}) => ({ type, timestamp: new Date().toISOString(), message: { role: type, content: [{ type: 'text', text }] }, ...extra });

describe('memory-4 / x-housekeeping-3: the graph cache', () => {
  const sb = useSandbox();

  it('is compact, keeps up to 32 relative imports and records the extractor version', () => {
    const imports = Array.from({ length: 40 }, (_, i) => `import './m${i}';`).join('\n');
    const cwd = repo(sb.dir(), { 'src/hub.ts': `${imports}\nimport 'node:fs';\n` });
    buildGraphIndex(cwd);
    const g = loadGraphIndex(cwd)!;
    expect(g.x).toBe(1);
    expect(g.files.find((f) => f.rel === 'src/hub.ts')!.imports).toHaveLength(32);
    const dir = path.join(paths.cache(), 'graph');
    const file = fs.readdirSync(dir).find((f) => f.endsWith('.json'))!;
    expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain('\n');
  });

  it('review: a rebuild reads only the files that changed', () => {
    const cwd = repo(sb.dir(), { 'src/a.ts': 'export function alpha() {}\n', 'src/b.ts': 'export function beta() {}\n' });
    buildGraphIndex(cwd);
    // Mark the cached entries: a reused one keeps the mark, a file read again shows its real symbols.
    const dir = path.join(paths.cache(), 'graph');
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json'))!);
    const g = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const f of g.files) f.symbols = ['fromCache'];
    fs.writeFileSync(file, JSON.stringify(g));
    fs.writeFileSync(path.join(cwd, 'src/b.ts'), 'export function betaTwo() {}\nexport const more = 1;\n');
    const next = buildGraphIndex(cwd)!;
    expect(next.files.find((f) => f.rel === 'src/a.ts')!.symbols).toEqual(['fromCache']);
    expect(next.files.find((f) => f.rel === 'src/b.ts')!.symbols).toContain('betaTwo()');
  });
});

describe('memory-5: symbol names match as whole compound identifiers only', () => {
  const sb = useSandbox();
  const hints = (cwd: string, prompt: string) => relevantCode(cwd, queryTerms(prompt), prompt.toLowerCase()).map((h) => h.line).join('\n');

  it('does not find start() inside "restart", still finds createOrder()', () => {
    const cwd = repo(sb.dir(), { 'src/init.ts': 'export function start() {\n  return 1;\n}\n', 'src/shop.ts': 'export function createOrder() {\n  return 2;\n}\n' });
    buildGraphIndex(cwd);
    expect(hints(cwd, 'restart init on the laptop')).not.toContain('start()');
    expect(hints(cwd, 'why does createOrder fail')).toContain('createOrder()');
    expect(hints(cwd, 'why does recreateOrderly fail')).not.toContain('createOrder()');
  });
});

describe('hooks-13: the start rule names no MCP tool', () => {
  it('has no outline sentence', () => expect(GRAPH_FIRST).not.toMatch(/outline|grugbrain/));
});

describe('lead-3: turns nobody typed', () => {
  const sb = useSandbox();
  const entries = [
    said('user', "This session is being continued from a previous conversation. Don't push the zebrafish release yet.", { isCompactSummary: true }),
    said('user', '<task-notification>\n<summary>zebrafish build finished</summary>\n</task-notification>'),
    said('user', 'zebrafish agent finished its run', { origin: { kind: 'task-notification' } }),
    said('user', 'Stop hook feedback: zebrafish tests did not run'),
    said('user', 'please check the zebrafish release notes')
  ];
  const whos = (cwd: string) => historyHits(cwd, 'zebrafish release').hits.map((h) => `${h.item.who}: ${h.item.text.slice(0, 20)}`).sort();
  const expected = ['summary: This session is bein', 'you: please check the zeb'];

  it('history drops notices and calls a summary a summary', () => {
    const cwd = repo(sb.dir(), {});
    transcript(cwd, 'a.jsonl', entries);
    expect(whos(cwd)).toEqual(expected);
    expect(searchHistory(cwd, 'zebrafish release')).not.toContain('you: This session');
  });

  it('filters items already in an older cache', () => {
    const cwd = repo(sb.dir(), {});
    const file = transcript(cwd, 'a.jsonl', entries);
    historyHits(cwd, 'zebrafish release');
    const dir = path.join(paths.cache(), 'history');
    const cache = path.join(dir, fs.readdirSync(dir)[0]);
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    c.items = [entries[0], entries[1], entries[3], entries[4]].map((e: any) => ({ ts: Date.now(), who: 'you', text: e.message.content[0].text }));
    fs.writeFileSync(cache, JSON.stringify(c));
    expect(fs.existsSync(file)).toBe(true);
    expect(whos(cwd)).toEqual(expected);
  });

  it('the archive keeps only what was typed', () => {
    const cwd = repo(sb.dir(), {});
    const file = transcript(cwd, 'a.jsonl', entries);
    expect(archiveSession(cwd, 's1', file)).toBe(1);
    expect(fs.readFileSync(path.join(archiveDir(cwd), 's1.jsonl'), 'utf8')).toContain('please check');
  });

  it('auto-recall leaves a stored junk preference out', () => {
    const cwd = repo(sb.dir(), {});
    const db = empty();
    addNote(db, projectKey(cwd), "User preference: zebrafish: [h('zebrafish', 120)]", Date.now(), { kind: 'preference' });
    addNote(db, projectKey(cwd), 'the zebrafish release goes out on Fridays', Date.now(), { kind: 'decision' });
    for (const filler of ['the cart total rounds to cents', 'logins use argon hashes', 'the worker retries three times']) addNote(db, projectKey(cwd), filler, Date.now(), { kind: 'decision' });
    saveMemory(db);
    const r = autoRecall({ cfg: defaultConfig(), sessionId: 'j', cwd, prompt: 'why is the zebrafish release scheduled for Fridays' });
    expect(r?.text).toContain('Fridays');
    expect(r?.text).not.toContain('h(');
  });
});

describe('x-memory-3: a hook loads a bounded amount of cached history', () => {
  const sb = useSandbox();

  it('stops at the byte cap, newest first; the history tool reads everything', () => {
    const cwd = repo(sb.dir(), {});
    const old = transcript(cwd, 'old.jsonl', [said('user', 'the zebrafish decision from long ago')]);
    fs.utimesSync(old, new Date(1e12), new Date(1e12));
    transcript(cwd, 'new.jsonl', [said('user', 'the zebrafish question from today')]);
    expect(historyHits(cwd, 'zebrafish').hits).toHaveLength(2); // fills the caches
    const capped = historyHits(cwd, 'zebrafish', { budgetMs: 60_000, cacheBytes: 1 });
    expect(capped.partial).toBe(true);
    expect(capped.hits.map((h) => h.item.text)).toEqual(['the zebrafish question from today']);
    expect(historyHits(cwd, 'zebrafish', { cacheBytes: 1 }).hits).toHaveLength(2);
  });
});
