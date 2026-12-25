import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';

describe('adapter fixes', { timeout: 120_000 }, () => {
  const sb = useSandbox();
  const line = (type: string, payload: any) => JSON.stringify({ timestamp: '2026-10-21T10:00:00Z', type, payload }) + '\n';
  const prompt = (message: string) => line('event_msg', { type: 'user_message', message });

  it('a log line over the chunk size is skipped, not stuck on', async () => {
    const sh = await import('../src/agents/shadow.js');
    const src = path.join(sb.dir(), 'rollout.jsonl');
    fs.writeFileSync(src, prompt('before'));
    sh.syncShadow('codex', 'big', src);
    // Two-byte characters, so a chunk edge falls inside one.
    fs.appendFileSync(src, line('response_item', { type: 'function_call_output', call_id: 'k', output: 'é'.repeat(9 * 1024 * 1024) }) + prompt('after é'));
    sh.syncShadow('codex', 'big', src);
    const out = sh.syncShadow('codex', 'big', src)!;
    expect(sh.lastPrompt('codex', 'big')).toBe('after é');
    expect(fs.readFileSync(out, 'utf8').trim().split('\n').length).toBe(2);
    fs.appendFileSync(src, prompt('next'));
    sh.syncShadow('codex', 'big', src);
    expect(sh.lastPrompt('codex', 'big')).toBe('next');
  });

  it('a huge line still being written is dropped up to its newline', async () => {
    const sh = await import('../src/agents/shadow.js');
    const src = path.join(sb.dir(), 'rollout.jsonl');
    fs.writeFileSync(src, 'x'.repeat(9 * 1024 * 1024));
    sh.syncShadow('codex', 'open', src);
    fs.appendFileSync(src, 'tail of it\n' + prompt('after'));
    sh.syncShadow('codex', 'open', src);
    expect(sh.lastPrompt('codex', 'open')).toBe('after');
  });

  it('shouldWrap ignores reads that only mention a tool', async () => {
    const { shouldWrap } = await import('../src/agents/exec.js');
    const reads = ['cat jest.config.js', 'grep -rn pytest src', 'ls cmake', 'sed -n 1,200p docs/make.md', 'cat tsconfig.json | grep tsc', 'which vitest', 'git log --grep "npm install"', 'echo "a; npm test"', 'rg "cargo build" docs'];
    for (const c of reads) expect(shouldWrap(c), c).toBe(false);
    const runs = ['make', 'cd web && npm test', 'CI=1 pnpm run build 2>&1 | tail -20', 'npx vitest run', 'python -m pytest -q', 'uv run pytest', 'poetry run mypy .', './gradlew assemble', './node_modules/.bin/jest', 'timeout 60 cargo test', 'git clone https://x/y.git', 'brew install jq', 'docker build .', 'apt-get install -y jq', 'ls; (tsc --noEmit)', 'sudo make install', 'pnpm exec eslint .'];
    for (const c of runs) expect(shouldWrap(c), c).toBe(true);
  });

  it('grug exec resolves only after its output is written', async () => {
    const { runExec } = await import('../src/agents/exec.js');
    const real = process.stdout.write;
    let flush: (() => void) | undefined;
    let wrote!: () => void;
    const written = new Promise<void>((r) => (wrote = r));
    (process.stdout as any).write = (_c: any, cb?: () => void) => {
      flush = cb;
      wrote();
      return false;
    };
    let done = false;
    let run: Promise<number>;
    try {
      run = runExec('echo hi', 'codex').then((n) => ((done = true), n));
      await written;
    } finally {
      process.stdout.write = real;
    }
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    expect(flush).toBeTypeOf('function');
    flush!();
    expect(await run).toBe(0);
  });
});
