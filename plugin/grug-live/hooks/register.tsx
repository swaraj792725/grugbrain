import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Status } from '../types'
import { deferAnswer, offTool, slimText, type Slim } from './slim.ts'

/** The numbers and grug's scene; the band above the prompt reads it, so a write redraws grug's stage. */
const statusAtom = atom({ plugin: 'grug-live', key: 'status' } as const, {})

let argv: string[] | null = null
let status: Status = {}
let busy = false
/** Alerts already toasted, without their numbers: the size in the context alert changes on almost every refresh. */
const toasted = new Set<string>()
let lastRefresh = 0
let shown = ''
/** While idle the numbers barely move: refresh every minute instead of every 15 s (each refresh starts a node process),
 *  every 2 min once grug sleeps; he goes to sleep 90 s after the last reply, so the cave walk shows 1.5-2.5 min after a turn. */
const IDLE_REFRESH_MS = 60000
const ASLEEP_REFRESH_MS = 120000
/** The desktop footer cuts an entry at about 45 chars after the `grug-live` label. */
const FOOTER_MAX = 45

/** The stage frame: the app sizes an interactive Svg to the default 300x150 unless told, so give it the band's
 *  width (cells x 8 px; the app clamps a wider one to the slot, seen 2026-10-23: 106 cells, ~752 px drawn) and one thin strip high. The
 *  drawing slices to fill any frame, cave at the left, so a wrong estimate only shows more or less of the scene. */
const PX_PER_CELL = 8
const STAGE_PX = 48
/** Seen 2026-10-23: -1 cell cleared the ~8 px side padding; ~10 px stayed top and bottom (padding there ~18 px). */
const BLEED_X = -1
const BLEED_Y = -2.5

/** Tell grug the plugin really loaded / drew (`grug doctor` reports it). Once per session each; failures ignored. */
let drew = false
let staged = false
/** Why the band passed (survey / quiet / no picture), told once per reason: doctor shows it per folder. */
const skipped = new Set<string>()
/** A throwaway session (see isThrowaway): nothing is run or written for it. */
let off = false
/** A script's run (`claude -p`, the Agent SDK) or one in the OS temp folder: nobody watches it, and its heartbeats piled
 *  up in the chat's list of open sessions. The app's own entrypoint is `claude-desktop`. */
async function isThrowaway($: any, dir: string) {
  let entry: string | undefined
  let tmp: string | undefined
  try {
    entry = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
    tmp = await $.env.get('TMPDIR')
  } catch {
    /* unreadable: go by the folder */
  }
  if (entry?.startsWith('sdk')) return true
  const roots = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', tmp?.replace(/\/+$/, '')]
  return roots.some(r => !!r && (dir === r || dir.startsWith(`${r}/`)))
}
function skip($: any, e: any, next: any, why: string) {
  if (!skipped.has(why)) {
    skipped.add(why)
    void ping($, `skip ${why}`)
  }
  return next(e)
}
async function ping($: any, kind: string) {
  if (off) return
  try {
    if (!argv) argv = JSON.parse(await $.fs.read(`${$.plugin.root}/grug.json`)).argv
    await $.process.run([...argv!.slice(0, -1), 'live-ping', ...kind.split(' ')], { timeoutMs: 4000 })
  } catch {
    /* grug missing: nothing to report */
  }
}

/** The footer entry below the prompt: what grug is doing and the numbers, plain text (the picture is the band above).
 *  Weekly dollars go first when it would not fit; the full alert goes to a toast. */
export function line(s: Status): string {
  const parts = [s.grug?.short ?? (busy ? 'WATCH CLAUDE' : 'grug on')]
  if (s.savedPct !== undefined && s.savedPct > 0) parts.push(`${Math.round(s.savedPct * 100)}% saved${s.estimated ? ' est.' : ''}`)
  const usd = s.netUsd !== undefined && s.netUsd >= 1 ? `$${Math.round(s.netUsd)}/wk` : ''
  if (usd) parts.push(usd)
  if (s.tokens && s.limit && s.tokens / s.limit >= 0.75) parts.push(`ctx ${Math.round(s.tokens / 1000)}k`)
  const l = parts.join(' · ')
  return l.length > FOOTER_MAX && usd ? parts.filter(p => p !== usd).join(' · ') : l
}

function show($: any) {
  const l = status.quiet ? '' : line(status)
  if (l === shown) return
  shown = l
  $.ui.status(l || undefined)
  if (l && !drew) {
    drew = true
    void ping($, 'render')
  }
}

