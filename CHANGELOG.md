# Changelog

Grug keep list of what change. Newest on top. Each `## x.y.z` section becomes the GitHub Release notes.

## Unreleased
- **Scripts that run `claude -p` in a temp folder no longer get grug's context or fill its memory.** On one machine 89% of session buffers (15k of 16.8k) came from such runs (one agent's `prajna-engine-*` temp folders): each got grug's style rules, a memory brief listing its own earlier runs, recall, and a background `warm`, and each was ingested into memory. Sessions whose folder is inside the OS temp folder now get none of that and are not remembered; output trimming and guards still apply. Their buffers go after a day; temp-folder projects already in memory are dropped. `memory.tempDirs`: `auto` (default; off when `GRUG_HOME` is set, as in tests and benches), `skip`, `keep`.
- **Memory upkeep is cheap and bounded.** Measured on a copy of one real memory (27.9k nodes, 74k edges, 16.8k buffers): a run went from 19.8 s / 680 MB to 5.4 s for the first catch-up (which drops the temp projects: 12.7k nodes left, 1.8k buffers), 0.8 s for a full pass after that, and 0.1 s when nothing is new. File/topic counts are recomputed in one edge pass for all projects (was one pass per project, and one per ingested session); nodes are grouped by project once; the vault no longer writes a decaying `score:` line, which made every run rewrite all ~21k notes; with nothing new the consolidate + vault + graph pass waits up to 6 h (`grug maintain --force` runs it now); buffers of sessions that ended over `foldAfterDays` ago and are already in memory are deleted.
- **A chat that keeps compacting gets a notice.** Measured over 14 days of one user's Code tab: the first reply after a compaction carries ~116k (mean; 103k median) while a new app chat starts at ~64k (mean; `claude -p` runs, which start at ~36k, are left out); 94% of replies were in chats that had already compacted, some 100-349 times. What compaction keeps is small (median 28k, ~8 messages); what comes back each time is the listings: deferred tool names ~9.4k, the skill listing ~8.8k, the summary ~4.6k, re-read files ~3.2k, skills used earlier ~1.7k, MCP server instructions ~1.5k, agents ~1.4k. With a bigger compaction window that is why Opus 5.5 replies cost ~45% more than in October ($0.08 to $0.11-0.13; average context 114k to 165-170k). Grug cannot start a new chat, so after 4 compactions (then 12, 36) the user (never the model) is told the restart size, a new chat's size and the saving (estimate). `compactAlert.enabled` / `.after`. `grug doctor` shows the new-chat size next to the post-compaction one.
- **The desktop app now really drops the plugins grug turned off** (grug-live 1.7.0). The app ignores `enabledPlugins: false` and `skillOverrides` for plugins it syncs from claude.ai, so after `grug slim --plugins` their skills, agents, MCP tools and server notes were still sent at every chat start and after every compaction (~8k tokens on one install, 8 plugins). grug-live now hooks the app's own tool list and listings (`tool.list`, `prompt.attachment` for the skill, agent, deferred-tool and MCP-instruction listings) and leaves out what `grug app-slim` names: plugins off in settings that grug turned off, and skills grug set to name-only lose their descriptions. Plugins you turned off yourself, or turned back on, are left alone. `grug slim --plugins --undo` brings them back in new chats; `appSlim.enabled` turns the whole thing off. Open chats re-send their listings once when the plugin loads.

## 2.35.4
- **Fix: `grug update` right after a release could still say "up to date".** GitHub caches the latest-release answer for up to a minute and its replicas lag. A forced check (`grug update`) now skips that cache and also asks the release page, taking the newer answer.

## 2.35.3
- **Fix: `grug update` could leave the background service unloaded** (proxy down until the next login). `launchctl bootout` returns before launchd has removed the old job, so the immediate `bootstrap` failed. Install now waits for the old job to go and retries.

## 2.35.2
- **Fix: background memory upkeep piled up and took the proxy down.** A `grug maintain` run on a big history takes a minute or more, but the memory lock counted as stale after 60 s, so the next session end started a second run next to the live one. Both slowed down, more joined, and on one machine ~40 ran for up to 10 hours, each saving over the others (so the same ~3,200 sessions were re-ingested every time). The daemon also ran upkeep in-process, which kept the proxy from answering. Now a lock held by a live process is never broken (20 min last resort), hooks start upkeep only when none is running and the last finished over 10 min ago, and the daemon runs it in a child process.
- `grug doctor`: when the daemon is alive but not answering, the fix line now names `kill <pid>` (the service restarts it) instead of `grug daemon &`, which only fails with "address already in use"; the suggestion no longer carries a shell `#` comment.

## 2.35.1
- **Fix: `grug doctor` lost the "plugins off but still loaded" warning right after `grug update`.** It took settings.json's last write as the moment the plugins were turned off, and the update itself rewrites that file, so every earlier session looked older than the switch and doctor showed ✅ again. It now dates each plugin's switch from grug's own settings backups (`~/.grug/backups`): the newest backup where the plugin was not yet off.

## 2.35.0
- **`grug doctor` catches plugins the desktop app keeps loading.** Turning a plugin off in `~/.claude/settings.json` (`enabledPlugins`, as `grug slim --plugins` does) is ignored by the desktop app (Claude Code 2.1.345) for plugins it syncs from your claude.ai account: on one real install all 8 such plugins were off in settings and still listed in every new session for 3 days (170 skills, their MCP servers and agents). doctor now reads the latest transcripts and shows ❌ with the names, and points to the Claude app's plugin settings (or claude.ai), which is where they can really be turned off. It no longer says ✅ "unused plugins off" when they still load. Synced plugins are named from their own `plugin.json` (the app now syncs some into id-named folders).
- **What every reply carries, in `grug context` and `grug doctor`.** A table of the context the first reply after the last compaction (or session start) already holds before any work: tool definitions sent in full, deferred tool names per connector, the skill listing per plugin, skills used earlier and put back whole, MCP server instructions, agent listing, CLAUDE.md, hook context, the compaction summary, and the rest. With the fixes that apply (turn off connectors, turn off unused plugins in the app, /clear when the task changes). On one real Fable chat: 128k at the first reply after compaction, 38k of it tool definitions, 7.5k the skill listing, 7.5k two skills re-added whole, 5.7k the names of 566 deferred tools (250 from one connector).
- **A one-time notice when a chat runs on a model priced above Opus** (Fable 5.2: 2.5x per token), with the per-reply cost at the current context against Opus 5.5 and `/model opus` as the fix. User-only: a toast in the desktop app (grug-live), a message in the terminal; once per session. `modelAlert.enabled`.
- `grug update`, then start a new session.

## 2.34.0
- **Claude chat and Code sessions can talk.** From the chat in the Claude desktop app, ask an open Code session to do something: chat Claude calls `ask_code`, the Code session starts a turn of its own once it is idle (grug-live 1.6.0 checks a mailbox in `~/.grug/bridge` every 5 s), and its final reply comes back into the chat (waits ~50 s; later replies through `code_inbox`). `code_sessions` lists what is open. Terminal: `grug bridge`, `grug bridge send <project> <text>`, `grug bridge inbox`. The message runs under the Code session's own permission mode and says it came from chat. `bridge.enabled`, `bridge.waitSec`.
- **grug in the chat.** `grug_status` draws grug's card in the desktop chat (an MCP App): his stage, this week's savings, the open Code sessions. The chat now gets its own short tool list (card, bridge, `history`, `recall`, `remember`, `savings`) instead of the file tools it never used.
- **`grug doctor`** says whether the chat connected to grug, whether it offered to draw the card, and how many Code sessions it can reach.
- `grug update`, then restart Claude Desktop and open a new Code session.

## 2.33.0
- **grug lives above and below the prompt in the desktop app (grug-live 1.5.1).** Above the input: a thin animated stage strip, edge to edge, no text, no bezel: sky, mountains, cave and campfire. grug stays out at his work spot while Claude works and acts out the job (smash, dig, guard, map, carry, check, shrink, send); 90 s after the last reply he walks into his cave and sleeps just inside the mouth, fire down to embers; the next prompt wakes him. Snow and icicles when the cache went cold, an alarm on alerts. The strip is there from the first frame of every new session (grug asleep until the first prompt), including when the app asks for it before the session has started. Below the input: one plain-text footer entry, `SMASH NOISE · 57% saved · $412/wk · ctx 160k`.
- **`grug doctor` shows the stage per folder:** when each project's session loaded grug, drew the stage, or skipped it and why (survey, quiet, no picture).
- Includes everything in 2.31.0 and 2.32.0 below (workflow skills, Antigravity and Codex hooks, `grug exec`, risky-command guard), which were not released on their own. Update with `grug update`, then start a new session.

