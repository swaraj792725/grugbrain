import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { deferAnswer, slimText } from '../hooks/slim.ts'

const slim = { plugins: ['small-business'], skills: ['anthropic-skills:docx'], tools: [] as string[] }

function world(on: On, answer: unknown = slim) {
  // the kit's own folder may be a temp one, which would make the session throwaway
  on('session.cwd', async () => ({ value: '/work/shop' }) as any)
  on('fs.read', async () => ({ value: JSON.stringify({ argv: ['node', 'cli.js', 'app-status'] }) }) as any)
  on('process.run', async ($, e: any) => ({ value: { exitCode: 0, stdout: e.argv?.includes?.('app-slim') ? JSON.stringify(answer) : '{}', stderr: '' } }) as any)
  on('prompt.attachment', async ($, e: any) => ({ text: e.text }) as any)
}

// tool.list is not raised by the test kit (2.1.353); offTool is covered in tests/grug.test.ts
test('the listings lose the off plugins and the hidden skills\' descriptions', async ($, on) => {
  world(on)
  const text = ['- grug-debug: Find the root cause.', '- small-business:ad-manager: Ads.', '- anthropic-skills:docx: Word files.'].join('\n')
  const r: any = await ($ as any).prompt.attachment({ type: 'skill_listing', text, origin: { kind: 'engine' } })
  expect(r.text).toBe(['- grug-debug: Find the root cause.', '- anthropic-skills:docx'].join('\n'))
  const other: any = await ($ as any).prompt.attachment({ type: 'file', text: '- small-business:ad-manager: Ads.', origin: { kind: 'engine' } })
  expect(other.text).toBe('- small-business:ad-manager: Ads.')
})


test('grug missing or saying nothing changes nothing', async ($, on) => {
  world(on, 'not json')
  const text = '- small-business:ad-manager: Ads.'
  const r: any = await ($ as any).prompt.attachment({ type: 'skill_listing', text, origin: { kind: 'engine' } })
  expect(r.text).toBe(text)
})

test('a connector heading with spaces ends an off plugin\'s instruction block', async () => {
  const text = '## plugin:data:x\nuse x\n## Inner heading here\nmore\n\n## claude.ai Slack\nslack rules'
  expect(slimText(text, { plugins: ['data'], skills: [] })).toBe('## claude.ai Slack\nslack rules')
  const next = '## plugin:data:x\nuse x\n## plugin:design:Some Server\nkeep'
  expect(slimText(next, { plugins: ['data'], skills: [] })).toBe('## plugin:design:Some Server\nkeep')
})

test('deferAnswer moves only a listed tool, and only its placement', async () => {
  const a = { description: 'd' }
  expect(deferAnswer('X', a, ['X'])).toEqual({ description: 'd', isDeferred: true })
  expect(deferAnswer('X', { description: 'd', isDeferred: false }, ['X'])).toEqual({ description: 'd', isDeferred: true })
  expect(deferAnswer('Y', a, ['X'])).toBe(a)
  const already = { description: 'd', isDeferred: true }
  expect(deferAnswer('X', already, ['X'])).toBe(already)
  for (const odd of [undefined, null, 'text', 3]) expect(deferAnswer('X', odd, ['X'])).toBe(odd)
})

/** The plan's sources: the file in grug's home and the `app-slim` command; `seen` records what was touched. */
function planWorld(on: On, o: { file?: unknown; spawn?: unknown; cwd?: string }) {
  const seen = { reads: [] as string[], spawns: 0 }
  on('session.cwd', async () => ({ value: o.cwd ?? '/work/shop' }) as any)
  on('env.get', async () => ({ value: undefined }) as any)
  on('fs.read', async ($, e: any) => {
    seen.reads.push(e.path)
    if (e.path.endsWith('grug.json')) return { value: JSON.stringify({ argv: ['node', 'cli.js', 'app-status'], home: '/home/.grug' }) } as any
    if (o.file === undefined) throw new Error('no such file')
    return { value: JSON.stringify(o.file) } as any
  })
  on('process.run', async () => {
    seen.spawns++
    if (o.spawn === undefined) throw new Error('timed out')
    return { value: { exitCode: 0, stdout: JSON.stringify(o.spawn), stderr: '' } } as any
  })
  on('prompt.attachment', async ($, e: any) => ({ text: e.text }) as any)
  return seen
}

const LISTING = '- a:x: One.\n- b:y: Two.'
const listing = async ($: any) => (await $.prompt.attachment({ type: 'skill_listing', text: LISTING, origin: { kind: 'engine' } })).text
const planOf = (plugin: string, ageHours: number) => ({ plugins: [plugin], skills: [], tools: [], at: Date.now() - ageHours * 3600000 })

test('a fresh plan file is used without starting a process', async ($, on) => {
  const seen = planWorld(on, { file: planOf('a', 1), spawn: { plugins: ['b'], skills: [] } })
  expect(await listing($)).toBe('- b:y: Two.')
  expect(seen.spawns).toBe(0)
  expect(seen.reads).toContain('/home/.grug/app-slim.json')
})

test('an old plan file is refreshed by grug', async ($, on) => {
  const seen = planWorld(on, { file: planOf('a', 30), spawn: { plugins: ['b'], skills: [] } })
  expect(await listing($)).toBe('- a:x: One.')
  expect(seen.spawns).toBe(1)
})

test('an old plan file is still used when grug does not answer', async ($, on) => {
  const seen = planWorld(on, { file: planOf('a', 30) })
  expect(await listing($)).toBe('- b:y: Two.')
  expect(seen.spawns).toBe(1)
})

test('no plan file and no answer changes nothing', async ($, on) => {
  planWorld(on, {})
  expect(await listing($)).toBe(LISTING)
})

test('a throwaway session reads and starts nothing', async ($, on) => {
  const seen = planWorld(on, { file: planOf('a', 1), cwd: '/private/tmp/engine-1' })
  expect(await listing($)).toBe(LISTING)
  expect(seen).toEqual({ reads: [], spawns: 0 })
})
