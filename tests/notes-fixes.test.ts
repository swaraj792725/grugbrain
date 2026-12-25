import { describe, expect, it } from 'vitest';

import { extractNotes, isJunkNote, noteWorthy, statesCause } from '../src/memory/store.js';

const loose = (label: string) => ({ label, data: { sources: ['s1'] } });
const pref = (rule: string) => ({ label: `User preference: ${rule}`, data: { kind: 'preference', pinned: true, auto: true } });

/** Processor time of one call, in ms. */
function cpuMs(fn: () => unknown): number {
  const start = process.cpuUsage();
  fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

const long = (unit: string) => unit.repeat(Math.ceil(50_000 / unit.length)).slice(0, 50_000);
const adversarial = (head: string) => [' ', 'a ', '.'].map((u) => `${head}${long(u)}x`);

describe('stated causes', () => {
  it.each([
    'The root cause of the hang in store.ts was a lock that expired after 60 s.',
    'The root cause here is a stale lock left by the daemon.',
    'Root cause found: the lock expired while maintain was still running.',
    'Root cause confirmed: two maintain runs shared one lock.',
    'Root cause: a stale lock left by the daemon.',
    'The root cause of the crash was an unknown flag passed by the launcher.',
    'Root cause: the config file was not found, so the loader fell back to defaults.',
    'The root cause was that node was not found in PATH.',
    'The root cause of the CI failure was that the port was still open.',
    'Root cause: the session id was unknown to the daemon.',
    'Root cause: the hook ran before the file was open.',
    'Root cause: open file handles were never closed.',
    'The root cause is a missing await in save().'
  ])('accepts %s', (s) => {
    expect(statesCause(s)).toBe(true);
    expect(isJunkNote({ label: s, data: { kind: 'cause' } })).toBe(false);
  });

  it.each([
    'Find the root cause first.',
    'Use when a bug shows up, before proposing a fix. Finds the root cause first.',
    'Looking for the root cause now.',
    'I will report the root cause when the run ends.',
    'Find the root cause of the bug: read the logs first.',
    'No root cause found: it passed on retry.',
    'Root cause of the crash: unknown.',
    'Root cause in the engine is unclear so far.',
    'The root cause is still unknown.',
    'The root cause is not known yet.',
    'Root cause: unknown',
    'Root cause: not found yet.',
    'Root cause: unknown (needs more logs).',
    'Root cause: unknown - the logs were rotated.',
    'Root cause: **unknown**',
    'The root cause is not yet clear.',
    'Identify the root cause of the hang: is it the lock?'
  ])('rejects %s', (s) => {
    expect(statesCause(s)).toBe(false);
  });

  it('stays quick on long input', () => {
    for (const head of ['root cause', 'root cause found', 'root cause in ', 'root cause of ']) {
      for (const s of adversarial(head)) expect(cpuMs(() => statesCause(s))).toBeLessThan(200);
    }
    expect(cpuMs(() => statesCause(long('root cause of ')))).toBeLessThan(200);
    for (const head of ['find', 'find the', 'root cause:', 'root cause is still']) {
      for (const s of adversarial(head)) expect(cpuMs(() => statesCause(s))).toBeLessThan(200);
    }
    for (const unit of ['find the ', 'find ', 'root cause: ', 'root cause is ', 'a ', ' ', '<system-reminder>']) {
      expect(cpuMs(() => statesCause(long(unit)))).toBeLessThan(200);
    }
  });
});

describe('rules that start with "never <word>ed"', () => {
  it.each([
    'never mixed tabs and spaces in this repo',
    'never nested ternaries in JSX files',
    'never shared state between tests, please',
    'never untyped exports in src',
    'never exceed 100 lines per file'
  ])('keeps %s', (rule) => {
    expect(isJunkNote(pref(rule))).toBe(false);
  });

  it.each([
    'never used, can hide: 48 skills (human-resources 9, engineering 10)',
    'never called in the last 30 days',
    'never loaded by any chat'
  ])('hides the report line %s', (line) => {
    expect(isJunkNote(pref(line))).toBe(true);
  });

  it('stays quick on long input', () => {
    for (const head of ['never ', 'never used', `never ${long('ed')}`]) {
      for (const s of adversarial(head)) expect(cpuMs(() => isJunkNote(pref(s)))).toBeLessThan(200);
    }
  });
});

describe('a fix named with its place', () => {
  it.each([
    'The fix in relevance.ts was to lowercase the query before matching.',
    'The fix on the server side is a longer timeout.'
  ])('keeps %s', (s) => {
    expect(extractNotes(s)).toEqual([s]);
    expect(isJunkNote(loose(s))).toBe(false);
  });

  it.each(['Status: all tests pass on the fix branch.', 'Reading them, then applying the fix batch.'])('drops %s', (s) => {
    expect(noteWorthy(s)).toBe(false);
  });

  it('stays quick on long input', () => {
    for (const head of ['the fix', 'the fix in ', 'the fix on ']) {
      for (const s of adversarial(head)) expect(cpuMs(() => noteWorthy(s))).toBeLessThan(200);
    }
    expect(cpuMs(() => noteWorthy(long('the fix in ')))).toBeLessThan(200);
  });
});

describe('the first-person filter', () => {
  it.each([
    'I/O must never run on the render thread in this app.',
    'i.e. never block the event loop in a request handler.'
  ])('keeps %s', (s) => {
    expect(noteWorthy(s)).toBe(true);
    expect(isJunkNote(loose(s))).toBe(false);
  });

  it.each(['I never run the suite twice.', "I'll fix it because the test fails."])('drops %s', (s) => {
    expect(noteWorthy(s)).toBe(false);
  });

  it('stays quick on long input', () => {
    for (const head of ['i', 'i ']) {
      for (const s of adversarial(head)) expect(cpuMs(() => noteWorthy(s))).toBeLessThan(200);
    }
  });
});
