/**
 * Token estimation and pricing.
 * Estimates are only used where no real count exists; the proxy records real `usage` numbers.
 */

/** Rough token estimate. Code and symbols tokenize denser than prose. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const len = text.length;
  const sample = text.length > 4000 ? text.slice(0, 4000) : text;
  const symbols = (sample.match(/[{}()[\];=<>+\-*/\\|&^%$#@!~`"',.:]/g) || []).length;
  const ratio = symbols / sample.length > 0.08 ? 3.2 : 4.0;
  return Math.ceil(len / ratio);
}

export interface ModelPrice {
  input: number; // $ per 1M tokens
  output: number;
}

interface PriceRow {
  re: RegExp;
  price: ModelPrice;
  /** Cache-read price as a share of the input price. Default 0.1. */
  read?: number;
  /** A dearer tier that applies when the prompt is larger than `above` tokens. */
  big?: { above: number; price: ModelPrice };
}

/** Cache-read share of the input price for models with no row of their own. */
export const CACHE_READ_MULT = 0.1;
export const CACHE_WRITE_MULT = 1.25; // 5-minute TTL
export const CACHE_WRITE_1H_MULT = 2; // 1-hour TTL

// Official list prices, $ per 1M tokens. The first match wins, so newer and narrower rows come first.
// "-5-6" is a minor version (5.6); "-5-20260301" is a dated id of the base model, hence (?!\d).
const ROWS: PriceRow[] = [
  { re: /^claude-(?:fable|mythos)-5-1(?!\d)/, price: { input: 10, output: 50 }, read: 0.025 },
  { re: /^claude-(?:fable|mythos)-5-\d{1,2}(?!\d)/, price: { input: 8, output: 40 }, read: 0.025 }, // 5.2 and later
  { re: /^claude-(?:fable|mythos)/, price: { input: 10, output: 50 } }, // Fable 5 / Mythos 5
  { re: /^claude-opus-5-\d{1,2}(?!\d)/, price: { input: 4, output: 20 }, read: 0.05 }, // 5.5, 5.6
  { re: /^claude-opus-4-[01](?!\d)|^claude-opus-4-\d{8}|^claude-opus-4$|^claude-3-opus/, price: { input: 15, output: 75 } },
  { re: /^claude-opus/, price: { input: 5, output: 25 } }, // Opus 5, 4.5 to 4.8
  { re: /^claude-sonnet-5-\d{1,2}(?!\d)/, price: { input: 2, output: 10 }, read: 0.05 }, // 5.5, 5.6
  { re: /^claude-sonnet-5(?!\d)/, price: { input: 2, output: 10 } },
  { re: /^claude-sonnet/, price: { input: 3, output: 15 } },
  { re: /^claude-haiku-5/, price: { input: 0.1, output: 0.5 }, big: { above: 100_000, price: { input: 0.5, output: 2.5 } } },
  { re: /^claude-haiku/, price: { input: 1, output: 5 } }, // Haiku 4.5
  { re: /^claude-3-5-haiku/, price: { input: 0.8, output: 4 } },
  { re: /^claude-3-haiku/, price: { input: 0.25, output: 1.25 } },
  // Other apps (Antigravity, Codex): list prices, an estimate; their cache reads are also ~10% of input.
  { re: /^gemini-2\.5-flash/, price: { input: 0.3, output: 2.5 } },
  { re: /^gemini-2\.5-pro/, price: { input: 1.25, output: 10 } },
  { re: /^gpt-5-mini/, price: { input: 0.25, output: 2 } },
  { re: /^gpt-5-nano/, price: { input: 0.05, output: 0.4 } },
  { re: /^gpt-5/, price: { input: 1.25, output: 10 } },
  { re: /^o3/, price: { input: 2, output: 8 } },
  { re: /^o4-mini/, price: { input: 1.1, output: 4.4 } },
  { re: /^gemini-.*flash/, price: { input: 0.5, output: 3 } },
  { re: /^gemini-/, price: { input: 2, output: 12 } }
];

const UNKNOWN: ModelPrice = { input: 3, output: 15 };

function rowFor(model: string | undefined): PriceRow | undefined {
  const m = (model || '').replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '');
  for (const row of ROWS) if (row.re.test(m)) return row;
  return undefined;
}

/**
 * List price of a model. `promptTokens` (input + cache read + cache write of one request) picks the
 * tier on models priced by prompt size (Haiku 5.5: dearer above 100k); without it the base tier is used.
 */
