import { useSandbox } from './helpers/sandbox.js';
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyCommandRules } from '../src/compress/cmdrules.js';
import { onlyContent, readsData } from '../src/compress/cmdkind.js';
import { summarizeTestOutput } from '../src/compress/testsum.js';
import { trimToolOutput } from '../src/compress/trim.js';
import { compactJson } from '../src/compress/jsoncompact.js';
import { skeletonize } from '../src/compress/skeleton.js';
import { screenshotKey } from '../src/mediaguard.js';
import { transformRequest } from '../src/proxy/transform.js';
import { runHook } from '../src/hooks.js';

const seq = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

/** 300 passing tests, then `n` vitest failures with a long message each. */
const vitestRun = (n: number, msgLen: number) =>
  [
    ...seq(300, (i) => ` ✓ tests/a.test.ts > passes case number ${i}`),
    ...seq(n, (i) => ` FAIL  tests/a.test.ts > case ${i}\nAssertionError: MSG${i}; ${'y'.repeat(msgLen)}\n`),
    ' Test Files  1 failed (1)',
    `      Tests  ${n} failed | 300 passed (${n + 300})`
  ].join('\n');

describe('output trimming and media fixes', () => {
  const sb = useSandbox();

  it('keeps errors from a docker RUN step', () => {
    const out = [
      ...seq(60, (i) => `#8 sha256:${'a'.repeat(40)} ${i}MB / 90MB`),
      ...seq(60, (i) => `#8 ${i}.0 step ${i}`),
      '#8 61.0 npm ERR! code ELIFECYCLE',
      '#8 61.2 AssertionError [ERR_ASSERTION]: 1 == 2'
    ].join('\n');
    const r = applyCommandRules('docker build .', out);
    expect(r.changed).toBe(true);
    expect(r.text).toContain('npm ERR! code ELIFECYCLE');
    expect(r.text).toContain('AssertionError [ERR_ASSERTION]');
  });

  it('says when failure details were truncated', () => {
    const r = summarizeTestOutput(vitestRun(120, 200));
    expect(r.changed).toBe(true);
    const header = r.text.split('\n')[0];
    expect(header).toContain('failure details truncated');
    expect(header).not.toContain('kept in full');
  });

  it('the proxy does not cut a test summary that fits under the raised threshold', () => {
    const body = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: vitestRun(60, 130) }] }
      ]
    };
    const r = transformRequest(body, {
      autoCache: false,
      trimToolResults: true,
      dedupeReads: false,
      testSummaryMinChars: 3000,
      trim: { thresholdChars: 9000, keepHeadChars: 4000, keepTailChars: 3000 }
    });
    expect(vitestRun(60, 130).length).toBeGreaterThan(9000);
    for (let i = 0; i < 60; i++) expect(JSON.stringify(body)).toContain(`MSG${i};`);
  });

  it('keeps test failures printed before more than 40 TypeScript errors', () => {
    const out = [vitestRun(1, 20), ...seq(60, (i) => `src/f${i}.ts(1,1): error TS2322: Type 'string' is not assignable.`), 'Found 60 errors.'].join('\n');
    const r = summarizeTestOutput(out);
    expect(r.text).toContain('MSG0;');
    expect(r.text).toContain('1 failed | 300 passed');
    expect(r.text).toContain('first 30 of 60 TypeScript errors');
    expect(r.text.length).toBeLessThan(out.length * 0.6);
  });

  it('tells content commands from noisy ones', () => {
    for (const c of ['git show HEAD', 'cd /x && git -C y log -p | head -50', 'echo "a; npm test"; cat t.log', 'FOO=1 grep -E "a|b" f']) expect(onlyContent(c), c).toBe(true);
    for (const c of ['ls && npm test', 'npm test | tail -50', 'git push', 'cd /x', 'echo hi']) expect(onlyContent(c), c).toBe(false);
    for (const c of ['cat m.json', 'jq . m.json', 'curl -s u | head -c 100', 'cd a && sed -n 1,9p f']) expect(readsData(c), c).toBe(true);
    for (const c of ['curl -s u', 'gh api repos/a/b', 'echo "| cat"']) expect(readsData(c), c).toBe(false);
  });

  it('keeps exception lines and late errors from the hidden middle', () => {
    const opts = { thresholdChars: 9000, keepHeadChars: 4000, keepTailChars: 3000 };
    const fill = (tag: string) => seq(300, (i) => `${tag} ordinary filler line number ${i}`);
    const probes = ['java.lang.NullPointerException', 'TypeError: x is not a function', 'AssertionError: 1 != 2', '✗ should work', 'npm ERR! boom'];
    const a = trimToolOutput([...fill('a'), ...probes, ...fill('b')].join('\n'), opts).text;
    for (const p of probes) expect(a).toContain(p);
    const b = trimToolOutput([...fill('a'), ...seq(25, (i) => `warning: unused ${i}`), 'error[E0308]: mismatched types', ...fill('b')].join('\n'), opts).text;
    expect(b).toContain('error[E0308]');
    expect(b).toContain('+6 more matching lines not shown');
    expect(b.indexOf('warning: unused 0')).toBeLessThan(b.indexOf('error[E0308]'));
  });

  it('leaves image data URLs alone', () => {
    const url = 'data:image/png;base64,' + 'A'.repeat(20000);
    expect(trimToolOutput(url, { thresholdChars: 9000, keepHeadChars: 4000, keepTailChars: 3000 }).changed).toBe(false);
  });

  it('keeps JSON with 64-bit ids as it is and names every scalar field', () => {
    const objs = JSON.stringify(seq(200, (i) => i).map((i) => ({ name: `svc${i}`, latency_ms: i, error_rate: 0.5, tags: { a: 'q'.repeat(150) } })));
    const r = compactJson(objs, 1000);
    expect(r.changed).toBe(true);
    expect(r.text).toContain('name=svc30 latency_ms=30 error_rate=0.5');
    const big = '[' + seq(200, (i) => `{"id": 17300000000000000${String(i).padStart(2, '0')},"name":"n${i}","x":"${'x'.repeat(100)}"}`).join(',') + ']';
    expect(compactJson(big, 1000).changed).toBe(false);
  });

  it('outlines methods after a one-line def', () => {
    const src = 'def a(): return 1\n\nclass Foo:\n    def bar(self):\n        return 2\n\n    def baz(self) -> int: return 3\n';
    const s = skeletonize(src, 'x.py').skeleton;
    expect(s).toContain('def bar');
    expect(s).toContain('def baz(self) -> int: return 3');
  });

  it('is not confused by brackets and # inside default strings', () => {
    const src = 'def f(sep="(", c="#"):\n    return sep\n\ndef g(doc="""(\n:"""):\n    secret = 1\n    return secret\n';
    const s = skeletonize(src, 'x.py').skeleton;
    expect(s).not.toContain('return sep');
    expect(s).not.toContain('secret = 1');
    expect(s).toContain('def g');
    expect(s).not.toContain('# 0 lines');
  });

  it('keys nested screenshot clips and subagents apart', () => {
    const t = 'mcp__b__take_screenshot';
    expect(screenshotKey(t, { clip: { x: 0, y: 0 } })).not.toBe(screenshotKey(t, { clip: { x: 500, y: 900 } }));
    expect(screenshotKey(t, { a: 1, clip: { x: 1, y: 2 } })).toBe(screenshotKey(t, { clip: { y: 2, x: 1 }, a: 1 }));
    expect(screenshotKey(t, {}, 'sub1')).not.toBe(screenshotKey(t, {}));
  });

  const shotCalls = (sid: string) => {
    const cwd = path.join(sb.dir(), 'web');
    fs.mkdirSync(cwd, { recursive: true });
    const base = { session_id: sid, cwd, tool_name: 'mcp__browser__take_screenshot', tool_input: {} };
    const data = Buffer.alloc(200, 1).toString('base64');
    return {
      cwd,
      pre: (extra: object = {}) => runHook('pre-tool', { ...base, ...extra }) as Promise<any>,
      post: () => runHook('post-tool', { ...base, tool_response: { content: [{ type: 'image', mimeType: 'image/png', data }] } })
    };
  };

  it('allows a repeat screenshot after a new prompt', async () => {
    const s = shotCalls('p1');
    await s.post();
    await runHook('user-prompt', { session_id: 'p1', cwd: s.cwd, prompt: 'I changed it, look again' });
    expect(await s.pre()).toBeNull();
  });

  it("does not deny a subagent for the main chat's screenshot", async () => {
    const s = shotCalls('p2');
    await s.post();
    expect(await s.pre({ agent_id: 'sub1' })).toBeNull();
    expect((await s.pre()).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});
