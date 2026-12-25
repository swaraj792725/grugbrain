/**
 * Tool-output trimmer. Deterministic (same input -> same output) so prompt-cache prefixes stay stable.
 *  1. strip ANSI colour codes and carriage-return progress spam
 *  2. collapse runs of identical lines into one line + count
 *  3. if still huge, keep head + tail and say exactly what was cut
 * File reads (line-numbered output) are never altered: Claude asked for that content.
 */

export interface TrimOptions {
  thresholdChars: number;
  keepHeadChars: number;
  keepTailChars: number;
  /** Stores the untouched original and returns where to read it (so a cut is never a loss). */
  saveFull?: (original: string) => string | null;
}

export interface TrimResult {
  text: string;
  changed: boolean;
  removedChars: number;
}

// Strong lines are failures; weak ones only fill the room left over. "×" counts only at a line start: `[×5]` is our own marker.
const STRONG_RE = /\b(error|errors|fail|failed|failure|fatal|panic|exception|traceback)\b|\bERR!|[✗✘✕✖❌]|^\s*×\s/i;
/** CamelCase names (NullPointerException). Case-sensitive, or `thiserror` would match. */
const EXCEPTION_RE = /\w+(Error|Exception)\b/;
const WEAK_RE = /\b(warn|warning|denied|cannot|can't|not found|undefined|timeout)\b/i;
const MAX_SIGNAL_LINES = 20;
const LAST_STRONG_LINES = 8;

/** Up to 20 problem lines of the hidden part, failures first, in their original order. */
function problemLines(lines: string[]): { keep: string[]; more: number } {
  const strong: number[] = [];
  const weak: number[] = [];
  lines.forEach((l, i) => {
    if (STRONG_RE.test(l) || EXCEPTION_RE.test(l)) strong.push(i);
    else if (WEAK_RE.test(l)) weak.push(i);
  });
  // The first errors name the cause and the last ones the outcome: keep both ends.
  const picked = strong.length > MAX_SIGNAL_LINES ? [...strong.slice(0, MAX_SIGNAL_LINES - LAST_STRONG_LINES), ...strong.slice(-LAST_STRONG_LINES)] : strong;
  const all = [...picked, ...weak.slice(0, MAX_SIGNAL_LINES - picked.length)].sort((a, b) => a - b);
  return {
    keep: all.map((i) => (lines[i].length > 300 ? lines[i].slice(0, 300) + '…' : lines[i])),
    more: strong.length + weak.length - all.length
  };
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)/g;

export function looksLikeFileRead(text: string): boolean {
  const head = text.slice(0, 600).split('\n').slice(0, 5);
  let numbered = 0;
  for (const l of head) if (/^\s*\d+(\t|→)/.test(l)) numbered++;
  return numbered >= Math.min(3, head.length);
}

export function trimToolOutput(text: string, opts: TrimOptions): TrimResult {
  // A cut image data URL is no image at all.
  if (!text || text.length < 400 || text.startsWith('data:image/') || looksLikeFileRead(text)) {
    return { text, changed: false, removedChars: 0 };
  }
  let t = text.replace(ANSI_RE, '');
  // Progress bars: keep only what survives the last \r on each line.
  t = t
    .split('\n')
    .map((l) => {
      const parts = l.split('\r');
      return (parts.length > 1 ? parts.filter((p) => p !== '').pop() || '' : l).replace(/[ \t]+$/, '');
    })
    .join('\n');

  // Collapse runs of identical lines.
  const lines = t.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const run = j - i;
    if (run >= 3 && lines[i].trim() !== '') out.push(`${lines[i]}  [×${run}]`);
    else for (let k = i; k < j; k++) out.push(lines[k]);
    i = j;
  }
  t = out.join('\n').replace(/\n{4,}/g, '\n\n\n');

  if (t.length > opts.thresholdChars) {
    const headEnd = t.lastIndexOf('\n', opts.keepHeadChars);
    const tailStart = t.indexOf('\n', t.length - opts.keepTailChars);
    const h = headEnd > 0 ? headEnd : opts.keepHeadChars;
    const s = tailStart > h ? tailStart : t.length - opts.keepTailChars;
    const cut = t.slice(h, s);
    const cutLines = cut.split('\n').length;
    // Lines that look like problems survive the cut, so a failure in the middle is never hidden.
    const { keep, more } = problemLines(cut.split('\n'));
    let where: string | null = null;
    try {
      where = opts.saveFull ? opts.saveFull(text) : null;
    } catch {
      where = null;
    }
    const recover = where ? `Full original output: ${where} (Read it with offset/limit if you need more).` : 'Re-run a narrower command (grep, head, tail, sed -n) if you need them.';
    t =
      t.slice(0, h) +
      `\n\n[grug: ${cutLines} lines (${cut.length} chars) hidden here. ${recover}]\n` +
      (keep.length ? `[grug: problem lines from the hidden part]\n${keep.join('\n')}\n${more ? `[grug: +${more} more matching lines not shown]\n` : ''}` : '') +
      `\n` +
      t.slice(s);
  }
  return { text: t, changed: t !== text, removedChars: Math.max(0, text.length - t.length) };
}
