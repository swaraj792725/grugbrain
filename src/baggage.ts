/**
 * What a chat carries on every reply before any work is in it. Right after a session start or a compaction,
 * Claude Code puts the same listings back: deferred tool names (every connector tool), the skill listing,
 * skills that were invoked earlier (their whole text, again after each compaction), MCP server instructions,
 * the agent listing, CLAUDE.md, hook context. Measured on a real chat (Claude Code 2.1.345): 128k at the first
 * reply after compaction, of which the compaction summary was ~8k. grug cannot remove these from a hook;
 * the user can (connectors, plugins, /clear), so this shows the numbers and the owner of each part.
 */

import * as fs from 'node:fs';
import { estimateTokens } from './tokens.js';

export interface BaggagePart {
  key: 'tools' | 'skills' | 'invoked' | 'mcp' | 'agents' | 'instructions' | 'hooks' | 'summary';
  label: string;
  tokens: number;
  /** Short detail: biggest owners, counts, names. */
  detail: string;
}

export interface Baggage {
  /** 'compaction' when measured after the last compaction, 'start' when after the session start. */
  after: 'compaction' | 'start';
  ts: string;
  /** Context of the first reply after that point (input + cache read + cache write). */
  total: number;
  /** Of total, the part read from cache (system prompt and tool definitions that did not change). */
  cached: number;
  parts: BaggagePart[];
  /** Sum of parts (the listed baggage, estimate). */
  listed: number;
  /** Tool definitions sent in full with every request (from Claude Code's request record, when it keeps one). */
  defs?: { count: number; tokens: number; detail: string };
  model: string;
}

const TAIL = 32 * 1024 * 1024;

function readTail(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TAIL);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const s = buf.toString('utf8');
      return len < size ? '\u0000' + s.slice(s.indexOf('\n') + 1) : s; // \0 marks "start of file not read"
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

const tok = (s: string) => (s ? estimateTokens(s) : 0);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function top(counts: Map<string, number>, n = 3): string {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
}

/** Connector name for an MCP tool line (`mcp__dailybuz__list_records` -> dailybuz). Claude.ai connectors have uuid names. */
function serverOf(line: string): string | undefined {
  const m = /^mcp__(.+?)__/.exec(line);
  if (!m) return undefined;
  const s = m[1].replace(/^plugin_/, '');
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(s) ? 'claude.ai connector' : s;
}

/** Measure the baggage at the last compaction (or the session start) of a transcript. Null when not found. */
export function baggage(file: string): Baggage | null {
  const text = readTail(file);
  if (!text) return null;
  const lines = text.split('\n');
  const bounds: number[] = [];
  for (let i = lines.length - 1; i >= 0 && bounds.length < 4; i--) {
    if (!lines[i].includes('"compact_boundary"')) continue;
    try {
      const e = JSON.parse(lines[i]);
      if (e?.type === 'system' && e.subtype === 'compact_boundary') bounds.push(i); // not a tool result that mentions the word
    } catch {
      /* partial line */
    }
  }
  // The newest compaction may have no reply yet (still running): fall back to the one before, then the start.
  if (!text.startsWith('\u0000')) bounds.push(-1);
  for (const from of bounds) {
    const b = measure(lines, from);
    if (b) return b;
  }
  return null;
}

