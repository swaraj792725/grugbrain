import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { useSandbox } from './helpers/sandbox.js';
import { editGuardMessage, syntaxError } from '../src/editguard.js';
import { typeBaseline, typeCheckMessage, typeErrors } from '../src/typecheck.js';
import { paths } from '../src/config.js';

const realPath = process.env.PATH;
const BIG = 1e9; // no timing assertions: the budget is injected

describe('edit guard and type check fixes', () => {
  const sb = useSandbox();
  let n = 0;
  const proj = (files: Record<string, string>): string => {
    const cwd = path.join(sb.dir(), `p${++n}`);
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
      fs.writeFileSync(path.join(cwd, f), text);
    }
    return cwd;
  };
  const withTs = (cwd: string) => fs.symlinkSync(path.resolve('node_modules'), path.join(cwd, 'node_modules'));
  const err = (cwd: string, f: string) => syntaxError(path.join(cwd, f), cwd);

  it('gates-1: JSONC files are not judged as strict JSON', () => {
    const jsonc = '{\n  // comment\n  "a": 1,\n}\n';
    const files = ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json', '.eslintrc.json', 'devcontainer.json', '.devcontainer.json', '.vscode/settings.json', '.devcontainer/x.json'];
    const cwd = proj({ ...Object.fromEntries(files.map((f) => [f, jsonc])), 'package.json': '{"a":', 'bom.json': '\uFEFF{"a":1}' });
    for (const f of files) expect(err(cwd, f), f).toBeNull();
    expect(err(cwd, 'bom.json')).toBeNull();
    expect(err(cwd, 'package.json')).toMatch(/invalid JSON/);
  });

  it('gates-2: JSX and Flow in .js are not syntax errors, with or without TypeScript', () => {
    const files = {
      'App.js': 'function App() {\n  return <div/>;\n}\nmodule.exports = App;\n',
      'Esm.js': "import React from 'react';\nexport default () => <><p>x</p></>;\n",
      'flow.js': '// @flow\nfunction f(a: string): number {\n  return 1;\n}\n',
      'broken.js': 'const x = (\n'
    };
    const plain = proj(files);
    const ts = proj(files);
    withTs(ts);
    for (const cwd of [plain, ts]) {
      for (const f of ['App.js', 'Esm.js', 'flow.js']) expect(err(cwd, f), f).toBeNull();
      expect(err(cwd, 'broken.js')).toBeTruthy();
    }
    fs.writeFileSync(path.join(ts, 'App.js'), 'const a = <div></div>;\nconst x = (\n');
    expect(err(ts, 'App.js')).toBeTruthy();
  });

  it('x-gates-3: checking Python writes no __pycache__', () => {
    process.env.PATH = realPath; // Apple's /usr/bin/python3 keeps bytecode in ~/Library, so it cannot show this
    const cwd = proj({ 'ok.py': 'a = 1\n', 'bad.py': 'def f(:\n  pass\n' });
    expect(err(cwd, 'ok.py')).toBeNull();
    expect(err(cwd, 'bad.py')).toMatch(/SyntaxError/);
    expect(fs.existsSync(path.join(cwd, '__pycache__'))).toBe(false);
  });

  it('x-gates-4: newer syntax on an older python is silent, and the project venv is preferred', () => {
    const cwd = proj({ 'm.py': 'match 1:\n    case 1:\n        pass\n', 'g.py': 'try:\n    pass\nexcept* ValueError:\n    pass\n', 'bad.py': 'def f(:\n' });
    expect(err(cwd, 'm.py')).toBeNull();
    expect(err(cwd, 'g.py')).toBeNull();
    const venv = path.join(cwd, '.venv', 'bin', 'python');
    fs.mkdirSync(path.dirname(venv), { recursive: true });
    fs.writeFileSync(venv, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(err(cwd, 'bad.py')).toBeNull();
  });

  it('x-gates-5: zsh and fish scripts named .sh are left alone', () => {
    const cwd = proj({ 'z.sh': '#!/bin/zsh\nfor f in *(.N); do echo $f; done\n', 'e.sh': '#!/usr/bin/env fish\nfor f in (ls)\nend\n', 'bad.sh': '#!/bin/bash\nif then\n' });
    expect(err(cwd, 'z.sh')).toBeNull();
    expect(err(cwd, 'e.sh')).toBeNull();
    expect(editGuardMessage([path.join(cwd, 'bad.sh')], cwd)).toContain('bad.sh');
  });

  it('gates-5: a solution-style tsconfig is followed to the config that includes the file', () => {
    const cwd = proj({
      'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
      'tsconfig.app.json': '{"compilerOptions":{"strict":true,"jsx":"preserve","noEmit":true},"include":["src"]}',
      'src/old.ts': 'export const a = 1;\n',
      'scripts/s.ts': 'const a: string = 1;\n'
    });
    withTs(cwd);
    const file = path.join(cwd, 'src/New.tsx');
    typeBaseline('v1', cwd, file, BIG);
    fs.writeFileSync(file, 'declare global { namespace JSX { interface IntrinsicElements { div: {} } } }\nexport const C = () => <div />;\n');
    expect(typeCheckMessage('v1', cwd, file, BIG)).toBeNull();
    fs.writeFileSync(file, "export const n: number = 'x';\n");
    expect(typeCheckMessage('v1', cwd, file, BIG)).toMatch(/1 new type error/);
    expect(typeErrors(cwd, path.join(cwd, 'scripts/s.ts'))).toBeNull(); // in no config: not judged
  }, 120000);

  it('review: a file an ordinary tsconfig leaves out is still checked, with that config', () => {
    const cwd = proj({
      'tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}',
      'src/x.ts': 'export const v = 1;\n',
      'scripts/s.ts': 'const n: number = "a";\nexport {};\n'
    });
    withTs(cwd);
    expect(typeErrors(cwd, path.join(cwd, 'scripts/s.ts'))?.errors.length).toBe(1);
  }, 120000);

  it('gates-6: ambient declarations of the project are seen', () => {
    const cwd = proj({
      'tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}',
      'src/globals.d.ts': 'declare const APP_VERSION: string;\n',
      'src/x.ts': 'export const v = 1;\n'
    });
    withTs(cwd);
    const file = path.join(cwd, 'src/x.ts');
    typeBaseline('g1', cwd, file, BIG);
    fs.writeFileSync(file, 'export const v = APP_VERSION;\n');
    expect(typeErrors(cwd, file)?.errors).toEqual([]);
    expect(typeCheckMessage('g1', cwd, file, BIG)).toBeNull();
  }, 120000);

  it('gates-11: a killed or slow check marks the project slow, across sessions', () => {
    const files = { 'tsconfig.json': '{"include":["src"]}', 'src/x.ts': 'export const v = 1;\n' };
    const slowFile = path.join(paths.home(), 'typecheck-slow.json');
    const stored = () => JSON.parse(fs.readFileSync(slowFile, 'utf8'));
    const baseline = (sid: string) => path.join(paths.home(), 'typecheck', `${sid}.json`);

    const killed = proj(files);
    withTs(killed);
    const dead = spawnSync('/usr/bin/true').pid;
    fs.mkdirSync(paths.home(), { recursive: true });
    fs.writeFileSync(slowFile, JSON.stringify({ [killed]: { running: { pid: dead, ts: Date.now() } } }));
    typeBaseline('k1', killed, path.join(killed, 'src/x.ts'), BIG);
    expect(fs.existsSync(baseline('k1'))).toBe(false);
    expect(stored()[killed].slowAt).toBeGreaterThan(0);
    expect(typeCheckMessage('k1', killed, path.join(killed, 'src/x.ts'), BIG)).toBeNull();

    // A live marker (another session checking) is left as it is.
    const busy = proj(files);
    withTs(busy);
    const running = { pid: process.ppid, ts: Date.now() };
    fs.writeFileSync(slowFile, JSON.stringify({ [busy]: { running } }));
    typeBaseline('b1', busy, path.join(busy, 'src/x.ts'), BIG);
    expect(fs.existsSync(baseline('b1'))).toBe(true);
    expect(stored()[busy]).toEqual({ running });

    // A finished run over budget counts too, and a finished run clears its own marker.
    const slow = proj(files);
    withTs(slow);
    typeBaseline('s0', slow, path.join(slow, 'src/x.ts'), BIG);
    expect(stored()[slow]).toBeUndefined();
    typeBaseline('s1', slow, path.join(slow, 'src/x.ts'), -1);
    expect(stored()[slow].slowAt).toBeGreaterThan(0);
    typeBaseline('s2', slow, path.join(slow, 'src/x.ts'), BIG);
    expect(fs.existsSync(baseline('s2'))).toBe(false);
  }, 120000);
});
