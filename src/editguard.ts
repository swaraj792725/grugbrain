/**
 * Post-edit guard (SWE-agent's lesson: models slip on edits and recover badly, so catch a broken edit at once).
 * After Edit/Write/MultiEdit, check that file's syntax with a fast local checker. Silent when the file is fine,
 * a few lines when it is not, so a healthy session pays nothing.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const MAX_BYTES = 1_500_000;

// JSON with comments and trailing commas by convention: tsc and editors accept them, JSON.parse does not.
const JSONC_NAME = /^(?:(?:ts|js)config.*\.json|\.?devcontainer\.json|\.eslintrc\.json)$/i;
const JSONC_DIR = /(?:^|[\\/])\.(?:vscode|devcontainer)[\\/]/;

// Only used when a .js file fails node --check: is it a dialect node cannot read?
const JSX_LIKE = /<\/[A-Za-z]|\/>|<>/;
const FLOW_PRAGMA = /(?:\/\/|\/\*+)\s*@flow\b/;
const FLOW_LIKE = /^\s*(?:import|export)\s+type\s|(?:\(\s*|\)\s*)(?:\w+\??\s*)?:\s*\??(?:string|number|boolean|mixed|void|any|[A-Z]\w*)\b/m;

// compile() instead of py_compile: no __pycache__ in the user's project. Exit 1 only for a real syntax error;
// an interpreter too old for match (3.10) or except* (3.11) says nothing about code that uses them.
const PY_CHECK = `import re, sys, traceback
src = open(sys.argv[1], 'rb').read()
try:
    compile(src, sys.argv[1], 'exec', dont_inherit=True)
except (SyntaxError, ValueError) as e:
    v = sys.version_info
    if (v < (3, 10) and re.search(rb'(?m)^[ \\t]*match\\b.*:[ \\t]*(#.*)?\\r?$', src)) or (v < (3, 11) and re.search(rb'(?m)^[ \\t]*except[ \\t]*\\*', src)):
        sys.exit(0)
    sys.stderr.write(''.join(traceback.format_exception_only(type(e), e)))
    sys.exit(1)
`;

function run(cmd: string, args: string[], cwd: string): { status: number | null; out: string; missing: boolean } {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: Number(process.env.GRUG_EDITGUARD_TIMEOUT_MS) || 4000, env: { ...process.env, GRUG_DISABLE: '1' } });
  return { status: r.status, out: `${r.stderr || ''}${r.stdout || ''}`.trim(), missing: (r.error as any)?.code === 'ENOENT' };
}

function short(s: string, n = 600): string {
  const t = s.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((l) => l.trim()).slice(0, 8).join('\n');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** Syntax error text for this file, or null when it is fine or cannot be judged. */
export function syntaxError(file: string, cwd: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    if (JSONC_NAME.test(path.basename(file)) || JSONC_DIR.test(path.relative(cwd, file))) return null;
    try {
      JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      return null;
    } catch (e: any) {
      return `invalid JSON: ${String(e.message).slice(0, 200)}`;
    }
  }
  if (ext === '.py') {
    // The project's own interpreter knows its syntax best. -I -S: nothing from the project or its packages is imported.
    const args = ['-I', '-S', '-c', PY_CHECK, file];
    const venv = path.join(cwd, '.venv', 'bin', 'python');
    let r = run(fs.existsSync(venv) ? venv : 'python3', args, cwd);
    if (r.missing) r = run('python3', args, cwd);
    return r.status === 1 ? short(r.out) : null;
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const r = run(process.execPath, ['--check', file], cwd);
    if (r.status === 0 || r.status === null) return null; // null: timed out or killed, which says nothing about the file
    let out = r.out;
    // Node < 20 parses a .js file in a non-module package as CommonJS, so valid ESM fails; check it as .mjs.
    if (ext === '.js' && /ES module|import statement outside a module|Unexpected token 'export'/.test(r.out)) {
      const tmp = path.join(os.tmpdir(), `grug-check-${process.pid}-${Date.now()}.mjs`);
      try {
        fs.copyFileSync(file, tmp);
        const m = run(process.execPath, ['--check', tmp], cwd);
        if (m.status === 0 || m.status === null) return null;
        out = m.out.split(tmp).join(file);
      } catch {
        return null;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    return ext === '.js' ? dialectError(file, cwd, short(out)) : short(out);
  }
  if (ext === '.sh' || ext === '.bash') {
    // bash cannot judge a script whose shebang names zsh or fish.
    if (/^#!.*\b(?:zsh|fish)\b/.test(fs.readFileSync(file, 'utf8'))) return null;
    const r = run('bash', ['-n', file], cwd);
    return r.missing || r.status === 0 || r.status === null ? null : short(r.out);
  }
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return tsSyntax(file, cwd);
  return null;
}

/** node rejected a .js file: JSX and Flow are valid to the project's bundler, so judge those another way. */
function dialectError(file: string, cwd: string, nodeError: string): string | null {
  let src: string;
  try {
    src = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (FLOW_PRAGMA.test(src)) return null;
  const jsx = JSX_LIKE.test(src);
  if (!jsx && !FLOW_LIKE.test(src)) return nodeError; // plain JavaScript: node is right
  return loadTs(cwd) ? tsSyntax(file, cwd, `${file}.jsx`) : null;
}

function loadTs(cwd: string): any {
  try {
    return createRequire(path.join(cwd, 'noop.js'))('typescript');
  } catch {
    return null;
  }
}

/** Syntactic diagnostics via the project's own TypeScript (no type check: fast, no false alarms from config). */
function tsSyntax(file: string, cwd: string, fileName = file): string | null {
  const ts = loadTs(cwd);
  if (!ts) return null; // no TypeScript in this project: nothing to judge with
  try {
    const src = fs.readFileSync(file, 'utf8');
    const out = ts.transpileModule(src, { fileName, reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022 } });
    const errs = (out.diagnostics || []).filter((d: any) => d.category === ts.DiagnosticCategory.Error).slice(0, 5);
    if (!errs.length) return null;
    return errs
      .map((d: any) => {
        const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
        return `${pos ? `L${pos.line + 1}:${pos.character + 1} ` : ''}${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
      })
      .join('\n');
  } catch {
    return null;
  }
}

/** Text for the model after an edit, or null. One line per file; only real syntax errors. */
export function editGuardMessage(files: string[], cwd: string): string | null {
  const root = path.resolve(cwd) + path.sep;
  const lines: string[] = [];
  for (const f of [...new Set(files)].slice(0, 4)) {
    const abs = path.resolve(f);
    if (!abs.startsWith(root)) continue;
    const err = syntaxError(abs, cwd);
    if (err) lines.push(`${path.relative(cwd, abs)}:\n${err}`);
  }
  if (!lines.length) return null;
  return `grugbrain edit guard: your last edit left a syntax error in the file (most likely caused by that edit). Fix it before anything else:\n${lines.join('\n')}`;
}