/** grug asleep in his cave (written by `grug install`): the band is there from the first frame of a session, and stays
 *  when a refresh fails. */
const SLEEP_SCENE = { act: 'sleep', say: 'GRUG SLEEP IN CAVE', short: 'grug sleep', frames: [] as string[] }
let sleepSvg = ''
let sleepTried = false
async function loadSleep($: any) {
  sleepTried = true
  try {
    const svg = await $.fs.read(`${$.plugin.root}/stage-sleep.svg`)
    if (typeof svg === 'string' && svg.startsWith('<svg')) sleepSvg = svg
  } catch {
    /* older install: the band waits for the first status */
  }
}

/** No prompt yet this session: the latest transcript is the previous chat's, so grug sleeps until the first prompt. */
let fresh = true

/** Toast the first alert, once per kind: the context one again after the chat shrank, the cache one after it went. */
function alertToast($: any) {
  const alerts = status.alerts ?? []
  const shrunk = status.tokens !== undefined && !!status.limit && status.tokens < status.limit
  const cold = alerts.some(a => a.startsWith('cache expired'))
  for (const k of toasted) if ((shrunk && k.startsWith('context is')) || (!cold && k.startsWith('cache expired'))) toasted.delete(k)
  const alert = alerts[0]
  if (!alert || status.quiet) return
  const key = alert.replace(/[\d.]+[kM]?/g, '#')
  if (toasted.has(key)) return
  toasted.add(key)
  $.ui.toast(`grug: ${alert}`)
}

async function refresh($: any) {
  if (off) return
  lastRefresh = Date.now()
  try {
    if (!argv) argv = JSON.parse(await $.fs.read(`${$.plugin.root}/grug.json`)).argv
    // the act on show now, so grug walks into the cave (or out of it) once, not on every refresh
    const from = status.grug?.act ? ['--from', status.grug.act] : []
    const id = await currentSid($)
    const r = await $.process.run([...argv!, ...(id ? ['--sid', id] : []), ...(busy ? ['--busy'] : []), ...(fresh ? ['--start'] : []), ...from], { timeoutMs: 8000 })
    if (r.exitCode === 0) status = JSON.parse(r.stdout || '{}')
    alertToast($)
    show($)
    await update($, statusAtom, () => status)
  } catch {
    /* grug missing or busy: keep the last numbers */
  }
}

/** What grug's slim turned off or defers (`grug app-slim`), loaded once per session: the app ignores those settings,
 *  so the tool pool and the listings are trimmed here. All chats share one cached tool block, so the plan comes from
 *  the file grug keeps (<home>/app-slim.json) first: a process spawn that times out would send another block and pay a
 *  cold cache write. Spawn only when the file is old or absent; an old plan beats none. */
const PLAN_MAX_AGE_MS = 26 * 3600000
let slimP: Promise<Slim> | null = null

function emptyPlan(): Slim {
  return { plugins: [], skills: [], tools: [] }
}

function asPlan(j: any): Slim {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return { plugins: list(j?.plugins), skills: list(j?.skills), tools: list(j?.tools) }
}

async function readPlan($: any): Promise<Slim> {
  let stale: Slim | null = null
  try {
    // not the `off` flag: tools can be listed or described before session.start has set it
    let dir = ''
    try {
      dir = await $.session.cwd()
    } catch {
      /* unknown folder: go by the entrypoint */
    }
    if (await isThrowaway($, dir)) return emptyPlan()
    const conf = JSON.parse(await $.fs.read(`${$.plugin.root}/grug.json`))
    argv ??= conf.argv
    if (typeof conf.home === 'string' && conf.home) {
      try {
        const file = JSON.parse(await $.fs.read(`${conf.home}/app-slim.json`))
        if (file && typeof file === 'object') {
          if (typeof file.at === 'number' && Date.now() - file.at < PLAN_MAX_AGE_MS) return asPlan(file)
          stale = asPlan(file)
        }
      } catch {
        /* not written yet, or half written: ask grug */
      }
    }
    const r = await $.process.run([...argv!.slice(0, -1), 'app-slim'], { timeoutMs: 6000 })
    if (r.exitCode === 0) {
      const j = JSON.parse(r.stdout || 'null')
      if (j && typeof j === 'object') return asPlan(j)
    }
  } catch {
    /* grug missing or slow: the old plan, if any */
  }
  return stale ?? emptyPlan()
}

function loadSlim($: any): Promise<Slim> {
  return (slimP ??= readPlan($))
}

