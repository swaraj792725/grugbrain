import { describe, expect, it } from 'vitest';
import {
  cacheReadMult, cacheSavingsOf, contextTokensOf, costOf, normalizeUsage, priceFor, promptTokensOf
} from '../src/tokens.js';

describe('list prices', () => {
  it('prices each current model as listed', () => {
    const rows: Array<[string, number, number, number]> = [
      ['claude-fable-5-2', 8, 40, 0.025],
      ['claude-mythos-5-2', 8, 40, 0.025],
      ['claude-fable-5-1', 10, 50, 0.025],
      ['claude-mythos-5-1', 10, 50, 0.025],
      ['claude-fable-5', 10, 50, 0.1],
      ['claude-mythos-5', 10, 50, 0.1],
      ['claude-opus-5-6', 4, 20, 0.05],
      ['claude-opus-5-5', 4, 20, 0.05],
      ['claude-opus-5', 5, 25, 0.1],
      ['claude-opus-4-8', 5, 25, 0.1],
      ['claude-opus-4-5-20251101', 5, 25, 0.1],
      ['claude-opus-4-1-20250805', 15, 75, 0.1],
      ['claude-opus-4-20250514', 15, 75, 0.1],
      ['claude-3-opus-20240229', 15, 75, 0.1],
      ['claude-sonnet-5-6', 2, 10, 0.05],
      ['claude-sonnet-5-5', 2, 10, 0.05],
      ['claude-sonnet-5', 2, 10, 0.1],
      ['claude-sonnet-4-6', 3, 15, 0.1],
      ['claude-haiku-5-5', 0.1, 0.5, 0.1],
      ['claude-haiku-4-5-20251001', 1, 5, 0.1],
      ['claude-3-5-haiku-20241022', 0.8, 4, 0.1],
      ['some-unknown-model', 3, 15, 0.1]
    ];
    for (const [model, input, output, read] of rows) {
      expect(priceFor(model), model).toEqual({ input, output });
      expect(cacheReadMult(model), model).toBe(read);
    }
  });

  it('tells a dated id of the base model from a minor version', () => {
    expect(priceFor('claude-opus-5-20260301')).toEqual({ input: 5, output: 25 });
    expect(cacheReadMult('claude-opus-5-20260301')).toBe(0.1);
    expect(priceFor('claude-opus-5-5-20260815')).toEqual({ input: 4, output: 20 });
    expect(priceFor('claude-fable-5-20260401')).toEqual({ input: 10, output: 50 });
    expect(cacheReadMult('claude-fable-5-20260401')).toBe(0.1);
    expect(priceFor('claude-sonnet-5-20260301')).toEqual({ input: 2, output: 10 });
    expect(cacheReadMult('claude-sonnet-5-20260301')).toBe(0.1);
  });

  it('strips cloud prefixes and ignores a context suffix', () => {
    expect(priceFor('us.anthropic.claude-opus-5-5')).toEqual({ input: 4, output: 20 });
    expect(priceFor('global.anthropic.claude-fable-5-2')).toEqual({ input: 8, output: 40 });
    expect(priceFor('claude-opus-5-6[1m]')).toEqual({ input: 4, output: 20 });
    expect(cacheReadMult('eu.anthropic.claude-sonnet-5-6')).toBe(0.05);
    expect(priceFor(undefined)).toEqual({ input: 3, output: 15 });
  });

  it('returns a fresh object each time', () => {
    const a = priceFor('claude-opus-5-5');
    a.input = 999;
    expect(priceFor('claude-opus-5-5').input).toBe(4);
  });

  it('prices Haiku 5.5 by prompt size', () => {
    expect(priceFor('claude-haiku-5-5', 100_000)).toEqual({ input: 0.1, output: 0.5 });
    expect(priceFor('claude-haiku-5-5', 100_001)).toEqual({ input: 0.5, output: 2.5 });
    const small = costOf('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1000 });
    expect(small).toBeCloseTo((50_000 * 0.1 + 1000 * 0.5) / 1e6, 10);
    const big = costOf('claude-haiku-5-5', { input_tokens: 1000, cache_read_input_tokens: 150_000, output_tokens: 1000 });
    expect(big).toBeCloseTo((1000 * 0.5 + 150_000 * 0.5 * 0.1 + 1000 * 2.5) / 1e6, 10);
  });
});

describe('request cost', () => {
  it('prices cache reads per model', () => {
    const u = { input_tokens: 2, cache_read_input_tokens: 1_000_000, output_tokens: 0 };
    expect(costOf('claude-opus-5-5', u)).toBeCloseTo(0.2 + 8e-6, 8); // $0.20 per 1M read
    expect(costOf('claude-fable-5-2', u)).toBeCloseTo(0.2 + 16e-6, 8); // $0.20 per 1M read
    expect(costOf('claude-fable-5-1', u)).toBeCloseTo(0.25 + 20e-6, 8);
    expect(costOf('claude-sonnet-5-5', u)).toBeCloseTo(0.1 + 4e-6, 8);
    expect(costOf('claude-opus-5', u)).toBeCloseTo(0.5 + 10e-6, 8);
  });

  it('prices cache writes by lifetime', () => {
    const h1 = { cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } };
    const m5 = { cache_creation_input_tokens: 1_000_000 };
    expect(costOf('claude-fable-5-2', h1)).toBeCloseTo(16, 8);
    expect(costOf('claude-fable-5-2', m5)).toBeCloseTo(10, 8);
    expect(costOf('claude-opus-5-6', h1)).toBeCloseTo(8, 8);
  });

  it('counts what cache reads saved against the full input price', () => {
    const u = { cache_read_input_tokens: 1_000_000 };
    expect(cacheSavingsOf('claude-opus-5-5', u)).toBeCloseTo(4 * 0.95, 8);
    expect(cacheSavingsOf('claude-fable-5-2', u)).toBeCloseTo(8 * 0.975, 8);
    expect(cacheSavingsOf('claude-sonnet-4-6', u)).toBeCloseTo(3 * 0.9, 8);
  });
});

