/**
 * grug's slim, enforced inside the desktop app. The app ignores `enabledPlugins: false` and `skillOverrides` for
 * plugins it syncs from claude.ai, so their skills, agents, MCP servers and tool names stay in every request (seen
 * on one install: ~8k tokens per chat start and again after every compaction). `grug app-slim` lists what grug's own
 * `slim` turned off; these pure functions drop it from the tool pool and the injected listings. No imports: vitest
 * (tests/) and the plugin share this file.
 */

export type Slim = { plugins: string[]; skills: string[]; tools: string[] }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** An MCP tool that belongs to a plugin turned off: `mcp__plugin_<name>_<server>__<tool>`. */
export function offTool(name: string, plugins: readonly string[]): boolean {
  return plugins.some((p) => name.startsWith(`mcp__plugin_${p}_`))
}

/**
 * The `tool.describe` answer for a tool grug moves behind ToolSearch. Only the placement changes: never the
 * description, never `breakPromptCache` (a running chat keeps its warm cache). Anything odd comes back as it is.
 */
export function deferAnswer(tool: string, answer: any, tools: readonly string[]): any {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return answer
  if (!tools.includes(tool) || answer.isDeferred === true) return answer
  return { ...answer, isDeferred: true }
}

/** The listing kinds worth rewriting; every other attachment passes as it is. */
export const SLIM_TYPES = ['skill_listing', 'agent_listing_delta', 'deferred_tools_delta', 'mcp_instructions_delta'] as const

/**
 * The attachment's text without the off plugins: their `- plugin:name: ...` skill and agent lines (and any
 * continuation lines), their `mcp__plugin_<p>_*` tool names, their `## plugin:<p>:<server>` instruction blocks (up to
 * the next server heading: `## ` plus one word, `claude.ai <name>` or `plugin:<name>`; other headings are inner ones) and their `plugin:<p>:<server>` names in
 * server lists. Skills grug listed name-only lose their description. Returns the text unchanged when nothing matches.
 */
export function slimText(text: string, slim: Pick<Slim, 'plugins' | 'skills'>): string {
  if (!text || (!slim.plugins.length && !slim.skills.length)) return text
  const off = slim.plugins.map(esc).join('|')
  const item = off ? new RegExp(`^\\s*- (?:${off}):`) : null
  const tool = off ? new RegExp(`^\\s*mcp__plugin_(?:${off})_`) : null
  const block = off ? new RegExp(`^## plugin:(?:${off}):\\S+\\s*$`) : null
  const serverHead = /^## (?:\S+|claude\.ai .+|plugin:\S.*)\s*$/
  const named = off ? new RegExp(`plugin:(?:${off}):[\\w.-]+(?:, )?`, 'g') : null
  const hidden = new Set(slim.skills)
  const out: string[] = []
  let dropItem = false
  let dropBlock = false
  for (const line of text.split('\n')) {
    if (dropBlock) {
      if (!serverHead.test(line)) continue
      dropBlock = false
    }
    if (block && block.test(line)) {
      dropBlock = true
      continue
    }
    if (item && item.test(line)) {
      dropItem = true
      continue
    }
    if (dropItem) {
      // a description that ran onto more lines: skip until the next item, a blank line or a heading
      if (line.trim() && !/^\s*- /.test(line) && !/^#/.test(line) && !/^</.test(line)) continue
      dropItem = false
    }
    if (tool && tool.test(line)) continue
    const m = /^(\s*- )([^:\s]+:[^:\s]+): /.exec(line)
    const lead = m?.[1] ?? ''
    const skill = m?.[2] ?? ''
    if (skill && hidden.has(skill)) {
      out.push(lead + skill)
      continue
    }
    out.push(named && !line.startsWith('## ') ? line.replace(named, '').replace(/, $/, '') : line)
  }
  return out.join('\n')
}
