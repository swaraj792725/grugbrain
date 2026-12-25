/**
 * Claude Code hook handlers: `grug hook <event>` reads the event JSON on stdin.
 * Every handler is fail-safe: any error -> exit 0 with no output, so Claude Code is never blocked.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadConfig, paths, readJson } from './config.js';
import { terseStyle } from './compress/caveman.js';
import { trimToolOutput } from './compress/trim.js';
import { summarizeTestOutput } from './compress/testsum.js';
import { applyCommandRules } from './compress/cmdrules.js';
import { onlyContent, readsData } from './compress/cmdkind.js';
import { compactJson } from './compress/jsoncompact.js';
import { buildBrief, recall } from './memory/brief.js';
import { maintainDue, withMemoryLock } from './memory/maintain.js';
import { addNote, appendBuffer, BufferEvent, loadMemory, parseRemember, projectKey, readBuffer, saveMemory } from './memory/store.js';
import { recordActivity } from './stats.js';
import { appSummaryLine, statusLineShown } from './statusline.js';
import { estimateTokens } from './tokens.js';
import { cachedUpdate } from './update.js';
import { meterTranscript } from './meter.js';
import { compactFigures, effectiveWindow, updateFloor } from './floor.js';
import { buildHandoff, coldCacheCost, contextSize, costPerReply, handoffText, saveHandoff, takeHandoff } from './handoff.js';
import { autoRecall } from './recall.js';
import { isCodeProject, refreshGraphSoon, sessionCodeMap } from './graph.js';
import { scanFacts } from './facts.js';
import { archiveSession } from './archive.js';
import { imageAlert, mediaPostTool, mediaPreTool } from './mediaguard.js';
import { compactNotice, modelNotice } from './modelnotice.js';
import { navPreTool } from './navhint.js';
import { scoreAdoption } from './adoption.js';
import { analyzeTranscript, topConsumers } from './ctxbreak.js';
import { looksLikeNewTask } from './taskshift.js';
import { scoreRecalls } from './recalltune.js';
import { verifyAtStop } from './verify.js';
import { editGuardMessage } from './editguard.js';
import { conventionHint } from './conventions.js';
import { throwaway } from './throwaway.js';
import { typeBaseline, typeCheckMessage } from './typecheck.js';
import { bashFileOps } from './bashops.js';
import { BATCH_RULE, batchNudge } from './batching.js';
import { lightAgentModel } from './routing.js';
import { startBlocksInContext } from './resume.js';
import { stripPrivate } from './privacy.js';
import { isSynthetic, typedText } from './synthetic.js';
import { dangerReason, dangerText } from './danger.js';
import { proofCheck } from './proof.js';
import { recordReplies } from './bridge.js';

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: any;
  tool_response?: any;
  tool_output?: any;
  reason?: string;
  agent_id?: string;
  agent_type?: string;
  scratchpad_dir?: string;
  /** Stop: the reply's text when the app sends it (Codex); else it is taken from the transcript. */
  last_assistant_message?: string;
}

type HookOutput = Record<string, any> | null;

const TEXT_READ_SKIP = /\.(png|jpe?g|gif|webp|pdf|ipynb|svg|ico|bmp|tiff?)$/i;
/** The Read tool returns at most about this much per call, so a skipped read never saved more. */
const MAX_READ_TOKENS = 25_000;
const BAND_ALIVE_MS = 12 * 3600 * 1000;
/** Files are never read just to estimate their size past this. */
const MAX_SIZING_BYTES = 2 * 1024 * 1024;