describe('usage as Claude Code writes it', () => {
  const zeroTop = {
    input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 138240, ephemeral_5m_input_tokens: 0 },
    iterations: [{
      input_tokens: 2, output_tokens: 1102, cache_read_input_tokens: 47229, cache_creation_input_tokens: 138240,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 138240 }, type: 'message'
    }]
  };
  const normal = {
    input_tokens: 2, cache_creation_input_tokens: 19721, cache_read_input_tokens: 153788, output_tokens: 1205,
    cache_creation: { ephemeral_1h_input_tokens: 19721, ephemeral_5m_input_tokens: 0 },
    iterations: [{
      input_tokens: 2, output_tokens: 1205, cache_read_input_tokens: 153788, cache_creation_input_tokens: 19721,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 19721 }, type: 'message'
    }]
  };

  it('rebuilds missing totals from the sampling steps', () => {
    const u = normalizeUsage(zeroTop);
    expect(u.input_tokens).toBe(2);
    expect(u.output_tokens).toBe(1102);
    expect(u.cache_read_input_tokens).toBe(47229);
    expect(u.cache_creation_input_tokens).toBe(138240);
    expect(u.cache_creation?.ephemeral_1h_input_tokens).toBe(138240);
    expect(contextTokensOf(zeroTop)).toBe(2 + 47229 + 138240);
    expect(costOf('claude-fable-5-2', u)).toBeGreaterThan(2); // 138k written at $16 per 1M
  });

  it('leaves usage with real totals alone', () => {
    expect(normalizeUsage(normal)).toBe(normal);
    expect(contextTokensOf(normal)).toBe(2 + 19721 + 153788);
    expect(promptTokensOf(normal)).toBe(2 + 19721 + 153788);
  });

  it('sums the steps for cost but takes the last one for context size', () => {
    const two = {
      input_tokens: 0, output_tokens: 0,
      iterations: [
        { type: 'message', input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 },
        { type: 'message', input_tokens: 20, cache_read_input_tokens: 3000, output_tokens: 7 }
      ]
    };
    const u = normalizeUsage(two);
    expect(u.input_tokens).toBe(30);
    expect(u.cache_read_input_tokens).toBe(4000);
    expect(u.output_tokens).toBe(12);
    expect(contextTokensOf(two)).toBe(3020);
  });

  it('copes with junk', () => {
    expect(normalizeUsage(null)).toEqual({});
    expect(normalizeUsage('x')).toEqual({});
    expect(contextTokensOf(undefined)).toBe(0);
    expect(contextTokensOf({})).toBe(0);
    expect(normalizeUsage({ iterations: [] })).toEqual({ iterations: [] });
    expect(contextTokensOf({ iterations: [null, { type: 'compaction', input_tokens: 9 }] })).toBe(0);
    expect(normalizeUsage({ input_tokens: -5, iterations: [{ input_tokens: 'x' }] }).input_tokens).toBe(0);
  });
});