/** grug's rarely used tools wait behind ToolSearch: their schemas leave the request every chat starts with. */
async function describeHook($: any, e: any, next: any) {
  const r = await next(e)
  try {
    const { tools } = await loadSlim($)
    return deferAnswer(e.tool, r, tools)
  } catch {
    return r
  }
}

async function slimHook($: any, e: any, next: any) {
  const r = await next(e)
  if (typeof r?.text !== 'string') return r
  const text = slimText(r.text, await loadSlim($))
  return text === r.text ? r : { ...r, text }
}

/** Claude chat <-> this Code session (grug's MCP server in the chat writes the mailbox, see src/bridge.ts).
 *  A message for this session starts a turn of its own once the session is idle; the Stop hook sends that turn's
 *  final reply back. Delivered only when idle, so the reply that goes back is the one that answers it. */
const BRIDGE_POLL_MS = 5000
const HEARTBEAT_MS = 15000
let bridge = ''
let sid = ''
let cwd = ''
let beatAt = 0
let beatBusy = false
let polling = false
const seen = new Set<string>()
/** A message whose submit failed this often is given up (same number as in src/bridge.ts). */
const MAX_TRIES = 3

/** The session id of the moment: /clear changes it and raises no session.start. */
async function currentSid($: any) {
  try {
    const id = await $.session.id()
    if (id && id !== sid) {
      const old = sid
      sid = id
      if (old) {
        seen.clear()
        toasted.clear()
        beatAt = 0
        // the plugin cannot delete: a zero time takes the old id off the chat's list of open sessions
        if (bridge) await $.fs.write(`${bridge}/sessions/${old}.json`, JSON.stringify({ sid: old, cwd, busy: false, seen: 0 }))
      }
    }
  } catch {
    /* keep the last one */
  }
  return sid
}

async function heartbeat($: any, force = false) {
  if (!bridge || !(await currentSid($))) return
  const now = Date.now()
  if (!force && now - beatAt < HEARTBEAT_MS && beatBusy === busy) return
  beatAt = now
  beatBusy = busy
  try {
    await $.fs.write(`${bridge}/sessions/${sid}.json`, JSON.stringify({ sid, cwd, busy, seen: now }))
  } catch {
    /* read-only home: the chat just does not see this session */
  }
}

