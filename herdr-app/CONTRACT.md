# sheprd on herdr-core: shared documents (contract v1)

The sheprd mods for the Herdr app, the `cards` CLI and Conductore share two
herdr-core documents on each machine. Read them with `doc.get` and write them
with `doc.set` (version-checked) over `hc connect` (JSON-RPC lines on
stdin/stdout), or through the `cards` CLI. A write that loses the race gets
`error.data.kind = "conflict"`: read again and retry.

Addresses: a terminal is `t7` on its own machine. Clients that see several
machines prefix the machine name (`dev/t7`) and strip it when writing to that
machine's document.

## `sheprd-cards`: the card ledger

Written by agents through `cards` (update / ask / decide / done / answers) and
by apps through `cards stage / dismiss / send`.

```json
{
  "v": 1,
  "cards": {
    "t7/SHE-12": {
      "id": "SHE-12", "terminal": "t7",
      "title": "Stripe checkout", "status": "dev", "summary": "…", "link": null,
      "questions": [
        { "n": 1, "text": "Which provider?", "options": ["Stripe", "Multibanco"],
          "recommend": 1, "state": "open", "answer": null, "asked_at": "…" }
      ],
      "decisions": [ { "text": "Use Checkout, not Elements", "at": "…" } ],
      "evidence": [ { "kind": "test", "text": "unit: 37/0", "passed": 37, "failed": 0, "label": "", "at": "…" } ],
      "done": false, "done_at": null, "dismissed": false,
      "writeback": { "ok": true, "message": "wrote SHE-12.md" },
      "created_at": "…", "updated_at": "…"
    }
  },
  "inbox": { "t7": [ { "line": "SHE-12 Q1 (Which provider?) → Stripe", "at": "…", "read": false } ] },
  "docs": { "t7": { "path": "/abs/plan.md", "line": null, "at": "…", "seq": 3 } }
}
```

- `questions[].state`: `open` → `staged` (an app chose an answer) →
  `sending` (claimed by one `cards send`) → `sent` (delivered with
  `hc send`), or `dismissed`. A failed send puts `sending` back to `staged`.
  An agent closes a question the user answered in the conversation with
  `cards answered <id> --question N [--answer TEXT]` (or `--all`): the state
  becomes `answered` (with `answered_at`, and `answer` when given). Open and
  staged questions can be closed this way; one being sent cannot.
  `replied` is a soft state a hook sets (`cards replied <id>:N ...`, only on
  `open` questions) when the user sent a chat message while the question was
  open and the agent did not close it: not live (not counted as unanswered),
  shown dim as "replied in chat". `cards answered` (or `--all`) still closes
  it, an app can `cards reopen <terminal> <id> --question N` (back to `open`,
  only from `replied`) or `dismiss` it, and staging an answer works as on an
  open one. `replied_at` records when.
  While `sending`, a question carries `claim` and `claimed_at`; a claim older
  than 120 s belongs to a send that died and may be staged and sent again
  (if that send had already typed the line, the agent gets it twice).
  Clients show `sending` as in progress and never write it themselves.
- Sending joins every staged answer of one terminal into one line, e.g.
  `SHE-12 Q1 (Which provider?) → Stripe · Q2 → "EUR only"`, delivered with
  `hc send <terminal>` and kept in `inbox` until the agent runs `cards answers`.
- `evidence` (newest 12): what the agent verified, added with `cards evidence <id>`.
  `kind: "image"` (`--image PATH`: png, jpeg, gif or webp, regular file, at most 2 MB, checked by its
  first bytes) is copied to `$SHEPRD_EVIDENCE_DIR` (default `~/.local/share/sheprd/evidence`, mode
  0700, files 0600) and stored as `file` (a bare name) + `mime` + `label`; the document never holds
  the bytes. `kind: "test"` (`--test "suite: P/F"`) keeps `text`, and `passed`/`failed` when the
  text ends in `P/F` (else `null`). `kind: "link"` (`--link URL`, http or https only) has `url` and
  `label` (default: the host). `--clear` removes them all. Images that fall off the list (or are
  cleared) are deleted from the folder. Images may hold at most 16 megapixels (read from the header; a gif checks every frame, all frames together at most 4 budgets).
  Clients open a link only when it is a plain http(s) URL (at most 2048 characters, no leading `-`, not
  localhost or a loopback, private, link-local or shared-range address) and open the parsed form:
  the ledger can be written by any process, so a stored URL is never trusted. Images are fetched at most
  a few per redraw. Apps fetch an image over the same `cards` channel as
  `cards json`: `cards evidence-image <id> <N> --terminal T` prints it as base64 (N counts from 1
  in `evidence`); it refuses anything but a stored regular image file. Show a test green when
  `failed` is 0, red when above 0, neutral when `null`; a missing image as its label.
