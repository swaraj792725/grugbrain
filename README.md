# 🪨 grugbrain

> why use many token when few token do trick

**grug make Claude use few token. grug remember for Claude. grug do alone. you do nothing.**

Install once. grug sit between Claude Code and Anthropic API, trim fat, stick cache, guard big files, remember every session in small brain that never get fat. grug draw brain picture. grug write Obsidian notes. grug show cave dashboard.

grug also bring **12 small workflow skills** (plan, test first, debug to root cause, prove before "done", explore cheap, write your own skill; ~13k characters, not ~128k) and works in **Antigravity** and **Codex** too (hooks, memory tools, rules, skills, meter). See [grug ways](#grug-ways-workflow-skills) and [where grug work](#where-grug-work).

```bash
npx github:swaraj792725/grugbrain install
```

That's it: one line, straight from GitHub (needs `git`, which every Mac with Xcode command-line tools has). No version needed: npx checks GitHub every run and always installs the newest version. It puts the `grug` command on your PATH. Later updates: `grug update`.

Pin an exact release instead:

```bash
npx --yes --package=https://github.com/swaraj792725/grugbrain/releases/download/v2.2.0/grugbrain-2.2.0.tgz grugbrain install
```

> From npm (`npm install -g grugbrain && grug install`) once the package is live on npmjs.com; until then the npm registry answers 404.

Restart Claude Code (and Claude Desktop). New terminal → `grug doctor`. Done. Grug work now. Forever. No reminders.

> Old `@swaraj792725/token-diet` (GitHub Packages, v1) is **discontinued**. It was the Desktop-only prototype. Use `grugbrain`.

---

## grug see problem

Claude burn token on:

| fat | how much | what grug do |
|---|---|---|
| same big prompt sent every turn, no cache | pay 100% each turn | **cache autopilot**: add cache breakpoints when app forget. Cache read cost 0.1×. |
| giant `npm test` / log / build output | 10k–100k token each | **trim**: strip colour junk, squash repeat lines (`[×50]`), keep head + tail + problem lines, save the full original and say where |
| same tool output twice in one chat | pay twice | **dedupe**: second copy become pointer to first |
| 400 passing tests + 1 failure dumped into chat | 5–50k token | **test summarizer**: keep every failure (assertion, diff, code frame) + summary, drop passing noise. jest, vitest, mocha, pytest, go, cargo, TAP, rspec, phpunit, tsc |
| `Read` whole 5,000-line file to find one function | ~30k token | **read guard**: say "grep first, read range". Ranged read always allowed. |
| `Read` same unchanged file again | pay again | Claude Code ≥ 2.1 already stub this itself (grug bench found it). grug's **re-read guard** stay off by default; turn on for older versions: `grug config set rereadGuard.enabled true` |
| prompt cache silently broken (timestamp in system prompt, tool list change, model switch) | pay 2× cache write every turn | **cache-miss detective**: name culprit + tokens wasted in dashboard |
| exploring repo file by file | 20–60k token | **repo map / outline / read_symbol** MCP tools: signatures, not bodies |
| Claude chatty: preamble, recap, "let me know!" | output cost 5× input | **terse mode**: short answer. `full` = caveman talk. Code never shortened. |
| every new session re-learn project from zero | many turn, many token | **memory**: small brief at start, recall on prompt, fixed budget |

grug **prove** it too: `grug bench` run real Claude Code twice per task (grug off vs on), check answer with real test, show quality + cost side by side. Savings that hurt quality get caught.

grug **measure**, not guess. Proxy read real `usage` from every API reply (input, output, cache read, cache write). Dashboard show real dollars. Things grug can only estimate (trim, read guard) say *estimate* on label.

---

## grug keep context small (automatic)

Long session = big context = every reply re-read all of it. Real install: **~500k tokens re-read per reply.** Tool can't press `/clear` for you (Claude Code don't allow). But Claude Code can compact itself, and grug decide *when*:

1. grug set Claude Code's auto-compact point to **150k** (not near 1M). No user action.
2. Right before compaction: grug save a **handoff**: goal (latest ask, plus a short "yes" / "merge it" with what it answered), your standing rules and corrections, a question Claude was still waiting on, the real git state (branch, unpushed commits, uncommitted files, commits made this session), open todos, last test/build result judged from its output, where it got to (replies keep their ending), decisions. Filled by priority within 1200 tokens. No AI call. grug also keep a text-only **archive** of the conversation (`~/.grug/archive`, 60 MB cap) that the `history` tool can search after Claude Code cleans up its own copy.
3. Right after: grug put the handoff into the fresh context, and tell Claude about the **`history` tool**: search the full old conversation for an exact detail instead of guessing or carrying it.
4. You type `/clear` yourself when switching tasks? Same handoff, next session pick up.

Real Claude Code run: auto-compaction fired by itself → 120-token handoff restored → answer that needed pre-compaction content still correct → later replies ~40k tokens instead of 100k+.

