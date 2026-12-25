import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { line } from '../hooks/register.tsx'

const status = {
  savedPct: 0.56,
  netUsd: 412,
  tokens: 160000,
  limit: 200000,
  alerts: ['cache expired while idle'],
  recent: 'Trimmed npm test output',
  grug: { act: 'smash', say: 'GRUG SMASH NOISY OUTPUT', short: 'SMASH NOISE', frames: ['🧔🦴   ≋≋≋', '🧔  💥 ≋'], svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>' }
}

function world(on: On, lines: (string | undefined)[], toasts: string[]) {
  const clock = mock.clock(on)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('fs.read', async () => ({ value: JSON.stringify({ argv: ['node', 'cli.js', 'app-status'] }) }) as any)
  on('process.run', async () => ({ value: { exitCode: 0, stdout: JSON.stringify(status), stderr: '' } }) as any)
  on('ui.status', ($, e) => {
    lines.push(e.text)
    return { value: undefined } as any
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined } as any
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  return clock
}

test('desktop: the band above the prompt is only grug\'s stage; the footer holds the details as plain text', async ($, on) => {
  const lines: (string | undefined)[] = []
  const toasts: string[] = []
  const clock = world(on, lines, toasts)
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true } as any)
  await clock.advance(1000)
  expect(lines).toEqual(['SMASH NOISE · 56% saved · $412/wk · ctx 160k'])
  expect(toasts).toEqual(['grug: cache expired while idle'])
  const ui = await $.ui.mount({ plugin: 'grug-live', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120 } as any })
  const svg = await ui.find({ type: 'Svg' })
  expect(svg?.props.alt).toBe('GRUG SMASH NOISY OUTPUT')
  expect(svg?.props.isInteractive).toBe(true)
  expect(svg?.props.height).toBe(48)
  // the engine may wrap the band in a Box of its own (2.1.353 does): take the one with the bleed
  const box = (await ui.findAll({ type: 'Box' })).find((b: any) => b.props.marginX !== undefined)
  expect(box?.props.marginX).toBe(-1)
  expect(box?.props.marginY).toBe(-2.5)
  expect(svg?.props.width).toBe(125 * 8)
  // grug draws no words above the prompt (the engine's own row may sit beside the band since 2.1.353)
  expect(await ui.find({ text: /SMASH|saved/ })).toBeUndefined()
})

test('a survey keeps the band; the terminal draws no stage', async ($, on) => {
  const lines: (string | undefined)[] = []
  world(on, lines, [])
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true } as any)
  const survey = await $.ui.mount({ plugin: 'grug-live', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: true, isWorking: false, maxRows: 10, bodyColumns: 120 } as any })
  expect(await survey.find({ type: 'Svg' })).toBeUndefined()
  expect(await survey.find({ text: 'engine' })).toBeDefined()
  const term = await $.ui.mount({ plugin: 'grug-live', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120 } as any })
  expect(await term.find({ text: 'engine' })).toBeDefined()
  expect(lines.at(-1)).toContain('SMASH NOISE')
})

test('a long footer line drops the weekly dollars first', async ($, on) => {
  expect(line({ savedPct: 0.5, netUsd: 1234, tokens: 900000, limit: 1000000, grug: { act: 'map', say: '', short: 'GRUG DRAW CAVE MAP', frames: [] } })).toBe('GRUG DRAW CAVE MAP · 50% saved · ctx 900k')
  expect(line({ savedPct: 0.5, netUsd: 0.4 })).toBe('grug on · 50% saved')
})

test('the band is there from the first frame: grug asleep in his cave until a status arrives', async ($, on) => {
  const runs: string[][] = []
  const sleep = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('fs.read', async ($, e) => ({ value: e.path.endsWith('stage-sleep.svg') ? sleep : JSON.stringify({ argv: ['node', 'cli.js', 'app-status'] }) }) as any)
  on('process.run', async ($, e) => {
    if (!e.argv.includes('live-ping')) runs.push([...e.argv])
    return { value: { exitCode: 1, stdout: '', stderr: 'grug busy' } } as any
  })
  on('ui.status', () => ({ value: undefined }) as any)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true } as any)
  expect(runs[0]).toContain('--start')
  const ui = await $.ui.mount({ plugin: 'grug-live', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120 } as any })
  const svg = await ui.find({ type: 'Svg' })
  expect(svg?.props.source).toBe(sleep)
  expect(svg?.props.alt).toBe('GRUG SLEEP IN CAVE')
})