- `dismissed` hides a card from views until its next update.
- `born` (cards and inbox entries) is the terminal's `created_ms`. When a new
  program starts in `t7` (a core restart reuses the id, or a new session), its
  first `cards` write adopts the open cards of the older `born` (their `born`
  becomes the new one, so a restarted session still sees its work) and drops
  the finished or dismissed ones, the open ones untouched for 7 days, and every
  answer in the `inbox` of the older `born` (read or not: it may answer someone
  else's question; each answer is also kept on its question).
- Cards written before `explicit` existed have no such list, so the first
  inferred write after an upgrade may overwrite a field an agent set earlier.
- `explicit` (card, optional): the fields an explicit `cards update` set. A hook's
  `cards update --inferred` fills only the other fields, never reopens a done
  card, and keeps `--inferred-question` entries (`inferred: true` on the question)
  separate from asked ones: each inferred write replaces the open inferred
  questions, `--clear-questions` drops them, an asked question is never touched.
- Pruning on every write: done cards 14 days after `done_at`; dismissed cards
  7 days and not-done cards 30 days after `updated_at`; per card all live
  questions plus the last 20 answered, the last 50 decisions; inbox entries
  after 14 days, read ones beyond the last 5. A write that hits herdr-core's
  1 MiB cap prunes hard (no done or dismissed cards, not-done cards older than
  7 days, last 5 answered questions, last 20 decisions, no read entries) and
  is retried once.

- `docs`: the latest document each terminal asked to show (`cards doc`, which
  `sheprd-doc` runs in the app). `seq` grows per request; the sidebar opens a
  sheprd-doc split for each new (`seq`, `at`) and the open pane follows it. Kept a week.

## `sheprd-view`: the sidebar layout

Written by the `sheprd-sidebar` mod; read by Conductore. Kept on the machine
the app runs on (the hub), like sheprd's `sidebar.toml`.

```json
{
  "v": 1,
  "projects": [
    { "name": "Conductore", "short": "CO", "pinned": false, "collapsed": false,
      "members": ["dev/Conductore-Mobile"], "match": ["conductore"], "note": null }
  ],
  "hidden": ["dev/w12"],
  "filter": "needs-you",
  "active_only": true,
  "other_collapsed": true,
  "density": "detailed",
  "machine_tags": { "development-central": "dev" },
  "marks": {
    "unread": ["dev/t7"],
    "kept": ["omarchy/t3"],
    "dismissed": ["dev/t9@42"],
    "marked": ["dev/t4"]
  }
}
```

- Same shape as sheprd's `[[group]]` in `sidebar.toml` (imported from it on
  first run). `members` are `machine/<space name>` (`local/` for the hub),
  optionally followed by `#<space id>`. With the id, a member names that one
  space; without it, every space with that name. The sidebar writes the id
  form, because two spaces can share a name. Readers that don't know ids
  ignore the `#…` part;
  `match` are case-insensitive substrings of a space's name or folder.
  Members win over rules; the first matching project takes the space; the
  rest go to Other. `short` is the two-letter rail tag.
- `order` on a project (optional): agent addresses in the order the user
  dragged them; agents it doesn't list follow in the spaces' order.
