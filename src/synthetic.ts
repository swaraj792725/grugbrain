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

const REMINDER = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/i;
const REMINDER_END = /\s*<system-reminder>(?:(?!<system-reminder>)[\s\S])*?<\/system-reminder>\s*$/i;

/**
 * What the person typed, without the notes the app glues on: it puts `<system-reminder>` sections before (and after)
 * a typed message, in the same text or as text blocks of their own. A turn that starts with such a note is therefore
 * not a system turn until the notes are off it. Empty when nothing typed is left.
 */
export function typedText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => typedText(b.text))
      .filter((x) => x && !isSynthetic(x))
      .join('\n');
  }
  if (typeof content !== 'string') return '';
  let s = content;
  for (let i = 0; i < 20 && REMINDER.test(s); i++) s = s.replace(REMINDER, '');
  for (let i = 0; i < 20 && REMINDER_END.test(s); i++) s = s.replace(REMINDER_END, '');
  return s.trim();
}