export function priceFor(model: string | undefined, promptTokens = 0): ModelPrice {
  const row = rowFor(model);
  if (!row) return { ...UNKNOWN };
  return { ...(row.big && promptTokens > row.big.above ? row.big.price : row.price) };
}

/** Cache-read price as a share of the model's input price: 0.025 Fable 5.1+, 0.05 Opus/Sonnet 5.5+, else 0.1. */
export function cacheReadMult(model: string | undefined): number {
  return rowFor(model)?.read ?? CACHE_READ_MULT;
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  /** One entry per sampling step of the request, as Claude Code records it. */
  iterations?: Array<Usage & { type?: string }>;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function messageSteps(u: Usage): Usage[] {
  if (!Array.isArray(u.iterations)) return [];
  return u.iterations.filter((i) => i && typeof i === 'object' && (i.type === undefined || i.type === 'message'));
}

function totalOf(u: Usage): number {
  return n(u.input_tokens) + n(u.output_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
}

/**
 * Usage with its totals filled in. Some Claude Code builds write a reply with all four totals at 0
 * and the real numbers only in `iterations`; read as written, such a reply costs nothing and looks
 * like an empty context. Anything else is returned unchanged.
 */
export function normalizeUsage(raw: unknown): Usage {
  if (!raw || typeof raw !== 'object') return {};
  const u = raw as Usage;
  const steps = messageSteps(u);
  if (totalOf(u) > 0 || !steps.length) return u;
  const sum = { input: 0, output: 0, read: 0, write: 0, w5: 0, w1: 0 };
  for (const s of steps) {
    sum.input += n(s.input_tokens);
    sum.output += n(s.output_tokens);
    sum.read += n(s.cache_read_input_tokens);
    sum.write += n(s.cache_creation_input_tokens);
    sum.w5 += n(s.cache_creation?.ephemeral_5m_input_tokens);
    sum.w1 += n(s.cache_creation?.ephemeral_1h_input_tokens);
  }
  return {
    ...u,
    input_tokens: sum.input,
    output_tokens: sum.output,
    cache_read_input_tokens: sum.read,
    cache_creation_input_tokens: sum.write,
    cache_creation: { ephemeral_5m_input_tokens: sum.w5, ephemeral_1h_input_tokens: sum.w1 }
  };
}

/** Prompt size of one request: fresh input + cache read + cache write. */
export function promptTokensOf(u: Usage): number {
  return n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
}

/**
 * Size of the context a reply was made with. When the totals are missing, this is the last sampling
 * step's prompt (summing the steps would count the same context several times). 0 = unknown.
 */
export function contextTokensOf(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const u = raw as Usage;
  if (totalOf(u) > 0) return promptTokensOf(u);
  const steps = messageSteps(u);
  return steps.length ? promptTokensOf(steps[steps.length - 1]) : 0;
}

/** Cache-write cost multiplier weighted by TTL mix (1h writes cost 2x, 5m writes 1.25x). */
export function cacheWriteMult(u: Usage): number {
  const total = u.cache_creation_input_tokens || 0;
  const h1 = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  if (!total || !h1) return CACHE_WRITE_MULT;
  const m5 = Math.max(0, total - h1);
  return (h1 * CACHE_WRITE_1H_MULT + m5 * CACHE_WRITE_MULT) / total;
}

/** Actual $ cost of a request at list prices. Pass usage through normalizeUsage first when it comes from a transcript. */
export function costOf(model: string | undefined, u: Usage): number {
  const p = priceFor(model, promptTokensOf(u));
  const inp = (u.input_tokens || 0) * p.input;
  const read = (u.cache_read_input_tokens || 0) * p.input * cacheReadMult(model);
  const write = (u.cache_creation_input_tokens || 0) * p.input * cacheWriteMult(u);
  const out = (u.output_tokens || 0) * p.output;
  return (inp + read + write + out) / 1e6;
}

/** $ saved by cache reads vs. paying full input price for those tokens. */
export function cacheSavingsOf(model: string | undefined, u: Usage): number {
  const p = priceFor(model, promptTokensOf(u));
  return ((u.cache_read_input_tokens || 0) * p.input * (1 - cacheReadMult(model))) / 1e6;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

export function fmtUsd(n: number): string {
  if (n >= 100) return '$' + n.toFixed(0);
  if (n >= 1) return '$' + n.toFixed(2);
  return '$' + n.toFixed(4);
}
