/**
 * Turns the app writes into a chat as "user" messages that no person typed as a request:
 * background-task notices, messages from other sessions or subagents, CI events, system notes,
 * shell commands run with `!`, slash-command wrappers, what a Stop hook sent back, and grug's own injected blocks.
 * They are not goals, not searchable "you said" lines, and need no recall.
 */
const TAGS = [
  'task-notification',
  'cross-session-message',
  'agent-message',
  'teammate-message',
  'ci-monitor-event',
  'system-reminder',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'local-command-[a-z]+',
  'artifact-[a-z-]+',
  'command-(?:name|message|args)'
].join('|');

const SYNTHETIC = new RegExp(
  '^\\s*(?:<(?:' + TAGS + ')[\\s>]' +
    '|\\[SYSTEM NOTIFICATION' +
    '|\\[grugbrain\\b' +
    '|\\[Request interrupted' +
    '|Stop hook feedback:' +
    '|Caveat: The messages below' +
    '|This session is being continued from a previous conversation)',
  'i'
);

/** True when the text of a "user" turn was written by the app or another agent, not typed as a request. */
export function isSynthetic(text: string | null | undefined): boolean {
  return typeof text === 'string' && SYNTHETIC.test(text);
}
