import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { runHook } from '../src/hooks.js';
import { buildHandoff, meaningfulCommands } from '../src/handoff.js';
import { addNote, appendBuffer, commandOf, extractNotes, isJunkNote, loadMemory, readBuffer, statesCause, statesDecision } from '../src/memory/store.js';
import { buildBrief } from '../src/memory/brief.js';
import { isResumePrompt, isTrivialPrompt } from '../src/relevance.js';
import { isSynthetic, typedText } from '../src/synthetic.js';

const NOTE = '<system-reminder>\n"Auto-fix pull requests" is enabled for this session. Never poll CI yourself.\n</system-reminder>';
const BIG = 'Make the importer handle quoted commas, keep the header row, and add tests for both cases before you touch the exporter.';

describe('typed text behind the app notes', () => {
  it('takes the app notes off a typed message, in one text or in blocks of their own', () => {
    expect(typedText(`${NOTE}\n${BIG}`)).toBe(BIG);
    expect(typedText(`${NOTE}\n${NOTE}\n\n${BIG}\n${NOTE}`)).toBe(BIG);
    expect(typedText([{ type: 'text', text: NOTE }, { type: 'text', text: BIG }])).toBe(BIG);
    expect(typedText([{ type: 'text', text: BIG }, { type: 'image', source: {} }, { type: 'text', text: NOTE }])).toBe(BIG);
    expect(typedText(BIG)).toBe(BIG);
  });

  it('leaves nothing when nobody typed anything', () => {
    expect(typedText(NOTE)).toBe('');
    expect(typedText([{ type: 'text', text: NOTE }, { type: 'text', text: '<bash-input>grug update</bash-input><bash-stdout>ok</bash-stdout>' }])).toBe('');
    expect(typedText([{ type: 'text', text: '[Request interrupted by user]' }])).toBe('');
    expect(typedText(undefined)).toBe('');
    // an unclosed note is still a system turn
    expect(isSynthetic(typedText('<system-reminder> The session "X" finished a turn.'))).toBe(true);
  });

  it('keeps a note the user quotes in the middle of a message', () => {
    const quoted = `Why does the app send this?\n${NOTE}\nIt costs tokens every turn.`;
    expect(typedText(quoted)).toBe(quoted);
  });
});

describe('resume messages', () => {
  it('knows the message the app writes after a usage limit', () => {
    const app = 'I hit my usage limit while you were working, but it has reset now. Please continue from where you left off.';
    expect(isResumePrompt(app)).toBe(true);
    expect(isTrivialPrompt(app)).toBe(true);
    expect(isResumePrompt('please pick up where you left off')).toBe(true);
    expect(isResumePrompt('carry on from where we stopped')).toBe(true);
  });

  it('does not take a real request for one', () => {
    expect(isResumePrompt('continue the migration by moving the users table to the new schema')).toBe(false);
    expect(isResumePrompt('where did we leave the release notes?')).toBe(false);
    expect(isResumePrompt(`Continue from where you left off, but first ${'rewrite the parser so it streams rows instead of loading the file, '.repeat(3)}then go on.`)).toBe(false);
  });
});