/** Messages from the chat for this session, oldest first, that nobody took yet. */
export async function pending($: any): Promise<{ id: string; text: string; from: string; at: number; sid: string; tries: number }[]> {
  let names: string[] = []
  try {
    names = (await $.fs.list(`${bridge}/inbox`)).filter((f: any) => f.kind === 'file' && f.name.endsWith('.json')).map((f: any) => f.name)
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    if (seen.has(n)) continue
    seen.add(n)
    try {
      const m = JSON.parse(await $.fs.read(`${bridge}/inbox/${n}`))
      if (m.sid !== sid) continue
      const done = `${bridge}/delivered/${m.id}.json`
      let tries = 0
      if (await $.fs.exists(done)) {
        // taken, unless the submit failed and there are tries left
        const d = JSON.parse(await $.fs.read(done))
        if (!d.failed || (d.tries ?? 0) >= MAX_TRIES) continue
        tries = d.tries ?? 0
      }
      out.push({ ...m, tries })
    } catch {
      seen.delete(n) // half written: look again next poll
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

/** Same words as bridge.ts framed(): who sent it and that the answer goes back. */
export function framed(m: { id: string; text: string; from: string }): string {
  return `[Message from Claude ${m.from} (desktop app) via grugbrain, id ${m.id}]\n${m.text}\n\n(Your final reply this turn is sent back to the ${m.from}.)`
}

async function pollBridge($: any) {
  if (!bridge || !sid || polling) return
  polling = true
  try {
    await heartbeat($)
    if (busy) return
    const all = await pending($)
    if (!all.length) return
    // several new ones go in one turn (its reply answers all of them); one that failed goes alone, fewest tries first,
    // so it cannot sink the others again
    const fresh = all.filter(m => !m.tries)
    const ms = fresh.length ? fresh : [[...all].sort((a, b) => a.tries - b.tries || a.at - b.at)[0]!]
    for (const m of all) if (!ms.includes(m)) seen.delete(`${m.id}.json`)
    let entered = false
    let was: boolean | undefined // a turn may have started while we were writing: keep its state
    try {
      for (const m of ms) await $.fs.write(`${bridge}/delivered/${m.id}.json`, JSON.stringify({ id: m.id, sid, at: Date.now(), mode: 'turn' }))
      if (!ms[0]!.tries) $.ui.toast(`grug: message from Claude ${ms[0]!.from}`)
      was = busy
      busy = true
      const r = await $.prompt.submit({ text: ms.map(framed).join('\n\n') })
      entered = r?.drop === undefined // refused without a throw
    } catch {
      /* marked failed below */
    }
    if (entered) return
    if (was !== undefined) busy = was
    for (const m of ms) {
      // no sid, so the Stop hook answers it with no other turn's reply
      await $.fs.write(`${bridge}/delivered/${m.id}.json`, JSON.stringify({ id: m.id, sid: '', failed: true, tries: m.tries + 1 }))
      seen.delete(`${m.id}.json`)
    }
  } catch {
    /* the next poll tries again with what is left */
  } finally {
    polling = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    off = await isThrowaway($, e.cwd)
    if (off) return next(e)
    void ping($, 'session')
    cwd = e.cwd
    try {
      bridge = JSON.parse(await $.fs.read(`${$.plugin.root}/grug.json`)).bridge ?? ''
    } catch {
      bridge = ''
    }
    await currentSid($)
    await loadSleep($)
    if (sleepSvg && !status.grug) await update($, statusAtom, () => ({ ...status, grug: { ...SLEEP_SCENE, svg: sleepSvg } }))
    await refresh($)
    $.clock.every(15000, () => {
      const act = status.grug?.act
      const every = act === 'sleep' || act === 'cold' ? ASLEEP_REFRESH_MS : IDLE_REFRESH_MS
      if (busy || Date.now() - lastRefresh >= every) void refresh($)
    })
    if (bridge) {
      await heartbeat($, true)
      $.clock.every(BRIDGE_POLL_MS, () => void pollBridge($))
    }
    return next(e)
  })

  /** The off plugins' MCP tools leave the session (and with them their names in the deferred list). */
  on('tool.list', async ($, e, next) => {
    const listed = await next(e)
    const all = listed.value
    if (all === undefined) return listed
    const { plugins } = await loadSlim($)
    if (!plugins.length) return listed
    const kept = all.filter((t: any) => !(t.mcp && offTool(t.name, plugins)))
    return kept.length === all.length ? listed : { value: kept }
  })

  on('tool.describe', describeHook)

  /** ... and their skills, agents, tool names and server instructions leave the listings the engine injects. */
  on('prompt.attachment', { type: 'skill_listing' }, slimHook)
  on('prompt.attachment', { type: 'agent_listing_delta' }, slimHook)
  on('prompt.attachment', { type: 'deferred_tools_delta' }, slimHook)
  on('prompt.attachment', { type: 'mcp_instructions_delta' }, slimHook)

  on('prompt.submit', ($, e, next) => {
    busy = true
    fresh = false
    refresh($).catch(() => {})
    heartbeat($).catch(() => {})
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) return next(e) // a subagent ended: the main turn goes on
    busy = false
    await refresh($)
    void pollBridge($)
    return next(e)
  })

  /** The band above the prompt: only grug's stage, animated by SMIL in the app's sandboxed frame; no words. Always
   *  drawn on the desktop (grug asleep until the first status); the terminal draws no SVG, and a survey or the
   *  terminal's own grug status line come first. */
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (off || e.surface === 'terminal') return next(e)
    if (e.props.hasSurvey) return skip($, e, next, 'survey')
    const s = await read($, statusAtom)
    // the band can be asked for before session.start has read the picture
    if (!s.grug?.svg && !sleepTried) await loadSleep($)
    const g = s.grug?.svg ? s.grug : sleepSvg ? { ...SLEEP_SCENE, svg: sleepSvg } : undefined
    if (s.quiet) return skip($, e, next, 'quiet')
    if (!g?.svg) return skip($, e, next, 'nopicture')
    const cols = e.viewport?.columns ?? e.props.bodyColumns + 5
    if (!staged) {
      staged = true
      void ping($, `band ${cols} ${e.props.bodyColumns}`)
    }
    const { Svg, Box } = $.ui.resolve(e)
    // The app pads its band box; a negative margin pulls the strip over that padding so no bezel shows.
    return (
      <Box marginX={BLEED_X} marginY={BLEED_Y}>
        <Svg source={g.svg} alt={g.say} width={Math.round(cols * PX_PER_CELL)} height={STAGE_PX} isInteractive />
      </Box>
    )
  })
}
