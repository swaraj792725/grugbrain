/**
 * Risky-command guard: before a shell command that throws away work or data in one go
 * (rm -rf on a home/root/project dir, force push, git reset --hard, git clean -fd, DROP TABLE, curl | sh, ...),
 * the user is asked first. Claude Code and Antigravity show their own approval prompt ('ask');
 * apps without one get a deny that names the risk, and the identical repeat is let through (ask-once).
 * Quoted text and heredoc bodies are data (commit messages, grep patterns, scripts), so they are left out.
 */

/** Drop heredoc bodies and quoted text with spaces ("$HOME" and "/" stay: they are targets). */
function commandPart(cmd: string): string {
  return cmd
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2\s*(?=\n|$)|$)/g, (_m, _q, _tag, tail) => tail)
    .replace(/'[^']*'/g, (m) => (/\s/.test(m) ? "''" : m))
    .replace(/"(?:[^"\\]|\\.)*"/g, (m) => (/\s/.test(m) ? '""' : m));
}

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, '$2');

/** rm targets that wipe a whole tree: /, ~, $HOME, ., .., *, .git, or a top-level dir like /usr or /Users/me. */
function wideTarget(t: string): boolean {
  const x = unquote(t).replace(/\/+$/, '') || '/';
  if (/^(\/|\/\*|~|~\/\*|\$\{?HOME\}?|\$\{?HOME\}?\/\*|\.|\.\/\*|\.\.|\.\.\/\*|\*|\.\*|\.git)$/.test(x)) return true;
  return /^\/[^/*]+(\/[^/*]+)?$/.test(x) && !/^\/(tmp|private\/tmp|var\/tmp)(\/|$)/.test(x);
}

function rmRisk(words: string[]): string | null {
  let r = false;
  let f = false;
  const targets: string[] = [];
  let opts = true;
  for (const w of words.slice(1)) {
    if (opts && w === '--') opts = false;
    else if (opts && /^--recursive$/.test(w)) r = true;
    else if (opts && /^--force$/.test(w)) f = true;
    else if (opts && /^-[a-zA-Z]+$/.test(w)) {
      if (/[rR]/.test(w)) r = true;
      if (/f/.test(w)) f = true;
    } else targets.push(w);
  }
  const wide = targets.filter(wideTarget);
  return r && f && wide.length ? `rm -rf on ${wide.join(' ')} deletes a whole tree with no undo` : null;
}

function gitRisk(words: string[]): string | null {
  const i = words.findIndex((w, n) => n > 0 && !w.startsWith('-') && !/^-C$/.test(words[n - 1]) && !/^-c$/.test(words[n - 1]));
  const sub = words[i];
  const rest = words.slice(i + 1);
  const has = (re: RegExp) => rest.some((w) => re.test(w));
  switch (sub) {
    case 'push':
      if (has(/^--force-with-lease|^--force-if-includes/)) return null;
      if (has(/^(--force|-[a-zA-Z]*f[a-zA-Z]*)$/) || has(/^\+[^\s]/)) return 'force push rewrites the remote branch (others lose commits); --force-with-lease is the safer form';
      if (has(/^--delete$|^-d$|^:[^\s]/)) return 'this deletes a remote branch';
      return null;
    case 'reset':
      return has(/^--hard$/) ? 'git reset --hard throws away every uncommitted change' : null;
    case 'clean':
      return has(/^-[a-zA-Z]*f/) || has(/^--force$/) ? 'git clean -f deletes untracked files (they were never committed, so git cannot bring them back)' : null;
    case 'checkout':
    case 'restore':
      if (sub === 'restore' && has(/^--staged$/) && !has(/^--worktree$|^-W$/)) return null;
      return has(/^(\.|\.\/|:\/|\*)$/) ? `git ${sub} . throws away every uncommitted change in the tree` : null;
    case 'branch':
      return has(/^-D$|^--delete$/) && has(/^--force$|^-D$/) ? 'git branch -D deletes a branch even when it is not merged' : null;
    case 'stash':
      return rest[0] === 'clear' ? 'git stash clear drops every stash' : rest[0] === 'drop' ? 'git stash drop deletes a stash' : null;
    case 'filter-branch':
    case 'filter-repo':
      return 'this rewrites the whole history';
  }
  return null;
}

const SQL_CLIENT = /\b(psql|mysql|mariadb|sqlite3|sqlcmd|mongosh?|clickhouse(?:-client)?|cockroach|duckdb)\b/;
const SQL_DROP = /\b(drop\s+(table|database|schema)|truncate\s+(table\s+)?\w)|\bdelete\s+from\s+\w+\s*(;|$|["'])|dropDatabase\(\)/i;

const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?(?:\n\s*\2\s*(?=\n|$)|$)/g;
const SQL_CLIENT_BIN = new RegExp(`^${SQL_CLIENT.source.replace(/\\b/g, '')}$`);
/** Words before the program that runs: assignments, sudo and friends (with their option values), shell keywords. */
const PREFIX = /^(\w+=.*|sudo|command|exec|nohup|time|timeout|nice|xargs|env|if|then|else|elif|while|until|do|!|\{|\d+[smhd]?|-.*)$/;
/**
 * Programs that treat their arguments as text or file names: a client named on their line is only mentioned
 * (a commit message, a search pattern, a path). Every other program (a shell, another host, a container, an
 * interpreter, a build tool) is taken to run what its line names: asking once too often is the cheap mistake.
 */
const TEXT_ONLY =
  /^(?:echo|printf|grep|egrep|fgrep|rg|ag|ack|git|gh|cat|bat|head|tail|less|more|wc|sort|uniq|cut|tr|ls|cd|pwd|mkdir|touch|cp|mv|rm|ln|sed|jq|yq|diff|cmp|tee|basename|dirname|realpath|stat|file|du|df|which|type|whereis|man|code|open|pbcopy|test|\[|true|false|:|export|unset|local|declare|readonly|set|read|sleep|date|curl|wget|tar|zip|unzip|gzip|gunzip|chmod|chown)$/;
/** ...unless they are told to run something: git rebase --exec, git bisect run, git submodule foreach. */
const RUNS_ARG = /(?:^|\s)(?:--?exec(?:[=\s]|$)|bisect\s+run\s|foreach\s)/;

/** Bodies of $(...) and `...`: the shell runs them, also inside double quotes. */
function substitutions(live: string): string[] {
  const out: string[] = [];
  for (let i = live.indexOf('$('); i >= 0; i = live.indexOf('$(', i + 2)) {
    let depth = 1;
    let j = i + 2;
    for (; j < live.length && depth; j++) {
      if (live[j] === '(') depth++;
      else if (live[j] === ')') depth--;
    }
    out.push(live.slice(i + 2, depth ? j : j - 1));
  }
  for (const m of live.matchAll(/`([^`]*)`/g)) out.push(m[1]);
  return out;
}

/** Is a database client run by this command (not just mentioned in a message, a pattern or a path)? */
function runsSqlClient(raw: string): boolean {
  const text = raw.replace(/\\\n/g, ' ').replace(HEREDOC, (m) => m.slice(0, m.indexOf('\n'))); // keeps `<<EOF | psql`
  // Single-quoted text is never run; what $(...) or backticks hold is, wherever they stand.
  const live = text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => (m[0] === "'" ? "''" : m));
  if (substitutions(live).some(runsSqlClient)) return true;
  // Same length as `text`, with quoted text and comments filled in, so separators inside them do not split.
  const mask = text.replace(/\\.|'[^']*'|"(?:[^"\\]|\\.)*"|(?<![^\s;&|(])#[^\n]*/g, (m) => '_'.repeat(m.length));
  const isClient = (w: string) => SQL_CLIENT_BIN.test(w.replace(/^.*\//, ''));
  let from = 0;
  let pipeFrom = 0; // where the current pipeline starts
  let runs = false; // a stage of it runs what its text names
  for (const cut of [...mask.matchAll(/\n|;|&&|\|\|?|\$\(/g), null]) {
    const end = cut ? cut.index! : text.length;
    const seg = text.slice(from, end);
    const masked = mask.slice(from, end);
    const words = [...masked.matchAll(/[^\s()]+/g)].map((w) => unquote(seg.slice(w.index, w.index! + w[0].length)));
    let i = 0;
    // The word after -u/-g/-n is that option's value, unless it is the client itself (sudo -n psql).
    while (i < words.length && !isClient(words[i]) && (PREFIX.test(words[i]) || /^-[ugn]$/.test(words[i - 1] || ''))) i++;
    const bin = (words[i] || '').replace(/^.*\//, '');
    if (isClient(bin)) return true;
    if (bin && (!TEXT_ONLY.test(bin) || RUNS_ARG.test(masked))) runs = true;
    if (!cut || cut[0] !== '|') {
      // End of a pipeline: `echo "psql -c ..." | bash` runs the client as surely as `bash -c "psql ..."`.
      if (runs && SQL_CLIENT.test(text.slice(pipeFrom, end))) return true;
      runs = false;
      pipeFrom = cut ? cut.index! + cut[0].length : end;
    }
    from = cut ? cut.index! + cut[0].length : end;
  }
  return false;
}

/** A heredoc that drops data and is fed to a client by its own command line (psql db <<EOF, cat <<EOF | psql). */
function sqlHeredoc(raw: string): boolean {
  for (const m of raw.matchAll(HEREDOC)) {
    const nl = m[0].indexOf('\n');
    if (!SQL_DROP.test(m[0].slice(nl + 1))) continue;
    const lineStart = raw.lastIndexOf('\n', m.index!) + 1;
    if (runsSqlClient(raw.slice(lineStart, m.index! + nl))) return true;
  }
  return false;
}

/** Why this command needs the user's yes, or null when it does not. */
export function dangerReason(command: string): string | null {
  const raw = String(command || '');
  if (!raw.trim() || raw.length > 20_000) return null;
  // SQL lives inside quotes (psql -c "DROP TABLE x"), so it is checked on the raw text, when a client is really run.
  // A heredoc is left out of that text (it may be a file or a message), except when its own line feeds it to a client.
  const said = raw.replace(HEREDOC, (m) => m.slice(0, m.indexOf('\n')));
  if ((SQL_DROP.test(said) && runsSqlClient(raw)) || sqlHeredoc(raw)) return 'this drops or wipes database data';
  if (/\b(prisma\s+migrate\s+reset|rails\s+db:(drop|reset)|rake\s+db:(drop|reset)|dropdb)\b/.test(raw)) return 'this drops and recreates the database';
  const cmd = commandPart(raw);
  if (/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(cmd)) return 'this runs a script straight from the internet';
  if (/\bmkfs(\.\w+)?\b|\bdd\b[^;&|]*\bof=\/dev\/(?!null\b)|>\s*\/dev\/(sd|disk|nvme)/.test(cmd)) return 'this writes over a disk';
  if (/\bchmod\s+(-R\s+|--recursive\s+)\S*777\s+(\/|~|\$HOME)\S*\s*$/m.test(cmd)) return 'this opens up permissions on a whole tree';
  for (const seg of cmd.split(/\n|;|&&|\|\||\|/)) {
    let words = seg.trim().split(/\s+/).filter(Boolean);
    while (words.length && (/^\w+=/.test(words[0]) || /^(sudo|command|exec|nohup|time|xargs|env)$/.test(words[0]) || /^-/.test(words[0]))) words = words.slice(1);
    const bin = (words[0] || '').replace(/^.*\//, '');
    const why = bin === 'rm' ? rmRisk(words) : bin === 'git' ? gitRisk(words) : null;
    if (why) return why;
  }
  return null;
}

/** The text the model (and the user, in the approval prompt) sees. */
export function dangerText(command: string, why: string, askOnce: boolean): string {
  const c = command.length > 160 ? command.slice(0, 157) + '...' : command;
  return askOnce
    ? `grugbrain: risky command held back (${why}): ${c}\nAsk the user to confirm first, and check for work that would be lost (git status). If they say yes, run the exact same command again and it will be allowed.`
    : `grugbrain: risky command (${why}). Run it only if the user asked for this.`;
}