Compact later (100k–1M; 0 = Claude Code's default):

```bash
grug config set autoCompact.windowTokens 300000
```

Or let grug pick the window from your own transcripts (see below):

```bash
grug config set autoCompact.auto true
```

Subagents on Sonnet 5.5 while the main chat stays on your model:

```bash
grug config set routing.subagentModel sonnet
```

**Auto window (`autoCompact.auto`, opt-in).** Between compactions the context climbs like a saw: from where compaction leaves it up to the window, then down again. Every reply re-reads the whole context from the cache, so a big window makes every reply dearer; a small one compacts more often, and each compaction re-writes the cache and pays for a summary. grug measures from your transcripts how big the context is right after a compaction, how much it grows per reply, and what one compaction costs, then picks the cheapest window (Claude Code takes one window for all projects, so it is pooled). The floor guard still applies. The Stop hook moves the window only when the pick changes by 20k or more, and says so. `grug doctor` shows the numbers and the estimated saving even with auto off. On one real week (after tool search was forced): context ~81k after compaction, +1.5k per reply, one compaction ≈ $0.21; cheapest ~170k, guarded to 180k, estimate ~$32/week less than 260k. That is an estimate from a model that matched the measured average context (151k predicted vs 153k measured), not a measured saving. More compactions also mean more summarised history; grug's handoff restores the key facts after each one.

**Search subagents on Sonnet (automatic).** Claude's `Explore` subagent (read-only codebase search) inherit the main model, so on Opus every search sweep bill at Opus price (real history: 26 of 42 Explore runs on Opus). grug now send `Explore` to Sonnet when the main chat on Opus. Never upward, never when Claude name a model itself, never other subagents (they may edit code), never the main chat. Agents that pick own model (claude-code-guide → Haiku) left alone. `routing.subagentModel` (all subagents) win if set. Off: `grug config set routing.lightAgents ""`. Checked live: Explore ran on the lighter model through the hook.

## grug slim skill list (`grug slim`)

Every installed skill send name + description to Claude **every reply**. Many plugins = big list (real install: 157 skills, ~7.5k tokens, ~10 ever used). `grug slim` read your transcripts, find plugin skills never used in 30 days, and list them **by name only** (Claude Code `skillOverrides: "name-only"`). Claude still see the name and can still use the skill; `/name` still work. Only the description go.

- Dry run first, change nothing: `grug slim`. Do it: `grug slim --apply`. Put back: `grug slim --undo` (uninstall too).
- A Claude data reset (or a hand edit) can wipe settings.json while grug still remembers what it slimmed. `grug doctor` checks the real settings and shows ❌ when grug's skill or plugin changes are gone; `grug doctor --fix` puts back only the missing ones (values you set yourself stay yours).
- **The desktop app ignores `enabledPlugins: false` for plugins synced from your claude.ai account** (seen in Claude Code 2.1.345: plugins off in settings still listed in every session). `grug doctor` checks the transcripts and shows ❌ with the names when that happens; turn those off in the Claude app's plugin settings or on claude.ai instead.
- Never touch built-in skills, skills you used, or overrides you set yourself. Skill used again later → next `--apply` give its description back.
- Skills listed under 7 days wait (not enough evidence); `--include-new` skip the wait.

**Whole plugins: `grug slim --plugins`.** A loaded plugin cost every session even when nothing of it is called: its skills, its agents, its MCP tool names and instructions, and a "needs authentication" notice per server never signed in (one claude.ai synced plugin bring 20+). `grug slim --plugins` show each installed plugin with its uses in 30 days (skill call, `/command`, MCP tool call, agent run) and rough tokens per session; plugins with zero uses get `enabledPlugins["name@marketplace"]: false` (checked live: plugin, servers, skills, agents gone from the session). Dry run first; `--apply` to do it; `--undo` (and uninstall) put back exactly the value it replaced. Project-scope plugins never touched. Plugins first seen under 7 days ago wait (`--include-new` skip). Measured in `claude -p` (8 unused synced plugins off): first reply 33.9k → 32.8k tokens, 189 → 72 slash commands; desktop sessions where the plugin servers connect carry more (estimate up to ~8.6k on one real install).

**Tool search in the desktop app.** The app runs Claude Code with `ENABLE_TOOL_SEARCH=auto`: MCP tool schemas stay out of context only while they total at least 10% of the model's window (100k tokens on a 1M model). Under that, every schema goes into every request (~100k tokens on one real install), sessions start near 180k, and auto-compaction can't make room ("context window is full"). Your settings.json can't change it; OS-level managed settings can. `grug doctor` checks and prints the commands (you run them, they need your password), then quit and reopen the app:

```bash
sudo mkdir -p "/Library/Application Support/ClaudeCode"
```
```bash
printf '{\n  "parentSettingsBehavior": "merge",\n  "env": { "ENABLE_TOOL_SEARCH": "force" }\n}\n' | sudo tee "/Library/Application Support/ClaudeCode/managed-settings.json"
```

If that file already exists, add the `env` key to it instead. Until then, grug also keeps the auto-compact window at least 80k above how big your sessions start (`autoCompact.guard`).
- Saving is an estimate (real install: up to ~4.3k tokens/reply). Claude Code may spend freed room showing full descriptions of skills you do use, which also help Claude pick right.
- Bigger win, your call: turn off whole plugins/connectors you never use (Claude app: Settings > Plugins / Connectors).

## Batch lookups (automatic)

Every reply re-send whole conversation. Real week: Claude make 1 tool call per reply, and 22% of replies were one more lone lookup in a chain (Read, Grep, `sed -n`), 18% of all context re-read. Grug tell Claude once at start: independent reads/greps go in one reply, shell steps in one Bash call. After 3 lone lookups in a row, grug add short note (max 3 per session). Measured (Sonnet, `audit-services`, 2 benches x 3 runs per arm, grug on vs off): same result 6/6 vs 6/6; grug took 2 turns in every run, the baseline 3 to 12; about 40-47% less input; cost about 13% lower with a warm cache ($0.178 vs $0.204 per run; one cold-cache baseline run left out, with it the bench prints up to 42%). Grug's runs were also steady ($0.175-0.181), the baseline's were not. Small synthetic task; real sessions differ. Off: `grug config set batching.rule false`, `grug config set batching.nudge false`.

## grug careful (risky commands ask first)

Some commands throw away work in one go: `rm -rf ~`, force push, `git reset --hard`, `git clean -fd`, `DROP TABLE`, `curl ... | sh`. Before one runs, grug asks you, with the reason (Claude Code and Antigravity show their approval prompt, Codex holds it back once). Quoted text and scripts inside heredocs are not checked, so a commit message that says `rm -rf` is fine. Modes that skip every prompt skip this one too. Off: `grug config set safety.riskyCommands false`.

## grug brain (memory that never get fat)

Normal memory file grow, grow, grow. Every session pay for all of it. Bad.

grug brain is **graph**: projects · sessions · files · topics · notes · digests.

- **auto capture**: hooks log prompts, files touched, commands, final answer. You type `remember: we deploy with fly.io` → pinned note.
- **private**: put `<private>...</private>` around anything grug must not keep (a key, a customer name). Claude still sees it; grug's memory, facts, handoff, archive and history search get `[private]` instead.
- **auto notes**: grug pick sentences like "root cause was…", "decided…", "never…" from Claude's last answer.
- **decay**: every node lose score over time (half-life 14 days) unless used again.
- **fold**: sessions older than 21 days squash into one monthly **digest** per project. Old buffers deleted.
- **merge**: near-same notes become one note.
- **cap**: max 400 nodes per project; weakest go first. Pinned notes stay.
- **budget**: session brief ≤ 700 token, per-prompt recall ≤ 250 token, and only when something clearly match. Already-said things not repeated.

So: day 1 or day 300, context cost per session stay **flat**. Knowledge carry forward. That the multiplier.

```text
[grugbrain memory: shop-api, 23 past session(s). Auto-maintained; trust but verify against the code.]
Last session (2h ago): "fix the stripe webhook retries"
  ended with: Root cause was a missing await in src/stripe/webhook.ts; fixed by awaiting before commit.
Remembered:
- Never call Stripe from a DB transaction; enqueue instead
Hot files: src/checkout.ts, src/stripe/webhook.ts, src/orders.ts
```

### grug draw brain

```bash
grug graph
```

Open interactive graph (one HTML file, no internet): drag, zoom, search, filter by project/type, click node for detail. Auto-redrawn after each session at `~/.grug/graph.html`.

![memory graph](docs/memory-graph.png)

### grug write Obsidian

Brain also written as markdown with `[[wikilinks]]` + frontmatter at `~/.grug/vault/grugbrain/`. Open in Obsidian → *Open folder as vault*. Graph view just work.

Want it inside your own vault?

```bash
grug config set memory.vaultDir ~/Documents/MyVault
```

grug only write in `MyVault/grugbrain/` and only delete files grug made (they carry `generator: grugbrain`). Your notes safe.

---

## grug cave dashboard

```bash
grug dash
```

Live, animated TUI (redraws every 120 ms, reloads data every 2 s; the header shows a spinner and "synced Ns ago"). Keys `1`-`5` switch tabs.

- **1 Overview**: the headline, **"grug saved ~N% of your bill"**, counting up in big digits, next to a rotating donut chart of where the savings come from. Below it a live pulse of recent activity (new events flash "just now"), measured spend and cache numbers, the 14-day sparkline and the monthly projection.
- **2 Savings**: the donut with legend, each saver with tokens and count (output trimming, per-command install/build rules, test summaries, compact JSON, read guards and outlines, media, handoff), grug's own costs, and the user-side optimisations shown in the Claude app.
- **3 Activity**: live log of every action (trim, command rules, JSON, guard, cache, brief, recall, fold...).
- **4 Memory**: projects, sessions, digests, notes, hot files, graph + vault paths (`g` opens graph).
- **5 Advice**: what grug *would* do but cannot do alone: low cache hit rate, too much top-tier model spend, terse mode, broken install.

**How the headline % is worked out (an estimate, labelled as one):** net = tokens grug kept out of context (priced once at your main model's input rate) + the smaller chat from auto-compaction (tokens no longer re-read on later replies, at cache-read price, capped at your usual chat size) + prompt-cache savings grug added, minus grug's own costs (briefs, recalls, hints, cache misses). The dashboard marks each part as measured, worked out from your chat sizes (`~`), or estimate (`≈`), and shows the text-only share separately. Percent = net / (spend + net). Token counts are estimates; spend is measured from real usage.

`grug dash --once` prints it all without the TUI (for scripts / CI).

---

## grug tell you when to /clear (status line)

grug adds one short line to Claude Code's status line (wrapping your own status line if you have one, and restoring it on uninstall):

```text
cache cold: next reply re-writes context (~$0.40) · saved ~4%
ctx 310k: /clear at the end of this task · saved ~4%
tip: ask Grep first, then Read with offset/limit · saved ~4%
```

- Priority: cache gone cold or about to expire, then context far over the limit (red), then over the limit (yellow `/clear at the end of this task`), then a rotating tip. `saved ~N%` is always shown.
- **Honest note:** Claude Code draws the status line *below* the input box, not above it. It cannot be placed above. The in-chat notices (context alert, idle alert, new-task hint) still appear in the conversation as before.
- **Always-on panel (2.14):** a second row with a moving pulse while Claude works, a **savings bar**, a **context bar** against the /clear limit, and the latest grug action. It redraws every 2 s (`statusLine.refreshSeconds`, Claude Code `refreshInterval`). Hide it: `statusLine.panel false`.
- Toggle: `grug config set statusLine.enabled false`. Wrap your own: `statusLine.wrap "<command>"`. Tips off: `statusLine.tips false`. `grug doctor` shows whether it is installed.

### grug above the prompt (desktop app)

The desktop Code tab draws no status line, so grug ships a small Claude Code plugin (`grug-live`) with two parts:

- **Above the input box: grug's stage.** A wide animated picture, no words: dusk sky, mountains, a cave and a campfire. grug walks out of his cave, does the job grugbrain is doing right now, and walks home (a 10 s loop the app animates itself, so it costs no tokens and no redraws). At night (idle 20+ min) he dozes by the fire under the moon; when the cache goes cold it snows and the fire goes out.
- **Below the input box: the details.** One plain-text footer entry next to the model picker, e.g. `SMASH NOISE · 57% saved · $412/wk · ctx 160k`. The context size joins in once the chat passes 75% of grug's limit; the weekly dollars drop out first if the line would be cut. Cold cache and too-big chat notices come as a toast.

| grugbrain just | grug on the stage | footer starts with |
| --- | --- | --- |
| trimmed noisy output | smashes rocks with his club | SMASH NOISE |
| recalled memory / history | digs up a gem | DIG MEMORY |
| held back a re-read | raises his shield | NO RE-READ |
| used the code map | reads a map | DRAW MAP |
| saved a handoff / moved the window | lifts a stone tablet overhead | CARRY NOTES |
| ran the check | inspects a tablet with a magnifier | CHECK WORK |
| shrank an image | smashes a picture smaller | SHRINK PIC |
| sent a cheap subagent | sends a little helper off | SEND HELPER |
| context too big | stares at a stone pile, alarmed | CHAT TOO BIG |
| cache went cold | shivers in the snow, fire out | CACHE COLD |
| nothing, Claude working | taps away at a stone tablet | WATCH CLAUDE |
| nothing for 20+ min | sleeps by the fire at night | (nap) |
| nothing, money saved | flexes with a coin | SAVE $N |

Numbers refresh every 15 s while Claude works, every 2 min when idle. The terminal `claude` draws no pictures and already has grug's status line, so the stage shows only in the app. Turn the plugin off: `grug config set appPlugin.enabled false`. After `grug update`, open a new session to see it.

--- | --- |
| trimmed noisy output | `🧔🦴   ≋≋≋` → `🧔  💥 ≋` → `🧔🦴   ✓` SMASH NOISE |
| recalled memory / history | `🧔⛏  ▄▂▁` → `🧔✨ 💎` DIG MEMORY |
| held back a re-read | `🧔🛡  📄` → `🧔✋  📄` NO RE-READ |
| used the code map | `🧔📜 ·─·─·` → `🧔📜 ✓` DRAW MAP |
| saved a handoff / moved the window | `🧔📦···` → `···🧔📦` CARRY NOTES |
| ran the check | `🧔🔍  ▢` → `🧔   ✅` CHECK WORK |
| shrank an image | `🧔🦴 ⬛` → `🧔🦴 ·` SHRINK PIC |
| sent a cheap subagent | `🧔👉🧒` → `🧔👋   💨` SEND HELPER |
| context too big / cache went cold | `🧔‼ 📚📚📚` CHAT TOO BIG / `🧔💨🔥 ❄❄` CACHE COLD |
| nothing, Claude working | `🧔🦴 ···` → `🧔👀 ···` WATCH CLAUDE |
| nothing for 20+ min | `🛌 zZz` nap |
| nothing, money saved | `🧔💰✨` SAVE $N |

grug changes pose every 0.45 s; it is a text entry, so it costs no tokens and no process (numbers refresh every 15 s while Claude works, every 2 min when idle). Turn the plugin off: `grug config set appPlugin.enabled false`. After `grug update`, open a new session to see it.

---

## grug quiet noisy commands

- **Per-command rules** (`commandRules.*`): npm/pnpm/yarn, pip/uv/poetry, cargo, go, apt, brew, docker, git transfers and make/gradle/mvn lose their progress lines; errors and warnings are always kept. Applied only if at least 5 lines go and the output shrinks by 25%+.
- **Compact JSON**: big uniform arrays keep 3 items in full plus one identity line per remaining item.
- **MCP results**: big text results from MCP tools get the same treatment as Bash output.
- Every rewrite appends the path of the untouched original. Expect a few percent of the bill, most on big builds, docker, go and cargo.

---

## grug prove it (`grug bench`)

```bash
grug bench --model sonnet --runs 3 --yes
```

Makes small real repos (failing test to fix, needle in huge log, value hidden in multi-file repo, re-read trap), runs `claude -p` on each with grug **off** (hooks disabled, proxy raw pass-through) and **on**. Warm-up first + alternating order so prompt cache timing can't fake savings. Every task graded by a real check (tests pass / exact answer).

Real run (Claude Code 2.1.284, Haiku 4.5, 4 tasks × 2 runs × 2 arms, warm cache both arms):

| task | what it test | quality off → on | cost off → on | uncached input off → on |
|---|---|---|---|---|
| fix-failing-test | test summarizer | 2/2 → 2/2 | $0.108 → $0.071 (**−35%**) | 27.5k → 10.5k (**−62%**) |
| log-needle | read guard | 2/2 → 2/2 | $0.061 → $0.062 (same) | 8.6k → 8.8k |
| find-threshold | navigation | 2/2 → 2/2 | $0.047 → $0.047 (same) | 8.5k → 8.6k |
| reread-config | re-read | 2/2 → 2/2 | $0.102 → $0.103 (same) | 37.0k → 37.3k |
| **total** | | **8/8 → 8/8** | **$0.318 → $0.282 (−11%)** | **−20%** |

Test one grug feature instead of all of grug: `--compare key=value,...` runs grug in both arms, the baseline with those config overrides (for example `grug bench --compare graphContext.enabled=false --tasks find-threshold --runs 3 --yes` asks whether the code map pays for itself). The overrides apply only to the bench sessions (env `GRUG_SET`), never to your saved config.

Long sessions: `grug bench --tasks long-session --runs 3 --yes` runs one session of 6 prompts in a row (explain, add a feature, fix tests, change a config value that is also hard-coded, rename a function, add tests) in a 25-file repo, graded at the end by a check Claude never sees. About $2 per session on Sonnet, so it only runs when named. Measured (Sonnet, 3 runs per arm): same quality 3/3 vs 3/3, $5.93 vs $6.40 (7% less; about 3% without the costliest baseline run), 91 turns vs 112. That run found grug re-sending its start context on every resume, fixed in 2.28.0.

Grug read it straight: big win where output is noisy (tests, builds, logs), no loss anywhere, no magic where Claude Code already efficient. Most of each small task's cost is Claude Code's own ~35k-token system prompt, already cached. Bench spends real usage, so it asks for `--yes`; use `--runs 3+` for your own numbers.

## grug carry messages (Claude chat ↔ Code sessions)

The chat in the Claude desktop app and the Code tab could not talk to each other. Now they can, through a small mailbox in `~/.grug/bridge`:

- In **chat**, ask for something in a project: "ask my grugbrain session to run the tests". Chat Claude calls `ask_code`; the Code session starts a turn of its own (when it is idle; a busy one takes it right after its current turn), works on it with its own tools, and its final reply comes back into the chat. Replies that take longer than ~50 s arrive through `code_inbox`.
- `code_sessions` lists the open Code sessions (project, idle or working). `grug_status` draws grug's card in the chat: his stage, this week's savings, the open sessions.
- In a **terminal**: `grug bridge` (open sessions), `grug bridge send <project> <text>`, `grug bridge inbox`.

Needs: `grug update`, then **restart Claude Desktop** (the chat loads grug's tools at start) and open a new Code session (grug-live 1.6.0 picks up the mailbox). `grug doctor` shows whether the chat connected and how many Code sessions it can reach.

Safety: a message from chat runs in the Code session under that session's own permission mode, labelled as coming from chat. In a session that skips approvals, anything the chat sends runs without asking, including text the chat picked up from a web page or document. Turn the bridge off with `grug config set bridge.enabled false`.

## where grug work

| app | what grug do |
|---|---|
| **Claude Code in a terminal / IDE** | everything: proxy (cache, trim, dedupe, real stats), hooks (memory, read guard, test summaries, terse), MCP tools |
| **Claude app → Code tab** | hooks (memory, read guard, test summaries, trimming, terse) + real usage measured from session transcripts. The app manages its own API connection, so the proxy isn't in its path |
| **Claude Desktop** chat | grug's card (`grug_status`: savings + open Code sessions, drawn in the chat), the chat ↔ Code bridge (`ask_code`, `code_sessions`, `code_inbox`) and memory of your Code conversations (`history`, `recall`, `remember`). Chat has no hooks, so no automatic trimming there; its API calls are private, so no measured stats. |
| **claude.ai** in browser | nothing. grug cannot reach inside browser. grug honest. |
| your own app on the Anthropic SDK | set `ANTHROPIC_BASE_URL=http://127.0.0.1:4747` → proxy + stats |
| **Antigravity** (app, IDE, `agy` CLI) | one grug plugin in `~/.gemini/config/plugins/grugbrain`: hooks (start context + code map, prompt recall, re-read guard, edit/type guards, verify gate, handoff, facts, meter), MCP tools + shared memory, short rules, the workflow skills. Noisy commands (tests, builds, installs) run through `grug exec`, which shortens their output (errors kept); you still approve the command (`platforms.antigravity.rewrite ask`, or `allow` / `off`). Checked live in `agy` 1.0.12; measured with Gemini 3.8 Flash on a two-prompt task with noisy tests (3 runs each): −31% input tokens, same results |
| **Codex** (OpenAI's coding agent) | `~/.codex`: hooks (same set as Antigravity), rules in `AGENTS.md` that name the shell commands `grug history` / `recall` / `outline` (no MCP server by default: Codex re-sends every tool schema each request, grug's cost 3.4k characters; `platforms.codex.mcpTools lean` or `full` brings it back), skills in `~/.agents/skills`. Codex asks you once to trust new hooks (`/hooks`). `grug exec` rewrite only when Codex would not ask anyway (`platforms.codex.rewrite auto`: full-access modes). Checked live in Codex 0.163 with a scripted stand-in model (start context, shorter test output, re-read and risky-command holds, proof gate). Same scripted task, grug on vs off: −13% characters sent in Codex, −13% in Claude Code |
| **ChatGPT** app / web | nothing. OpenAI runs the chat on its servers: no hooks, no local transcript; only remote (HTTPS) MCP connectors |

How it works in the other apps: their hooks call grug, which turns each event into the Claude Code one (tool names translated: `view_file` → Read, `run_command` / `exec_command` → Bash, `apply_patch` → Edit) and puts the app's own log into a Claude-format copy in `~/.grug/foreign/`, so memory, handoff, facts and the meter work unchanged. Neither app lets a hook change a tool's output after it ran, so the shortening happens before: the command itself is wrapped. Things only Claude Code has (auto-compact window, status line) stay off there.

Pro/Max subscription or API key: both fine. Proxy pass auth headers through untouched. On a subscription you are limited by usage, not billed per token, so "$" in dashboard mean *API-equivalent value*. Fewer token still mean you hit limits later.

---

## grug ways (workflow skills)

Plan, test first, debug to the root cause, prove before saying done. Same discipline as big skill packs, few words: 12 skills, ~13k characters in total (Superpowers' 15 skills ~128k). A skill costs only its one-line description each reply until used; then only that one file is read.

| skill | use when |
|---|---|
| `grug-brainstorm` | idea open or vague: questions one at a time, 2-3 approaches, short agreed design |
| `grug-plan` | multi-step change: small tasks with exact files and a check command each |
| `grug-execute` | carrying out a plan: one task at a time, check after each, stop on blockers |
| `grug-tdd` | feature or bug fix in a tested project: red, green, refactor |
| `grug-debug` | bug or failing test: reproduce, one hypothesis at a time, root cause, then fix |
| `grug-verify` | before saying done/fixed/passing: run the checks, report what they printed |
| `grug-review` | asking for a review (short brief to a reviewer subagent) or answering one |
| `grug-worktree` | work that should not touch the current checkout |
| `grug-parallel` | 2+ independent tasks: short-brief subagents, check each result |
| `grug-finish` | branch done: merge, PR, keep or discard, clean up |
| `grug-explore` | learning an unfamiliar codebase: search first, read ranges, follow one thread, note what you found |
| `grug-skill` | writing your own skill: real cases first, one-sentence trigger, short steps, test it was followed |

`grug install` copies them to `~/.claude/skills/`, into the Antigravity plugin and to `~/.agents/skills` for Codex (same `SKILL.md` format). `grug platforms` shows what is installed where; `grug config set skills.enabled false` then `grug platforms --apply` takes them out. Only `grug-*` folders are ever touched.

---

## grug safety rules

- **fail open**: transform throw → original request sent. Upstream say 400 to optimized request → grug resend original untouched, log `fallback`.
- **deterministic**: same conversation → same bytes → cache prefix stay stable.
- **never touch** assistant turns or thinking blocks. Never add cache breakpoints when app already manage cache (Claude Code does).
- **file reads never trimmed**: Claude asked for that content.
- **config safety**: every file backed up to `~/.grug/backups/` first. Broken JSON config? grug **refuse to write** and tell you. Writes atomic.
- **absolute paths**: Mac GUI apps don't see your shell `PATH`; grug use full node path.
- **keep your gateway**: already have `ANTHROPIC_BASE_URL`? grug chain to it, restore it on uninstall.
- **always alive**: launchd (macOS) / systemd `--user` (Linux) keep daemon up; SessionStart hook restart it if needed. `grug doctor` check all.
- **local only**: no telemetry. Data live in `~/.grug`.

---

## grug commands

```text
grug install [--no-proxy] [--no-desktop] [--no-code] [--no-service]
grug dash [--once]              TUI dashboard
grug doctor [--fix]             check everything, say how to fix (--fix: put back lost slim settings, apply a raised window, remove broken leftovers)
grug uninstall [--purge]        remove (keeps memory unless --purge)
grug platforms [--apply]        grug on other AI apps (Antigravity, Codex) + workflow skills: what works where
grug exec -- '<command>'        run a command, print its output shortened (errors kept), same exit code
grug slim [--apply | --undo]    list unused plugin skills by name only (smaller context every reply)
grug slim --plugins [--apply]   turn off plugins never used in 30 days (--undo puts them back; in the desktop app only once tool search is forced on)
grug discover [--days 7]        which commands / MCP tools put most output in context, how much grug shortened

grug graph                      open memory graph
grug vault                      rebuild Obsidian vault, print path
grug brief [dir]                what grug would tell Claude about a project
grug recall <query>             search memory
grug history <words>            search this project's earlier conversations (Codex rules use it)
grug remember <text>            pin note for current project
grug maintain                   ingest + consolidate now (normally automatic)

grug map [dir] [--budget 1500]  ranked repo map under token budget
grug outline <file>             skeleton of a source file
grug compress <text | ->        strip filler from text you'll reuse (e.g. system prompt)

grug config                     show config
grug config set <key> <value>   e.g. terse full · readGuard.maxBytes 100000 · memory.briefTokens 500
grug savings                    one-line summary
grug bridge [send <to> <text> | inbox]
                                Claude chat <-> Code sessions: open sessions, send one a message, read replies
grug statusline                 status line text (called by Claude Code, reads stdin)
```

## grug remember for Claude (auto-recall + code graph)

Small context still need good memory, or quality drop. So grug feed Claude the right bit at the right time. All automatic, hooks fail open and stay fast.

- **auto-recall**: every prompt, grug search memory notes, code graph, and old conversations. Only clear matches go in, max **800 token**, labelled "possibly relevant, verify before relying". Memory first (decisions, root causes, your rules), then code spots, then old-session excerpts. "ok", "yes", short prompts: grug say nothing. Same thing never twice in a session. Current session never searched (already in context).
- **graph-first code**: session start give Claude a small repo map (~600 token) and say: find with `search` / `repo_map` / `outline`, read with `read_symbol` / `read_lines`, full-file Read last. Per prompt grug also name the few files and symbols that match, with line ranges. No bodies.
- **better history search**: rare words count more (BM25-style), your asks and decisions count more, parsed transcripts cached by mtime.
- **grug take notes by himself**: when session compact or end, grug pull decisions, root causes, your "always/never" rules, and commands that worked from transcript. No AI call. Secrets skipped. Merge, decay, cap 60 per project: no pile-up.
- **session budget**: everything grug inject stay in context and get re-read each reply. So recall has total budget per session (2500 token). Budget fill up, bar go up. Budget gone, grug quiet. Compaction reset it.
- **grug learn what help**: after a code hint, did Claude open that file? Hint mostly ignored, grug get pickier. Mostly used, grug relax. Small steps, bounded, self-adjusting.
- **fresh map**: file Claude just wrote is found at once, and graph rescan quietly in background.
- **notes as you go**: grug read only new transcript bytes at each stop, so early decisions in very long session not lost.
- **grug understand other words**: "authentication" finds the note that say "login". Small groups of dev words (~30), half-credit, same strict gate. Long prompt with many asks: grug also try each ask alone.
- **cold cache warning**: come back to big session after cache expired, next reply pay 10-20x to re-read everything. grug tell you (you only, not Claude) and have handoff ready. Switching task? `/clear`.
- `grug dash` and `grug doctor` show how many injections, average token cost, and how often hints got used.

```bash
grug config set autoRecall.maxTokens 500      # smaller recall block (100-4000)
grug config set autoRecall.enabled false      # no recall
grug config set graphContext.enabled false    # no code map / code hints
```

## grug and pictures (screenshots, images, PDFs, video)

One picture is cheap (~1.5k token max). The trouble: every picture stays in context and get re-read each reply. 40 screenshots = ~60k token, forever. So grug:

- **skip same screenshot twice**: nothing clicked, edited, or run since last one? Same picture, already in context. Grug say no, once. Ask again, it go through. Click something, next screenshot fine.
- **one hint** first screenshot: for page state use text snapshot; screenshot only to check how it looks.
- **skip same image re-read** if file unchanged and still in context.
- **shrink big image files** before reading (default long edge 1200px, PNG done by grug himself, others via `sips`/ImageMagick if there). Original untouched. Repeat the Read for full size.
- **PDF text first**: `pdf_text` tool (needs `pdftotext`, comes with poppler) gives text cheap and says which pages are scans/figures, read those as images.
- **video**: `video_frames` gives one sheet of many frames = one image cost. Needs ffmpeg.
- **`media_info`**: what will this file cost, best way to look.
- **pile-up notice** to you (not Claude) when images in context pass 20k token.

```bash
grug config set mediaGuard.imageMaxEdge 1600   # shrink less (512-4096), 0 = never shrink
grug config set mediaGuard.dedupeScreenshots false
grug config set mediaGuard.pdfPages 8          # allow bigger PDF page reads before the text hint
```

## grug make Claude use grug first (and clear when done)

Grug push memory and map into context, but Claude decide what to do next. So grug also nudge at the moment Claude is about to search or read:

- **Grep a symbol** grug know? Note rides along: "`foo` is at src/orders.ts L722-728". Next step is a small ranged Read, not whole file.
- **Whole-file Read** of a mid-size code file? Grug ask once: Grep first, or Read with offset/limit (Edit is happy with that too). Repeat the Read and it goes through. Files you are editing: never asked.
- Hints say **ranged Read**, not MCP tools: MCP tools load lazily and cost extra turns. Live test: edit task cost 55% less, context 31% less, edit still right.
- **Brief tells Claude**: check these notes and the map before re-exploring.
- **Adoption count** in `grug dash`: did Claude use grug tools, or just Read/Grep? Were hints followed?
- **New task + big context?** Grug tell you (not Claude): `/clear` now. Same work? Ignore.
- **`grug context`**: what fills this session: your messages, Claude text, tool results per tool, images, and the biggest items. The size alert names top consumers too. Then what every reply carries before any work (first reply after the last compaction or at start): tool definitions, deferred tool names per connector, skill listing per plugin, skills re-added whole, MCP instructions, agents, CLAUDE.md, hook context, summary; with fixes. `grug doctor` shows the short version.
- **Pricier model notice**: once per session, when the chat runs on a model priced above Opus 5.5 (Fable: 2.5x per token), grug tells you (toast in the app, message in the terminal) what one reply costs at the current context and against Opus. `modelAlert.enabled`.

```bash
grug context                                   # what is filling the current session
grug config set graphContext.readHintBytes 20000   # ask about full reads only above 20 KB (0 = never)
grug config set taskBoundary.enabled false     # no new-task /clear suggestions
```

### config grug understand

| key | default | what |
|---|---|---|
| `terse` | `lite` | `off` · `lite` (concise) · `full` (caveman talk) |
| `port` | `4747` | proxy port |
| `upstream` | `https://api.anthropic.com` | where proxy forward to |
| `proxy.autoCache` | `true` | add cache breakpoints when client set none |
| `proxy.trimToolResults` | `true` | trim giant tool output |
| `proxy.dedupeReads` | `true` | replace repeated identical tool outputs |
| `proxy.trimThresholdChars` | `24000` | trim only above this |
| `readGuard.enabled` / `maxBytes` | `true` / `60000` | redirect full reads of bigger files |
| `rereadGuard.enabled` / `windowMinutes` | `true` / `45` | skip unchanged re-reads (once) |
| `testSummary.enabled` / `minChars` | `true` / `3000` | collapse test/build output |
| `updateCheck` | `true` | GitHub release check every 6h, notify only |
| `contextAlert.enabled` / `firstTokens` | `true` / `150000` | one-line notice when context passes 150k, 300k, 600k… |
| `handoff.enabled` / `maxTokens` / `maxAgeHours` | `true` / `1200` / `48` | carry work across compaction, `/clear` and new sessions |
| `handoff.git` | `true` | put the real git state in the handoff (read-only `git status` / `git log`, no lock, 2.5 s limit) |
| `autoCompact.windowTokens` | `150000` | where Claude Code auto-compacts (100k–1M; 0 = its default) |
| `autoCompact.guard` | `true` | never write a window closer than 80k to how big your sessions start (measured per project from transcripts) |
| `autoCompact.auto` | `false` | pick the window from your transcripts: cheapest for how fast your context grows and what a compaction costs (`windowTokens` is the fallback until there are 3 compactions) |
| `routing.subagentModel` | `''` | `sonnet` / `haiku` / `opus` / `inherit` for subagents |
| `routing.lightAgents` | `Explore` | read-only subagent types sent to `routing.lightModel` when the main chat is pricier (`''` = off) |
| `routing.lightModel` | `sonnet` | `sonnet` / `haiku` |
| `autoRecall.subagents` | `true` | add recall + code hints for the task to each subagent prompt (cap `autoRecall.subagentTokens`, 500) |
| `quality.verify` | `true` | at Stop, when code files changed this turn, run the project's own check (typecheck + tests) once and send Claude back with only the failing lines; silent when it passes. Runs one at a time at low priority, the whole process tree is killed on timeout, a project that timed out once is skipped, monorepos only with `verifyCommand` |
| `quality.proof` | `true` | at Stop, a reply that says "tests pass" / "fixed" / "works now" while nothing ran after the last code edit is sent back once: run the check and report it, or say it was not run. A reply that already says "not run" is never sent back. Once per prompt, at most twice per session |
| `quality.verifyCommand` | `''` | the check to run instead of the auto-detected one |
| `quality.verifyTimeoutSec` / `quality.verifyMaxRounds` | `90` / `2` | hard timeout (a timeout never blocks) and the most send-backs per prompt |
| `quality.verifySlowSec` | `30` | a check that takes longer than this twice in a row is skipped in that project, because the turn waits for it (0 = never skip) |
| `quality.editGuard` | `true` | after Edit/Write, check the file's syntax (JSON, JS, TS, Python, shell) and tell Claude at once if the edit broke it |
| `quality.typeCheck` | `true` | TypeScript edits: type-check the file and the files that import it with the project's own TypeScript; tell Claude only about errors the edit introduced (old errors are ignored) |
| `quality.conventions` | `true` | before editing a file, show the stored decisions/rules that name it (2 at most, once per session) |
| `graphContext.hints` / `readHintBytes` | `true` / `12000` | tool-time hints: symbol location on Grep, outline-first on mid-size full Reads |
| `taskBoundary.enabled` / `minTokens` | `true` / `60000` | suggest `/clear` (to you) when a new task starts on a big context |
| `mediaGuard.enabled` | `true` | screenshots / images / PDFs / video rules |
| `mediaGuard.dedupeScreenshots` / `dedupeImageReads` / `guidance` | `true` | skip repeats, one-time hint |
| `mediaGuard.imageMaxEdge` | `1200` | shrink image files longer than this (px); 0 = never |
| `mediaGuard.pdfPages` / `imageAlertTokens` | `4` / `20000` | PDF text-first threshold; image pile-up notice |
| `idleAlert.enabled` / `minExtraUsd` | `true` / `0.25` | warn (you only) when idle cache expiry makes next reply expensive |
| `autoRecall.enabled` / `maxTokens` / `sessionTokens` | `true` / `800` / `2500` | per-prompt recall from memory, code graph, old sessions; total cap per session |
| `graphContext.enabled` / `mapTokens` | `true` / `600` | repo map at session start + code hints per prompt |
| `commandRules.enabled` / `minChars` | `true` / `1500` | drop install/build progress lines |
| `commandRules.json` / `jsonMinChars` / `mcp` | `true` / `12000` / `true` | compact big JSON; same rules for MCP results |
| `statusLine.panel` / `refreshSeconds` | `true` / `2` | animated second row with savings + context bars; redraw interval |
| `statusLine.enabled` / `tips` / `wrap` | `true` / `true` / `''` | Claude Code status line: /clear and cache notices, saved %, your own line |
| `memory.enabled` | `true` | memory capture + brief + recall |
| `memory.briefTokens` / `recallTokens` | `700` / `250` | hard budgets |
| `memory.halfLifeDays` / `foldAfterDays` / `maxNodesPerProject` | `14` / `21` / `400` | how grug forget |
| `appSummary.enabled` / `everyPrompts` | `true` / `8` | one-line savings + context summary as a user-only message (for the desktop app, which draws no status line) |
| `memory.archive` / `archiveMaxMb` | `true` / `60` | keep text-only copy of conversations for deep `history` search (never loaded into context) |
| `memory.vaultDir` | `~/.grug/vault` | Obsidian output |

---

## grug versions live on GitHub

- Every release = git tag `vX.Y.Z` + GitHub Release with installable tarball + notes from `CHANGELOG.md`.
- `grug update` installs the newest release (`grug update --check` only looks). The background service checks GitHub every 6 hours; when a new version exists, `grug dash`, `grug doctor` and a one-line notice at the start of each Claude Code session tell you. Grug never installs on its own.
- Install exact version:

```bash
npx --yes github:swaraj792725/grugbrain#v2.2.0 install        # a release tag
npx --yes --package=https://github.com/swaraj792725/grugbrain/releases/download/v2.2.0/grugbrain-2.2.0.tgz grugbrain install   # the release file
npm install -g grugbrain@2.2.0 && grug install                 # npm, once published there
```

Maintainer: `npm run release:patch` (or `release:minor`), add a `## x.y.z` section to `CHANGELOG.md`, merge to `main`. Workflow `release.yml` tag, build, test, attach tarball, create GitHub Release, and publish to npm if `NPM_TOKEN` secret exist.

## grug honest about limits

- Claude Code already cache well. There grug's cache autopilot mostly idle; real wins are trim, read guard, memory, terse, advice. Dashboard split "cache saved (all)" from "where grug added cache" so grug not steal credit.
- Memory notes come from rules, not an LLM. Good at "what files, what asked, how it ended, what you told it to remember". Not perfect summaries. Zero extra API cost.
- Trim and read-guard savings are estimates (chars ÷ ~3.6). Cache savings and spend are real numbers from the API.
- Claude chat cannot be woken: a Code reply reaches chat only while `ask_code` waits (~50 s) or when chat calls `code_inbox`. The card shows only when chat Claude calls `grug_status`.
- grug never switch your main chat model. Only read-only search subagents (`Explore`) go one tier down, and only when Claude did not pick a model (turn off: `routing.lightAgents ""`). For the main chat grug give advice: `/model opusplan` (Opus plans, Sonnet edits) or `/model sonnet`.

---

## grug go away (uninstall)

```bash
grug uninstall          # remove hooks, proxy, MCP, launchd, `grug` command; restore settings; keep memory
grug uninstall --purge  # same + delete ~/.grug (memory, stats, vault)
npm uninstall -g grugbrain   # if installed with npm -g
```

## for the grug who publish (maintainer)

`E404 Not Found - GET https://registry.npmjs.org/...` mean package never published to public npm (old setup pushed to GitHub Packages, which `npx` don't read). Fix:

1. Make npm account → create **Automation** access token.
2. GitHub repo → Settings → Secrets → Actions → add `NPM_TOKEN`.
3. Bump the version and merge to `main` (see "grug versions live on GitHub"). `release.yml` publishes to npm with provenance once `NPM_TOKEN` exists.

Or by hand: `npm login && npm publish --access public`.

Dev:

```bash
npm install
npm test          # vitest, sandboxed HOME, never touch your real config
npm run typecheck
npm run build     # dist/cli.js is one self-contained file
```

MIT © swaraj792725