describe('handoff goal', () => {
  const sb = useSandbox('grug-handoff-');
  const cwd = () => {
    const d = path.join(sb.dir(), 'proj');
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const T0 = Date.parse('2026-12-20T10:00:00.000Z');
  const at = (min: number) => new Date(T0 + min * 60000).toISOString();
  const user = (min: number, content: any, extra: object = {}) => JSON.stringify({ type: 'user', timestamp: at(min), message: { role: 'user', content }, ...extra });
  const reply = (min: number, text: string) => JSON.stringify({ type: 'assistant', timestamp: at(min), message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const transcript = (lines: string[]) => {
    const f = path.join(sb.dir(), 't.jsonl');
    fs.writeFileSync(f, lines.join('\n') + '\n');
    return f;
  };

  it('the prompt hook records the typed part and treats it as a real prompt', async () => {
    await runHook('user-prompt', { session_id: 's1', cwd: cwd(), prompt: `${NOTE}\n${BIG}` });
    const prompts = readBuffer('s1').filter((e) => e.t === 'prompt') as Array<{ text: string }>;
    expect(prompts.map((p) => p.text)).toEqual([BIG]);
    // a note alone opens a turn and nothing more
    await runHook('user-prompt', { session_id: 's1', cwd: cwd(), prompt: NOTE });
    expect(readBuffer('s1').filter((e) => e.t === 'prompt')).toHaveLength(1);
    expect(readBuffer('s1').filter((e) => e.t === 'turn')).toHaveLength(1);
  });

  it('finds a request the buffer holds behind an app note (older builds stored it that way)', () => {
    appendBuffer('s2', { t: 'prompt', ts: T0, text: `${NOTE}\n${BIG}` });
    const h = buildHandoff('s2', transcript([reply(1, 'Reading the importer first.')]), cwd(), 1200, false)!;
    expect(h.text).toContain(`Goal: ${BIG}`);
    expect(h.text).not.toContain('system-reminder');
  });

  it('finds a request the prompt hook never saw, and does not list one message twice', () => {
    appendBuffer('s3', { t: 'prompt', ts: T0 + 1000, text: 'Add a CSV importer for the orders page with a dry-run switch' });
    const t = transcript([
      user(0, 'Add a CSV importer for the orders page with a dry-run switch'),
      reply(1, 'Importer added with a dry-run switch.'),
      // typed while a usage limit held: no hook ran
      user(30, [{ type: 'text', text: NOTE }, { type: 'text', text: BIG }]),
      user(31, [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]),
      user(32, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'),
      reply(33, 'Quoted commas handled.')
    ]);
    const h = buildHandoff('s3', t, cwd(), 1200, false)!;
    expect(h.text).toContain(`Goal: ${BIG}`);
    expect(h.text.match(/Add a CSV importer/g)).toHaveLength(1);
    expect(h.text).not.toContain('task-notification');
  });

  it('keeps the later wording of a message sent again after an edit', () => {
    const t = transcript([user(0, `${BIG} Stop there.`), user(2, `${BIG} Then run the whole suite.`), reply(3, 'On it.')]);
    const h = buildHandoff('s4', t, cwd(), 1200, false)!;
    expect(h.text).toContain('Then run the whole suite.');
    expect(h.text).not.toContain('Stop there.');
  });

  it('a resume message is the latest message, not the goal; a short order names the larger job before it', () => {
    appendBuffer('s5', { t: 'prompt', ts: T0, text: BIG });
    appendBuffer('s5', { t: 'prompt', ts: T0 + 60 * 60000, text: 'push whats done close to the 5-hour limit' });
    appendBuffer('s5', { t: 'prompt', ts: T0 + 120 * 60000, text: 'I hit my usage limit while you were working, but it has reset now. Please continue from where you left off.' });
    const h = buildHandoff('s5', transcript([reply(61, 'Pushed the importer work.')]), cwd(), 1200, false)!;
    expect(h.text).toContain('Goal: push whats done close to the 5-hour limit');
    expect(h.text).toContain(`The larger request before it: ${BIG}`);
    expect(h.text).toContain('Latest message: "I hit my usage limit');
    expect(h.text.match(/quoted commas/g)).toHaveLength(1);
  });

  it('a long goal stands alone', () => {
    appendBuffer('s6', { t: 'prompt', ts: T0, text: 'Rework the exporter so it streams rows and never holds the whole file in memory, please.' });
    appendBuffer('s6', { t: 'prompt', ts: T0 + 60000, text: BIG });
    const h = buildHandoff('s6', transcript([reply(2, 'Started.')]), cwd(), 1200, false)!;
    expect(h.text).toContain(`Goal: ${BIG}`);
    expect(h.text).not.toContain('The larger request before it');
  });
});

describe('recent commands', () => {
  it('skips bare setup assignments and keeps the doing part', () => {
    expect(meaningfulCommands(['S=/tmp/scratch', 'export NODE_ENV=test', 'S=/tmp/scratch && npm run build', 'S="/tmp/a b"; cd $S && npm test'])).toEqual(['npm run build', 'npm test']);
  });
});

describe('notes worth keeping', () => {
  it('keeps a stated cause, fix or rule and drops progress lines', () => {
    const kept = extractNotes(
      [
        'Status: all 386 tests pass on the fix branch.',
        'Reading them, then applying the fix batch to the hooks.',
        'Checking the full-suite result on the price-fix commit before starting the fix agents.',
        '| lims (old) | 01:16, before the fix | 01:28:50 |',
        'The fix is in the pull request, which is not merged yet, so wait.',
        'I found one real gap and fixed it in the status hook.',
        'Your doctor output shows it working because both sessions drew the band.',
        'The fix was to take the plugin name from its own plugin.json file.',
        'The parser failed because the header row was counted as data.'
      ].join('\n'),
      10
    );
    expect(kept).toEqual(['The fix was to take the plugin name from its own plugin.json file.', 'The parser failed because the header row was counted as data.']);
  });

  it('hides stored notes the old rule took from replies, and report lines stored as preferences', () => {
    const fromReply = (label: string) => ({ label, data: { sources: ['s1'] } });
    expect(isJunkNote(fromReply('Reading them, then applying the fix batch.'))).toBe(true);
    expect(isJunkNote(fromReply('Status: full checks are running because the install changed.'))).toBe(true);
    expect(isJunkNote(fromReply('grug takes a plugin name from plugin.json, because the app names folders by id.'))).toBe(false);
    expect(isJunkNote({ label: 'User preference: never used, can hide: 48 skills (data 10, design 7)', data: { kind: 'preference' } })).toBe(true);
    expect(isJunkNote({ label: 'User preference: never use em dashes in replies', data: { kind: 'preference' } })).toBe(false);
    expect(isJunkNote({ label: 'User preference: never embed secrets in tests', data: { kind: 'preference' } })).toBe(false);
    // typed with remember: stays, whatever it says
    expect(isJunkNote({ label: 'Reading them, then applying the fix batch.', data: { pinned: true } })).toBe(false);
    // decisions and causes found by the facts scan keep their own rules
    expect(isJunkNote({ label: 'We keep the server name grugbrain.', data: { kind: 'decision' } })).toBe(false);
  });
});

describe('facts worth keeping', () => {
  useSandbox('grug-facts-');

  it('tells a stated cause from a mention of the words', () => {
    expect(statesCause('Root cause: the hook reads the tail before the reply is written.')).toBe(true);
    expect(statesCause('The root cause is a stale lock file.')).toBe(true);
    expect(statesCause('Root cause: It failed because the path had a space.')).toBe(true);
    expect(statesCause('Root cause: grug-plan checks the repo, docs and root cause before the first task.')).toBe(false);
    expect(statesCause('Root cause: Confirmed root cause in the engine code.')).toBe(false);
    expect(statesCause('They plan first, test first and find the root cause.')).toBe(false);
  });

  it('tells a decision from what a program did', () => {
    expect(statesDecision('We decided to keep the server name.')).toBe(true);
    expect(statesDecision('Decision: one plan for all projects.')).toBe(true);
    expect(statesDecision('Because of that, it decided its code hints were almost never used.')).toBe(false);
    expect(isJunkNote({ label: 'Because of that, it decided its code hints were almost never used.', data: { kind: 'decision' } })).toBe(true);
    expect(isJunkNote({ label: 'Root cause: Confirmed root cause in the engine code.', data: { kind: 'cause' } })).toBe(true);
  });

  it('reads the bare command out of a stored command note', () => {
    expect(commandOf('Command that works here: `npm test 2>&1 | grep -E "Tests |FAIL"`')).toBe('npm test');
    expect(commandOf('Command that works here: `cd pkg && npx vitest run -t "a | b" | head -3`')).toBe('npx vitest run -t "a | b"');
    expect(commandOf('Command that works here: `npm run build >/dev/null 2>&1; head -20 CHANGELOG.md`')).toBe('');
    expect(commandOf('We decided to keep it.')).toBe('');
  });

  it('the notes block leads with pinned notes and facts, puts commands on one line, and leaves loose reply notes out', () => {
    const db = loadMemory();
    const now = Date.now();
    addNote(db, 'p', 'never push to main without a pull request', now, { pinned: true });
    addNote(db, 'p', 'We decided to keep one tool plan for all projects.', now, { from: 's1', kind: 'decision' });
    addNote(db, 'p', 'Root cause: the stale lock let forty upkeep runs start at once.', now, { from: 's1', kind: 'cause' });
    addNote(db, 'p', 'User preference: always run the type check before the tests', now, { from: 's1', kind: 'preference' });
    addNote(db, 'p', 'The desktop never showed my last drawing, so this needs your screenshot to confirm.', now, { from: 's1' });
    addNote(db, 'p', 'Command that works here: `npm test 2>&1 | tail -5`', now, { from: 's1', kind: 'command' });
    addNote(db, 'p', 'Command that works here: `npx tsc --noEmit -p . | head -5`', now, { from: 's2', kind: 'command' });
    const text = buildBrief(db, 'p', 600, 14, now).text;
    expect(text).toContain('- never push to main without a pull request');
    expect(text).toContain('- We decided to keep one tool plan');
    expect(text).toContain('- Root cause: the stale lock');
    expect(text).toContain('- User preference: always run the type check');
    expect(text).not.toContain('screenshot');
    expect(text.match(/that work here/g)).toHaveLength(1);
    expect(text).toMatch(/- Commands that work here: `(npm test|npx tsc --noEmit -p \.)` · `(npm test|npx tsc --noEmit -p \.)`/);
  });

  it('a thin notes block is filled with up to three reply notes', () => {
    const db = loadMemory();
    const now = Date.now();
    for (const s of ['The importer must never drop the header row because the exporter reads it.', 'Note that the queue worker always retries twice before it gives up.', 'Workaround: restart the watcher after a schema change, it caches the old one.', 'Gotcha: the staging database is wiped every night at two.'])
      addNote(db, 'q', s, now, { from: 's1' });
    const text = buildBrief(db, 'q', 600, 14, now).text;
    expect((text.match(/^- /gm) || []).length).toBe(3);
  });
});