export async function runHook(event: string, input: HookInput): Promise<HookOutput> {
  // A/B switch used by `grug bench` (and handy for debugging): hooks become no-ops.
  if (process.env.GRUG_DISABLE === '1') return null;
  if (process.env.GRUG_DEBUG === '1') {
    try {
      fs.mkdirSync(paths.logs(), { recursive: true });
      // Keep each line valid JSON: shorten big string fields instead of cutting the JSON.
      const clip = (v: any): any =>
        typeof v === 'string' ? (v.length > 2000 ? v.slice(0, 2000) + `…(+${v.length - 2000})` : v) : Array.isArray(v) ? v.slice(0, 50).map(clip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)])) : v;
      fs.appendFileSync(path.join(paths.logs(), 'hook-input.jsonl'), JSON.stringify({ event, input: clip(input) }) + '\n');
    } catch {
      /* ignore */
    }
  }
  const cfg = loadConfig();
  const sid = input.session_id || 'unknown';
  const cwd = input.cwd || process.cwd();
  const now = Date.now();
  // A script's `claude -p` in a temp folder: no style, memory or recall goes in, nothing is kept (see throwaway.ts).
  const tossed = throwaway(cfg, cwd);

  switch (event) {
    case 'session-start': {
      appendBuffer(sid, { t: 'start', ts: now, cwd, source: input.source });
      // After compaction or /clear, earlier file reads are no longer in context. A resume brings the conversation back whole.
      if (input.source === 'compact' || input.source === 'clear') appendBuffer(sid, { t: 'compact', ts: now });
      if (tossed) return null;
      ensureDaemon();
      // A resume or fork brings the whole conversation back: grug's start blocks are usually still in it (do not send them
      // twice), and it needs no handoff (another session's would switch the task, and be used up).
      const broughtBack = input.source === 'resume' || input.source === 'fork';
      const present = broughtBack ? startBlocksInContext(input.transcript_path) : new Set<string>();
      const parts: string[] = [];
      const style = present.has('style') ? '' : terseStyle(cfg.terse);
      if (style) parts.push(style);
      if (cfg.batching.rule && !present.has('batch')) parts.push(BATCH_RULE);
      let handedOff = false;
      if (cfg.handoff.enabled && !broughtBack) {
        const h = takeHandoff(projectKey(cwd), sid, cfg.handoff.maxAgeHours, input.source === 'compact');
        if (h) {
          parts.push(handoffText(h));
          handedOff = true;
          const tok = estimateTokens(h.text);
          recordActivity({
            kind: 'handoff',
            msg:
              input.source === 'compact'
                ? `Restored work after auto-compaction (${Math.round(h.contextTokens / 1000)}k-token context) with a ${tok}-token handoff`
                : `Continued from a ${Math.round(h.contextTokens / 1000)}k-token session with a ${tok}-token handoff`,
            tokens: Math.max(0, h.contextTokens - tok),
            project: path.basename(cwd)
          });
        }
      }
      let hotFiles: string[] = [];
      if (cfg.memory.enabled) {
        const db = loadMemory();
        const brief = present.has('memory') ? { text: '', ids: [], tokens: 0 } : buildBrief(db, projectKey(cwd), handedOff ? Math.round(cfg.memory.briefTokens / 2) : cfg.memory.briefTokens, cfg.memory.halfLifeDays);
        if (brief.text) {
          parts.push(brief.text);
          appendBuffer(sid, { t: 'injected', ts: now, ids: brief.ids });
          recordActivity({ kind: 'brief', msg: `Session brief injected (${brief.tokens} tok) for ${path.basename(cwd)}`, tokens: -brief.tokens, project: path.basename(cwd) });
        }
        hotFiles = hotFilesOf(db, projectKey(cwd));
      }
      let warm = cfg.autoRecall.enabled;
      if (cfg.graphContext.enabled && !present.has('map')) {
        try {
          const map = sessionCodeMap(cwd, cfg.graphContext.mapTokens, hotFiles);
          if (map) {
            parts.push(map.text);
            warm = warm || map.stale;
            recordActivity({
              kind: 'graph',
              msg: map.files ? `Code map injected (${map.tokens} tok, ${map.files} files) + graph-first tool guidance` : 'Graph-first tool guidance injected (map still building)',
              tokens: -map.tokens,
              project: path.basename(cwd)
            });
          }
        } catch {
          /* graph context is optional */
        }
      }
      // Refresh the code graph + history caches in the background so prompts stay fast.
      if (warm) spawnDetached(['warm', cwd]);
      // Shown to the user only (not sent to Claude, costs no tokens).
      const upd = cachedUpdate();
      const updMsg = upd?.newer ? `🪨 grugbrain ${upd.latest} is available (you have ${upd.current}). Run in a terminal: grug update` : undefined;
      const sum = cfg.appSummary.enabled && input.source !== 'compact' && !statusLineShown(cfg) && !bandShown() ? appSummaryLine(input.transcript_path) : undefined;
      const systemMessage = [sum, updMsg].filter(Boolean).join('\n') || undefined;
      if (!parts.length) return systemMessage ? { systemMessage } : null;
      return { ...(systemMessage ? { systemMessage } : {}), hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') } };
    }

    case 'user-prompt': {
      // The app glues its own notes in front of a typed message: only the typed part is the prompt.
      const rawPrompt = input.prompt || '';
      const prompt = typedText(rawPrompt);
      // Task notices, other sessions' messages, CI events: nobody typed these. They open a turn, nothing more.
      if (isSynthetic(prompt) || (!prompt && rawPrompt.trim() !== '')) {
        appendBuffer(sid, { t: 'turn', ts: now });
        return null;
      }
      const priorEvents = cfg.taskBoundary.enabled ? readBuffer(sid) : [];
      appendBuffer(sid, { t: 'prompt', ts: now, text: stripPrivate(prompt).slice(0, 2000) });
      if (tossed) return null;
      let alert =
        [
          contextAlert(cfg, sid, cwd, input.transcript_path, now),
          idleAlert(cfg, sid, cwd, input.transcript_path, now),
          imageAlert(cfg, sid, input.transcript_path ? contextSize(input.transcript_path).model : '', now),
          // The app hides hook systemMessages: there the grug-live toast (appStatus) carries it instead.
          process.env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop' && input.transcript_path ? modelAlertFor(cfg, sid, input.transcript_path, now) : undefined,
          taskShiftNotice(cfg, sid, cwd, input.transcript_path, prompt, priorEvents, now)
        ]
          .filter(Boolean)
          .join('\n') || undefined;
      const prompts = readBuffer(sid).filter((e) => e.t === 'prompt').length; // includes this one
      const every = Math.max(1, cfg.appSummary.everyPrompts);
      const summary =
        cfg.appSummary.enabled && (prompts === 1 || prompts % every === 0) && !statusLineShown(cfg) && !bandShown() ? appSummaryLine(input.transcript_path, now) : undefined;
      alert = [alert, summary].filter(Boolean).join('\n') || undefined;
      const done = (extra?: HookOutput): HookOutput => (alert || extra ? { ...(alert ? { systemMessage: alert } : {}), ...(extra || {}) } : null);
      const project = projectKey(cwd);
      if (cfg.memory.enabled) {
        // Private parts go first: the note's length cap could otherwise cut off the closing tag.
        const note = parseRemember(stripPrivate(prompt));
        if (note !== null) {
          const saved = withMemoryLock(() => {
            const db = loadMemory();
            addNote(db, project, note, now, { pinned: true });
            saveMemory(db);
            return true;
          });
          // Lock busy: the prompt is in the buffer and ingest pins it later, so claim nothing now.
          if (saved !== null) recordActivity({ kind: 'remember', msg: `Pinned note: ${note.slice(0, 80)}`, project: path.basename(cwd) });
          return done(); // don't recall the note we just wrote
        }
      }
      if (cfg.autoRecall.enabled) {
        const r = autoRecall({ cfg, sessionId: sid, cwd, prompt, transcriptPath: input.transcript_path, now });
        if (!r) return done();
        if (r.ids.length) appendBuffer(sid, { t: 'injected', ts: now, ids: r.ids });
        appendBuffer(sid, { t: 'recall', ts: now, keys: r.keys, tokens: r.tokens, files: r.files });
        const recallTok = r.tokens - r.codeTokens;
        if (r.counts.memory || r.counts.history)
          recordActivity({
            kind: 'auto-recall',
            msg: `Auto-recall: ${r.counts.memory} memory, ${r.counts.history} earlier-session item(s) (${r.tokens} tok)`,
            tokens: -recallTok,
            project: path.basename(cwd)
          });
        if (r.counts.code) recordActivity({ kind: 'graph', msg: `Code hints for the prompt: ${r.counts.code} file(s) with symbol line ranges`, tokens: -r.codeTokens, project: path.basename(cwd) });
        return done({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: r.text } });
      }
      if (!cfg.memory.enabled || prompt.trim().length < 12) return done();
      const exclude = new Set<string>();
      for (const ev of readBuffer(sid)) if (ev.t === 'injected') ev.ids.forEach((i) => exclude.add(i));
      const r = recall(loadMemory(), project, prompt, cfg.memory.recallTokens, cfg.memory.halfLifeDays, exclude);
      if (!r.text) return done();
      appendBuffer(sid, { t: 'injected', ts: now, ids: r.ids });
      recordActivity({ kind: 'recall', msg: `Recalled ${r.ids.length} related memory item(s)`, tokens: -r.tokens, project: path.basename(cwd) });
      return done({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: r.text } });
    }

    case 'pre-tool': {
      // A subagent starts with an empty context: add recall + code hints for the task it is given.
      if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
        const ti = input.tool_input || {};
        const out: any = {};
        let model: string | null = null;
        try {
          model = lightAgentModel(cfg, ti, input.transcript_path);
        } catch {
          /* best-effort */
        }
        if (model) {
          out.model = model;
          recordActivity({ kind: 'routing', msg: `${ti.subagent_type} subagent sent to ${model} (read-only search; main chat model unchanged)`, project: path.basename(cwd) });
        }
        // A subagent starts with an empty context: add recall + code hints for the task it is given.
        const task: string = typeof ti.prompt === 'string' ? ti.prompt : '';
        if (!tossed && cfg.autoRecall.enabled && cfg.autoRecall.subagents && task && !task.includes('[grugbrain recall')) {
          const r = autoRecall({ cfg, sessionId: sid, cwd, prompt: task, transcriptPath: input.transcript_path, now, isolated: true });
          if (r) {
            out.prompt = `${task}\n\n${r.text}`;
            recordActivity({ kind: 'subagent', msg: `Subagent task got ${r.counts.memory} memory, ${r.counts.code} code, ${r.counts.history} earlier-session hint(s) (${r.tokens} tok)`, tokens: -r.tokens, project: path.basename(cwd) });
          }
        }
        if (!Object.keys(out).length) return null;
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...ti, ...out } } };
      }
      // Before an edit: stored notes that name this file (once per session each).
      if (/^(Edit|Write|MultiEdit)$/.test(input.tool_name || '')) {
        if (cfg.quality.typeCheck) {
          try {
            typeBaseline(sid, cwd, String(input.tool_input?.file_path || ''));
          } catch {
            /* best-effort */
          }
        }
        try {
          const hint = tossed ? undefined : conventionHint(cfg, sid, cwd, String(input.tool_input?.file_path || ''), now);
          if (hint) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: hint } };
        } catch {
          /* best-effort */
        }
        return null;
      }
      // A command that throws away work or data in one go: the user says yes first.
      if (input.tool_name === 'Bash' && cfg.safety.riskyCommands) {
        const cmd = String(input.tool_input?.command || '');
        const why = dangerReason(cmd);
        if (why) {
          recordActivity({ kind: 'guard', msg: `Asked before a risky command (${why.split(' (')[0]})`, project: path.basename(cwd) });
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: dangerText(cmd, why, false) } };
        }
      }
      if (input.tool_name === 'Bash') return null;
      // Screenshots, images, PDFs, video: skip repeats, shrink, or point at the cheaper way in.
      const media = mediaPreTool(cfg, input, sid, cwd, now, readKey);
      if (media) return media;
      const nav = navPreTool(cfg, input, sid, cwd, now);
      if (nav) return nav;
      if (input.tool_name !== 'Read') return null;
      const ti = input.tool_input || {};
      const file: string | undefined = ti.file_path;
      if (!file || TEXT_READ_SKIP.test(file)) return null;
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        return null;
      }

      // Re-read guard: same file, same range, unchanged, still in context -> skip once.
      if (cfg.rereadGuard.enabled) {
        const key = readKey(file, ti, input.agent_id);
        const events = readBuffer(sid);
        let lastRead: Extract<BufferEvent, { t: 'read' }> | undefined;
        let invalidated = false;
        let skipped = false;
        for (const ev of events) {
          if (ev.t === 'compact') {
            lastRead = undefined;
            invalidated = false;
            skipped = false;
          } else if (ev.t === 'read' && ev.key === key) {
            lastRead = ev;
            invalidated = false;
            skipped = false;
          } else if (ev.t === 'file' && ev.op === 'edit' && path.resolve(ev.path) === path.resolve(file)) invalidated = true;
          else if (ev.t === 'skip' && ev.key === key) skipped = true;
        }
        const fresh = lastRead && now - lastRead.ts < cfg.rereadGuard.windowMinutes * 60000;
        if (lastRead && fresh && !invalidated && !skipped && lastRead.mtime === st.mtimeMs && lastRead.size === st.size) {
          // The promise below holds only if the ask is on record; an unwritable buffer would deny every repeat.
          if (!appendBuffer(sid, { t: 'skip', ts: now, key })) return null;
          // A ranged repeat would only have cost its range.
          let chars = Math.min(st.size, 200_000);
          if ((ti.offset !== undefined || ti.limit !== undefined) && st.size <= MAX_SIZING_BYTES) {
            try {
              const from = Math.max(0, (Number(ti.offset) || 1) - 1);
              chars = fs.readFileSync(file, 'utf8').split('\n').slice(from, from + (Number(ti.limit) || 2000)).join('\n').length;
            } catch {
              /* keep the file size */
            }
          }
          const est = Math.min(Math.ceil(chars / 4), MAX_READ_TOKENS);
          recordActivity({ kind: 'reread', msg: `Skipped unchanged re-read of ${path.basename(file)}`, tokens: est, project: path.basename(cwd) });
          const mins = Math.max(1, Math.round((now - lastRead.ts) / 60000));
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason:
                `grugbrain: ${path.basename(file)} is unchanged since you read ${ti.offset || ti.limit ? 'this same range' : 'it'} ${mins} min ago, ` +
                `so its content is already in your context above. Use that. ` +
                `If it is no longer visible to you (e.g. context was cleared), repeat the same Read and it will be allowed.`
            }
          };
        }
      }

      // Read guard: huge full-file reads -> find first, then read a range.
      if (!cfg.readGuard.enabled || ti.offset !== undefined || ti.limit !== undefined) return null;
      const size = st.size;
      if (size <= cfg.readGuard.maxBytes) return null;
      // Claude Code reads up to 2000 lines by default; estimate what that would have cost.
      let wouldRead = size;
      let totalLines = 0;
      try {
        if (size > MAX_SIZING_BYTES) throw new Error('too big to read just for sizing');
        const text = fs.readFileSync(file, 'utf8');
        const lines = text.split('\n');
        totalLines = lines.length;
        wouldRead = lines.slice(0, 2000).join('\n').length;
      } catch {
        /* keep size */
      }
      const est = Math.ceil(Math.min(wouldRead, MAX_SIZING_BYTES) / 4);
      // Denied every time, credited once per file while the context holds: a retry saves nothing new.
      const guardKey = `guard|${path.resolve(file)}`;
      let credited = false;
      for (const ev of readBuffer(sid)) {
        if (ev.t === 'compact') credited = false;
        else if (ev.t === 'skip' && ev.key === guardKey) credited = true;
      }
      if (!credited) {
        appendBuffer(sid, { t: 'skip', ts: now, key: guardKey });
        recordActivity({ kind: 'read-guard', msg: `Redirected full read of ${path.basename(file)} (${Math.round(size / 1024)} KB)`, tokens: Math.max(0, Math.min(est, MAX_READ_TOKENS) - 600), project: path.basename(cwd) });
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `grugbrain: ${path.basename(file)} is ${Math.round(size / 1024)} KB / ${totalLines || '?'} lines (~${est} tokens for a full read). ` +
            `Find what you need first (Grep), then Read with offset/limit. ` +
            `A ranged Read is always allowed.`
        }
      };
    }

    case 'post-tool': {
      const ti = input.tool_input || {};
      const tool = input.tool_name || '';
      const mediaOut = mediaPostTool(cfg, input, sid, now);
      const useKind = tool === 'Read' ? 'read' : tool === 'Grep' ? 'grep' : tool === 'Glob' ? 'glob' : /^mcp__grugbrain__/.test(tool) ? 'grug' : null;
      if (useKind) appendBuffer(sid, { t: 'use', ts: now, k: useKind });
      // A browser, simulator or test tool is how UI work gets checked: it counts as proof at Stop.
      // Only the server's name says so: any tool can have "test" or "preview" in its own.
      const server = /^mcp__(.*?)__/.exec(tool)?.[1];
      if (server && !/^(grugbrain$|plugin_grugbrain)/.test(server) && /browser|chrome|simulator|playwright|puppeteer|computer|preview|devtools/i.test(server))
        appendBuffer(sid, { t: 'check', ts: now, tool });
      if (ti.file_path && /^(Read|Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) {
        appendBuffer(sid, { t: 'file', ts: now, path: ti.file_path, op: tool === 'Read' ? 'read' : 'edit', ...(tool === 'Read' && (ti.offset !== undefined || ti.limit !== undefined) ? { ranged: true } : {}) });
        if (tool === 'Read') {
          try {
            const st = fs.statSync(ti.file_path);
            appendBuffer(sid, { t: 'read', ts: now, path: ti.file_path, key: readKey(ti.file_path, ti, input.agent_id), mtime: st.mtimeMs, size: st.size });
          } catch {
            /* file vanished */
          }
        }
        if (cfg.graphContext.enabled && tool !== 'Read' && isCodeProject(cwd) && path.resolve(ti.file_path).startsWith(path.resolve(cwd) + path.sep)) {
          // Keep the code graph current: a debounced background rescan (prompts also overlay edited files at once).
          if (refreshGraphSoon(cwd, now)) spawnDetached(['warm', cwd, '--graph']);
        }
      } else if (ti.path && /grugbrain__(outline|read_symbol|read_lines)$/.test(tool)) {
        // Reading via grug's own tools counts as a file read (recall usefulness, handoff files).
        appendBuffer(sid, { t: 'file', ts: now, path: String(ti.path), op: 'read', ranged: true });
      } else if (tool === 'Bash' && ti.command) {
        appendBuffer(sid, { t: 'cmd', ts: now, cmd: stripPrivate(String(ti.command)).slice(0, 300) });
        // Shell reads/edits (sed -n, grep file, cat, sed -i, > file) count like Read/Edit.
        const ops = bashFileOps(String(ti.command), cwd);
        for (const k of ops.uses) appendBuffer(sid, { t: 'use', ts: now, k });
        for (const f of ops.files) appendBuffer(sid, { t: 'file', ts: now, path: f.path, op: f.op, ...(f.ranged ? { ranged: true } : {}) });
      }
      // A chain of one-lookup replies: suggest batching (rate-limited). Main thread only.
      let note: string | null = null;
      if (cfg.batching.nudge && !input.agent_id) {
        try {
          note = batchNudge(sid, tool, ti, input.transcript_path, cwd, now);
          if (note) recordActivity({ kind: 'batch', msg: 'Suggested batching after a chain of single lookups', tokens: -estimateTokens(note), project: path.basename(cwd) });
        } catch {
          /* best-effort */
        }
      }
      const withNote = (out: HookOutput): HookOutput => {
        if (!note) return out;
        const h = out?.hookSpecificOutput || { hookEventName: 'PostToolUse' };
        return { ...(out || {}), hookSpecificOutput: { ...h, additionalContext: h.additionalContext ? `${h.additionalContext}\n${note}` : note } };
      };
      if (cfg.quality.editGuard && ti.file_path && /^(Edit|Write|MultiEdit)$/.test(tool)) {
        try {
          const msg = editGuardMessage([String(ti.file_path)], cwd);
          if (msg) {
            recordActivity({ kind: 'guard', msg: `Caught a syntax error right after editing ${path.basename(String(ti.file_path))}`, tokens: -estimateTokens(msg), project: path.basename(cwd) });
            return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } };
          }
        } catch {
          /* best-effort */
        }
      }
      if (cfg.quality.typeCheck && ti.file_path && /^(Edit|Write|MultiEdit)$/.test(tool)) {
        try {
          const msg = typeCheckMessage(sid, cwd, String(ti.file_path));
          if (msg) {
            recordActivity({ kind: 'guard', msg: `Caught a new type error right after editing ${path.basename(String(ti.file_path))}`, tokens: -estimateTokens(msg), project: path.basename(cwd) });
            return withNote({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } });
          }
        } catch {
          /* best-effort */
        }
      }
      if (tool !== 'Bash' && tool !== 'Grep' && !(cfg.commandRules.mcp && tool.startsWith('mcp__'))) return withNote(mediaOut);
      const original = toolOutputText(input);
      if (original === null) return withNote(mediaOut);
      // An image printed as a data URI must arrive whole; grug's own tool results are already sized.
      if (input.tool_response?.isImage || original.startsWith('data:image/') || /^mcp__(grugbrain__|plugin_grugbrain)/.test(tool)) return withNote(mediaOut);
      const cmd = tool === 'Bash' ? String(ti.command || '') : '';
      const { text, kind, ruleName } = shrinkToolText(cfg, tool, cmd, original, input.scratchpad_dir);
      const removed = original.length - text.length;
      if (!kind || removed < 200) return withNote(null);
      recordActivity({
        kind,
        msg:
          kind === 'testsum'
            ? `Summarized test/build output (${Math.round((removed / original.length) * 100)}% smaller)`
            : kind === 'cmdrules'
              ? `Dropped ${ruleName} progress noise (${Math.round((removed / original.length) * 100)}% smaller, errors kept)`
              : kind === 'json'
                ? `Compacted a big JSON result from ${tool} (${Math.round((removed / original.length) * 100)}% smaller)`
                : `Trimmed ${tool} output at source`,
        tokens: Math.round(removed / 3.6),
        project: path.basename(cwd)
      });
      // Reply in the same shape the tool produced (Bash gives {stdout, stderr, ...}).
      const r = input.tool_response;
      const updated =
        Array.isArray(r) && r.length
          ? [{ ...r[0], text }] // MCP text blocks: one block carrying the compacted text
          : r && typeof r === 'object' && typeof r.stdout === 'string'
            ? { ...r, stdout: text, stderr: '' }
            : text;
      return withNote({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: updated } });
    }

    case 'subagent-start': {
      if (tossed) return null;
      // Subagents get no SessionStart/UserPromptSubmit hooks, so carry the two cheap rules over.
      const parts: string[] = [];
      const style = terseStyle(cfg.terse);
      if (style) parts.push(style);
      parts.push('Large files: Grep for the symbol, then Read with offset/limit instead of reading the whole file.');
      if (cfg.batching.rule) parts.push(BATCH_RULE);
      const text = parts.join('\n');
      recordActivity({ kind: 'subagent', msg: `Subagent ${input.agent_type || ''} started with terse style + read rule`.replace('  ', ' '), tokens: -estimateTokens(text), project: path.basename(cwd) });
      return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } };
    }

    case 'stop': {
      try {
        meterTranscript(sid, input.transcript_path, path.basename(cwd));
      } catch {
        /* metering is best-effort */
      }
      const text = (typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim()) || lastAssistantText(input.transcript_path);
      if (text) appendBuffer(sid, { t: 'assistant', ts: now, text: text.slice(0, 4000) });
      if (tossed) return null;
      // Pick durable facts as the session goes (only new bytes), so a long session loses none to the tail window.
      if (cfg.memory.enabled) captureFacts(sid, input.transcript_path, cwd, now, false);
      let notice = input.agent_id ? undefined : await guardWindow(cfg, input.transcript_path, cwd);
      // Check the edits before Claude calls it done; only a real failure sends it back.
      if (cfg.quality.verify && !input.agent_id) {
        try {
          const v = await verifyAtStop(cfg, sid, cwd, now);
          // A red check that does not send Claude back is still told to the user.
          if (v.notice) {
            recordActivity({ kind: 'verify', msg: v.notice.replace(/^grugbrain: /, ''), project: path.basename(cwd) });
            notice = [notice, v.notice].filter(Boolean).join('\n');
          }
          if (v.block) return { decision: 'block', reason: v.reason, ...(notice ? { systemMessage: notice } : {}) };
        } catch {
          /* best-effort */
        }
      }
      // "Tests pass" / "fixed" with nothing run since the last edit: show the evidence first (once per turn).
      if (cfg.quality.proof && !input.agent_id && text) {
        try {
          const reason = proofCheck(sid, cwd, text, now);
          if (reason) {
            recordActivity({ kind: 'verify', msg: 'Asked for proof: the reply said done but nothing ran after the last edit', tokens: -estimateTokens(reason), project: path.basename(cwd) });
            return { decision: 'block', reason, ...(notice ? { systemMessage: notice } : {}) };
          }
        } catch {
          /* best-effort */
        }
      }
      // The turn really ends here: its reply answers the chat's messages delivered to this session.
      if (cfg.bridge.enabled && !input.agent_id && text) {
        try {
          if (recordReplies(sid, cwd, text, now)) recordActivity({ kind: 'bridge', msg: 'Sent the reply back to Claude chat', tokens: 0, project: path.basename(cwd) });
        } catch {
          /* best-effort */
        }
      }
      return notice ? { systemMessage: notice } : null;
    }

    case 'session-end':
    case 'pre-compact': {
      try {
        meterTranscript(sid, input.transcript_path, path.basename(cwd));
      } catch {
        /* best-effort */
      }
      if (tossed) {
        appendBuffer(sid, event === 'session-end' ? { t: 'end', ts: now, reason: input.reason } : { t: 'compact', ts: now });
        return null;
      }
      const text = lastAssistantText(input.transcript_path);
      if (text) appendBuffer(sid, { t: 'assistant', ts: now, text: text.slice(0, 4000) });
      if (cfg.handoff.enabled) {
        try {
          const prompts = readBuffer(sid).filter((e) => e.t === 'prompt').length;
          // /clear, compaction, or a real session ending: leave a handoff for the next one.
          if (event === 'pre-compact' || input.reason === 'clear' || prompts >= 2) {
            const h = buildHandoff(sid, input.transcript_path, cwd, cfg.handoff.maxTokens, cfg.handoff.git);
            if (h) saveHandoff(h, event === 'pre-compact' ? 'pre-compact' : input.reason === 'clear' ? 'clear' : 'end');
          }
        } catch {
          /* best-effort */
        }
      }
      if (cfg.memory.enabled) captureFacts(sid, input.transcript_path, cwd, now, true);
      try {
        scoreRecalls(sid, cwd);
        scoreAdoption(sid, cwd);
      } catch {
        /* best-effort */
      }
      if (event === 'session-end') appendBuffer(sid, { t: 'end', ts: now, reason: input.reason });
      else appendBuffer(sid, { t: 'compact', ts: now });
      if (maintainDue()) spawnDetached(['maintain']);
      return null;
    }
  }
  return null;
}

