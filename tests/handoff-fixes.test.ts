import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { runHook } from '../src/hooks.js';
import { buildHandoff, meaningfulCommands, pendingQuestion } from '../src/handoff.js';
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
    const t = transcript([user(0, `${BIG} Stop there.`, { parentUuid: 'p1', uuid: 'a' }), user(2, `${BIG} Then run the whole suite.`, { parentUuid: 'p1', uuid: 'b' }), reply(3, 'On it.')]);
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

  it('keeps two requests that only share their opening', () => {
    const open = 'In the file src/components/reports/ReportTable.tsx please can you';
    const t = transcript([
      user(0, `${open} add a CSV export button with tests`),
      reply(5, 'Added.'),
      user(15, `${open} fix the sort order of the date column`)
    ]);
    const h = buildHandoff('r1', t, cwd(), 1200, false)!;
    expect(h.text).toContain('add a CSV export button');
    expect(h.text).toContain('fix the sort order');
  });

  const OLD = 'Change the importer so quoted commas stay inside one field and add tests for that case';
  const NEW = 'Change the parser so quoted commas stay inside one field and add specs for that case';

  it('keeps only the later wording when two words changed under the same parent', () => {
    const t = transcript([user(0, OLD, { parentUuid: 'p1', uuid: 'a' }), user(2, NEW, { parentUuid: 'p1', uuid: 'b' })]);
    const h = buildHandoff('r2', t, cwd(), 1200, false)!;
    expect(h.text).toContain('Change the parser');
    expect(h.text).not.toContain('Change the importer');
  });

  it('drops the buffer copy of an edited message and keeps a prompt the transcript lacks', () => {
    appendBuffer('r3', { t: 'prompt', ts: T0 - 60000, text: 'Write the release notes for the importer work' });
    appendBuffer('r3', { t: 'prompt', ts: T0 + 1000, text: OLD });
    appendBuffer('r3', { t: 'prompt', ts: T0 + 2 * 60000 + 1000, text: NEW });
    const t = transcript([user(0, OLD, { parentUuid: 'p1', uuid: 'a' }), user(2, NEW, { parentUuid: 'p1', uuid: 'b' })]);
    const h = buildHandoff('r3', t, cwd(), 1200, false)!;
    expect(h.text).toContain('Change the parser');
    expect(h.text).not.toContain('Change the importer');
    expect(h.text).toContain('release notes');
  });

  it('keeps two wordings when there is no parent information', () => {
    const h = buildHandoff('r4', transcript([user(0, OLD), user(2, NEW)]), cwd(), 1200, false)!;
    expect(h.text).toContain('Change the parser');
    expect(h.text).toContain('Change the importer');
  });

  it('keeps two different requests with different parents', () => {
    const t = transcript([
      user(0, 'add a test for the login page', { parentUuid: 'p1', uuid: 'a' }),
      user(2, 'add a test for the logout page', { parentUuid: 'p2', uuid: 'b' })
    ]);
    const h = buildHandoff('r5', t, cwd(), 1200, false)!;
    expect(h.text).toContain('add a test for the login page');
    expect(h.text).toContain('add a test for the logout page');
  });

  it('lists a message sent twice once', () => {
    const t = transcript([user(0, 'add a test for the login page'), user(5, 'add a test for the login page')]);
    const h = buildHandoff('r6', t, cwd(), 1200, false)!;
    expect(h.text.match(/add a test for the login page/g)).toHaveLength(1);
  });

  it('keeps a typed question about the note tag', async () => {
    const asked = '<system-reminder> what does this tag mean? it ends with </system-reminder> right?';
    await runHook('user-prompt', { session_id: 'r7', cwd: cwd(), prompt: asked });
    expect(readBuffer('r7').filter((e) => e.t === 'prompt')).toHaveLength(1);
    const h = buildHandoff('r8', transcript([user(0, asked)]), cwd(), 1200, false)!;
    expect(h.text).toContain('what does this tag mean?');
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

describe('resume, resend and noted answers', () => {
  it('counts a resume phrase only when resuming is the whole message', () => {
    for (const p of [
      'I hit my usage limit while you were working, but it has reset now. Please continue from where you left off.',
      'continue from where you left off',
      'please carry on where you stopped',
      'ok keep going from where we left off, thanks',
      'resume what you were doing',
      "I'm back, continue where you left off",
      'The app crashed. Please continue from where you left off.',
      'Sorry, I was cut off. Carry on where you stopped.',
      'Sorry, my limit ran out. Please continue from where you left off.',
      'Usage limit reached earlier. Continue from where you left off.',
      'My laptop died. Please continue from where you left off.',
      'we reached the rate limit, continue where you left off',
      'I ran out of quota. my quota was reset, so continue where you left off',
      'the limit has reset. you were interrupted, resume what you were doing',
      'the session restarted and it timed out. back now, sorry about that. carry on where you stopped'
    ]) expect(isResumePrompt(p), p).toBe(true);
    for (const p of [
      'Continue where you left off, but first fix the login redirect bug in auth.ts',
      'resume the upload from where it stopped: fix the chunk retry in upload.ts',
      'make the download resume from where it stopped',
      'continue from where the parser left off and add CSV support',
      'Fix the chunk retry in upload.ts first. Then continue from where you left off.',
      'Fix the password reset flow in auth.ts. Continue from where you left off.',
      'Add a rate limit to the public API. Please continue from where you left off.',
      'The quota check in billing.ts is wrong. Continue from where you left off.',
      'The build crashed on main with a type error. Continue from where you left off.',
      'Continue from where you left off and make it reset the retry counter',
      'The app crashed on login. Continue from where you left off.',
      'The app crashed when I click save. Continue from where you left off.',
      'Fix the quota reset. Continue from where you left off.'
    ]) expect(isResumePrompt(p), p).toBe(false);
  });

  it('judges a resume message in linear time', () => {
    for (const unit of [' ', 'a ', '<system-reminder>', '\n', 'it ', ', ']) {
      const text = 'continue from where you left off ' + unit.repeat(Math.ceil(50000 / unit.length));
      const before = process.cpuUsage();
      isResumePrompt(text);
      const used = process.cpuUsage(before);
      expect((used.user + used.system) / 1000).toBeLessThan(200);
    }
  });

  it('sees an answer that comes with an app note in front', () => {
    const es = [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Should I push to main now?' }] } },
      { type: 'user', message: { content: [{ type: 'text', text: NOTE }, { type: 'text', text: 'no, do not push' }] } }
    ];
    expect(pendingQuestion(es)).toBeNull();
    expect(pendingQuestion([es[0], { type: 'user', message: { content: `${NOTE}\nno, do not push` } }])).toBeNull();
    expect(pendingQuestion([es[0], { type: 'user', message: { content: NOTE } }])).toBe('Should I push to main now?');
  });
});

describe('typed text: tags in a sentence and long blank runs', () => {
  const asked = '<system-reminder> what does this tag mean? it ends with </system-reminder> right?';

  it('stops a leading note at the next opening tag on its own line', () => {
    expect(typedText(`${asked}\n<system-reminder>\nnote\n</system-reminder>`)).toBe(asked);
  });

  it('cuts an appended note from the opening tag that starts its line', () => {
    expect(typedText('fix it\n<system-reminder>\nmentions <system-reminder> tags\n</system-reminder>')).toBe('fix it');
  });

  it('tells a typed line about the tag from a note', () => {
    expect(isSynthetic(asked)).toBe(false);
    for (const s of [
      '<system-reminder>\nnote\n</system-reminder>',
      '<system-reminder>note</system-reminder>',
      '<system-reminder>cut off note with no end',
      '<system-reminder>one line note</system-reminder>\ntyped text',
      '<system-reminder>one</system-reminder> <system-reminder>two</system-reminder>',
      '<system-reminder>one</system-reminder><system-reminder>two</system-reminder>\ntyped text'
    ]) expect(isSynthetic(s), s).toBe(true);
  });

  it('takes linear time on long adversarial input', () => {
    const open = '<system-reminder>';
    const units = [' ', 'a ', open, `${open}\n`, '</system-reminder> ', '\n'];
    for (const unit of units) {
      const run = unit.repeat(Math.ceil(50000 / unit.length));
      for (const text of [run, `${open}${run}x`, `${open}\n${run}\n</system-reminder>`, `${open}x</system-reminder>${run}`]) {
        const before = process.cpuUsage();
        typedText(text);
        isSynthetic(text);
        const used = process.cpuUsage(before);
        expect((used.user + used.system) / 1000).toBeLessThan(200);
      }
    }
  });

  it('keeps a tag the person wrote inside their own sentence', () => {
    const asked = '<system-reminder> what does this tag mean? it ends with </system-reminder> right?';
    expect(typedText(asked)).toBe(asked);
    const tail = 'what is <system-reminder>x</system-reminder>';
    expect(typedText(tail)).toBe(tail);
  });

  it('takes linear time on a long blank run', () => {
    for (const gap of ['\n', ' ']) {
      const text = 'a' + gap.repeat(200000) + 'b';
      const before = process.cpuUsage();
      expect(typedText(text)).toBe(text);
      expect(typedText(`${NOTE}\n${text}\n${NOTE}`)).toBe(text);
      const used = process.cpuUsage(before);
      expect((used.user + used.system) / 1000).toBeLessThan(500);
    }
  });
});