## 2.32.0
- **grug lives below the prompt only.** The band above the input box is gone; grug is one footer entry under it (beside the model picker), short enough not to be cut: an animated pose per job (new pose every 0.45 s, 4–6 poses each, no rock), a short caveman line (`SMASH NOISE`, `DIG MEMORY`, `NO RE-READ`…) and `N% saved`; context size only past 75% of the limit; alerts as a toast. `grug app-status` sends `grug.short` instead of the SVG. grug-live 1.2.0.
- **grug is a drawn caveman below the prompt.** Where the app draws the hint slot under the input (desktop, VS Code, mobile), grug is an animated picture (club, pick, shield, fire, sleep) instead of emoji, The footer text entry stays as well, since the desktop app did not show the drawing. The terminal keeps the text entry.
- **grug is a whole caveman in the footer.** 🧔 with his club, pick, shield, map, box and fire, instead of a face (`(⊙o⊙)`); sleeps in 🛌.
- **grug moves in above the prompt.** The band in the desktop app now shows grug the caveman, animated, acting out what grugbrain just did: smashing noisy output, digging up memories, guarding a re-read, reading the code map, carrying the handoff, checking work, sleeping when idle, flexing what he saved this week. Alerts turn him into an alarm or a shivering grug. Savings and context bars are colored, with a `what is grug? ↗` link. The scene comes from `grug app-status` (new `grug` field; `--busy` while Claude works), the plugin draws it as an SVG the app animates itself, and the terminal gets a text line with a moving face. The 🪨 in the status line and dashboard is now `ᕦ(ò_ó)ᕤ`. `grug update`, then a new session.
- **Antigravity: grug's hooks, not just tools.** The plugin now carries hooks: the start context (code map, memory brief, handoff) and prompt recall go in as a message that stays in the conversation (an "ephemeral" message is seen by one model call only, found live); unchanged re-reads are denied with a pointer to the earlier copy; edit/type guards and the verify gate run; the meter, facts and handoff read Antigravity's own log through a Claude-format copy (`~/.grug/foreign/`). Checked live in `agy` 1.0.12 (Gemini 3.8 Flash): the start context was still visible a turn later, a second read of the same file was denied, recall pointed at the right line range.
- **`grug exec`: shorter command output where hooks cannot trim it.** Antigravity and Codex do not let a hook change a tool's result, so noisy commands (tests, builds, installs; never servers or watchers) are rewritten before they run into `grug exec -- '<command>'`: same command, same exit code, output through the same rules as Claude Code (errors kept, full copy saved). Live: `npm test` with 400 passing cases came back as 10 lines. Antigravity still asks you to approve the command (`platforms.antigravity.rewrite`: `ask` | `allow` | `off`).
- **Codex support.** `grug install` adds the grug MCP server to `~/.codex/config.toml`, hooks to `~/.codex/hooks.json` (session start, prompt recall, read/edit guards, verify, handoff, meter; Codex asks once to trust them in `/hooks`), rules to `AGENTS.md` and the skills to `~/.agents/skills`. Your own entries are kept; uninstall removes only grug's. The command rewrite needs Codex's `allow`, so by default it is used only in full-access modes (`platforms.codex.rewrite`: `auto` | `allow` | `off`). Checked live in Codex 0.163 (the real app, its model replaced by a local scripted stand-in, so no account was needed): the start context and memory brief arrived, `npm test` came back 98% shorter, a repeated `cat` was held back once, `git reset --hard` was held back once, and a "tests pass" reply with nothing run after the edit was sent back and corrected. The meter, handoff and memory read Codex 0.163's new log format (prompts and replies as completed items).
- **Shell prints count as reads in Antigravity and Codex.** Both apps read files with `cat`, `sed -n 'A,Bp'` or `head -n N`, so these now get the same re-read guard as Claude Code's Read (an unchanged repeat is held back once). Pipes, redirects and media files are left alone.
- **Fewer grug tool schemas in Codex and Antigravity.** Those apps put every listed MCP tool's schema into every request, and in real use only `history`, `recall` and `outline` were ever called. They now list just those three (`platforms.codex.mcpTools` / `platforms.antigravity.mcpTools`: `lean` | `full`; Claude Code always gets all of them, its tool search holds them back). In Codex the grug part of each request went from 7.8k to 3.3k characters (1.9k of that is Codex's own MCP resource tools, added for any server). PDF and video hints there name the shell command (`pdftotext`, `ffmpeg`) instead of a tool that is not listed.
- **Codex: no grug tool schemas at all, now as lean as Claude Code.** Codex has no tool search, so even the three lean tools plus the MCP resource tools Codex adds for any server cost 3.4k characters on every request. Codex now gets no grug MCP server by default (`platforms.codex.mcpTools`: `shell` | `lean` | `full`); its rules name the shell commands instead (`grug history '<words>'`, `grug recall`, `grug outline`; new `grug history` CLI command). Same scripted task as below: Codex 470k → 408k characters (−13%, was −10%), Claude Code −13%. `grug update` rewrites `~/.codex/config.toml` and `AGENTS.md`.
- **`history` finds Codex and Antigravity conversations too.** Each line of grug's copy of their log now carries the project folder, so `history` searches them next to Claude Code's transcripts of the same project.
- **Same saving in Codex as in Claude Code, measured.** One scripted task (run tests, read a 16k file, grep, read it again, edit, run tests) against a stand-in model, grug on vs off, characters sent over all 7 requests: Claude Code 594k → 517k (−13%), Codex 470k → 425k (−10%); the conversation alone −22% and −20%. The rest of Codex's gap is the fixed tool-schema cost above. A scripted run says nothing about how a real model picks its steps; it measures what grug cuts from the same steps.
- **Fix: the risky-command guard never ran in Claude Code.** The installed PreToolUse hook did not listen to Bash. It does now (`grug install` or `grug update` rewrites the hook), and a Bash call that is not risky returns at once.
- **Risky commands ask first.** Before a shell command that throws away work or data in one go (`rm -rf` on `~`, `/`, `.` or a top-level folder; force push; `git reset --hard`; `git clean -f`; `git checkout .`; `git branch -D`; `DROP TABLE` through a database client; `prisma migrate reset`; `curl | sh`; writing over a disk), grug asks you: Claude Code shows its approval prompt, Antigravity its prompt even for commands you set to always allow (`force_ask`), Codex holds the command back once with the reason and lets the identical repeat through. Quoted text and heredoc scripts are not checked (a commit message that says `rm -rf ~` is fine). Modes that skip every prompt (`--dangerously-skip-permissions`) still skip this one; checked live in `agy`. `safety.riskyCommands`.
- **Proof before "done".** A reply that says "all tests pass", "fixed" or "works now" while no command ran after the last code edit is sent back once (Stop hook, all three apps): run the check and report the result, or say plainly it was not run. grug's own verify run counts as proof; a shell edit (`sed -i`) does not. Model-free, once per prompt, at most twice per session. `quality.proof`.
- **`<private>` tags.** Text inside `<private>...</private>` reaches the model but never grug's memory, facts, handoff, archive or history search.
- **Fix: grug's hooks never ran in Antigravity.** Antigravity wants a named hook at the top of a plugin's `hooks.json` (`{"grugbrain": {events}}`); grug wrote bare event keys, Antigravity failed to parse the file (the error is only in its own log, and `agy plugin validate` passed it), and ran none of them. Fixed; `grug update` rewrites the plugin.
- **Measured in Antigravity with a real model.** `agy -p`, Gemini 3.8 Flash, a 302-line file and a noisy test script (400 "ok" lines), two prompts in one conversation (change the free-shipping threshold and run the tests; add a comment and run them again), 3 runs per arm: 3/3 vs 3/3 correct; uncached input 253k → 126k per run (−50%), cache reads 531k → 419k (−21%), all input 784k → 545k (−31%); output about even; 5 model turns vs 3. Most of it is `grug exec` shortening the test output (97% smaller each time); a task with quiet commands saves less.
- **Check before planning.** `grug-plan` starts with three one-line checks (does it already exist in the repo, do the library's docs or types say how, is the root cause known for a fix); a "no" becomes the first task. Adapted from SuperClaude's confidence check; no measured effect, it costs ~280 characters only when the skill loads.
- **Two more skills.** `grug-explore` (learn a codebase with few, ranged reads) and `grug-skill` (write a skill that is short and actually followed). The rules for other apps now list whatever skills are installed.

## 2.31.0
- **grug ways: 10 lean workflow skills.** `grug-brainstorm`, `grug-plan`, `grug-execute`, `grug-tdd`, `grug-debug`, `grug-verify`, `grug-review`, `grug-worktree`, `grug-parallel`, `grug-finish`: the plan / test-first / root-cause / prove-it discipline of big skill packs in ~10k characters total (Superpowers' 15 skills are ~128k). Each costs one short description line per reply until used. `grug install` puts them in `~/.claude/skills/`; only `grug-*` folders are ever touched. Off: `skills.enabled false`.
- **Antigravity support (app, IDE and `agy` CLI).** `grug install` writes one plugin, `~/.gemini/config/plugins/grugbrain`: the grug MCP server (memory, recall, history, outline, search ...), always-on rules (terse style, ranged reads, batch lookups) and the skills. Checked live: `agy plugin validate` passes; in `agy -p` (Gemini 3.8 Flash) the agent listed all 10 skills, all 15 grug tools and the batch rule. Uninstall removes the folder and its `config.json` entry. Antigravity hooks cannot change tool output, so no trimming there; hooks and a meter are next.
- **`grug platforms`**: what grug can do in each AI app (Claude Code, Antigravity, Codex, Cursor/Copilot, ChatGPT) and what is installed; `--apply` / `--remove`. `grug doctor` shows each found app and `--fix` puts a missing one back. `grug install --no-platforms` skips this part.

## 2.30.1
- **Fix: `grug doctor` said skills were slimmed and plugins off when they were not.** It read only grug's own record (`~/.grug/slim.json`). After a Claude data reset wiped `~/.claude/settings.json`, doctor still showed ✅ while all 136 skill overrides and 8 plugin switches were gone. Doctor now checks the real settings: ❌ with the count of lost changes, and `grug doctor --fix` writes back only the missing ones (a value you set yourself is left alone; plugins stay on in the desktop app unless tool search is forced, same rule as `grug slim --plugins --apply`). Backup first, other settings kept.

## 2.30.0
- **Auto window (`grug config set autoCompact.auto true`, opt-in).** grug picks the auto-compact window from your own transcripts. Between compactions the context climbs from where compaction leaves it up to the window, so a bigger window makes every reply re-read more, and a smaller one compacts more often (each compaction re-writes the cache and pays for a summary). grug measures the context right after compaction, the growth per reply and the cost of one compaction (cache re-write at your real 1h/5m mix, summary size), then takes the cheapest window. The floor guard still holds. The Stop hook moves the window only on a change of 20k or more, and tells you. `grug doctor` shows the numbers and the estimated saving even with auto off. Real week: ~81k after compaction, +1.5k per reply, $0.21 per compaction, cheapest ~170k, guarded to 180k, estimate ~$32/week less than 260k (estimate; the model predicts 151k average context at 260k, measured 153k).
- **Fix: the start floor counted data that can no longer happen.** Once tool search is forced on (managed settings), sessions from before it (every tool schema inlined, 175-181k starts, thrash loops) are left out of the floor and the model; the cut is the managed file's last write. On real data the floor guard dropped from 270k to 180k.
- **Fix: a first look at a big transcript (only its last 16 MB is read) counted the first reply it saw as a session start.** That made one project look like it started at 172k; it starts at ~81k.
- **Memory upkeep 24x faster.** `grug maintain` (every 30 min in the daemon, and after sessions) took 24 s of CPU and 310 MB on a 2.4k-node memory: touches were recomputed with one scan of all edges per node, and every removed node scanned all edges again. Now one pass each: 1.0 s, 194 MB, identical memory.json and vault on the same input.
- **Verify no longer holds turns for long.** The turn waits for the Stop-hook check. In one real week, 9 runs hit the 90 s timeout and ~20 took 30-85 s. A check that takes over `quality.verifySlowSec` (default 30) twice in a row is now skipped in that project (a fast run resets the count; raise the limit to run it again).
- **The app plugin wakes up less.** It started a node process every 15 s per open session, even idle, and pinged grug on every draw (1,026 pings so far). Now it refreshes every 15 s only while Claude works, every 2 min when idle, and pings once per session.
- **No duplicate grug lines in the terminal.** The interactive `claude` already draws grug's status line, so the app-only start summary and the plugin band/status stay off there (`CLAUDE_CODE_ENTRYPOINT=cli`, read in Claude Code's code). The desktop app is unchanged.

## 2.29.2
- **Fix: "Your context window is full" in big projects.** Some sessions started at 175-181k tokens. With grug's 200k auto-compact window, Claude Code compacts around 170k, so each compaction refilled at once ("Autocompact is thrashing") and the session stopped. Grug now measures from your transcripts how big each project's sessions start (the first reply, and the first reply after each compaction, p90 over 14 days) and never writes a window below that start plus 80k, rounded up to 10k (on real data: 200k became 270k; `seamless-assist-ai` starts at ~180k). The Stop hook raises the window once when a new start is measured and tells you; new sessions use it. `grug doctor` shows how big sessions start per project, how many sessions stopped with "thrashing", and applies a raised window with `--fix`. Off: `grug config set autoCompact.guard false`.
- **Found why those sessions start so big: tool search in the desktop app.** The app starts Claude Code with `ENABLE_TOOL_SEARCH=auto`. In that mode, MCP tool schemas are held back only when they add up to at least 10% of the model's window (100k tokens for a 1M-window model); below that, *every* tool schema goes into every request. On one real install that was ~210 schemas (~590k chars, ~100k tokens) instead of ~49, whenever a connector was slow or missing at start. Your own settings.json cannot change this, because Claude Code ignores settings env keys the app sets. OS-level managed settings with `ENABLE_TOOL_SEARCH=force` can. `grug doctor` now checks for that, counts how often all schemas were sent, and prints the two commands to run (they need your password; grug never runs them). Read from Claude Code 2.1.286; the effect after the fix is not measured yet.
- **`grug slim --plugins --apply` now refuses in the desktop app until tool search is forced on.** Fewer MCP tools can drop the total under the 100k bar, which would put every schema in every request: the opposite of the saving. `--force` overrides the check.

## 2.29.1
- **Fix: verify could leave test runners behind and eat the machine's RAM.** The Stop-hook check timed out at 90 s but killed only the shell, so pnpm/vitest and their workers kept running (1-2 GB each) and piled up with every timeout; seen on a pnpm monorepo where the root check typechecks and tests every package. Now the check runs in its own process group at low priority, and the whole group is killed on timeout, when the check exits (leftover workers too), or when the hook itself is stopped. Only one check runs at a time on the machine. A project whose check once ran past the timeout is skipped from then on (raise `quality.verifyTimeoutSec` or set `quality.verifyCommand` to retry; recorded in `~/.grug/verify-slow.json`). Monorepos (pnpm/npm workspaces, lerna, nx, turbo, rush, `-r` scripts) are no longer auto-checked; set `quality.verifyCommand` to check one.

## 2.29.0
- **`grug slim --plugins`: turn off plugins nobody uses.** A loaded plugin costs on every session even when nothing of it is called: its skills in the skill listing, its agents, its MCP servers' tool names and instructions, and a "needs authentication" notice for every server never signed in (one claude.ai synced plugin brought 26). Grug reads your transcripts for each installed plugin's uses in 30 days (skill call, `/command`, MCP tool call, agent run); plugins with none get `enabledPlugins["name@marketplace"]: false` in ~/.claude/settings.json. Checked live in Claude Code 2.1.286: the plugin, its servers, skills and agents are gone from the session. Dry run by default, `--apply` with a settings backup, `--undo` and uninstall put back exactly the value grug replaced, and a plugin you turned back on yourself is left alone. Project-scope plugins are never touched; plugins first seen under 7 days ago wait (`--include-new` skips the wait). Measured in `claude -p` with 8 unused synced plugins off: first reply 33.9k to 32.8k tokens, slash commands 189 to 72, MCP servers 58 to 20. Desktop sessions where the plugin servers connect also carry their tool names and instructions (the scan estimates up to ~8.6k tokens per session on one real install; an estimate). `grug doctor` lists the plugins grug turned off.

## 2.28.0
- **No repeated start context on resume.** Claude Code fires SessionStart again on every `--resume` (and when the app reopens a session), and grug sent its output style, batch rule, memory brief and code map again each time, although the earlier copies were still in the conversation. In a 6-prompt bench session that was six copies of the code map (~8k tokens) plus a cache write for each. Grug now checks the transcript (since the last compaction) and skips the blocks already there. A resume also no longer counts as a compaction, so the re-read guard still knows which files Claude has seen.
- **Long-session bench task.** `grug bench --tasks long-session` runs one session of 6 prompts in a row (explain, add a feature, fix tests, a config change with a hard-coded trap, a rename, add tests) in a 25-file repo, graded at the end by a hidden check. It only runs when named (about $2 per session on Sonnet). Measured (Sonnet, 3 runs per arm, warm cache): before the fix grug cost 2% more ($6.40 vs $6.30; uncached input +25%, from the repeated context); with the fix 3/3 vs 3/3, $5.93 vs $6.40 (7% less, about 3% without the costliest baseline run), uncached input now even, 91 turns vs 112, output 15% less.

## 2.27.0
- **Type check after TypeScript edits.** Before Claude edits a `.ts` file, grug notes the type errors already in that file and in the files that import it; after the edit it tells Claude only about the new ones, with file and line. A signature change that breaks its callers is caught at the edit, not at the end of the task, and errors that were already there never send Claude off course. Uses the project's own TypeScript and tsconfig (about 0.3 s per check here; a project where one check takes over 2.5 s is skipped for the session). Checked live in Claude Code: after changing a function's parameter, Claude was told about both broken callers. Off: `grug config set quality.typeCheck false`.
- **`grug bench --compare key=value,...`: test one grug feature.** Both arms run grug; the baseline gets the given config overrides (env `GRUG_SET`, never saved). First result (Sonnet, find-threshold + signature-ripple, 3 runs each): turning the code graph off changed neither quality (6/6 both) nor turns, and warm runs cost about 4% less without it. On small tasks the code map does not pay for itself; large repos and long sessions are not measured yet, so the default stays on.
- **Bench fix: equal cache in both arms.** The warm-up ran in a folder without git, while every task runs in a git repo, so Claude Code's system prompt differed and the first real run of one arm paid a cold cache (in the last two benches that one run made the headline: "22%" and "42%" saved). The warm-up folder is now a git repo too.

## 2.26.0
- **Search subagents on Sonnet.** Claude's `Explore` subagent (read-only codebase search) inherits the main model, so with Opus every search sweep was billed at Opus prices (in a real history: 26 of 42 Explore runs). Grug now sets `model: sonnet` on Explore calls when the main chat is on Opus. It never moves a model up, never overrides a model Claude chose, never touches other subagents (they may edit code) or the main chat, and steps aside when `routing.subagentModel` / `CLAUDE_CODE_SUBAGENT_MODEL` is set. Checked live in Claude Code 2.1.285: the Explore subagent ran on the lighter model. Off: `grug config set routing.lightAgents ""`.
- **`grug discover`: where tool output tokens go.** Groups the last N days of Bash and MCP results by command (`npm test`, `git diff`, `mcp server__tool`), with runs, tokens, the biggest single result, and the share grug already shortened. On a real week: ~7.5M tokens of tool output, about 70% file reads (`sed -n`, `cat`, `grep`) that Claude asked for. Very long lines (minified files, lockfiles) were only 3.7% of Bash output, so no new rule for them.
- **Model advice names `opusplan`.** `grug doctor`/`dash` and the status line tips now suggest `/model opusplan` (Opus in plan mode, Sonnet for the edits) beside `/model sonnet`, and say a model switch re-writes the cache once.

## 2.25.1
- **`grug bench` stops when Claude Code cannot run.** If the warm-up session fails (for example the terminal `claude` login expired), the bench now stops with the reason and how to fix it, instead of reporting every run as FAIL at $0.

## 2.25.0
- **`grug slim`: smaller skill list in every reply.** Claude Code sends every installed skill's name and description with each reply (on a real install: 157 skills, ~7.5k tokens, about 10 used). `grug slim` finds plugin skills not used in the last 30 days (from your transcripts: Skill tool calls and `/name` commands) and sets them to `skillOverrides: "name-only"`. Claude still sees the name and can still use the skill, `/name` still works, only the description goes. It is a dry run by default; `--apply` writes the settings (with a backup), `--undo` and `grug uninstall` remove only the overrides grug added. It never touches built-in skills, used skills, or your own overrides; skills listed for under 7 days wait unless you pass `--include-new`. Saving on the real install: up to ~4.3k tokens per reply (estimate; Claude Code may use the freed room to show full descriptions of skills you do use).
- **Shell reads now count as using a hint.** Claude often reads code with `sed -n`, `grep -n file`, `cat`, `head` and edits with `sed -i`, `perl -i` or `>`; these never reached grug's file events. In a week of real transcripts 3.2k of 7.9k Bash commands were such reads. Recall scoring therefore saw code hints as almost never used and pushed the relevance bar to its strictest, which hid useful hints. Now these count (for recall usefulness, adoption and the handoff's file list). The saved tuning starts over once (`recall-tune.json` v2) so the old bias goes away.
- **Fewer replies per task: batch lookups.** In a real week Claude made 1.00 tool calls per reply, and 22% of replies were the next step of a chain of single read-only lookups (Read, Grep, `sed -n`, `grep file`), carrying 18% of all context re-read. Each extra reply re-sends the whole conversation. Grug now adds one sentence at session and subagent start (do independent reads/greps in one reply, chain shell steps in one Bash call), and after 3 single-lookup replies in a row a short note to the model (at most 3 per session, 10 minutes apart, never in subagents). Not yet measured live; the ceiling is that 18%. Turn off with `grug config set batching.rule false` / `grug config set batching.nudge false`.
- **`grug doctor` shows the skill list state** (how many skills are listed by name only, or a hint to run `grug slim`).
- **New bench task `audit-services`** (10 small services, find the 3 that skip validation): a lookup-heavy task to measure batching with `grug bench --tasks audit-services`. The bench's hook settings now also cover Glob and SubagentStart.
- **Edit guard fix on Node 18.** Node 18 parses a `.js` file in a non-module package as CommonJS, so valid `export` code was reported as a syntax error after every edit. It is now re-checked as ES module before anything is reported.
- **Startup overhead fix.** The first-reply measurement skipped sessions whose first usage line was an empty streamed placeholder; it now reads past it. The reported floor went up as a result (on the real install a median of ~128k tokens before the first message; one session's first request carried 208 tool definitions, mostly connector and plugin MCP tools). Grug's own start-of-session text is about 4k of that.

## 2.24.0
- **Startup overhead is measured and reported.** `grug dash` now shows how many tokens every session starts with before you type (median of recent sessions, from real transcripts) and what that costs per week. Grug cannot shrink it; the fix is turning off connectors and plugins you do not use (Claude app: Settings > Connectors / Plugins; terminal: `claude plugin list`, `claude mcp list`).
- **Advice fix.** The dashboard no longer suggests an auto-compact window below 200k; smaller windows can refill within a few turns and compact in a loop.
- **grug-live heartbeat.** The plugin now records when Claude Code loads it and when it draws the band. `grug doctor` prints "loaded: N min ago, drawn: never" so a missing band in the desktop Code tab is diagnosed instead of guessed. Removed the unverified "needs Claude Code 2.1.286+" claim: the desktop app's bundled Claude Code (2.1.284) has the plugin API and validates the plugin. Whether the Code tab draws the band is still unconfirmed; the heartbeat will tell.

## 2.23.1
- **Quality gates measured, honestly.** Live A/B on Sonnet (`grug bench`, csv-trap + signature-ripple, 5 runs per arm, same settings in both arms, gates confirmed running): 10/10 vs 10/10 passed, cost +1% (within noise), turns 71 vs 62. On small tasks Sonnet is right without the gates, so they showed no quality gain and no cost saving; they add a little work (the check and a few turns). Grug's savings come from long sessions (auto-compaction, output trimming, handoffs), which a 5-10 turn bench cannot show. Do not read a "smarter" or "% cheaper" claim from this.
- **Repeat-failure guard (part of the verify gate).** A failure already shown this session (same excerpt with durations and digits normalised) never sends Claude back again, so a check that was already failing before the edit costs nothing extra.
- **Bench fix.** Earlier bench runs never exercised the gates: with grug installed, the "on" arm used the installed hooks (an older build). The bench now injects the build that runs it and gives both arms the same settings sources. New tasks `csv-trap` and `signature-ripple` (prompts leave out the tests that are the trap). An early 17% saving came from the unequal settings and was discarded.

## 2.23.0
- **Quality gates: fewer wrong answers, paid for only when something is wrong.** Grug cannot make the model smarter; these change what it sees and whether its work is checked.
  - **Verify before done.** At Stop, if code files changed this turn, grug runs the project's own check (`tsc --noEmit`/`typecheck` plus `npm test`, `cargo check`, `go vet`, `pytest -x`, or `quality.verifyCommand`). If it fails, Claude is sent back with only the failing lines (about 300 tokens, not the full log). Runs once per distinct set of edits, at most `quality.verifyMaxRounds` (2) send-backs per prompt, hard timeout 90 s; a timeout, a pass, docs-only edits or no check found all stay silent. Not applied inside subagents.
  - **Edit guard.** After Edit/Write/MultiEdit, the file's syntax is checked locally (JSON, JS, Python, shell, and TypeScript through the project's own `typescript`). Silent when fine; a few lines when an edit broke the file.
  - **Conventions at edit time.** Before editing a file, stored decisions/causes/preferences/pinned rules that name that file or folder are shown (2 at most, once per session, cleared on compaction).
  - **Dependency chain in code hints.** Recall code hints now add `→ uses a.ts, b.ts` (up to 3 in-project imports), so Claude finds collaborators without a search. This is the dependency part of Aider's repo map, not a full PageRank.
  - The bench gained `edge-case-trap` (a task whose test catches an edge case the prompt does not list). The A/B result is in 2.23.1. Run `grug update` (Stop hook timeout and PreToolUse matcher change). Turn everything off with `grug config set quality.verify false` (and `quality.editGuard`, `quality.conventions`).

