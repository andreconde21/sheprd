# sheprd for the Herdr app

sheprd's sidebar, work panel and card ledger, rebuilt for the Herdr desktop app
(herdr-app + herdr-core `hc`) as mods and one small CLI. Nothing here patches
Herdr: it survives Herdr updates.

| Piece | What it does |
|---|---|
| `mods/sheprd-sidebar` | Every agent on every machine in one list, grouped by project across machines, filter Needs you / Working / Marked / All, ★ marks, right-click: mark, highlight (a coloured bar; in a project, the other agents fold under its highlighted ones, its chiefs of staff, behind "N agents · M need you"), mark read, move a space to a project, new project, hide. Plays the attention sound when an agent turns blocked or done, and a desktop notification when the app isn't in front; drag a project header onto another project, or right-click it, to reorder; drag an agent onto a project to move its space there, or onto another agent of its project to reorder; right-click also mutes it; right-click an agent > Close, keep for later (it is asked to save its notes, then ended: no memory used) and it stays in its place in the list, greyed and marked "closed", with every agent whose terminal went away any other way (tab closed, killed, crashed), until you delete it; the header's show-closed button (a box) shows or hides those rows, remembered; Bring back resumes the same Claude session with the same hc name in its old space, or in a new space in its project; hover an agent for its details; agents show their hc name when they have one; hold Shift over the list (or ctrl+space d to switch it on) to show each agent's current card summary and terminal code (t1d) instead (turn Herdr's own sounds off in Settings so you don't hear both). Collapsed (the sidebar button, or under 160 px): a rail of project tags with their most urgent status and a needs-you count, and a dot per agent. |
| `mods/sheprd-panel` | The focused agent's cards: summary first, then its latest decisions, then open questions with answer buttons (★ = recommended, ✎ = your own text) and Send; its last output folded below. Inbox: every agent's open questions with their context. Click a card id to read the card. |
| `mods/sheprd-messages` | Messages: what agents sent each other with `hc send`. `hc-inbox` delivers those in the background (nothing typed into the prompt, one line in the agent's transcript), and this panel is where you read them: the focused agent's, or All (every agent on every machine, newest first, unread count). Click a name to focus that agent. The header switch turns background delivery off (typed into prompts, as before) or on, on every machine. |
| `mods/sheprd-doc` | A document an agent wrote for you (`sheprd-doc <file>`), rendered as markdown in a split right of that agent, opened by the sidebar. It re-reads the file as it changes, the agent's next document replaces it while the split is open, and Edit opens it in your editor below. |
| `mods/sheprd-chrome` | The sidebar's header: Herdr's own with the sheprd name and mark, with Search, Settings, Schedules, detailed/compact rows and Add machine as icons next to the sidebar toggle; icons drop out as the sidebar narrows instead of being cut. No footer. |
| `mods/sheprd-schedules` | Schedules (the clock in the sidebar header): every cron entry and systemd timer on each machine, read-only. A row per job: what it does, its schedule in words, next run, last run and result (red when it failed, amber "missed" when its last scheduled run did not happen; only the program name is shown, never arguments), and the card (a link to the board) and agent from its `sheprd:` tag, else "untagged". The operating system's own jobs are hidden until "show system jobs". Refreshed on open and every 5 min while open. |
| `mods/sheprd-tabs` | Herdr's tab bar with two more panel buttons, **Work** (the sheprd panel) and **Messages**, next to Files and Changes. A space opens with Work until you choose another panel or close it. |
| `mods/sheprd-leader` | sheprd's prefix key, which Herdr doesn't have: ctrl+space opens a key list and the next key runs sheprd's `prefix+<key>` action (c new tab, x close pane, z zoom, n/p tabs, N/P spaces, a next agent, d agent work and codes, g go to, b sidebar, s settings, l open the file path you copied (double-click it in a terminal) beside that terminal, ?). `install.sh` binds ctrl+space in `keys.json` unless it's already bound. |
| `layouts/sheprd.json` | Herdr's main layout with the sidebar on the left and the panel on the right (Files and Changes stay in the panel stack). |
| `bin/hc-inbox`, `bin/hc` | Background delivery of agent messages: the `hc` wrapper sends a plain `hc send` to a Claude agent's inbox, and an asyncRewake Stop/SessionStart hook wakes the agent with it. Installed with the CLI (also `--cards-only`). |
| `bin/schedules` | The Schedules window's collector: prints every crontab entry (`crontab -l`, other users' spool files when readable, `/etc/crontab`, `/etc/cron.d`) and systemd timer (system and `--user`) as JSON. Read-only. Installed with the CLI (also `--cards-only`). |
| `bin/cards` | The card ledger CLI agents use (`cards update/ask/decide/done/answers/list`, same arguments as `sheprd card`), plus the commands the mods call. |
| `CONTRACT.md` | The two herdr-core documents (`sheprd-cards`, `sheprd-view`) shared with Conductore. |

## Install

On the computer that runs the app:

```sh
./install.sh            # cards + mods + layout, copied; --link symlinks them to edit from this checkout
```

Use the default copy install. `--link` (symlinks into this checkout, for editing
mods) leaves images loaded with `image()` blank, such as the sheprd mark in the
header: Herdr's image loader doesn't follow symlinks. Icons drawn with `svg()`
are fine.

On every server the app reaches over SSH (where agents run), only the CLI:

```sh
./install.sh --cards-only
```

herdr-core started over SSH often has a minimal PATH without `~/.local/bin`. The installer
therefore also links `cards` into `/usr/local/bin` when that is writable; where it is not, the
panel and sidebar fall back to `~/.local/bin/cards`, and show "cards not available on <machine>"
when neither works.

Then switch layouts with ctrl-shift-l, or `herdr-app do layout.switch '{"name":"sheprd"}'`.

`cards` needs python3 (3.11+) and `hc` on the same machine. The sidebar imports
your sheprd projects from `~/.config/herdr/sidebar.toml` the first time it
runs (marks are not imported: they name sheprd's pane ids).

## Agents

The `sheprd-card` skill covers it: inside the Herdr app (`$HC_TERMINAL_ID`
set), agents run `cards …` instead of `sheprd card …`. `cards done` writes the
card back to its task file with the same `[ledger.writeback]` section of
`~/.config/herdr/config.toml` that sheprd uses.

## Closed agents

The Claude hook runs `cards seen` (detached, at most every 10 minutes per session), which keeps one
small file per agent in `~/.local/state/sheprd/agents/` on that agent's machine: hc address and name,
labels (`herdr.space`/`herdr.tab`: its place in the app), folder, command and Claude session. Files,
not a herdr-core document: they survive core restarts and cost nothing per turn. A record whose
terminal is gone, or now runs something else, is listed by `cards closed`; `cards close <t> --save`
ends one on purpose, `cards bring-back <key>` runs `claude --resume <session>` in a new terminal with
the old name and labels (a new tab in the old space; a space that is gone comes back as a new one,
and the sidebar moves it into its project and renames the tab), `cards forget <key>` drops it.
A session resumed elsewhere (`team relaunch`) drops its old record by itself. Agents that are not
Claude run their command again in the same folder.

In the sidebar a closed agent sits where it was, like an offloaded one: under its project, in its
space (at the end of the project when the space is gone), greyed, "closed" and when, counted in no
filter. They show only in All: never in Marked, Needs you or Working (an offloaded row also shows in
Marked when marked), not in a hidden space or a folded project. The header's show-closed button (the box
icon; `show_closed` in the view, remembered; needs this `cards` on the app's machine) shows or hides
the closed rows; offloaded rows always show. When ids were reused, the agent that closed last keeps
its address. ↺ on a row brings it back, a click opens the end of its
conversation (`cards preview <key>`: the last messages you and Claude wrote, no tool output, read
from the transcript on its machine) with a big Bring back (Enter) and Delete.
`cards import-sessions --days 14 [--write]` adds past interactive sessions that run nowhere, one per
agent (its title, else its first prompt; the newest session), shown as "from history".
A space Herdr recreates with a new id goes back to its project when only one project knew that name.

## Offloaded agents

Offload ends an agent's Claude process to free its memory and keeps its row where it was: right-click
a Claude row > Offload, or ctrl+space O on the focused agent (it asks first when the agent is working
or waiting on you). The row stays in place, greyed and marked "offloaded", counted in no filter; a
click shows what it last said and its last screen lines, saved when it was offloaded, and a big
Resume (Enter; also ctrl+space Y on its pane, or the row's menu). Offload ends Claude cleanly, then
its terminal, so its tab goes too; Resume starts a login shell in a new tab of its space with its hc
name and tab name, and types `claude --resume <session>` there (a login shell, so dev's
mise-installed claude is found). `cards offload --keep-shell` keeps the terminal's shell and tab
instead, and Resume then types into that shell. Offload is the one way to put a Claude agent away:
the menu's "Close, keep for later" is only for other terminals.

The same from any shell, so team chiefs can offload their own lanes: `cards offload <t|name>
[--force] [--save]`, `cards resume <t|name>`, `cards offloaded`. The record lives with the closed ones
(`~/.local/state/sheprd/agents/`, on the agent's machine), so offloaded rows survive app and core
restarts; `cards closed --json` lists them apart (without their saved text, which `cards preview`
reads on demand).

## Not (yet) like sheprd

- Write-back covers status, decisions and the Done line; sheprd's
  `on_card_done` hook is not ported.
- The sidebar has no per-project notification setting.
- Cards refresh every 5 s (herdr-core has no doc events through `exec`).

The panel has two tabs: This agent (its cards, done ones hidden) and Inbox (every open question,
oldest first, each with the agent's hc name, project, space and machine, and per card its id,
title and latest summary; a long question folds behind "more"). A ticket id (HZ-018) in the
panel or on a sidebar row opens the card in a reader, through the `[[refs]]` sources of sheprd's
`~/.config/herdr/sheprd-refs.toml` (pattern and command, e.g. `pt-show {id}`); only an id that
matches a source's whole pattern is run. Evidence images are shown as thumbnails drawn from a `data:` URI; where the
app's `image()` does not accept one, the label shows instead.

Answers typed in the chat: when you send a message while a terminal has open questions, the hook
reminds the agent of them (and the `cards answered` command), and at the end of its turn the
questions still open are marked "replied in chat" and shown dim. The hook cannot tell whether your
message was about them, so an unrelated message dims them too; use Reopen on the question to bring
it back, or Dismiss to drop it. The hook gives `cards` 1.5 seconds and, after a timeout, skips it
for 5 minutes.
