import { describe, expect, it } from 'vitest';
import { FACTS_RULE, terseStyle } from '../src/compress/caveman.js';
import { estimateTokens } from '../src/tokens.js';

describe('terse output style', () => {
  it('is empty when off and keeps the marker line that resume detection looks for', () => {
    expect(terseStyle('off')).toBe('');
    for (const level of ['lite', 'full'] as const) expect(terseStyle(level).startsWith('Output style (set by grugbrain')).toBe(true);
  });

  it('cuts padding but says a report keeps its facts, in both modes', () => {
    for (const level of ['lite', 'full'] as const) {
      const s = terseStyle(level);
      for (const line of FACTS_RULE) expect(s).toContain(line);
      expect(s).toMatch(/what changed, what was checked and the result, what failed or was not done/);
      expect(s).toMatch(/Full plain sentences for warnings, irreversible steps and questions/);
      expect(s).toMatch(/commits, pull requests and docs is normal prose/);
    }
  });

  it('no longer forbids the closing summary a report needs', () => {
    expect(terseStyle('lite')).not.toMatch(/no closing summary/);
    expect(terseStyle('full')).not.toMatch(/no recap/);
  });

  it('stays small: it is sent at every session and subagent start', () => {
    expect(estimateTokens(terseStyle('full'))).toBeLessThan(260);
    expect(estimateTokens(terseStyle('lite'))).toBeLessThan(230);
  });
});