## 2.22.0
- **Subagents get recall and code hints.** When Claude launches a subagent (Agent/Task tool), grug appends the recall block for that task (memory notes, code locations with line ranges, earlier-session excerpts) to the subagent's prompt, through the PreToolUse `updatedInput`. Each subagent is a fresh context, so nothing is deduped against the main session, and the block is capped by `autoRecall.subagentTokens` (default 500). Turn off with `grug config set autoRecall.subagents false`. Checked live: the subagent's transcript starts with the task plus the hints. The full per-session code map is not sent to subagents (600 tokens would often cost more than a short subagent saves). Run `grug update` to register the Agent matcher.

## 2.21.0
- **Subagents save tokens too.** Checked live: the read guard and Bash output trim already run inside subagents (hooks receive `agent_id`). Two gaps closed: a new `SubagentStart` hook gives every subagent the terse style and the "Grep, then Read with offset/limit" rule (they get no SessionStart/prompt hooks), and metering now includes the separate `subagents/agent-*.jsonl` transcripts, so subagent spend shows in cost and savings. Run `grug update` to register the hook. Subagent model routing stays `grug config set routing.subagentModel sonnet`.

## 2.20.0
- **grug-live: grug is visible in the app.** A small Claude Code plugin (`plugin/grug-live`, installed to `~/.grug/plugins/grug-live` and registered through `CLAUDE_CODE_PLUGIN_DIRS`, keeping your own entries) draws a band above the prompt in new and ongoing sessions: a working animation while a reply runs, the savings bar, a context bar, and context / cold-cache notices (also as a toast and a status entry). It reads `grug app-status` (same numbers as the status line). Turn off with `grug config set appPlugin.enabled false`. Needs Claude Code with the plugin UI API (2.1.286+); a session started before the update needs a restart. `grug doctor` reports it.
- Not yet confirmed: how the desktop Code tab on your machine draws it. The plugin validates and loads in a real `claude -p`; the drawing itself was not seen.

