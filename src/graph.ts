/**
 * Graph-first code context. Claude learns where things are from a small map and asks for the
 * exact symbol or line range, instead of reading whole files into a context it re-reads every reply.
 *
 *  - sessionCodeMap(): compact repo map + "Grep, then ranged Read" guidance at session start.
 *  - relevantCode(): the few files/symbols matching a prompt (names, paths, line ranges; no bodies).
 *
 * The scan is cached per project under ~/.grug/cache/graph and refreshed in the background
 * (`grug warm`), so hooks never walk a big repo on the hot path.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { paths, userHome, writeFileAtomic } from './config.js';
import { RepoFile, renderRepoMap, scanRepo } from './compress/repomap.js';
import { extractSymbolLines, languageOf } from './compress/skeleton.js';
import { findSymbol } from './mcp.js';
import { estimateTokens } from './tokens.js';
import { rank } from './relevance.js';
import { projectKey } from './memory/store.js';

export interface GraphIndex {
  v: 1;
  root: string;
  built: number;
  files: RepoFile[];
  /** EXTRACTOR_V that parsed the files; entries from another version are read again. */
  x?: number;
}

/** Bump when symbol or import extraction changes. */
const EXTRACTOR_V = 1;

const MARKERS = ['.git', 'package.json', 'pyproject.toml', 'setup.py', 'requirements.txt', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'mix.exs', 'Package.swift', 'CMakeLists.txt', 'Makefile', 'deno.json', 'tsconfig.json'];
export const STALE_MS = 10 * 60 * 1000;

/** A code project: has a repo/build marker and is not the home directory or filesystem root. */
export function isCodeProject(cwd: string): boolean {
  const abs = path.resolve(cwd);
  if (abs === path.resolve(userHome()) || abs === path.parse(abs).root) return false;
  return MARKERS.some((m) => fs.existsSync(path.join(abs, m)));
}

function indexPath(cwd: string): string {
  return path.join(paths.cache(), 'graph', `${projectKey(cwd).replace(/[^\w.~-]/g, '_')}.json`);
}

export function loadGraphIndex(cwd: string): GraphIndex | null {
  try {
    const g = JSON.parse(fs.readFileSync(indexPath(cwd), 'utf8'));
    return g && g.v === 1 && Array.isArray(g.files) ? g : null;
  } catch {
    return null;
  }
}

/** Scan and cache. With a deadline, returns null (and caches nothing) if the scan could not finish. */
export function buildGraphIndex(cwd: string, deadline = 0): GraphIndex | null {
  const root = path.resolve(cwd);
  const old = loadGraphIndex(cwd);
  // Unchanged files (same mtime and size) need no second read: hand the scan what is already parsed.
  const reuse = new Map((old?.x === EXTRACTOR_V && old.root === root ? old.files : []).map((f) => [f.rel, f]));
  const files = (scanRepo as (dir: string, maxFiles: number, deadline: number, reuse: Map<string, RepoFile>) => ReturnType<typeof scanRepo>)(root, 5000, deadline, reuse);
  if (!files.complete && deadline) return null;
  // Keep the relative imports (dependency chain in code hints, and importedBy of reused entries); drop the rest to keep the cache small.
  const g: GraphIndex = { v: 1, root, built: Date.now(), x: EXTRACTOR_V, files: files.map((f) => ({ ...f, imports: f.imports.filter((i) => i.startsWith('.')).slice(0, 32) })) };
  try {
    writeFileAtomic(indexPath(cwd), JSON.stringify(g)); // compact: every hook parses this file
  } catch {
    /* best-effort */
  }
  return g;
}

/** Cached index, or a quick synchronous build for small repos. `stale` = refresh in the background. */
export function graphIndexFor(cwd: string, buildMs = 120): { index: GraphIndex | null; stale: boolean } {
  const cached = loadGraphIndex(cwd);
  if (cached) return { index: cached, stale: Date.now() - cached.built > STALE_MS };
  const built = buildMs > 0 ? buildGraphIndex(cwd, Date.now() + buildMs) : null;
  return { index: built, stale: !built };
}

const REFRESH_DEBOUNCE_MS = 45 * 1000;

/** True at most once per debounce window per project: time to rescan the graph in the background. */
export function refreshGraphSoon(cwd: string, now = Date.now()): boolean {
  const marker = indexPath(cwd).replace(/\.json$/, '.refresh');
  try {
    const last = Number(fs.readFileSync(marker, 'utf8'));
    if (Number.isFinite(last) && now >= last && now - last < REFRESH_DEBOUNCE_MS) return false;
  } catch {
    /* first time */
  }
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, String(now));
    return true;
  } catch {
    return false;
  }
}

