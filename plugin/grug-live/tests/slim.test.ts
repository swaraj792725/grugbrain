import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { slimText } from '../hooks/slim.ts'

const slim = { plugins: ['small-business'], skills: ['anthropic-skills:docx'] }

function world(on: On, answer: unknown = slim) {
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