## 2.19.0

Better restore after /clear, compact and new sessions. Same 1200-token cap, no AI call.

- The handoff now reads the real git state (read-only, never takes a lock): branch, commits not pushed, uncommitted files, last commit, and the commits made during the session with the files they touched. Edits made by shell commands (`sed -i`, python scripts) were invisible before, so "files changed" was stale or wrong. All git calls share a 2.5 s budget so a slow repository can never make the hook miss its timeout. Turn off with `grug config set handoff.git false`.
- A short follow-up such as "yes" or "merge it" is kept with what it answered ("Latest message: ... (replying to: ...)"), and when the last reply ended on a question the user never answered, the handoff says so ("Waiting on the user").
- Replies are cut by whole sentences and keep their ending (the result, the open question, the next step) instead of losing it. Only replies from after the current request count as "where it got to"; replies from an earlier task are labelled as such.
- The last check is judged from its output: `passed` (with the line that proves it), `no failure output`, or `FAILED` with the failing test and the failed count. Compound commands (`cd x && npm test 2>&1 | tail`) are recognised, a commit message that only mentions a test command is not, and "N file edits since" also counts uncommitted files newer than the check.
- Recent commands drop heredoc scripts and read-only looking around (`cat`, `grep`, `git status`).
- Decisions and causes no longer pick up sentences that only talk about the words ("a 'root cause' line"), in new scans and in what is already stored.
- A handoff older than 10 minutes says how old it is, because its git and check lines describe the moment it was saved.