test('the band asked for before session.start still draws grug asleep; a survey is told to doctor', async ($, on) => {
  const pings: string[] = []
  const clock = mock.clock(on)
  const sleep = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>'
  on('fs.read', async ($, e) => ({ value: e.path.endsWith('stage-sleep.svg') ? sleep : JSON.stringify({ argv: ['node', 'cli.js', 'app-status'] }) }) as any)
  on('process.run', async ($, e) => {
    if (e.argv.includes('live-ping')) pings.push(e.argv.slice(e.argv.indexOf('live-ping') + 1).join(' '))
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as any
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const props = { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120 } as any
  const ui = await $.ui.mount({ plugin: 'grug-live', surface: 'desktop', component: 'AbovePrompt', props })
  expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(sleep)
  const survey = await $.ui.mount({ plugin: 'grug-live', surface: 'desktop', component: 'AbovePrompt', props: { ...props, hasSurvey: true } })
  expect(await survey.find({ type: 'Svg' })).toBeUndefined()
  await clock.advance(20)
  expect(pings).toContain('skip survey')
})

test('a message from Claude chat starts a turn once the session is idle, and is taken once', async ($, on) => {
  const files = new Map<string, string>()
  const submitted: string[] = []
  const toasts: string[] = []
  const clock = mock.clock(on)
  const B = '/home/.grug/bridge'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', async () => ({ value: 'sess-1' }) as any)
  on('fs.read', async ($, e) => {
    if (e.path.endsWith('grug.json')) return { value: JSON.stringify({ argv: ['node', 'cli.js', 'app-status'], bridge: B }) } as any
    return { value: files.get(e.path) ?? '' } as any
  })
  on('fs.write', async ($, e) => {
    files.set(e.path, e.text)
    return { value: undefined } as any
  })
  on('fs.exists', async ($, e) => ({ value: files.has(e.path) }) as any)
  on('fs.list', async ($, e) => ({
    value: [...files.keys()].filter(f => f.startsWith(e.path + '/')).map(f => ({ name: f.slice(e.path.length + 1), kind: 'file', size: 1, mtimeMs: 0, isLink: false }))
  }) as any)
  on('process.run', async () => ({ value: { exitCode: 0, stdout: '{}', stderr: '' } }) as any)
  on('ui.status', () => ({ value: undefined }) as any)
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined } as any
  })
  on('prompt.submit', async ($, e) => {
    submitted.push(e.text)
    return { text: e.text } as any
  })
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true } as any)
  expect(JSON.parse(files.get(`${B}/sessions/sess-1.json`)!)).toMatchObject({ sid: 'sess-1', cwd: '/work/shop', busy: false })
  files.set(`${B}/inbox/m1.json`, JSON.stringify({ id: 'm1', sid: 'sess-1', cwd: '/work/shop', text: 'run the tests', from: 'chat', at: 1 }))
  files.set(`${B}/inbox/m2.json`, JSON.stringify({ id: 'm2', sid: 'other', cwd: '/x', text: 'not mine', from: 'chat', at: 2 }))
  await clock.advance(5000)
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain('run the tests')
  expect(submitted[0]).toContain('id m1')
  expect(submitted[0]).not.toContain('not mine')
  expect(files.has(`${B}/delivered/m1.json`)).toBe(true)
  expect(files.has(`${B}/delivered/m2.json`)).toBe(false)
  expect(toasts).toContain('grug: message from Claude chat')
  await clock.advance(20000)
  expect(submitted).toHaveLength(1)
})

const B = '/home/.grug/bridge'

