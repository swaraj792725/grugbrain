import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { buildHandoff } from '../src/handoff.js';
import { appendBuffer, statesCause } from '../src/memory/store.js';
import { isResumePrompt } from '../src/relevance.js';
import { isSynthetic, typedText } from '../src/synthetic.js';

// Cases found by running the rules over real chats (wording changed, shape kept).
const NOTE = '<system-reminder>\n"Auto-fix pull requests" is enabled for this session.\n</system-reminder>';
const VIEW = '<artifact-view-context artifact="ed2c">{"page":"home","selection":null}</artifact-view-context>';

describe('turns the app writes', () => {
  it('knows the app-written turns seen in real chats', () => {
    for (const s of [
      '<side-sessions-event>None of the sessions you started is working now; their notes are above.</side-sessions-event>',
      `${NOTE}\n<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>`,
      '<artifact-content-authored-by-others/>\nThe summarized conversation included Artifact content.\nThis session is being continued from a previous conversation that ran out of context.',
      'Another Claude session sent a message:\n<agent-message from="a46e">done</agent-message>',
      '[Image: source: /private/tmp/x/images/1.webp]',
      '[Image: original 3372x1950, displayed at 2520x1458. Multiply coordinates by 1.34 to map to original image.]',
      'Base directory for this skill: /Users/x/.claude/skills/demo',
      'Your response above was cut off mid-stream. Resume directly from where it stops.',
      '[Usage limit reached; the turn was stopped.]',
      '[Earlier usage-limit notes no longer apply. Continue working normally.]',
      '[Your previous response had no visible output.]',
      '[Cross-session delivery notice]',
      'A session-scoped Stop hook is now active with condition: "tests pass"',
      'Goal check-in: «ship the importer»'
    ]) expect(isSynthetic(typedText(s)) || typedText(s) === '', s).toBe(true);
  });

  it('keeps what a person typed that only looks alike', () => {
    for (const s of [
      'Image: the logo is blurry on the login page',
      '[Image] placeholder text shows instead of the picture, fix it',
      'Goal: check in the importer today',
      'Another session crashed, can you look at its log?',
      'Your response was cut off, please continue the list of files',
      'Usage limit reached again, how do I see my quota?',
      'side-sessions-event shows up in my transcript, what is it?'
    ]) {
      expect(isSynthetic(s), s).toBe(false);
      expect(typedText(s), s).toBe(s);
    }
  });

  it('keeps the words typed after an artifact view block', () => {
    expect(typedText(`${VIEW}\n\nsomething more modern please`)).toBe('something more modern please');
    expect(typedText(`${NOTE}\n${VIEW}\n\nwhat is left?`)).toBe('what is left?');
    expect(typedText(`${VIEW}\n${NOTE}\nwhat is left?`)).toBe('what is left?');
    expect(typedText([{ type: 'text', text: VIEW }, { type: 'text', text: 'the second version is best' }])).toBe('the second version is best');
    expect(typedText(VIEW)).toBe('');
    expect(typedText('<artifact-view-context artifact="x">never closed')).not.toBe('');
    expect(isSynthetic(typedText('<artifact-view-context artifact="x">never closed'))).toBe(true);
  });

  it('drops the stump of a note cut at a record limit', () => {
    expect(typedText(`${NOTE}\n<system-remi`)).toBe('');
    expect(typedText('<system-reminder')).toBe('');
    expect(typedText('<summary> of the plan, please')).toBe('<summary> of the plan, please');
  });

  it('stays quick on long hostile input', () => {
    const cpu = (f: () => unknown) => {
      const a = process.cpuUsage();
      f();
      const b = process.cpuUsage(a);
      return (b.user + b.system) / 1000;
    };
    for (const s of ['<artifact-view-context ' + 'a'.repeat(50000), '<artifact-view-context>' + '<artifact-view-context>'.repeat(3000), '<artifact-view-context>' + ' '.repeat(50000) + 'x', VIEW.repeat(30) + 'typed'])
      expect(cpu(() => isSynthetic(typedText(s))), s.slice(0, 40)).toBeLessThan(400);
  });
});