/**
 * The index with just-edited files rescanned from disk (so a symbol added a minute ago is
 * findable before the background rescan lands). Cheap: at most `max` files are read.
 */
export function overlayFresh(index: GraphIndex, fresh: string[], max = 12): GraphIndex {
  if (!fresh.length) return index;
  const byRel = new Map(index.files.map((f) => [f.rel, f]));
  const files = [...index.files];
  for (const rel of [...new Set(fresh)].slice(-max)) {
    const abs = path.join(index.root, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      const gone = byRel.get(rel); // deleted or moved
      if (gone) files.splice(files.indexOf(gone), 1);
      continue;
    }
    if (!st.isFile() || st.size > 512 * 1024) continue;
    const old = byRel.get(rel);
    if (old && old.mtime === st.mtimeMs && old.bytes === st.size) continue;
    let symbols: string[] = [];
    let symLines: number[] = [];
    if (languageOf(rel)) {
      try {
        const syms = extractSymbolLines(fs.readFileSync(abs, 'utf8'), rel);
        symbols = syms.map((x) => x.name);
        symLines = syms.map((x) => x.line);
      } catch {
        continue;
      }
    }
    const entry: RepoFile = { rel, bytes: st.size, mtime: st.mtimeMs, symbols, symLines, imports: old?.imports || [], importedBy: old?.importedBy || 0 };
    if (old) files[files.indexOf(old)] = entry;
    else files.push(entry);
  }
  return { ...index, files };
}

export const GRAPH_FIRST =
  'Before reading a whole file, use the code map and line ranges here: Grep for the symbol, then Read with offset/limit for just that part ' +
  '(a ranged Read also satisfies Edit).';

/** Session-start block: instruction + compact repo map (hot files from memory rank higher). */
export function sessionCodeMap(cwd: string, budgetTokens: number, hotFiles: string[] = []): { text: string; tokens: number; files: number; stale: boolean } | null {
  if (!isCodeProject(cwd)) return null;
  const { index, stale } = graphIndexFor(cwd);
  const head = `[grugbrain code map: ${GRAPH_FIRST} Map: important files first (←N = imported by N files) with top-level symbols; a snapshot, verify before relying.]`;
  if (!index || !index.files.length) return { text: `[grugbrain: ${GRAPH_FIRST}]`, tokens: 40, files: 0, stale };
  const boost = new Map<string, number>();
  hotFiles.forEach((f, i) => boost.set(f, Math.max(1, 6 - i * 0.5)));
  // Code files and top-level docs only; a session map is about where the code lives.
  const files = index.files.filter((f) => f.symbols.length || /(^|\/)(readme|claude|agents|contributing)\.md$/i.test(f.rel));
  const map = renderRepoMap(index.root, files, Math.max(80, budgetTokens - estimateTokens(head)), boost, 6);
  const text = `${head}\n${map.text.trimEnd()}`;
  return { text, tokens: estimateTokens(text), files: files.length - map.omitted, stale };
}

function bareName(sym: string): string {
  return sym.replace(/\(\)$/, '').replace(/^(class|interface|type|enum|struct|trait|record)\s+/, '');
}

/**
 * A compound identifier (camelCase, snake_case) standing alone in the prompt. A plain word
 * (start, order, state) is ordinary English ("restart"), so it has to pass the relevance gate.
 */
function namedInPrompt(name: string, promptLower: string): boolean {
  if (name.length < 5 || !/_|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(name)) return false;
  return new RegExp(`(?<![\\w$])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`).test(promptLower);
}

function splitIdent(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_./-]+/g, ' ').toLowerCase();
}

export interface CodeHint {
  /** Repo-relative path of the hinted file. */
  file: string;
  /** Dedupe keys: the file and each symbol shown. */
  keys: string[];
  line: string;
}