/** A whole world for the bridge and refresh tests: files in a map, every command and write recorded. */
function bridged(on: On, o: { bridge?: string; env?: Record<string, string> } = {}) {
  const w = {
    clock: mock.clock(on),
    sid: 'sess-1',
    status: {} as any,
    onWrite: undefined as undefined | ((path: string) => Promise<unknown>),
    drop: undefined as undefined | ((text: string) => 'drop' | 'throw' | undefined),
    files: new Map<string, string>(),
    runs: [] as string[][],
    writes: [] as string[],
    submitted: [] as string[],
    toasts: [] as string[],
    lines: [] as (string | undefined)[],
    msg(id: string, text: string, at: number, sid = 'sess-1') {
      w.files.set(`${B}/inbox/${id}.json`, JSON.stringify({ id, sid, cwd: '/work/shop', text, from: 'chat', at }))
    },
    delivered(id: string) {
      const f = w.files.get(`${B}/delivered/${id}.json`)
      return f ? JSON.parse(f) : undefined
    }
  }
  mock.env(on, o.env ?? { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', async () => ({ value: w.sid }) as any)
  on('fs.read', async ($, e) => {
    if (e.path.endsWith('grug.json')) return { value: JSON.stringify({ argv: ['node', 'cli.js', 'app-status'], bridge: o.bridge ?? B }) } as any
    return { value: w.files.get(e.path) ?? '' } as any
  })
  on('fs.write', async ($, e) => {
    w.writes.push(e.path)
    w.files.set(e.path, e.text)
    await w.onWrite?.(e.path)
    return { value: undefined } as any
  })
  on('fs.exists', async ($, e) => ({ value: w.files.has(e.path) }) as any)
  on('fs.list', async ($, e) => ({
    value: [...w.files.keys()].filter(f => f.startsWith(e.path + '/')).map(f => ({ name: f.slice(e.path.length + 1), kind: 'file', size: 1, mtimeMs: 0, isLink: false }))
  }) as any)
  on('process.run', async ($, e) => {
    w.runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: e.argv.includes('app-status') ? JSON.stringify(w.status) : '{}', stderr: '' } } as any
  })
  on('ui.status', ($, e) => {
    w.lines.push(e.text)
    return { value: undefined } as any
  })
  on('ui.toast', ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined } as any
  })
  on('prompt.submit', async ($, e) => {
    const how = w.drop?.(e.text)
    if (how === 'throw') throw new Error('refused')
    if (how === 'drop') return { drop: 'refused' } as any
    w.submitted.push(e.text)
    return { text: e.text } as any
  })
  on('turn.complete', ($, e) => ({ text: e.answer }))
  return w
}

const start = ($: any, cwd = '/work/shop') => $.session.start({ cwd, surface: 'desktop', isInteractive: true } as any)
const done = ($: any, agentId?: string) => $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...(agentId ? { agentId } : {}) } as any)

for (const [name, env, cwd] of [
  ['a claude -p run', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, '/work/shop'],
  ['a session in a temp folder', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, '/private/var/folders/x/T/prajna-engine-1'],
  ['a session in $TMPDIR', { TMPDIR: '/scratch/t/' }, '/scratch/t/run']
] as const) {
  test(`${name} is throwaway: no heartbeat, ping, status or polling`, async ($, on) => {
    const w = bridged(on, { env })
    await start($, cwd)
    await done($)
    await w.clock.advance(60000)
    expect(w.writes).toEqual([])
    expect(w.runs).toEqual([])
  })
}

test("bridge '' in grug.json: no heartbeat, no polling", async ($, on) => {
  const w = bridged(on, { bridge: '' })
  await start($)
  w.msg('m1', 'run the tests', 1)
  await w.clock.advance(20000)
  expect(w.writes).toEqual([])
  expect(w.submitted).toEqual([])
})

test('the context alert toasts once while its size changes, and again after it was cleared', async ($, on) => {
  const w = bridged(on)
  const at = (n: number) => ({ tokens: n * 1000, limit: 150000, alerts: n >= 150 ? [`context is ${n}k: /clear soon (grug restores a handoff)`] : [] })
  w.status = at(160)
  await start($)
  w.status = at(163)
  await done($)
  w.status = { ...at(167), alerts: ['a one-off note', ...at(167).alerts] }
  await done($)
  w.status = at(171)
  await done($)
  expect(w.toasts).toEqual([`grug: ${at(160).alerts[0]}`, 'grug: a one-off note'])
  w.status = at(40)
  await done($)
  w.status = at(155)
  await done($)
  expect(w.toasts.at(-1)).toBe(`grug: ${at(155).alerts[0]}`)
  expect(w.toasts).toHaveLength(3)
})

