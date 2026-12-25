import { describe, expect, it } from 'vitest';
import { isSynthetic } from '../src/synthetic.js';

describe('isSynthetic', () => {
  it('flags turns the app wrote itself', () => {
    for (const t of [
      '<task-notification>\n<task-id>abc</task-id>',
      '<cross-session-message from="local_1" from-name="Other">hi</cross-session-message>',
      '<agent-message from="a1"> [Subagent hand-back] ...',
      '<ci-monitor-event>"Auto-fix pull requests" was just enabled',
      '<system-reminder> The session "X" finished a turn.',
      '<bash-input>df -h</bash-input><bash-stdout>...</bash-stdout>',
      '<local-command-stdout>ok</local-command-stdout>',
      '<command-name>/compact</command-name>',
      '  [SYSTEM NOTIFICATION - NOT USER INPUT]',
      'Stop hook feedback:\n[no successful command or check ran after your last edit]',
      '<artifact-comment id="c1">please fix the chart</artifact-comment>',
      '[grugbrain handoff: continuing work',
      'This session is being continued from a previous conversation that ran out of context.'
    ]) expect(isSynthetic(t), t).toBe(true);
  });

  it('leaves what a person typed alone', () => {
    for (const t of [
      'fix the login bug',
      'the <task-notification> tag shows up in my handoff, why?',
      '<pasted_content id="5dfa"> log lines </pasted_content> what failed here?',
      '<div class="x"> is not centered',
      '[ ] add tests for the parser',
      'remember: we deploy with fly',
      'stop hooks: how do they work?',
      'Stop hook feedback is noisy, can we turn it off?',
      ''
    ]) expect(isSynthetic(t), t).toBe(false);
    expect(isSynthetic(undefined)).toBe(false);
    expect(isSynthetic(null)).toBe(false);
  });
});