## 2.18.0

One overall savings percentage, and a smaller chat.

- The headline is now the overall saving: text grug cut out, plus the smaller chat from auto-compaction, plus better caching, minus grug's own costs. The dashboard says how sure each part is: measured (really removed), `~` worked out from your real chat sizes, `≈` estimate. The "of which measured" share is shown under the headline.
- New smaller-chat saving: when the chat drops sharply near the auto-compaction window grug set, later replies no longer re-read those tokens. Counted at cache-read price and capped at your usual chat size (`savings.baselineContextTokens`, default 500k). Starts counting from this version.
- The handoff after /clear or compact no longer has its own dollar figure (it double counted the smaller-chat saving).
- Default auto-compaction window is now 150k (was 200k), so chats stay smaller. Existing installs keep their saved value: `grug config set autoCompact.windowTokens 150000`.

## 2.17.2

Small savings no longer read as 0.

- The big percentage shows 3 decimals under 1% (for example 0.002%) and the last-24-hours figure does too; the live ticker triggers on sub-cent gains.
- A note explains why the measured number is small (most cost is Claude re-reading a long chat).

## 2.17.1

App summary now always shows.

- The grug line shows on the first prompt of every session as well as at session start and every Nth prompt, so you see it even if the app skips the session-start message.
- It no longer stays silent when nothing is measured yet: it says grug is on and watching.

## 2.17.0

Headline count only what grug measured.

