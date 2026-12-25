/**
 * Proof gate (Stop): a reply that says the work is done ("tests pass", "fixed", "verified") while nothing
 * succeeded after the last code edit is sent back once to show the evidence, or to say plainly that it was not run.
 * Model-free: the buffer has the edits, commands and checks of this turn. grug's own verify run counts as proof.
 * Once per turn, at most MAX_PER_SESSION per session, never for subagents.
 */
import * as path from 'node:path';
import { appendBuffer, readBuffer, type BufferEvent } from './memory/store.js';
import { editedThisTurn, turnStart } from './verify.js';

const MAX_PER_SESSION = 2;
const CLAIM =
  /\b(?:all (?:\d+ )?(?:tests?|checks?|specs?) (?:now )?pass(?:es|ed|ing)?|tests? (?:now |all )?pass(?:es|ed|ing)?|(?:build|check|typecheck|lint|ci)s? (?:now )?(?:pass(?:es|ed)?|succeed(?:s|ed)?|(?:is )?(?:clean|green))|(?:it |this |that |everything )?works now|now works|verified|confirmed (?:working|fixed)|(?:is|are|now) fixed|fixed (?:it|the bug|the issue|the test)|bug (?:is )?fixed)\b/i;
const HONEST =
  /(?:n't|\bnot|\bnever|\bcannot)\s+(?:been\s+|be\s+|yet\s+)?(?:run|ran|test(?:ed)?|verif(?:y|ied)|check(?:ed)?)\b|\b(?:untested|unverified|without running|(?:could|did|have|has)n?t (?:run|test|verify|check)|not able to (?:run|test))\b/i;
/** "Once you've verified it" asks for a check; it does not claim one. */
const CONDITIONAL = /\b(?:once|after|when|if|until)\b[^.!?\n]{0,30}\bverified\b/gi;
/** Code and quoted text is what the reply talks about, not what it says. */
const QUOTED = /```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(?<!\w)'[^'\n]*'(?!\w)/g;

/** The success claim in this reply (first one), or null. */
export function claimIn(text: string): string | null {
  const said = (text || '').replace(/’/g, "'").replace(QUOTED, ' ');
  if (!said || HONEST.test(said)) return null;
  const m = CLAIM.exec(said.replace(CONDITIONAL, ' '));
  return m ? m[0] : null;
}

export function proofCheck(sid: string, cwd: string, text: string, now: number): string | null {
  const claim = claimIn(text);
  if (!claim) return null;
  const events = readBuffer(sid);
  const files = editedThisTurn(events, cwd);
  if (!files.length) return null;
  const turn = events.slice(turnStart(events) + 1);
  if (turn.some((e) => e.t === 'nudge' && e.k === 'proof')) return null;
  if (events.filter((e) => e.t === 'nudge' && e.k === 'proof').length >= MAX_PER_SESSION) return null;
  if (turn.some((e) => e.t === 'verify' && e.ok !== null)) return null; // grug ran the check itself
  const code = new Set(files);
  let lastEdit = -1;
  turn.forEach((e: BufferEvent, i) => {
    // Only code edits: a README touched after the test run does not undo it.
    if (e.t === 'file' && e.op === 'edit' && code.has(path.resolve(e.path))) lastEdit = i;
  });
  // A command or check after the last edit is the evidence (a sed -i is logged before its own edit, so it does not count).
  if (turn.slice(lastEdit + 1).some((e) => e.t === 'cmd' || e.t === 'check')) return null;
  appendBuffer(sid, { t: 'nudge', ts: now, k: 'proof' });
  const names = files.slice(0, 3).map((f) => path.basename(f)).join(', ');
  return (
    `grugbrain proof: your reply says "${claim}", but no successful command or check ran after your last edit (${names}). ` +
    `Run the check that shows it (the tests, the build, or the command you changed) and report the result in one line, ` +
    `or say plainly that it was not run. Do not repeat the rest of the reply.`
  );
}