const MIN_SCAN_BYTES = 24 * 1024;
const MAX_FACTS_PER_SESSION = 30;

/**
 * Durable facts from the transcript bytes not seen yet. At Stop it runs only once enough new
 * transcript has piled up; at PreCompact/SessionEnd (`force`) it always runs. Facts are appended
 * to the session buffer and become notes when the session is ingested.
 */
function captureFacts(sid: string, transcript: string | undefined, cwd: string, now: number, force: boolean): void {
  if (!transcript) return;
  try {
    let offset = 0;
    let failed: string[] = [];
    let stored = 0;
    const known = new Set<string>();
    for (const e of readBuffer(sid)) {
      if (e.t === 'facts') {
        stored += e.items.length;
        e.items.forEach((f) => known.add(f.text));
        if (e.offset !== undefined) {
          offset = e.offset;
          failed = e.failed || failed;
        }
      } else if (e.t === 'factscan') {
        offset = e.offset;
        failed = e.failed;
      }
    }
    if (!force) {
      let size = 0;
      try {
        size = fs.statSync(transcript).size;
      } catch {
        return;
      }
      if (size >= offset && size - offset < MIN_SCAN_BYTES) return;
    }
    // Text-only archive of the conversation, on the same cadence (every ~24 KB, and at compaction / end).
    try {
      const cfg = loadConfig();
      if (cfg.memory.archive) archiveSession(cwd, sid, transcript, cfg.memory.archiveMaxMb);
    } catch {
      /* best-effort */
    }
    const scan = scanFacts(transcript, offset, failed, force ? 8 : 4);
    const room = Math.max(0, MAX_FACTS_PER_SESSION - stored);
    const fresh = scan.facts.filter((f) => !known.has(f.text)).slice(0, room);
    if (fresh.length) {
      appendBuffer(sid, { t: 'facts', ts: now, items: fresh, offset: scan.offset, failed: scan.failed });
      recordActivity({ kind: 'facts', msg: `Captured ${fresh.length} durable fact(s): ${[...new Set(fresh.map((f) => f.kind))].join(', ')}`, project: path.basename(cwd) });
    } else if (scan.offset !== offset) appendBuffer(sid, { t: 'factscan', ts: now, offset: scan.offset, failed: scan.failed });
  } catch {
    /* best-effort */
  }
}