test('each refresh asks about the session id of the moment; after /clear the bridge follows it', async ($, on) => {
  const w = bridged(on)
  const asked = () => {
    const a = w.runs.filter(r => r.includes('app-status')).at(-1)!
    return a[a.indexOf('--sid') + 1]
  }
  await start($)
  expect(asked()).toBe('sess-1')
  w.sid = 'sess-2'
  await done($)
  expect(asked()).toBe('sess-2')
  await w.clock.advance(5000)
  expect(JSON.parse(w.files.get(`${B}/sessions/sess-2.json`)!).sid).toBe('sess-2')
  // the old id stops counting as an open session at once
  expect(JSON.parse(w.files.get(`${B}/sessions/sess-1.json`)!).seen).toBe(0)
  w.msg('m1', 'after clear', 1, 'sess-2')
  await w.clock.advance(5000)
  expect(w.delivered('m1')).toMatchObject({ sid: 'sess-2' })
})

test("a subagent's turn.complete leaves the main session busy", async ($, on) => {
  const w = bridged(on)
  await start($)
  await $.prompt.submit({ text: 'do the thing' } as any)
  w.submitted.length = 0
  w.msg('m1', 'run the tests', 1)
  await done($, 'agent-1')
  await w.clock.advance(20000)
  expect(w.submitted).toEqual([])
  expect(w.delivered('m1')).toBeUndefined()
  await done($)
  await w.clock.advance(5000)
  expect(w.submitted).toHaveLength(1)
})

for (const how of ['drop', 'throw'] as const) {
  test(`a submit that fails (${how}) is marked, retried ${'3'} times, and does not block other messages`, async ($, on) => {
    const w = bridged(on)
    w.drop = text => (text.includes('poison') ? how : undefined)
    await start($)
    w.msg('m1', 'poison', 1)
    w.msg('m2', 'fine', 2)
    await w.clock.advance(5000)
    expect(w.delivered('m1')).toEqual({ id: 'm1', sid: '', failed: true, tries: 1 })
    expect(w.delivered('m2')).toEqual({ id: 'm2', sid: '', failed: true, tries: 1 })
    for (let i = 0; i < 8; i++) {
      await w.clock.advance(5000)
      if (w.submitted.length) await done($)
    }
    expect(w.submitted).toHaveLength(1)
    expect(w.submitted[0]).toContain('fine')
    expect(w.delivered('m2')).toMatchObject({ sid: 'sess-1' })
    expect(w.delivered('m1')).toEqual({ id: 'm1', sid: '', failed: true, tries: 3 })
    expect(w.toasts.filter(t => t.includes('message from'))).toHaveLength(1)
  })
}

test('an estimated saving says est., and the footer still fits', async () => {
  expect(line({ savedPct: 0.5, estimated: true, netUsd: 412, tokens: 160000, limit: 200000, grug: { act: 'smash', say: '', short: 'SMASH NOISE', frames: [] } })).toBe('SMASH NOISE · 50% saved est. · ctx 160k')
  const longest = line({ savedPct: 1, estimated: true, netUsd: 9999, tokens: 1000000, limit: 1000000, grug: { act: 'work', say: '', short: 'WATCH CLAUDE', frames: [] } })
  expect(longest).toBe('WATCH CLAUDE · 100% saved est. · ctx 1000k')
  expect(longest.length).toBeLessThanOrEqual(45)
})

test('a message refused while a turn started keeps the session busy', async ($, on) => {
  const w = bridged(on)
  w.drop = text => (text.includes('poison') ? 'drop' : undefined)
  await start($)
  w.msg('m1', 'poison', 1)
  // the user's prompt lands between the idle check and the submit
  w.onWrite = async path => {
    if (!path.includes('/delivered/')) return
    w.onWrite = undefined
    await $.prompt.submit({ text: 'my own prompt' } as any)
  }
  await w.clock.advance(5000)
  expect(w.delivered('m1')).toMatchObject({ failed: true })
  w.msg('m2', 'later', 2)
  await w.clock.advance(20000)
  expect(w.submitted).toEqual(['my own prompt'])
})