- `agents` on a project (optional): `machine/<hc name>` (`local` for the hub)
  of the agents whose space was moved there by hand. A space that comes back
  with a new id (relaunch, resume or bring-back in a new space, a core
  restart) goes to the one project holding one of its agents' names, before
  any name or match rule. A move takes the names out of every other project.
- `filter`: `needs-you` | `working` | `marked` | `all`.
- `active_only` and `marks.kept`: sheprd's Active view. The app's sidebar no
  longer offers it (Marked covers it) and leaves them as they are.
- `muted` on a project, `other_muted` for Other: no attention sound or desktop
  notification for its agents (the sidebar plays them, per project, instead of
  Herdr's global sounds).
- `density`: `detailed` (two lines per agent: its work, then `space · machine`)
  | `compact` (one line, the space name). Missing means `detailed`.
- `show_closed`: `true` shows closed agents (`cards closed`) as greyed rows in
  their place in the list; missing or `false` hides them. Offloaded agents
  always show.
- `machine_tags`: a short tag per machine name, shown instead of the host name.
  A machine without one gets its name's first part, cut to 3 letters when
  longer than 5 (`development-central` → `dev`); this machine gets none.
- `marks.highlighted`: the chiefs ("Mark as chief"): a coloured bar and tint on
  the row, no filter or order. Each entry names an agent as `machine/hc name`
  (`local` for this machine) when it has an hc name, else by its address;
  older documents hold addresses only. Missing means none.
- `marks.team`: `{ member: chief }`, both named as in `marks.highlighted`: the
  agents the user put in a chief's team. The sidebar draws a member under its
  chief, in the chief's project, whatever project its own space is in. An
  agent is in one team at most and a chief is in none; an entry whose chief is
  no longer marked means nothing. Being a chief is not being `marked`: in a
  filtered view a shown chief's fold opens its whole team, and folded it still
  shows the members in that filter. Missing means no teams.
- Terminal labels `sheprd.<host>.project` (`-`: Other on purpose) and
  `sheprd.<host>.chief`, `<host>` being the stamping sidebar's hostname
  (lowercase, other characters as `-`): the sidebar stamps every live agent
  with where it shows it, clears one only on a move, leaving a team or
  unmarking a chief, and reads its own back for an agent the document does
  not place: a space opened again with a new id, a relaunch in
  its own space. `cards resume`/`bring-back` copy all labels and the `team` CLI
  copies `sheprd.*` on a relaunch; it also sets `sheprd.team`, and an unplaced
  agent joins a placed teammate's project.
- Marks follow sheprd's: `unread` clears on focus; `dismissed` is
  `<address>@<seq>` and lapses when the agent's `seq` moves on; `kept` stays in
  the active view; `marked` is the user's own flag on an agent (★), shown by the
  `marked` filter. The sidebar marks an agent it sees for the first time while
  the filter is `marked`, so a new agent stays in view. Older documents may
  lack `marked`: read it as empty.
- An agent "needs you" when blocked, done, or unread; a working agent with a
  staged-but-unsent answer also counts.
 Apps fetch an image over the same `cards` channel as
  `cards json`: `cards evidence-image <id> <N> --terminal T` prints it as base64 (N counts from 1
  in `evidence`); it refuses anything but a stored regular image file. Show a test green when
  `failed` is 0, red when above 0, neutral when `null`; a missing image as its label.
- `dismissed` hides a card from views until its next update.
- `born` (cards and inbox entries) is the terminal's `created_ms`. When a new
  program starts in `t7` (a core restart reuses the id, or a new session), its
  first `cards` write adopts the open cards of the older `born` (their `born`
  becomes the new one, so a restarted session still sees its work) and drops
  the finished or dismissed ones, the open ones untouched for 7 days, and every
  answer in the `inbox` of the older `born` (read or not: it may answer someone
  else's question; each answer is also kept on its question).
- Cards written before `explicit` existed have no such list, so the first
  inferred write after an upgrade may overwrite a field an agent set earlier.
- `explicit` (card, optional): the fields an explicit `cards update` set. A hook's
  `cards update --inferred` fills only the other fields, never reopens a done
  card, and keeps `--inferred-question` entries (`inferred: true` on the question)
  separate from asked ones: each inferred write replaces the open inferred
  questions, `--clear-questions` drops them, an asked question is never touched.
- Pruning on every write: done cards 14 days after `done_at`; dismissed cards
  7 days and not-done cards 30 days after `updated_at`; per card all live
  questions plus the last 20 answered, the last 50 decisions; inbox entries
  after 14 days, read ones beyond the last 5. A write that hits herdr-core's
  1 MiB cap prunes hard (no done or dismissed cards, not-done cards older than
  7 days, last 5 answered questions, last 20 decisions, no read entries) and
  is retried once.

## `sheprd-view`: the sidebar layout

Written by the `sheprd-sidebar` mod; read by Conductore. Kept on the machine
the app runs on (the hub), like sheprd's `sidebar.toml`.

```json
{
  "v": 1,
  "projects": [
    { "name": "Conductore", "short": "CO", "pinned": false, "collapsed": false,
      "members": ["dev/Conductore-Mobile"], "match": ["conductore"], "note": null }
  ],
  "hidden": ["dev/w12"],
  "filter": "needs-you",
  "active_only": true,
  "other_collapsed": true,
  "density": "detailed",
  "machine_tags": { "development-central": "dev" },
  "marks": {
    "unread": ["dev/t7"],
    "kept": ["omarchy/t3"],
    "dismissed": ["dev/t9@42"],
    "marked": ["dev/t4"]
  }
}
```

- Same shape as sheprd's `[[group]]` in `sidebar.toml` (imported from it on
  first run). `members` are `machine/<space name>` (`local/` for the hub),
  optionally followed by `#<space id>`. With the id, a member names that one
  space; without it, every space with that name. The sidebar writes the id
  form, because two spaces can share a name. Readers that don't know ids
  ignore the `#…` part;
  `match` are case-insensitive substrings of a space's name or folder.
  Members win over rules; the first matching project takes the space; the
  rest go to Other. `short` is the two-letter rail tag.
- `order` on a project (optional): agent addresses in the order the user
  dragged them; agents it doesn't list follow in the spaces' order.
- `agents` on a project (optional): `machine/<hc name>` (`local` for the hub)
  of the agents whose space was moved there by hand. A space that comes back
  with a new id (relaunch, resume or bring-back in a new space, a core
  restart) goes to the one project holding one of its agents' names, before
  any name or match rule. A move takes the names out of every other project.
- `filter`: `needs-you` | `working` | `marked` | `all`.
- `active_only` and `marks.kept`: sheprd's Active view. The app's sidebar no
  longer offers it (Marked covers it) and leaves them as they are.
- `muted` on a project, `other_muted` for Other: no attention sound or desktop
  notification for its agents (the sidebar plays them, per project, instead of
  Herdr's global sounds).
- `density`: `detailed` (two lines per agent: its work, then `space · machine`)
  | `compact` (one line, the space name). Missing means `detailed`.
- `show_closed`: `true` shows closed agents (`cards closed`) as greyed rows in
  their place in the list; missing or `false` hides them. Offloaded agents
  always show.
- `machine_tags`: a short tag per machine name, shown instead of the host name.
  A machine without one gets its name's first part, cut to 3 letters when
  longer than 5 (`development-central` → `dev`); this machine gets none.
- `marks.highlighted`: the chiefs ("Mark as chief"): a coloured bar and tint on
  the row, no filter or order. Each entry names an agent as `machine/hc name`
  (`local` for this machine) when it has an hc name, else by its address;
  older documents hold addresses only. Missing means none.
- `marks.team`: `{ member: chief }`, both named as in `marks.highlighted`: the
  agents the user put in a chief's team. The sidebar draws a member under its
  chief, in the chief's project, whatever project its own space is in. An
  agent is in one team at most and a chief is in none; an entry whose chief is
  no longer marked means nothing. Being a chief is not being `marked`: in a
  filtered view a shown chief's fold opens its whole team, and folded it still
  shows the members in that filter. Missing means no teams.
- Terminal labels `sheprd.<host>.project` (`-`: Other on purpose) and
  `sheprd.<host>.chief`, `<host>` being the stamping sidebar's hostname
  (lowercase, other characters as `-`): the sidebar stamps every live agent
  with where it shows it, clears one only on a move, leaving a team or
  unmarking a chief, and reads its own back for an agent the document does
  not place: a space opened again with a new id, a relaunch in
  its own space. `cards resume`/`bring-back` copy all labels and the `team` CLI
  copies `sheprd.*` on a relaunch; it also sets `sheprd.team`, and an unplaced
  agent joins a placed teammate's project.
- Marks follow sheprd's: `unread` clears on focus; `dismissed` is
  `<address>@<seq>` and lapses when the agent's `seq` moves on; `kept` stays in
  the active view; `marked` is the user's own flag on an agent (★), shown by the
  `marked` filter. The sidebar marks an agent it sees for the first time while
  the filter is `marked`, so a new agent stays in view. Older documents may
  lack `marked`: read it as empty.
- An agent "needs you" when blocked, done, or unread; a working agent with a
  staged-but-unsent answer also counts.

## `schedules`: cron entries and timers (read-only)

Not a herdr-core document: `herdr-app/bin/schedules` (installed to
`~/.local/bin/schedules`, also with `--cards-only`) prints one JSON object on
stdout. Its only write is `~/.cache/sheprd/schedules-seen.json` (or under
`$XDG_CACHE_HOME`): when each crontab entry was first seen, keyed by a hash of
the entry, no command text. The `sheprd-schedules` window runs it on each
machine with `exec(…, { on })`, when it opens and every 5 minutes while open.
It needs only python3 (`ssh host 'python3 -' < schedules` works too).

Sources: `crontab -l` (the user it runs as), other users' spool files under
`/var/spool/cron` when readable (as root), `/etc/crontab`, `/etc/cron.d/*`
(names cron runs: letters, digits, `-`, `_`), and `systemctl list-timers --all`
(JSON, else text) plus `systemctl show` for system and `--user` timers.
Commented-out entries are not jobs.

```json
{
  "v": 1, "host": "development-central", "user": "root", "now": 1798379926,
  "tz": "WET", "utc_offset": 0,
  "jobs": [
    { "id": "cron:crontab -l:4", "kind": "cron", "scope": "crontab",
      "source": "crontab -l", "line": 4, "user": "root",
      "system": false, "package": null,
      "what": "nightly db backup", "what_from": "tag", "comment": null,
      "program": "db-backup",
      "schedule": "0 3 * * *", "every": "daily 03:00", "interval_s": 86400,
      "next": 1798426800, "last": 1798340401, "due": 1798340400, "last_known": true,
      "result": null, "exit_code": null,
      "card": "HZ-123", "agent": "infra-ops", "tagged": true,
      "missed": false, "failed": false },
    { "id": "timer:user:cockpit-backup.timer", "kind": "timer", "scope": "user",
      "source": "/home/a/.config/systemd/user/cockpit-backup.timer",
      "unit": "cockpit-backup.timer", "service": "cockpit-backup.service",
      "user": "a", "system": false, "package": null,
      "what": "Daily off-site snapshot of Cockpit", "what_from": "description",
      "description": "Daily off-site snapshot of Cockpit", "program": "cockpit-backup.sh",
      "schedule": "*-*-* 13:00:00", "every": "daily 13:00", "interval_s": 86400,
      "next": 1798462800, "last": 1798376400, "due": 1798376400, "last_known": true,
      "result": "failed", "result_text": "exit-code", "exit_code": 1, "active": "active",
      "card": null, "agent": null, "tagged": false, "missed": false, "failed": true }
  ],
  "errors": []
}
```

- Times are unix seconds (`next`/`last` null when unknown). `every` is the
  schedule in plain words in the machine's own time zone (`tz`,
  `utc_offset`), or the expression itself when it has no simple wording.
  `interval_s` is the longest gap between upcoming runs (informational).
- `what`, in this order: the tag's `what`, a cron comment line right above
  the entry (its first clause; `#Ansible: name` gives `name`), the unit's (or
  service's) Description, the program. `what_from` says which:
  `tag` | `comment` | `description` | `program` | `unit`.
- `program`: what the job runs, as a name only: the first program's basename,
  or for an interpreter or wrapper (sh, bash, python3, node, env, sudo,
  setpriv, nice, ionice, timeout, flock, a leading `cd …&&`) the script or
  program after it (`python3 /opt/x/check.py --k v` → `check.py`); `curl` and
  `wget` add the URL's host (`curl -u a:b https://h/p` → `curl h`). For a
  timer, from its service's ExecStart. Commands and their arguments are never
  in the JSON.
- `system`: the operating system's own job, hidden by default. A unit file
  under `/usr/lib`, `/lib` or `/usr/share`, or under `/etc` and owned by a
  package; a `cron.d` file a package owns (`dpkg -S`, else `pacman -Qo`, else
  `rpm -qf`; a known list of distribution names when there is none); an
  `/etc/crontab` line that runs `run-parts`. `package` names the owner.
- `result` (timers): `ok` (the service exited 0 since the manager started),
  `failed` (its Result is not `success`, or it is in the failed state;
  `exit_code` and `result_text` say how), `running`, or null (no run since
  the manager started; `last` may still be known). Cron has no result: cron
  does not log exit codes. Its `last` comes from cron's journal
  (`CRON[…]: (user) CMD (command)`, the last 50 hours) when `journalctl` can
  read it (`last_known`).
- `due`: the last time the job should have run: the latest scheduled time at
  least a grace period ago (cron 3 min; timers 15 min plus their
  RandomizedDelaySec and AccuracySec) and after the job could have run (boot;
  for cron, when the entry was first seen, which on the collector's first run
  is its file's last change; for a timer, its start or its unit file's change;
  for a cron job never seen in the journal, the start of the 50-hour window). Cron uses its own
  evaluator; a timer's calendar is turned into the same form (no year, no `~`,
  only this machine's time zone) and `OnUnitActiveSec`-style timers use
  `last` + the period. null when none was due or it can't be told.
- `missed`: a run was `due` and no run at or after it (within a minute) was
  seen. Never for inactive timers, nor when `last_known` is false. Cron's
  journal commands are compared with whitespace collapsed.
- `failed` is `result == "failed"`. Clients show failed rows red, missed rows
  amber, and put both first.
- `errors`: sources that could not be read (one line each); the rest still come.
- Secrets: arguments never leave the machine (see `program`). As a second net,
  `what`, `program`, `comment`, `description` and `agent` are masked by the
  collector (`…`): `password`/`passwd`/`pwd`/`secret`/`token` followed by a
  value (after `:`, `=` or "is", or one with digits or symbols), `NAME=value`
  anywhere (NAME stays), `-p<password>`, `--password`/`--token`/`--secret…`/
  `--api-key` with `=` or a space, `user:password@` in URLs,
  `Authorization`/`Cookie`/`X-…-Key|Token` header values, `Bearer|Basic|Token
  <x>`, Kuma's `/api/push/<token>`, and 24+ character blobs of letters and
  digits (hex, base64).

### The tag: who made a job

```
# sheprd: card=HZ-123 agent=infra-ops what="nightly db backup"
0 3 * * * /usr/local/bin/db-backup
```

- Cron: a comment line `# sheprd: key=value …` in the comment block right
  above the entry (no blank line between). Values with spaces are quoted.
- systemd: in the `[Unit]` section of the timer or its service (the timer
  wins; drop-ins count), which systemd ignores:
  `X-Sheprd-Card=HZ-123`, `X-Sheprd-Agent=infra-ops`, `X-Sheprd-What=nightly db backup`.
- Keys: `card` (a board card id, `^[A-Z][A-Z0-9]*-\d+$`, upper-cased; anything
  else is kept as `card_raw` and not linked), `agent` (its hc name), `what`
  (plain words). Any one of `card`/`agent` makes the job `tagged`; clients
  show the rest as "untagged" and link a card to
  `https://projectstasks.outsmartis.dev/tasks/<card>`.