/**
 * User-only notice: this prompt looks like a different job while the context is big. /clear is free
 * (memory and the code map come back at session start; recall fetches what is relevant), whereas
 * dragging the old context along is re-read on every reply.
 */
function taskShiftNotice(cfg: ReturnType<typeof loadConfig>, sid: string, cwd: string, transcript: string | undefined, prompt: string, prior: ReturnType<typeof readBuffer>, now: number): string | undefined {
  if (!cfg.taskBoundary.enabled || !transcript || !prior.length) return undefined;
  const { tokens, model } = contextSize(transcript);
  if (tokens < cfg.taskBoundary.minTokens) return undefined;
  const nPrompts = prior.filter((e) => e.t === 'prompt').length;
  const lastShift = prior.reduce((m, e) => (e.t === 'boundary' ? Math.max(m, e.prompts) : m), -99);
  if (nPrompts - lastShift < 8) return undefined; // not more than once per few prompts
  if (!looksLikeNewTask(prompt, prior)) return undefined;
  appendBuffer(sid, { t: 'boundary', ts: now, prompts: nPrompts });
  const per = costPerReply(tokens, model);
  recordActivity({ kind: 'task-shift', msg: `New task while the context was ${Math.round(tokens / 1000)}k tokens (~$${per.toFixed(2)}/reply): suggested /clear`, project: path.basename(cwd) });
  return (
    `🪨 grugbrain: this looks like a new task, and the current context is ${Math.round(tokens / 1000)}k tokens (~$${per.toFixed(2)} per reply, re-read every time). ` +
    `Type /clear to start it clean: grug's memory and code map come back at session start and relevant notes are recalled as you go. Ignore this if it continues the same work.`
  );
}