- The "GRUG SAVED" number and percentage now include only measured savings (text grug really cut out, minus grug's own costs). The handoff-after-/clear and prompt-cache figures are modeled estimates, so they are shown separately and never added in. Expect the percentage to drop.
- Dashboard shows a last-24-hours figure, a live "+$X while you watched" ticker, and two decimals under 10% so you can see it move.
- Status line and app summary use the same measured-only number.

## 2.16.0

A grug summary for the Claude desktop app, which draws no status line.

- **One-line summary in the chat.** A user-only message (costs no tokens, never sent to Claude): `🪨 grug │ saved ██▌░░░░░░░ ~25% (7d est., $120) │ context ███████░ 75% of /clear limit (90k) │ last: Trimmed npm output`. Shown at session start and every 8th prompt (`appSummary.everyPrompts`); turn off with `appSummary.enabled false`. It stays quiet until grug has measured something.
- **Plain-language dashboard.** Overview now reads like a sentence: "$X kept in your pocket, out of $Y you would have paid", an *In plain words* box (what drives your bill, whether the cache works, whether to `/clear`, grug's biggest help), friendlier row names ("Chat size re-read every reply", "Cache working?"), savings sources in everyday words, one health line in the header (`✓ grug is working` or what needs attention), and a clearer `%` glyph.
- Honest limits: the app shows it as a plain message, so there is no animation and no live bar; the bars are text and only refresh when the message is sent. The terminal `claude` still gets the animated status line, and `grug dash` the full live view.

## 2.15.0

Better handoff, and grug keeps the whole conversation so nothing is lost.

- **Handoff v2** (same 1200-token cap, filled by priority). Goal is now the *latest* substantive request (the first one is kept as "Started with"). New blocks: **Rules from the user** (your "never/always/don't" instructions and corrections), **Last check** (last test/build/lint command and whether it passed or FAILED), **Decisions and causes**. Low-value blocks (commands, files read) are dropped first when space is short. Still model-free, still heuristic.
- **Conversation archive.** Claude Code deletes its own transcripts after about 30 days. Grug now keeps a text-only copy (your messages and Claude's replies; no tool output, calls or thinking) in `~/.grug/archive`, capped by `memory.archiveMaxMb` (60), oldest sessions dropped first. Turn off with `memory.archive false`. It is never loaded into context.
- **Deep `history` search.** The `history` tool also searches archived sessions whose live transcript is gone. Hooks and auto-recall do not (no extra latency or tokens).
- **Standing rules are pinned.** "Always use pnpm", "never merge until I say" become auto-pinned notes that survive folding and lead the memory brief. At most 6 auto-pins, inside the fixed brief budget; your own `remember:` pins are untouched.
- Evaluated and not shipped: a local semantic (embedding-style) ranking layer. On real data it was no better than BM25 plus synonyms (lexical 7/10, semantic 5/10, fused 6/10 on paraphrase queries), so it was dropped.
- Token impact: handoff cap unchanged, brief budget unchanged, archive never injected. Limit: Claude must still choose to call `history`.

## 2.14.0

Status line becomes an always-on, animated grug panel.

- **Second row, always there.** Below the notice line: a moving pulse and spinner while Claude is producing a reply (calm when idle), a **savings bar** (`saved ▌░░░░ ~4%`, eighth-block resolution so a few percent still shows), a **context bar** against your /clear limit (green, yellow at 100%, red at 120%), and the latest grug action for 45 s (`✦ Trimmed npm output`). Alerts (cache cold or expiring, /clear) stay on the first row in colour.
- **Keeps moving.** Install sets Claude Code's `statusLine.refreshInterval` (default 2 s, `statusLine.refreshSeconds`, min 1), so timers and the animation update without waiting for an event. Re-run `grug install` (or `grug update`) to write it. Toggle the row: `statusLine.panel`.
- Honest limits: Claude Code draws the status line below the input box, and the animation is a 1-2 frames-per-second redraw, not a smooth video. The `saved` % is the same 7-day estimate as the dashboard headline.

## 2.13.0

Per-command output rules, compact JSON, MCP results handled like Bash output, a redesigned live dashboard and a status line.

- **New live dashboard.** 5 tabs (Overview, Savings, Activity, Memory, Advice), 120 ms animation (rotating donut chart of where savings come from, count-up headline, live pulse sparkline, "just now" flash, "synced Ns ago"), no flicker.
- **Headline savings %.** Big "grug saved ~N%" on the Overview: tokens kept out of context priced at your main model's input rate, plus cache savings grug added, minus grug's own costs. A conservative estimate, labelled as one. Also in `src/savings.ts` for reuse.
- **Status line notices.** `grug statusline` is installed as the Claude Code status line (wrapping yours, restored on uninstall): cache cold or expiring, `/clear` when context is over the limit, rotating tips, and `saved ~N%`. Claude Code draws the status line below the input box (it cannot be placed above). Toggle: `statusLine.enabled`.
- **New activity kinds** (`cmdrules`, `json`) in the dashboard and stats.

- **Install and build logs.** npm/pnpm/yarn, pip/uv/poetry, cargo, go, apt, brew, docker, git transfers and make/gradle/mvn print progress around the few lines that matter. Each family has its own list of progress lines; those are dropped (`... N progress lines omitted`) and deprecation notices become a count plus 3 samples. Any line that looks like a problem (error, fail, fatal, warning, denied, not found, conflict, vulnerability...) is never dropped. Only applied when at least 5 lines go and the output shrinks by 25% or more; otherwise untouched. Test runners keep their existing summary. Toggle: `commandRules.enabled`.
- **Compact JSON.** Uniform arrays of objects (20+ items, 12k+ chars, for example `gh api`, `curl`, MCP tools) keep the first 3 items in full and one identity line per remaining item; null/empty fields and `*_url` templates are dropped. Toggle: `commandRules.json`.
- **MCP tool results.** Big text results from MCP tools get the same trim and JSON compaction as Bash output (verified live: the model receives the rewritten result and the marker). Results with images are left alone. Toggle: `commandRules.mcp`.
- **Nothing is lost.** Every rewrite appends the path of the untouched original, so Claude can Read the exact text.
- **Measured honestly.** On real captured output: pip 3324 to 438 chars, cargo 1245 to 183. npm ci (365 B) and apt (207 B) are already terse and stay as they are. Install/build noise is usually a few KB per call, so expect a few percent of the bill, not a step change; it matters most on big builds, docker, go and cargo.

## 2.12.0

Trim long command output earlier without losing anything.

- **Earlier trim, nothing lost.** Output of noisy commands (build, test, install, logs) over 9000 chars (was 24000) is cut to head + tail, but the untouched original is saved to the session scratchpad (no permission prompt; grug's cache dir if there is none) and the marker says where, so Claude can Read the exact text with `offset`/`limit`. Lines that look like problems (error, fail, fatal, exception, warning, denied...) in the hidden part are kept (up to 20), so a failure in the middle is never hidden. Quality can only go up versus before: earlier, the cut part was gone.
- **Content you asked for is never cut early.** Commands whose output is the point (`cat`, `sed -n`, `grep`, `git diff/show/log`, `find`, `ls`, `jq`, `curl`...) keep the old 24000-char limit (`proxy.trimContentChars`). In this session every large Bash result was of this kind, so the early cut would have hidden code that was asked for.
- **Measured honestly.** Replayed on this session's real Bash results, the early cut alone saved 10.4% of Bash tokens, but nearly all of that was content-type output, which is now left alone. So expect well under 10% of Bash tokens on a session like this, and the real gain on build, install and test logs.

## 2.11.0

Make Claude use what grug already knows before it burns context exploring, and show (and fix) what fills the context.

- **Graph-first hints at tool time.** A `Grep` for a symbol the code graph knows now carries a note with where it is defined (`src/orders.ts L722-728`) so the next step is a ranged Read; it never blocks the search and appears once per symbol. A full `Read` of a mid-size code file (>= `graphContext.readHintBytes`, default 12 KB, where the outline is under 45% of the file) is asked once to Grep for the symbol / use the line ranges already in context and Read with `offset`/`limit` instead; repeating the Read goes through, and files Claude is editing are never asked. Toggle: `graphContext.hints`.
- **Hints point at the built-in ranged Read, not at MCP tools.** A live A/B showed why: steering Claude to `read_symbol` cost two `ToolSearch` calls to load the deferred MCP tools plus a failed Edit (Edit needs the file Read first; a ranged Read counts). Every hint, the session code map and the recall block now say "Grep, then Read with offset/limit". Measured live on an edit task (haiku, 4 grug runs vs 3 without): context 32.7k vs 47.4k tokens (-31%), cost $0.0255 vs $0.0567 (-55%), edit correct every time. This is a favourable case (one function in a 40 KB file); expect less on exploratory work.
- **Adoption is measured.** grug counts whether Claude used its tools or fell back to Read/Grep/Glob, and whether a hint was followed by a ranged read of that file (`~/.grug/adoption.json`, folded in at compaction/session end). Shown in `grug dash` ("graph-first hints") and `grug doctor`.
- **Explicit memory-first instruction.** The session brief now says: check these notes and the code map before re-exploring the repo or asking again (still: verify against the code).
- **New-task `/clear` suggestion.** When a prompt looks like a different job while the context is at least `taskBoundary.minTokens` (default 60k), grug tells you (user only) the size and cost per reply and suggests `/clear`; memory and the code map come back at session start and recall fetches what is relevant. Conservative on purpose: needs 4+ content words, no overlap with the session's recent prompts or files, no "also/now/and..." opening, 3+ earlier prompts, and not more than once per 8 prompts. On the labelled test set: 0 false alarms on 6 follow-ups, 4+ of 5 real switches caught. Toggle: `taskBoundary.enabled`.
- **What fills the context.** New `grug context [transcript]` breaks the current session's context down by kind (your messages, Claude text/thinking, tool calls, results per tool, images) since the last compaction, with the biggest single items. The size alert now says the top consumers ("Mostly: Bash results 41%, Read results 22%").
- Hook matchers now include `Grep` (pre) and `Glob` (post); run `grug update`.
- New validated settings: `graphContext.hints`, `graphContext.readHintBytes` (0 or 4000-60000), `taskBoundary.enabled|minTokens`.

## 2.10.0

Images, screenshots, PDFs and video. Measured in Claude Code 2.1: an image costs about 1 token per 880 pixels plus ~330 of overhead and is capped near 1.3 megapixels (~1.5k tokens). One image is cheap; the cost is that every image stays in the context and is re-read on each later reply (40 screenshots is ~60k tokens of context). So grug stops the repeats and offers cheaper ways in. Nothing here removes information: each rule skips a repeat of something already in context, or points at a cheaper route, and repeating the call always overrides it.

- **Duplicate-screenshot guard.** A screenshot (any MCP tool named like `*screenshot*`, or a computer-use style tool with `action: screenshot`) is skipped when it is identical to the last one and nothing changed since: no click/typing/other page-changing MCP call, no edit, no shell command. Read-only calls (snapshots, console, network) do not count as changes; a shot older than 2 minutes, or after compaction, is always allowed; ask again and it goes through. Verified live: the second identical screenshot was blocked, the one after a click was allowed.
- **One-time screenshot hint** (first screenshot per context): prefer text/DOM snapshots for state; screenshots for how it looks, once per batch of changes, cropped to what you need.
- **Duplicate image-Read guard.** Re-reading an unchanged image that is still in context is skipped once.
- **Big image files are read from a shrunken copy** (`mediaGuard.imageMaxEdge`, default 1200 px long edge, 0 = never): PNGs are resized by grug itself (pure JS, no dependencies), other formats through `sips` (macOS), ImageMagick or ffmpeg when present. The copy goes to Claude Code's session scratchpad (no permission prompt, original untouched), only for files inside the project, only on the first look in a context, and Claude is told; repeating the Read gives the full-size image. Measured live: about 350 tokens less on a 2400x1500 screenshot, and the model still read it correctly. The default of 1200 trades a little legibility for that saving; raise it (or set 0) for text-heavy screenshots.
- **PDFs, text first.** A Read of a PDF asking for more than `mediaGuard.pdfPages` (default 4) pages is pointed once at the new `pdf_text` tool (poppler's `pdftotext`, which Claude Code needs for PDF pages anyway): text pages cost a fraction of page images, and the tool lists pages with almost no text (scans, figures) to Read as images.
- **Video, frame sheets.** A Read of a video file is pointed once at `video_frames`: one contact-sheet image of up to 16 evenly spaced frames via ffmpeg, returned as an MCP image (no file Read, no prompt), costing about one image instead of one per frame.
- **`media_info`** tool: size, pages or duration, what reading it would cost, and the cheapest way in.
- **Image pile-up notice** (user only): when images in a context pass `mediaGuard.imageAlertTokens` (default 20k, then doubling) grug tells you the count, size and cost per reply, and suggests `/clear` or working from text snapshots.
- Dashboard row "media: repeats skipped/shrunk"; `grug doctor` shows the media guard and which optional helpers are installed (pdftotext, ffmpeg, sips, magick).
- The hook matchers now cover MCP tools (`Read|mcp__.*`); run `grug update` to pick them up.
- New settings (validated): `mediaGuard.enabled|dedupeScreenshots|dedupeImageReads|guidance|imageMaxEdge|pdfPages|imageAlertTokens`.

## 2.9.0

- **Recall finds paraphrases.** Prompt words with no direct hit can match through small concept groups of developer vocabulary (authentication~login, slow~latency, webhook~callback, cache~invalidate, ~30 groups) at 0.6 credit each; the relevance gate is unchanged, and unknown words invent nothing. Measured on an offline eval (`tests/recall-eval.test.ts`, corpus in `tests/recall-corpus.ts`): recall of paraphrased questions 25% → 90% on the tuning set and 50% → 60% on a hold-out written afterwards, false positives unchanged (1/16 and 0/12).
- **Long, multi-part prompts recall too.** A question followed by other instructions ("why does X expire? also tidy the docs…") used to score 0% because the extra words diluted the match. Each clause is now scored on its own as well as the whole prompt (each must clear the same gate by itself; counts are shared so it costs ~16 ms). Back to 90%/60% on compound prompts with no added noise; unrelated prompts with the same trailing instruction stay silent.
- **Cache-expiry notice.** When you return to a big session after the prompt cache expired (5 minutes, or an hour when Claude Code uses the long tier), the next reply re-writes the whole context at 1.25-2x the input price instead of reading it at 0.1x. grug tells you (user-only, never sent to Claude), with the cost, and has the handoff ready so `/clear` costs ~1k tokens instead. Only when the extra cost is at least `idleAlert.minExtraUsd` (default $0.25), once per idle gap. Toggle: `idleAlert.enabled`. Shown in `grug dash`.
- **Fix:** `grug remember <text> --dir <path>` (and `--port`, `--budget`, ...) no longer glues the flag's value onto the text.
- Verified end to end against a real Claude Code 2.1 session: hook context from SessionStart (code map) and UserPromptSubmit (recall) reaches the model.

## 2.8.0

- **Recall has a session budget.** Everything injected stays in context and is re-read every reply, so auto-recall now also has a per-session cap (`autoRecall.sessionTokens`, default 2500, reset after compaction). What is left caps each block, and the relevance bar rises as the budget fills: early prompts get generous recall, late ones only near-certain matches, and when it is spent grug goes quiet.
- **Recall tunes itself.** grug checks whether a code hint was useful: did Claude then read or edit the hinted file (built-in tools, or grug's `outline`/`read_symbol`/`read_lines`)? Scored once per session at PreCompact/SessionEnd into `~/.grug/recall-tune.json`. Hints mostly ignored raise the bar for code hints and earlier-session excerpts (up to ×1.6); hints mostly used lower it (down to ×0.8), in steps of 0.1 and only after 10 samples. `grug dash` and `grug doctor` show the hit rate and strictness.
- **Code graph stays fresh mid-session.** Files Claude edited or created are rescanned from disk when the next prompt is recalled, so a new function is findable at once; edits also trigger a debounced (45 s) background rescan (`grug warm --graph`). Deleted files are dropped instead of hinted.
- **Facts are captured as the session goes.** The Stop hook now scans only the transcript bytes not seen yet (saved offset, at most every 24 KB of growth) instead of one pass over the last 1 MB at the end, so decisions and root causes from early in a very long session are no longer lost. Handoff time still always scans. Per-session cap of 30 facts; nothing is captured twice.
- New setting `autoRecall.sessionTokens` (200-20000).

## 2.7.0

- **Auto-recall.** On every prompt grug now looks in memory, the code graph and your earlier conversations, and adds only what clearly matches (max 800 tokens, `autoRecall.maxTokens`), labelled "possibly relevant, verify before relying". Memory notes come first, then code locations, then excerpts from earlier sessions (your requests and decisions preferred). Skipped for trivial prompts ("ok", "yes", fewer than 3 content words), when nothing clears the relevance bar, or when the same item was already injected this session (reset after compaction). The current session is never searched: it is already in context. Toggle: `autoRecall.enabled`.
- **Better history search.** BM25-style scoring (rare words count more), user messages and decisions boosted, recent items slightly favored; grug's own injected blocks and harness noise are not indexed. Parsed transcripts are cached per file (size + mtime) and grown files are parsed incrementally, so big projects stay fast. A background `grug warm` refreshes caches at session start; hooks never block on a cold parse (80 ms budget).
- **Graph-first code context.** For code projects, session start injects a compact repo map (about 600 tokens, `graphContext.mapTokens`, hot files from memory rank higher) plus guidance to use `search`/`repo_map`/`outline`/`read_symbol`/`read_lines` before full-file Reads. Auto-recall also names the few files/symbols matching the prompt with line ranges (no bodies). Toggle: `graphContext.enabled`.
- **Better automatic memory.** At PreCompact/SessionEnd grug picks durable facts from the transcript by rules, no model call: decisions, root causes after failures, your standing preferences ("always/never/don't…"), and project commands that worked. Secrets are skipped. They go through the usual merge/decay, with their own cap of 60 auto facts per project (pinned notes never touched).
- **Dashboard and doctor** show auto-recall injections (count, average tokens), graph-context usage and captured facts.
- New settings validated by `grug config set`: `autoRecall.enabled|maxTokens` (100-4000), `graphContext.enabled|mapTokens` (100-3000). New command `grug warm [dir]`.

## 2.6.0

- **grug now compacts for you, automatically.** Claude Code has no way for a tool to run `/clear`, but it has its own auto-compaction; grug sets its trigger point (`autoCompactWindow` + `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, default 200k tokens instead of near the 1M limit). Right before compacting grug saves a handoff; right after, it injects it into the fresh context. Verified in a real Claude Code session: auto-compaction fired on its own, grug restored a 120-token handoff, and the answer that depended on pre-compaction content was still correct, with each later reply at ~40k tokens instead of 100k+. `grug config set autoCompact.windowTokens 0` hands control back to Claude Code; uninstall restores your previous values.
- **`history` MCP tool:** Claude searches this project's full earlier conversations (including what was compacted or cleared) and gets only the matching excerpts: user requests, decisions, errors, command output. Handoffs point Claude at it instead of guessing.
- **Subagent model routing (opt-in):** `grug config set routing.subagentModel sonnet` sets `CLAUDE_CODE_SUBAGENT_MODEL` so search/exploration subagents run on Sonnet 5.5 while your main conversation stays on Opus.
- `grug config set autoCompact.*|routing.*` applies to Claude Code immediately.
- Context alert only fires if context grows past 1.2× the compaction point (i.e. compaction isn't happening); handoff context size now counts pending tool results; debug log lines stay valid JSON.

## 2.5.0

- **Handoffs instead of `/compact`.** `/compact` sends the whole conversation to the model again to summarize it. With grug, just type `/clear` (free): grug writes a handoff from what it already recorded (goal, latest requests, open todos, where it got to, files changed/read, recent commands; no model call) and the fresh session starts from it: ~1k tokens instead of the old context. Also written at session end and on context alerts; used once, by the next session in the same project.
- **Context-size alert.** When a session's context passes 150k tokens (then 300k, 600k…), Claude Code shows you a one-line notice with the size and ~cost per reply, suggesting `/clear` with a handoff. Shown to you only, never sent to Claude.
- **Dashboard:** cost per reply and average context per reply; handoffs and alerts in "what grug did"; advice when average context is large (the biggest cost driver on real installs).
- **Config validation:** `grug config set` rejects invalid values (enums, booleans, numbers) and warns about `# comments` typed in zsh; bad values saved by older versions are repaired on load.
- New settings: `contextAlert.enabled` / `contextAlert.firstTokens`, `handoff.enabled` / `handoff.maxTokens` / `handoff.maxAgeHours`.

## 2.4.1

- Usage appears right away: `grug doctor`, `grug dash` and the background service (every 30 min) catch up on recent Claude Code transcripts in `~/.claude/projects`, so numbers don't wait for the next reply and nothing is lost if a hook times out. Offsets are shared per transcript file with the Stop hook, so nothing is counted twice.

## 2.4.0

- **Measures real usage from Claude Code session transcripts.** The Claude desktop app's Code tab manages its own API connection and never goes through grug's proxy; grug now reads each reply's exact token usage from the session transcript (via the Stop/SessionEnd/PreCompact hooks): spend, cache hits and savings show up in `grug dash` for every session. Replies are de-duplicated, only new bytes are read, and traffic the proxy already recorded is never counted twice.
- **`grug doctor --fix` removes leftovers of uninstalled tools**: hooks, status lines and MCP servers whose program no longer exists (e.g. after uninstalling caveman), with backups. Plain `grug doctor` lists them.
- Doctor reports proxied calls and transcript-measured replies separately; the "bypass" warning only fires when neither sees usage.
- Wider dashboard columns.

## 2.3.2

- `grug doctor` and the dashboard warn when Claude Code sessions run but none of their API calls reach grug's proxy (e.g. another proxy tool owns `ANTHROPIC_BASE_URL`), instead of showing all green.
- The update check ignores a cached "latest" that is older than the installed version (left by an earlier version), so updates are never hidden.

## 2.3.1

- Update check survives GitHub API rate limits (HTTP 403): falls back to the `github.com/…/releases/latest` redirect to find the newest tag and its release file. Failed checks retry after an hour, not a day.

## 2.3.0

- `grug update` now installs the newest release directly (`grug update --check` only looks).
- New-version notice at the start of every Claude Code session (shown to you only; costs no tokens), plus an update line in `grug doctor`.
- Verified: the unversioned `npx github:swaraj792725/grugbrain install` re-checks GitHub on every run and installs the newest version.

## 2.2.1

- Fix: installing via `npx` skipped creating the `grug` command, because npx's temporary copy looked like an existing install ("`grug` already on PATH (…/_npx/…)"). npx/npm temporary folders are now ignored, so `grug` is linked for real.

- Install docs lead with `npx github:swaraj792725/grugbrain install` (works without npm). Release notes show the tag, file and npm commands.
- A failed npm publish no longer marks the GitHub Release job as failed; it shows a warning and can be retried from the Actions tab.

## 2.2.0

- **Repository renamed to `swaraj792725/grugbrain`** (old `token-diet` URLs redirect). The old GitHub Packages package `@swaraj792725/token-diet` (v1) is discontinued.
- **Published on npm**: `npm install -g grugbrain && grug install` (or `npx grugbrain install`).
- `grug update` follows GitHub redirects and installs from npm when the release is there.
- The installer leaves an npm-global `grug` command alone instead of adding a second one.

## 2.1.1

- **`grug` command now lands on your PATH** after install (it only ran through `npx` before). The installer links `grug`/`grugbrain` into a writable PATH folder (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/bin`) or adds `~/.grug/bin` to `~/.zshrc`/`~/.bashrc` with a marked line. Foreign files are never overwritten; `grug uninstall` removes it all.
- `grug doctor` shows the command status and whether the upstream (e.g. a chained gateway) is reachable.

## 2.1.0

- **Test/build output summarizer**: jest, vitest, mocha, pytest, go test, cargo, TAP, rspec, phpunit and tsc output collapses to every failure (assertion, diff, code frame) plus the summary; passing noise is dropped. Runs at the source (PostToolUse) and in the proxy.
- **Re-read guard** (off by default): skips an unchanged re-read once. `grug bench` showed Claude Code ≥ 2.1 already does this natively, so it's opt-in for older versions/other clients.
- **Cache-miss detective**: the proxy names what broke the prompt cache (model switch, tool list, system prompt diff with timestamp detection, edited history, idle expiry) and how many tokens it re-wrote.
- **`grug bench`**: warm-up + alternating order so prompt-cache timing can't fake savings; first real run: quality 8/8 vs 8/8, cost −11% overall, −35% on noisy test output. A/B real Claude Code runs (grug off vs on) on generated repos with objective checks; reports quality, cost and tokens side by side.
- **Versions from GitHub**: `grug update [--install]`, daily notify-only check in the daemon, release workflow that tags, attaches the installable tarball and publishes.
- Proxy reads gzip/brotli/deflate request bodies (Claude Code can compress them).
- Cost math prices 1-hour cache writes at 2x (5-minute writes 1.25x).
- `GRUG_DISABLE=1` turns every hook into a no-op; `GRUG_DEBUG=1` logs raw hook input.
- PostToolUse replacements now match the tool's own shape (`{stdout, stderr, ...}` for Bash); verified that Claude Code applies them.
- Dashboard shows the latest bench result, cache-miss culprits and available updates.

## 2.0.0

- Rebuilt as `grugbrain`: API proxy (cache autopilot, trimming, dedupe, real usage stats, fail-open), Claude Code hooks (memory brief, recall, read guard, terse output), self-maintaining memory graph with Obsidian vault and interactive graph, MCP tools, `grug dash` TUI, safe installer.
