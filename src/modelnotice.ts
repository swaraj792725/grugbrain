/**
 * One notice per session when the chat runs on a model priced above Opus 5.5. Seen 2026-12: two projects on
 * Fable 5.2 took a large share of a 5-hour quota; nothing told the user the model was the lever. Fable 5.2 is
 * $8/$40 per 1M against $4/$20, so new input, cache writes and output cost 2x; its cache reads are 0.025x of
 * input ($0.20 per 1M), the same price as Opus 5.5's, so the notice says which part is dearer and which is not.
 * User-only (systemMessage in the terminal, the grug-live toast in the app); never sent to the model.
 */
import * as path from 'node:path';
import type { GrugConfig } from './config.js';
import { appendBuffer, readBuffer } from './memory/store.js';
import { cacheReadMult, priceFor } from './tokens.js';

export const REFERENCE_MODEL = 'claude-opus-5-5';

/** claude-fable-5-2 -> Fable 5.2; an unknown shape comes back as is. */
export function modelLabel(model: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/.exec(model);
  if (!m) return model;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

export function sidOf(transcriptPath: string): string {
  return path.basename(transcriptPath, '.jsonl');
}

/** The notice text, or undefined (cheap or unknown model, no context yet, off, or already shown this session). Marks it shown. */
export function modelNotice(cfg: GrugConfig, sid: string, model: string, tokens: number, now: number): string | undefined {
  if (!cfg.modelAlert?.enabled || !sid || !model || tokens <= 0) return undefined;
  const p = priceFor(model, tokens);
  const ref = priceFor(REFERENCE_MODEL, tokens);
  if (p.input <= ref.input) return undefined;
  if (readBuffer(sid).some((e) => e.t === 'nudge' && e.k === 'model')) return undefined;
  appendBuffer(sid, { t: 'nudge', ts: now, k: 'model' });
  const times = (a: number, b: number) => `${Math.round((a / b) * 10) / 10}x`;
  const read = p.input * cacheReadMult(model);
  const refRead = ref.input * cacheReadMult(REFERENCE_MODEL);
  const reads = Math.abs(read - refRead) <= refRead * 0.05 ? 're-reading the cached chat costs the same' : `re-reading the cached chat costs ${times(read, refRead)}`;
  return (
    `this chat runs on ${modelLabel(model)}: new input and output cost ${times(p.input, ref.input)} ${modelLabel(REFERENCE_MODEL)} ` +
    `($${p.input}/$${p.output} vs $${ref.input}/$${ref.output} per 1M tokens); ${reads}. /model opus for routine work`
  );
}

/** Numbers the compaction notice quotes (from floor.ts autoWindowModel: this machine's last 14 days). */
export interface CompactFigures {
  /** Average context right after a compaction. */
  base: number;
  /** Average first-reply context of a new chat. */
  fresh: number;
  /** One compaction in input-token units (cache re-write + summary call). */
  compactUnits: number;
}

/**
 * A chat that keeps compacting restarts each time far above a new chat: Claude Code keeps the recent messages
 * (a ~55-60k "preserved segment") on top of the fixed tools/skills baggage. Measured 2026-12-21 over 14 days:
 * first reply after a compaction 116k median vs 36k for a new chat; 94% of replies were in already-compacted chats,
 * some compacted 100-349 times. Hooks cannot start a new chat, so the user is told (never the model):
 * at `after` compactions, then x3, x9 ... Marks it shown. undefined when off, too few compactions or no figures.
 */
export function compactNotice(cfg: GrugConfig, sid: string, model: string, now: number, figures: CompactFigures | null): string | undefined {
  const after = Math.max(1, cfg.compactAlert?.after || 4);
  if (!cfg.compactAlert?.enabled || !sid || !figures || !figures.fresh || figures.base - figures.fresh < 20000) return undefined;
  const events = readBuffer(sid);
  // PreCompact and SessionStart both log 'compact' (context reset markers, /clear too); the start after it happens once per compaction.
  const compactions = events.filter((e) => e.t === 'start' && e.source === 'compact').length;
  const shown = events.filter((e) => e.t === 'nudge' && e.k === 'compact').length;
  if (compactions < after * 3 ** shown) return undefined;
  appendBuffer(sid, { t: 'nudge', ts: now, k: 'compact' });
  const usd = priceFor(model || REFERENCE_MODEL).input / 1e6;
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const perReply = cacheReadMult(model || REFERENCE_MODEL) * (figures.base - figures.fresh) * usd;
  return (
    `this chat has compacted ${compactions} times. Each time it restarts at ~${k(figures.base)} context (tool and skill listings, the summary and recent messages come back); ` +
    `a new chat starts at ~${k(figures.fresh)}. For the next task, a new chat saves ~$${(figures.compactUnits * usd).toFixed(2)} a compaction ` +
    `and ~$${perReply.toFixed(2)} a reply until then (estimate from your last 14 days); grug hands the work over`
  );
}