/**
 * User-only notice when the prompt cache has expired on a big session. Cache lifetime is 5 minutes
 * (1 hour when Claude Code writes the long tier); after that gap the next reply re-writes the whole
 * context at 1.25-2x the input price instead of reading it at 0.1x. If the user is switching tasks,
 * /clear plus grug's handoff (saved right here so it is ready) avoids that bill. Never sent to Claude.
 */
function modelAlertFor(cfg: ReturnType<typeof loadConfig>, sid: string, transcript: string, now: number): string | undefined {
  const cs = contextSize(transcript);
  const n = modelNotice(cfg, sid, cs.model, cs.tokens, now) || compactNotice(cfg, sid, cs.model, now, compactFigures());
  return n ? `🪨 grugbrain: ${n}` : undefined;
}

function idleAlert(cfg: ReturnType<typeof loadConfig>, sid: string, cwd: string, transcript: string | undefined, now: number): string | undefined {
  if (!cfg.idleAlert.enabled || !transcript) return undefined;
  const c = contextSize(transcript);
  if (!c.lastReplyTs || !c.tokens) return undefined;
  const ttlMs = (c.oneHourCache ? 60 : 5) * 60000;
  const idle = now - c.lastReplyTs;
  if (idle <= ttlMs) return undefined;
  const { cold, warm } = coldCacheCost(c.tokens, c.model, c.oneHourCache);
  if (cold - warm < cfg.idleAlert.minExtraUsd) return undefined;
  if (readBuffer(sid).some((e) => e.t === 'idle' && e.since === c.lastReplyTs)) return undefined; // once per gap
  appendBuffer(sid, { t: 'idle', ts: now, since: c.lastReplyTs });
  if (cfg.handoff.enabled) {
    try {
      const h = buildHandoff(sid, transcript, cwd, cfg.handoff.maxTokens, cfg.handoff.git);
      if (h) saveHandoff(h, 'idle');
    } catch {
      /* best-effort */
    }
  }
  const mins = Math.round(idle / 60000);
  const when = mins >= 120 ? `${Math.round(mins / 60)} h` : `${mins} min`;
  recordActivity({ kind: 'idle-alert', msg: `Cache expired after ${when} idle at ${Math.round(c.tokens / 1000)}k tokens (this reply ~${fmtUsdShort(cold)} vs ~${fmtUsdShort(warm)} warm)`, project: path.basename(cwd) });
  return (
    `🪨 grugbrain: idle ${when}, so the prompt cache expired: this reply re-writes ~${Math.round(c.tokens / 1000)}k tokens (~${fmtUsdShort(cold)} instead of ~${fmtUsdShort(warm)}). ` +
    `Switching to something else? Type /clear first: grug hands the work to the fresh session (~1k tokens).`
  );
}

