/**
 * One notice per session when the chat runs on a model priced above Opus 5.5 (Fable: 2.5x per token). Seen 2026-12:
 * two projects on Fable 5.2 took a large share of a 5-hour quota; nothing told the user the model was the lever.
 * User-only (systemMessage in the terminal, the grug-live toast in the app); never sent to the model.
 */
import * as path from 'node:path';
import type { GrugConfig } from './config.js';
import { costPerReply } from './handoff.js';
import { appendBuffer, readBuffer } from './memory/store.js';
import { priceFor } from './tokens.js';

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
  const p = priceFor(model).input;
  const ref = priceFor(REFERENCE_MODEL).input;
  if (p <= ref) return undefined;
  if (readBuffer(sid).some((e) => e.t === 'nudge' && e.k === 'model')) return undefined;
  appendBuffer(sid, { t: 'nudge', ts: now, k: 'model' });
  const k = `${Math.round(tokens / 1000)}k`;
  const x = Math.round((p / ref) * 10) / 10;
  return (
    `this chat runs on ${modelLabel(model)}: ${x}x ${modelLabel(REFERENCE_MODEL)} per token ` +
    `(~$${costPerReply(tokens, model).toFixed(2)} vs $${costPerReply(tokens, REFERENCE_MODEL).toFixed(2)} a reply at ${k} context). ` +
    `/model opus for routine work`
  );
}