/** In-project files this file imports (relative imports only), in source order, at most `max`. */
export function projectImports(index: GraphIndex, f: RepoFile, max = 3): string[] {
  const byStem = new Map<string, RepoFile>();
  for (const x of index.files) {
    byStem.set(x.rel, x);
    byStem.set(x.rel.replace(/\.[^./]+$/, ''), x);
    byStem.set(x.rel.replace(/\/index\.[^./]+$/, ''), x);
  }
  const out: string[] = [];
  for (const imp of f.imports || []) {
    if (!imp.startsWith('.')) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), imp)).replace(/\.(js|mjs|cjs)$/, '');
    const hit = byStem.get(target);
    if (hit && hit !== f && !out.includes(hit.rel)) out.push(hit.rel);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Files/symbols relevant to a prompt: "- src/a.ts: foo() L10-42, class Bar L50-90". No bodies.
 * `terms` come from queryTerms(prompt); `promptLower` catches exact identifiers and file names.
 */
export function relevantCode(
  cwd: string,
  terms: string[],
  promptLower: string,
  maxHints = 5,
  exclude: Set<string> = new Set(),
  opts: { fresh?: string[]; strictness?: number } = {}
): CodeHint[] {
  if (!terms.length || !isCodeProject(cwd)) return [];
  const loaded = loadGraphIndex(cwd);
  if (!loaded) return [];
  const index = overlayFresh(loaded, opts.fresh || []);
  const minCoverage = 0.3 * (opts.strictness || 1);
  type Doc = { file: RepoFile; sym?: string; symLine?: number; text: string; exact: boolean };
  const docs: Doc[] = [];
  for (const f of index.files) {
    const base = path.posix.basename(f.rel).replace(/\.[^.]+$/, '').toLowerCase();
    const relText = `${f.rel.toLowerCase()} ${splitIdent(f.rel)}`;
    docs.push({ file: f, text: relText, exact: base.length >= 4 && new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(promptLower) });
    f.symbols.forEach((s, i) => {
      const name = bareName(s);
      if (name.length < 3) return;
      docs.push({
        file: f,
        sym: s,
        symLine: f.symLines?.[i],
        text: `${name.toLowerCase()} ${splitIdent(name)} ${relText}`,
        exact: namedInPrompt(name, promptLower)
      });
    });
  }
  const ranked = rank(
    docs.map((d) => d.text),
    terms,
    docs.map((d) => (d.exact ? 3 : d.sym ? 1 : 0.8))
  ).filter((r) => docs[r.index].exact || (r.matched >= 2 && r.coverage >= minCoverage));
  // Group chosen symbols by file, best first.
  const byFile = new Map<string, { file: RepoFile; syms: Array<{ sym: string; line?: number }>; score: number }>();
  for (const r of ranked) {
    const d = docs[r.index];
    if (d.sym && exclude.has(`g:${d.file.rel}#${d.sym}`)) continue;
    const g = byFile.get(d.file.rel) || { file: d.file, syms: [], score: r.score };
    if (!d.sym && exclude.has(`g:${d.file.rel}`)) continue;
    if (!byFile.has(d.file.rel) && byFile.size >= maxHints) continue;
    if (d.sym && g.syms.length < 3 && !g.syms.some((x) => x.sym === d.sym)) g.syms.push({ sym: d.sym, line: d.symLine });
    byFile.set(d.file.rel, g);
  }
  const out: CodeHint[] = [];
  for (const g of [...byFile.values()].slice(0, maxHints)) {
    const abs = path.join(index.root, g.file.rel);
    let code = '';
    if (g.syms.length && g.file.bytes <= 512 * 1024) {
      try {
        code = fs.readFileSync(abs, 'utf8');
      } catch {
        continue; // file moved since the scan
      }
    }
    const parts: string[] = [];
    for (const s of g.syms) {
      const hit = code ? findSymbol(code, g.file.rel, bareName(s.sym)) : null;
      if (code && !hit) continue; // renamed since the scan
      parts.push(`${s.sym} ${hit ? `L${hit.start}-${hit.end}` : s.line ? `L${s.line}` : ''}`.trim());
    }
    if (g.syms.length && !parts.length) continue;
    const size = g.file.bytes ? ` (${Math.round(g.file.bytes / 1024) || 1}k)` : '';
    // The dependency chain (Aider's repo-map insight): where this code's collaborators live, a few tokens per file.
    const deps = projectImports(index, g.file, 3).map((d) => path.posix.basename(d));
    out.push({
      file: g.file.rel,
      keys: [`g:${g.file.rel}`, ...g.syms.map((s) => `g:${g.file.rel}#${s.sym}`)],
      line: `- ${g.file.rel}${size}${parts.length ? ': ' + parts.join(', ') : ''}${deps.length ? ` → uses ${deps.join(', ')}` : ''}`
    });
  }
  return out;
}