function fmtUsdShort(n: number): string {
  return n >= 10 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

/**
 * Sessions that start too close to the auto-compact window compact again right away until Claude Code
 * gives up ("context window is full"). When the measured start floor rises, raise the window for new sessions.
 */
async function guardWindow(cfg: ReturnType<typeof loadConfig>, transcript: string | undefined, cwd: string): Promise<string | undefined> {
  if ((!cfg.autoCompact.guard && !cfg.autoCompact.auto) || cfg.autoCompact.windowTokens <= 0 || !transcript) return undefined;
  try {
    if (!updateFloor([transcript]).changed && !cfg.autoCompact.auto) return undefined;
    const eff = effectiveWindow(cfg);
    const { appliedWindow, applyTuningNow } = await import('./install.js');
    const before = appliedWindow();
    // Auto: follow the model only on a real move (>= 20k), so settings.json is not rewritten every reply.
    const move = eff.auto && Math.abs(eff.window - before) >= AUTO_STEP;
    if (eff.window <= before && !move) return undefined;
    if (eff.window === before || !applyTuningNow().ok) return undefined;
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    const from = before ? `${k(before)} → ` : 'to ';
    const msg =
      eff.auto && !eff.raised
        ? `Auto-compact window set ${from}${k(eff.window)}: cheapest for how your context grows (~${k(eff.auto.base)} after compaction, +${(eff.auto.growth / 1000).toFixed(1)}k per reply). New sessions use it.`
        : `Auto-compact window raised ${from}${k(eff.window)}: sessions in ${eff.project} start at ~${k(eff.floor)}, too close for compaction to make room. New sessions use it.`;
    recordActivity({ kind: 'window', msg, project: path.basename(cwd) });
    return `grug: ${msg}`;
  } catch {
    return undefined;
  }
}

const AUTO_STEP = 20000;

/** One-line, user-only notice when the context passes 150k, 300k, 600k... tokens (once per level). */
function contextAlert(cfg: ReturnType<typeof loadConfig>, sid: string, cwd: string, transcript: string | undefined, now: number): string | undefined {
  if (!cfg.contextAlert.enabled || !transcript) return undefined;
  const { tokens, model } = contextSize(transcript);
  // With auto-compaction managed by grug there is nothing to do below ~1.2x the window.
  const win = effectiveWindow(cfg).window;
  const first = win > 0 ? Math.round(win * 1.2) : Math.max(10000, cfg.contextAlert.firstTokens);
  if (tokens < first) return undefined;
  const level = Math.floor(Math.log2(tokens / first)) + 1;
  const done = readBuffer(sid).filter((e) => e.t === 'alert').reduce((m, e: any) => Math.max(m, e.level || 0), 0);
  if (level <= done) return undefined;
  appendBuffer(sid, { t: 'alert', ts: now, level } as any);
  if (cfg.handoff.enabled) {
    try {
      const h = buildHandoff(sid, transcript, cwd, cfg.handoff.maxTokens, cfg.handoff.git);
      if (h) saveHandoff(h, 'context alert');
    } catch {
      /* best-effort */
    }
  }
  const per = costPerReply(tokens, model);
  let mostly = '';
  try {
    const top = topConsumers(analyzeTranscript(transcript));
    if (top) mostly = ` Mostly: ${top}.`;
  } catch {
    /* breakdown is optional */
  }
  recordActivity({ kind: 'context-alert', msg: `Context reached ${Math.round(tokens / 1000)}k tokens (~$${per.toFixed(2)}/reply)`, project: path.basename(cwd) });
  if (win > 0)
    return (
      `🪨 grugbrain: context is ${Math.round(tokens / 1000)}k tokens (~$${per.toFixed(2)}/reply) and Claude Code has not auto-compacted at ${Math.round(win / 1000)}k yet. ` +
      `Type /clear when this task is done: grug hands the work to the fresh session (~1k tokens).${mostly}`
    );
  return (
    `🪨 grugbrain: this session's context is ${Math.round(tokens / 1000)}k tokens, so every reply re-reads it (~$${per.toFixed(2)}/reply in API terms). ` +
    `When this task is done, type /clear: grug hands the work over to the fresh session (~1k tokens) at no cost.${mostly}`
  );
}

/** Files this project's past sessions touched most (memory graph), for ranking the code map. */
function hotFilesOf(db: ReturnType<typeof loadMemory>, project: string): string[] {
  return Object.values(db.nodes)
    .filter((n) => n.type === 'file' && n.project === project)
    .sort((a, b) => b.touches - a.touches)
    .slice(0, 12)
    .map((n) => n.label);
}

/** Note a file read done without the Read tool (another app's shell print), for the re-read guard. */
export function recordRead(sid: string, ti: { file_path: string; offset?: number; limit?: number }, agent?: string): void {
  try {
    const st = fs.statSync(ti.file_path);
    appendBuffer(sid, { t: 'read', ts: Date.now(), path: ti.file_path, key: readKey(ti.file_path, ti, agent), mtime: st.mtimeMs, size: st.size });
  } catch {
    /* file vanished */
  }
}

function readKey(file: string, ti: any, agent?: string): string {
  return `${agent || 'main'}|${path.resolve(file)}|${ti.offset ?? ''}|${ti.limit ?? ''}|${ti.pages ?? ''}`;
}

/** Plain-text tool output from a PostToolUse payload (string, or Bash's {stdout, stderr}). */
/** True when the command's output is the point (file text, diffs, search hits, data), not build noise. */
export function wantsContent(cmd: string): boolean {
  const parts = cmd.split(/&&|\|\||;|\n/).map((x) => x.trim().replace(/^(cd\s+\S+\s*)/, ''));
  return parts.some((c) => /^(sudo\s+)?(cat|sed|awk|head|tail|grep|rg|ag|find|ls|tree|jq|pdftotext|git\s+(diff|show|log|blame|grep|status)|diff|nl|less|bat|curl|wc|sort|uniq|cut|xxd|od|strings)\b/.test(c));
}

export type ShrinkKind = 'testsum' | 'trim' | 'cmdrules' | 'json';

/** A test summary caps itself below this. */
const SUMMARY_KEEP_CHARS = 16_000;

/**
 * The output-shortening chain shared by the PostToolUse hook and `grug exec` (other apps):
 * command rules, test summary, JSON compaction, head/tail trim, then a pointer to the untouched original.
 */
export function shrinkToolText(cfg: ReturnType<typeof loadConfig>, tool: string, cmd: string, original: string, scratchpad?: string): { text: string; kind: ShrinkKind | null; ruleName: string } {
  let text = original;
  let kind: ShrinkKind | null = null;
  let ruleName = '';
  // Text the command only prints (git show, a log file) is what was asked for, not runner noise.
  const printed = tool === 'Bash' && onlyContent(cmd);
  if (cfg.commandRules.enabled && tool === 'Bash' && !printed) {
    const c = applyCommandRules(cmd, text, cfg.commandRules.minChars);
    if (c.changed) {
      text = c.text;
      kind = 'cmdrules';
      ruleName = c.rule || '';
    }
  }
  if (cfg.testSummary.enabled && tool === 'Bash' && !printed) {
    const s = summarizeTestOutput(text, cfg.testSummary.minChars);
    if (s.changed) {
      text = s.text;
      kind = 'testsum';
    }
  }
  // A command that reads data as it is (cat, jq) keeps every field; MCP results are still compacted.
  if (cfg.commandRules.json && !(tool === 'Bash' && readsData(cmd))) {
    const j = compactJson(text, cfg.commandRules.jsonMinChars);
    if (j.changed) {
      text = j.text;
      kind = kind || 'json';
    }
  }
  if (cfg.proxy.trimToolResults) {
    // An MCP result (a document, a mail thread, page text) is content too.
    const threshold = tool.startsWith('mcp__') || wantsContent(cmd) ? Math.max(cfg.proxy.trimThresholdChars, cfg.proxy.trimContentChars) : cfg.proxy.trimThresholdChars;
    const r = trimToolOutput(text, {
      // Content Claude asked to see (cat, sed -n, grep, git diff...) keeps the generous limit; only noisy runs are cut early.
      // A test summary already keeps every failure: do not cut its middle out again.
      thresholdChars: kind === 'testsum' ? Math.max(threshold, SUMMARY_KEEP_CHARS) : threshold,
      keepHeadChars: cfg.proxy.trimKeepHeadChars,
      keepTailChars: cfg.proxy.trimKeepTailChars,
      saveFull: () => saveFullOutput(original, scratchpad)
    });
    if (r.changed) {
      text = r.text;
      kind = kind || 'trim';
    }
  }
  // Whatever shortened the output, the untouched original stays recoverable.
  if (text !== original && !text.includes('Full original output:')) {
    try {
      const where = saveFullOutput(original, scratchpad);
      if (where) text += `\n[grug: full original output: ${where} (Read it with offset/limit if something above is not enough).]`;
    } catch {
      /* recovery pointer is best-effort */
    }
  }
  return { text, kind, ruleName };
}

/** The untouched output of a trimmed command: in the session scratchpad (no permission prompt), else grug's cache. */
function saveFullOutput(full: string, scratchpad?: string): string | null {
  const dir = scratchpad && fs.existsSync(scratchpad) ? scratchpad : path.join(paths.cache(), 'outputs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `grug-out-${createHash('sha1').update(full).digest('hex').slice(0, 12)}.txt`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, full);
  else {
    // The pointer is handed out again now: age pruning must count from here.
    try {
      fs.utimesSync(file, new Date(), new Date());
    } catch {
      /* best-effort */
    }
  }
  return file;
}

export function toolOutputText(input: HookInput): string | null {
  if (typeof input.tool_output === 'string') return input.tool_output;
  const r = input.tool_response;
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object' && typeof r.stdout === 'string') return r.stdout + (r.stderr ? `\n${r.stderr}` : '');
  // MCP tools: an array of content blocks. Only pure text results are handled (images etc. stay untouched).
  if (Array.isArray(r) && r.length && r.every((b: any) => b && b.type === 'text' && typeof b.text === 'string')) return r.map((b: any) => b.text).join('\n');
  return null;
}

/** Last assistant text block from a Claude Code transcript (reads only the tail). */
export function lastAssistantText(file?: string): string {
  if (!file) return '';
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"assistant"')) continue;
      try {
        const e = JSON.parse(lines[i]);
        const msg = e.message || e;
        if (msg.role !== 'assistant' && e.type !== 'assistant') continue;
        const content = msg.content;
        const text = typeof content === 'string' ? content : (content || []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
        if (text.trim()) return text.trim();
      } catch {
        /* partial first line */
      }
    }
  } catch {
    /* no transcript */
  }
  return '';
}

/** The desktop app hides hook systemMessages and grug-live's band shows the figures: no need to compute the summary. */
function bandShown(now = Date.now()): boolean {
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop' || !fs.existsSync(path.join(paths.home(), 'plugins', 'grug-live'))) return false;
  // The folder can be there while the app never loads it: then the summary is all the user sees. Ask for a recent ping.
  const hb = readJson<any>(path.join(paths.home(), 'live-heartbeat.json'));
  if (!hb.ok || !hb.value) return false;
  const last = Math.max(...['sessionAt', 'renderAt', 'bandAt'].map((k) => Number(hb.value[k]) || 0));
  return now - last < BAND_ALIVE_MS;
}

function cliPath(): string {
  const installed = path.join(paths.app(), 'cli.js');
  return fs.existsSync(installed) ? installed : process.argv[1];
}

export function spawnDetached(args: string[]): void {
  if (process.env.VITEST || process.env.GRUG_NO_SPAWN === '1') return; // tests: never start background processes
  try {
    fs.mkdirSync(paths.logs(), { recursive: true });
    const out = fs.openSync(path.join(paths.logs(), `${args[0]}.log`), 'a');
    const child = spawn(process.execPath, [cliPath(), ...args], { detached: true, stdio: ['ignore', out, out] });
    child.unref();
  } catch {
    /* best effort */
  }
}

/** If the proxy is configured in Claude Code but not answering, start it (belt and braces next to launchd). */
function ensureDaemon(): void {
  const cfg = loadConfig();
  try {
    const pid = Number(fs.readFileSync(paths.pid(), 'utf8'));
    if (pid) {
      process.kill(pid, 0);
      return; // alive
    }
  } catch {
    /* not running or no pid file */
  }
  if (cfg.proxy.enabled) spawnDetached(['daemon']);
}

export async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function readStdinJson(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}
