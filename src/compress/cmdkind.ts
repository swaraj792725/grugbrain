/**
 * What a shell command's output is, judged from the command line alone: content Claude asked to
 * read must not be rewritten as if it were build or test noise.
 */

const SETUP = /^(cd|export|echo)(\s|$)/;
const CONTENT = /^(cat|sed|head|tail|grep|rg|jq|pdftotext|git(\s+(-[Cc]\s+\S+|--no-pager))*\s+(show|log|diff|blame))(\s|$)/;
const DATA = /^(cat|jq|sed|head|tail)(\s|$)/;

/** First command of every pipeline/chain segment, without setup, VAR= prefixes or sudo. */
function segments(cmd: string): string[] {
  return (
    cmd
      .replace(/\\\n/g, ' ')
      // Quoted text is blanked so a ; or | inside a pattern does not split the command.
      .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
      .split(/&&|\|\||;|\||\n/)
      .map((s) => s.replace(/^[\s&({]+/, '').replace(/^(\w+=(""|[^\s"])*(\s+|$))+/, '').replace(/^sudo\s+/, ''))
      .filter((s) => s && !s.startsWith('#') && !SETUP.test(s))
  );
}

/** True when every command only prints existing content (a file, a diff, history, search hits). */
export function onlyContent(cmd: string): boolean {
  const s = segments(cmd);
  return s.length > 0 && s.every((x) => CONTENT.test(x));
}

/** True when some step reads data as it is (cat, jq, sed, head, tail): its fields must not be dropped. */
export function readsData(cmd: string): boolean {
  return segments(cmd).some((x) => DATA.test(x));
}
