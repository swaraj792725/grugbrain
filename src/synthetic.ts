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
  'side-sessions-event',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'local-command-[a-z]+',
  'artifact-[a-z-]+',
  'command-(?:name|message|args)'
].join('|');

const SYNTHETIC = new RegExp(
  '^\\s*(?:<(?:' + TAGS + ')[\\s/>]' +
    '|\\[SYSTEM NOTIFICATION' +
    '|\\[Image: (?:source:|original \\d)' +
    '|\\[Usage limit reached' +
    '|\\[Earlier usage-limit' +
    '|\\[Your previous response' +
    '|\\[Cross-session delivery' +
    '|Another Claude session sent a message:' +
    '|Base directory for this skill:' +
    '|Your response above was cut off' +
    '|A session-scoped Stop hook is now active' +
    '|Goal check-in:' +
    '|\\[grugbrain\\b' +
    '|\\[Request interrupted' +
    '|Stop hook feedback:' +
    '|Caveat: The messages below' +
    '|This session is being continued from a previous conversation)',
  'i'
);

/**
 * A note opening with its end on the same line and more words after it: a person writing about the tag, since the
 * app puts a line break after its notes. Another tag right after the end is another note, not a person's words.
 */
const ABOUT_THE_TAG = /^\s*<system-reminder>[^\n]*<\/system-reminder>[ \t]*[^\s<]/i;

/** True when the text of a "user" turn was written by the app or another agent, not typed as a request. */
export function isSynthetic(text: string | null | undefined): boolean {
  return typeof text === 'string' && SYNTHETIC.test(text) && !ABOUT_THE_TAG.test(text);
}

/** One leading note; its body never runs past another opening tag that starts a line. */
const REMINDER = /^\s*<system-reminder>(?:(?!\n<system-reminder>)[\s\S])*?<\/system-reminder>(?:[ \t\r]*(?=\n)\s*|\s*$)/i;
const REMINDER_CLOSE = '</system-reminder>';
/** What the person was looking at in an artifact: the app puts it in front of what they typed. */
const VIEW_CONTEXT = /^\s*<artifact-view-context\b[^>]*>[\s\S]*?<\/artifact-view-context>\s*/i;

/** The text without the note blocks at its end. Plain string steps: a regex anchored at the end backtracks on long blank runs. */
function withoutTrailingReminders(text: string): string {
  let s = text.trimEnd();
  for (let i = 0; i < 20 && s.slice(-REMINDER_CLOSE.length).toLowerCase() === REMINDER_CLOSE; i++) {
    let at = -1;
    for (const m of s.matchAll(/(?<![^\n])<system-reminder>/gi)) at = m.index;
    if (at < 0) break;
    s = s.slice(0, at).trimEnd();
  }
  return s;
}

/**
 * What the person typed, without the notes the app glues on: it puts `<system-reminder>` sections before (and after)
 * a typed message, in the same text or as text blocks of their own, and an `<artifact-view-context>` block before a
 * message sent from an artifact. A turn that starts with such a note is therefore
 * not a system turn until the notes are off it. Empty when nothing typed is left.
 *
 * The app puts a line break (or the end of the text) after a leading note and before an appended one, and notes follow
 * each other on new lines, so a tag inside the person's own sentence stays. Two cases cannot be told apart: a block
 * pasted on lines of its own at the start or end looks like an app note and is taken off too; and a note whose body has
 * a line starting with the opening tag is read as two (a leading one is then not taken off, an appended one is cut only
 * from that line).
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
  for (let i = 0; i < 20; i++) {
    const next = s.replace(REMINDER, '').replace(VIEW_CONTEXT, '');
    if (next === s) break;
    s = next;
  }
  const typed = withoutTrailingReminders(s).trim();
  // an older record cut at its size limit in the middle of the next note's opening tag
  return typed.length > 1 && '<system-reminder>'.startsWith(typed.toLowerCase()) ? '' : typed;
}
