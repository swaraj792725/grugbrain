# grugbrain

Automatic token/cost optimizer for Claude Code (mainly the Claude desktop app's Code tab). Repo: swaraj792725/grugbrain (the local clone may be named token-diet). TypeScript, built with tsup, tested with vitest.

This file is re-read with every reply (and by every subagent), so it holds only what each session needs. History, measurements and per-feature facts are in `docs/dev-notes.md`: Grep it for the area you are about to change (section list at the end of this file), then Read just that section. New facts go there, not here.

## Commands
- `npm test` (vitest; `tests/helpers/sandbox.ts` gives each test a sandboxed HOME and GRUG_HOME), `npm run build` (tsup: dist/cli.js, dist/index.js), `npx tsc --noEmit -p .`.
- App plugin: `claude plugin validate plugin/grug-live` and `claude plugin test plugin/grug-live`. If the terminal `claude` is stale, use the desktop app's binary: `~/Library/Application Support/Claude/claude-code/<ver>/<hash>/claude.app/Contents/MacOS/claude`.
- Users: `npx github:swaraj792725/grugbrain install`, then `grug update`, `grug doctor [--fix]`, `grug dash`. This checkout: `node dist/cli.js install` after a build.
- Releases: bump the package.json version on main; release.yml tags it and makes a GitHub Release plus a tarball. npm publish is blocked (NPM_TOKEN needs bypass-2FA); deferred by the user.

## Architecture (src/)
- hooks.ts: SessionStart (terse style, handoff restore, memory brief), UserPromptSubmit (context alert, remember:/recall), PreToolUse (read guards, risky commands, subagent routing, type baseline), PostToolUse (test summary, output trim via updatedToolOutput `{stdout,stderr}`), Stop (meter, verify, proof), PreCompact/SessionEnd (handoff + maintain).
- Measuring: meter.ts (real usage from ~/.claude/projects transcripts, because the Code tab bypasses the proxy), tokens.ts (prices), savings.ts (headline), floor.ts (start floor, auto window), baggage.ts and ctxbreak.ts (what fills a context), discover.ts, tooluse.ts (tool definitions to keep behind tool search).
- Memory: handoff.ts (model-free handoff), history.ts and archive.ts (past transcripts), recall.ts, recalltune.ts, relevance.ts, graph.ts (code map), facts.ts, memory/ (store, maintain, brief).
- Output and guards: compress/ (trim, per-command rules, JSON), media.ts and mediaguard.ts, danger.ts, verify.ts, proof.ts, editguard.ts, typecheck.ts, conventions.ts, batching.ts, routing.ts, throwaway.ts.
- Setup and surfaces: install.ts, update.ts, config.ts, slim.ts, pluginslim.ts, appslim.ts, toolsearch.ts, platforms.ts, agents/ (Antigravity, Codex), proxy/ (port 4747), mcp.ts, bridge.ts, chatcard.ts, statusline.ts, grugart.ts, tui/ (dashboard), bench.ts, benchlong.ts.
- plugin/grug-live: the desktop app plugin (stage above the prompt, footer status, chat bridge, app slim). The desktop Code tab draws no status line and hides hook systemMessages, so this is grug's only surface there.

## Rules
- Tests never touch the real ~/.claude, ~/.grug, ~/.gemini or ~/.codex: sandbox HOME and GRUG_HOME. A test that calls install() or installService() puts stub launchctl/systemctl first on PATH.
- NEVER run `grug config set autoCompact.*|routing.*`, install or update with only GRUG_HOME sandboxed: they write the real ~/.claude/settings.json. Sandbox HOME too.
- Terminal `claude` bills to the API: a bench costs real money, ask first. Do not rebuild dist while a bench runs (the injected hooks point at dist/cli.js).
- A change to relevance.ts or the recall gates keeps `npm test` green including tests/recall-eval.test.ts. Never tune against the hold-out; write a new hold-out first.
- Text that reaches the model names Grep, Read with offset/limit, or a shell command. Never steer it to a grug MCP tool: those are deferred (extra round trips) and measured worse than no grug.
- Guards ask once: deny or redirect once, record the event, let the identical repeat through. Never permanent.
- Notices about cost (context size, idle cache, model price) go to the user, never to the model.
- The savings headline is an estimate: always label it so. No claim of a % saving or a quality gain without a measurement behind it; say what was not verified live.
- Hooks cannot run /clear or /compact, cannot rewrite history, and get no model field. Context is cut only by auto-compaction or /clear.
- Never put `#` comments in shell commands given to the user (zsh saves them into the config).
- The tool plan only defers (`isDeferred`): never removes a tool, never a core tool, never `breakPromptCache`. One plan for all projects, changed at most every 3 days (the app's cached tool block is shared across projects).
- A prompt is what the user typed: take the app's own notes off with `typedText` before judging a turn with `isSynthetic`.
- Plugin validator: a hook passed to `on` is inline or a top-level function; `$` is used only as `$.noun.method(...)` or passed to a top-level function.
- Live hook check in a real Claude Code: `claude -p "<q>" --model haiku --max-turns 1 --settings <file with hooks> --session-id $(uuidgen) --output-format json < /dev/null`, HOME and GRUG_HOME sandboxed, GRUG_NO_SPAWN=1. Always a fresh --session-id (recall dedupes per session).

## Sections of docs/dev-notes.md
- Install / update (users)
- Architecture (src/)
- Facts learned
- Matching quality rules (v2.9)
- Media (v2.10)
- Steering Claude (v2.11)
- Handoff v2 + archive (v2.15)
- Handoff restore quality (v2.19)
- Routing + discover (v2.26)
- Plugin slim (v2.29)
- Start floor + tool search (v2.29.2)
- Chat bridge + chat card (v2.34)
- Baggage + ignored plugin switches + model notice (v2.35)
- Maintain pile-up (v2.35.2)
- Throwaway sessions + upkeep + compaction notice (unreleased, 2026-12-21)
- Tool placement, restore note, notes, housekeeping (unreleased, 2026-12-26)
- Open items
- Output rules, dashboard, status line (v2.13)
- Overall headline (v2.18)
- App visibility (v2.20)
- Subagents (v2.21)
- Quality gates (v2.23)
- Skill slim + shell reads (v2.25)
- Type check + ablation bench (v2.27)
- Auto window + resource use (v2.30)
- Slim drift (v2.30.1)
- Skills + other platforms (v2.31)
- Antigravity + Codex hooks (v2.32)