describe('handoff on real shapes', () => {
  const sb = useSandbox('grug-audit-');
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
  const ASK = 'Make the importer handle quoted commas, keep the header row, and add tests for both cases before you touch the exporter.';

  it('an app event is never the goal or an earlier request', () => {
    const event = `${NOTE}\n<side-sessions-event>None of the sessions you started is working now; their notes are above.</side-sessions-event>`;
    appendBuffer('a1', { t: 'prompt', ts: T0, text: ASK });
    appendBuffer('a1', { t: 'prompt', ts: T0 + 5 * 60000, text: event });
    const h = buildHandoff('a1', transcript([user(0, ASK), reply(1, 'Working on it.'), user(5, event), reply(6, 'All side sessions are done.')]), cwd(), 1200, false)!;
    expect(h.text).toContain(`Goal: ${ASK}`);
    expect(h.text).not.toContain('side-sessions-event');
    expect(h.text).not.toContain('None of the sessions');
  });

  it('the goal is what was typed after an artifact view block', () => {
    const h = buildHandoff('a2', transcript([user(0, `${VIEW}\n\n${ASK}`), reply(1, 'On it.')]), cwd(), 1200, false)!;
    expect(h.text).toContain(`Goal: ${ASK}`);
    expect(h.text).not.toContain('artifact-view-context');
  });

  it('a long message sent again with its ending changed is one request', () => {
    const start = 'The narration in the new videos sounds flat and has no feeling at all, the pacing is too even, and the character still does not look like the reference picture. Fix the voice first, then the pacing, and tell me which topics do';
    appendBuffer('a3', { t: 'prompt', ts: T0, text: `${start}n't` });
    appendBuffer('a3', { t: 'prompt', ts: T0 + 2 * 60000, text: `${start}es not need a new script before you render them again.` });
    const h = buildHandoff('a3', transcript([reply(3, 'On it.')]), cwd(), 1200, false)!;
    expect(h.text.match(/sounds flat/g)).toHaveLength(1);
    expect(h.text).toContain('before you render them again');
  });

  it('two long requests with the same opening stay two', () => {
    const start = 'Update the billing report so that it groups invoices by customer and month, then ';
    appendBuffer('a4', { t: 'prompt', ts: T0, text: `${start}export it as CSV for the finance team and tell me the file path when it is done.` });
    appendBuffer('a4', { t: 'prompt', ts: T0 + 2 * 60000, text: `${start}add a chart of late payments per region and put it on the dashboard home page.` });
    const h = buildHandoff('a4', transcript([reply(3, 'On it.')]), cwd(), 1200, false)!;
    expect(h.text).toContain('export it as CSV');
    expect(h.text).toContain('late payments per region');
  });
});

describe('resume and cause wordings', () => {
  it('a resume verb said twice is still only a resume', () => {
    for (const p of ['continue claude crashed so continue from where we left of', 'Claude crashed. Continue from where you left off.', 'claude code restarted, resume what you were doing'])
      expect(isResumePrompt(p), p).toBe(true);
    for (const p of ['Continue with the exporter and resume the upload tests from where you left off', 'Claude crashed on the login page test. Continue from where you left off.'])
      expect(isResumePrompt(p), p).toBe(false);
  });

  it('a cause named after the search is a cause; "not yet identified" is not', () => {
    for (const s of ['To find the root cause, I added logging; the root cause is a stale lock.', 'The root cause of the stale page was that the cache had not been cleared.'])
      expect(statesCause(s), s).toBe(true);
    for (const s of ['The root cause is not yet identified.', 'The root cause has not been found.', 'Root cause: not yet determined.', 'The root cause of the outage had not been established.', 'Find the root cause first.'])
      expect(statesCause(s), s).toBe(false);
  });
});
