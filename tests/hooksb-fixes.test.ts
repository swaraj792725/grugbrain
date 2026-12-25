import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useSandbox } from './helpers/sandbox.js';
import { loadConfig } from '../src/config.js';
import { dangerReason } from '../src/danger.js';
import { runHook } from '../src/hooks.js';
import { BufferEvent } from '../src/memory/store.js';
import { compactNotice } from '../src/modelnotice.js';
import { navPreTool } from '../src/navhint.js';
import { lightAgentModel } from '../src/routing.js';
import { looksLikeNewTask } from '../src/taskshift.js';

describe('small hook helper fixes', () => {
  const sb = useSandbox();

  it('hooks-2: one compaction is counted once, although two hooks record it', async () => {
    process.env.GRUG_NO_SPAWN = '1';
    const cfg = loadConfig();
    const sid = 'twice';
    const cwd = path.join(sb.dir(), 'app');
    fs.mkdirSync(cwd, { recursive: true });
    const figures = { base: 116000, fresh: 36000, compactUnits: 230000 };
    const compaction = async () => {
      await runHook('pre-compact', { session_id: sid, cwd });
      await runHook('session-start', { session_id: sid, cwd, source: 'compact' });
    };
    await compaction();
    await compaction();
    // /clear resets the context but is no compaction
    await runHook('session-start', { session_id: sid, cwd, source: 'clear' });
    expect(compactNotice(cfg, sid, 'claude-opus-5-5', Date.now(), figures)).toBeUndefined();
    await compaction();
    await compaction();
    expect(compactNotice(cfg, sid, 'claude-opus-5-5', Date.now(), figures)).toContain('compacted 4 times');
  });

  it('hooks-8: Explore is moved off Fable and Mythos too', () => {
    const cfg = loadConfig();
    for (const model of ['claude-fable-5-2', 'claude-mythos-5-1', 'claude-opus-5-5']) {
      const t = path.join(sb.dir(), `${model}.jsonl`);
      fs.writeFileSync(t, JSON.stringify({ type: 'assistant', message: { model, content: [] } }) + '\n');
      expect(lightAgentModel(cfg, { subagent_type: 'Explore' }, t), model).toBe('sonnet');
    }
  });

  it('hooks-10: SQL words alone do not count as running a database client', () => {
    for (const c of [
      'git commit -m "fix: truncate long names in sqlite3 export"',
      'grep -rn "drop table" docs/mysql',
      'git commit -m "sqlite3: export\n\ndrop table names that are too long"',
      "git commit -m \"$(cat <<'EOF'\ntruncate names in the psql export\nEOF\n)\"",
      'echo "psql; drop table x"',
      "git commit -m 'truncate names in `psql` export'",
      'cat notes/psql.md | grep "delete from users;"',
      'npm test && git commit -m "fix psql drop table x"',
      'cat > notes.md <<EOF\npsql: we drop table x; later\nEOF',
      'grep -rn "drop table" docs/mysql | wc -l'
    ]) expect(dangerReason(c), c).toBeNull();
    for (const c of [
      'psql -c "DROP TABLE x"',
      'sudo -n psql -c "drop table x"',
      'PGPASSWORD="a b" psql -h db -c "drop table x"',
      'sudo -u postgres psql -c "drop database app"',
      'cd api && /usr/bin/sqlite3 app.db "delete from users;"',
      'ssh db "psql -c \'drop table x\'"',
      'docker exec db psql -c "drop table x"',
      'docker compose exec -T db mysql -e "truncate table t"',
      'kubectl exec pg-0 -- psql -c "drop table x"',
      'bash -c "psql -c \'drop table x\'"',
      "echo 'DROP TABLE x' | psql",
      'echo "$(psql -c \'drop table x\')"',
      "# don't run twice\npsql -c 'drop table x'",
      'for d in a b; do psql -d $d -c "drop table x"; done',
      'timeout 30 mongosh --eval "db.dropDatabase()"',
      'psql \\\n  -c "drop table x"',
      // Unknown programs are taken to run what they name: a wrapper nobody listed must still ask.
      'watch -n1 \'psql -c "truncate table t"\'',
      'find . -name "*.sql" -exec psql -c "drop table x" \\;',
      'echo "psql -c \'drop table x\'" | bash',
      'echo "n: $(cd db && psql -c \'drop table x\')"',
      'git rebase -i HEAD~2 --exec "psql -c \'drop table x\'"',
      // SQL in a heredoc fed to the client.
      'psql app <<EOF\nDROP TABLE users;\nEOF',
      'cat <<EOF | psql app\ndelete from users;\nEOF'
    ]) expect(dangerReason(c), c).toMatch(/database/);
  });

  it('hooks-13: the full-read deny steers to Grep and a ranged Read, not to an MCP tool', () => {
    const file = path.join(sb.dir(), 'orders.ts');
    const fn = (i: number) => `export function orderHelper${i}(a: number) {\n${'  a = a + 1; // keep the running total for this order\n'.repeat(12)}  return a;\n}\n`;
    fs.writeFileSync(file, Array.from({ length: 30 }, (_, i) => fn(i)).join('\n'));
    const out = navPreTool(loadConfig(), { tool_name: 'Read', tool_input: { file_path: file } }, 'nav', sb.dir(), Date.now())!;
    const reason = out.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toMatch(/Grep for the symbol.*offset\/limit/);
    expect(reason).not.toMatch(/outline/i);
  });

  it('lead-2: turns the app writes are no task shift and no history of the task', () => {
    const prompt = (text: string): BufferEvent => ({ t: 'prompt', ts: 1, text });
    const real = [prompt('fix the invoice rounding in billing'), prompt('billing totals still differ')];
    const notice = '<task-notification>\n<task-id>a1</task-id> zebra giraffe elephant rhinoceros finished</task-notification>';
    const next = 'design a kubernetes deployment pipeline with canary rollout';
    // two real prompts plus a notification and an app turn are not enough history
    expect(looksLikeNewTask(next, [...real, prompt(notice), { t: 'turn', ts: 2 }])).toBe(false);
    const prior = [...real, prompt('add a test for billing rounding')];
    expect(looksLikeNewTask(next, prior)).toBe(true);
    expect(looksLikeNewTask(notice, prior)).toBe(false);
    // words that only a notification used are not what the session is about
    expect(looksLikeNewTask(next, [...prior, prompt(`<task-notification> ${next}</task-notification>`)])).toBe(true);
  });
});