function measure(lines: string[], from: number): Baggage | null {
  const after: Baggage['after'] = from < 0 ? 'start' : 'compaction';
  const sum: Record<BaggagePart['key'], number> = { tools: 0, skills: 0, invoked: 0, mcp: 0, agents: 0, instructions: 0, hooks: 0, summary: 0 };
  const servers = new Map<string, number>();
  const plugins = new Map<string, number>();
  const invokedNames: string[] = [];
  let toolCount = 0;
  let skillCount = 0;
  let mcpServers = 0;
  let defs: Baggage['defs'];
  for (let i = from + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l || (!l.includes('"attachment"') && !l.includes('"isCompactSummary"') && !l.includes('"assistant"') && !l.includes('"api-request-shape"'))) continue;
    let e: any;
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (e.type === 'assistant' && !e.isSidechain) {
      const u = e.message?.usage;
      if (!u) continue;
      const cached = u.cache_read_input_tokens || 0;
      const total = (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0);
      const nTools = toolCount;
      const parts: BaggagePart[] = (
        [
          ['tools', 'tool names (deferred)', `${nTools} tools${servers.size ? `; ${top(servers)}` : ''}`],
          ['skills', 'skill listing', `${skillCount} skills${plugins.size ? `; ${top(plugins)}` : ''}`],
          ['invoked', 'skills used earlier, put back whole', invokedNames.join(', ')],
          ['mcp', 'MCP server instructions', `${mcpServers} servers`],
          ['agents', 'agent listing', ''],
          ['instructions', 'CLAUDE.md / project rules', ''],
          ['hooks', 'hook context (grug and others)', ''],
          ['summary', 'compaction summary (your work)', '']
        ] as Array<[BaggagePart['key'], string, string]>
      )
        .map(([key, label, detail]) => ({ key, label, tokens: sum[key], detail }))
        .filter((p) => p.tokens > 0);
      return { after, ts: String(e.timestamp || ''), total, cached, parts, listed: parts.reduce((s, p) => s + p.tokens, 0), model: String(e.message?.model || ''), defs };
    }
    if (e.type === 'api-request-shape' && Array.isArray(e.shape?.tools)) {
      const owners = new Map<string, number>();
      let chars = 0;
      for (const t of e.shape.tools) {
        const n = JSON.stringify(t).length;
        chars += n;
        const name = String(t?.name || '');
        const o = serverOf(name) || (name.startsWith('mcp__') ? 'mcp' : 'Claude Code built-in');
        owners.set(o, (owners.get(o) || 0) + Math.round(n / 4));
      }
      const detail = [...owners.entries()]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 3)
        .map(([o, v]) => `${o} ${k(v)}`)
        .join(', ');
      defs = { count: e.shape.tools.length, tokens: Math.round(chars / 4), detail };
      continue;
    }
    if (e.isCompactSummary) {
      const c = e.message?.content;
      sum.summary += tok(typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => b?.text || '').join('\n') : '');
      continue;
    }
    const a = e.attachment;
    if (!a || typeof a !== 'object') continue;
    switch (a.type) {
      case 'deferred_tools_delta': {
        const added = strs(a.addedLines);
        toolCount += added.length;
        sum.tools += tok(added.join('\n'));
        for (const x of added) {
          const s = serverOf(x);
          if (s) servers.set(s, (servers.get(s) || 0) + 1);
        }
        break;
      }
      case 'skill_listing': {
        const c = String(a.content || '');
        sum.skills += tok(c);
        const names = strs(a.names);
        skillCount += typeof a.skillCount === 'number' ? a.skillCount : names.length;
        for (const n of names) {
          const p = n.includes(':') ? n.slice(0, n.indexOf(':')) : 'not from a plugin';
          plugins.set(p, (plugins.get(p) || 0) + 1);
        }
        break;
      }
      case 'invoked_skills':
        for (const s of Array.isArray(a.skills) ? a.skills : []) {
          sum.invoked += tok(String(s?.content || ''));
          if (s?.name) invokedNames.push(String(s.name));
        }
        break;
      case 'mcp_instructions_delta':
        sum.mcp += tok(strs(a.addedBlocks).join('\n'));
        mcpServers += strs(a.addedNames).length;
        break;
      case 'agent_listing_delta':
        sum.agents += tok(strs(a.addedLines).join('\n'));
        break;
      case 'instructions':
        sum.instructions += tok(JSON.stringify(a.files ?? ''));
        break;
      case 'hook_additional_context':
        sum.hooks += tok(typeof a.content === 'string' ? a.content : JSON.stringify(a.content ?? ''));
        break;
    }
  }
  return null; // no reply yet after that point
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Lines for `grug context` / doctor. */
export function baggageLines(b: Baggage): string[] {
  const out = [
    `first reply after the ${b.after === 'compaction' ? 'last compaction' : 'session start'}: ${k(b.total)} context, ${k(b.cached)} of it from cache (system prompt + tool definitions)`
  ];
  if (b.defs) out.push(`  ${k(b.defs.tokens).padStart(7)}  tool definitions sent in full, inside the cached part (${b.defs.count} tools; ${b.defs.detail})`);
  for (const p of [...b.parts].sort((x, y) => y.tokens - x.tokens))
    out.push(`  ${k(p.tokens).padStart(7)}  ${p.label}${p.detail ? ` (${p.detail})` : ''}`);
  const rest = b.total - b.cached - b.listed;
  if (rest > 0) out.push(`  ${k(rest).padStart(7)}  the rest: kept recent messages, your prompt, reminders`);
  return out;
}

/** What the user can do about the biggest parts (grug cannot remove them from a hook). */
export function baggageFixes(b: Baggage): string[] {
  const by = Object.fromEntries(b.parts.map((p) => [p.key, p.tokens])) as Partial<Record<BaggagePart['key'], number>>;
  const out: string[] = [];
  if ((by.tools || 0) >= 5000) out.push('turn off connectors this chat does not need (each connector tool name is re-sent on every reply)');
  if ((by.skills || 0) >= 5000) out.push('turn off unused plugins in the Claude app (their skills are listed on every reply)');
  if ((by.invoked || 0) >= 3000) out.push('/clear when the task changes: skills used once come back whole after every compaction');
  return out;
}
