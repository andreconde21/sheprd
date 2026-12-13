// sheprd's leader key for the Herdr app, which has no prefix keys: ctrl+space
// (keys.json: "ctrl-space": "mod.open:sheprd-leader") opens this, and the next
// key runs the same action as sheprd's prefix+<key>. Esc or any other key closes.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, theme, props, closeOverlay, layout, shared, setShared, window, focused, agents, exec, notify } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sheprd layout's sidebar goes to its rail and back (as sheprd-chrome does);
// another layout's sidebar just hides.
function toggleSidebar() {
  const sidebar = /** @type {any} */ (find(layout(), "sidebar"));
  if (!sidebar) return;
  if (shared("layout") !== "sheprd") return run("layout.toggle", { id: "sidebar" });
  const narrow = (sidebar.size?.px ?? Infinity) < 160;
  if (!narrow) setShared("sidebar.width", sidebar.size?.px);
  setShared("sidebar.collapsed", !narrow);
  run("layout.resize", { id: "sidebar", px: narrow ? (shared("sidebar.width") ?? 300) : window()?.platform === "macos" ? 76 : 44 });
}

// ★ on the focused agent, through the same shared view and `cards view-set`
// the sidebar uses (marks.marked, CONTRACT.md).
function toggleMark() {
  const address = focused()?.agent;
  if (!address) return;
  const view = /** @type {any} */ (shared("sheprd.view") ?? {});
  const m = { unread: [], kept: [], dismissed: [], marked: [], ...(view.marks ?? {}) };
  const marked = m.marked.includes(address) ? m.marked.filter((a) => a !== address) : [...m.marked, address];
  const marks = { ...m, marked };
  setShared("sheprd.view", { ...view, marks });
  exec("cards", ["view-set", JSON.stringify({ marks })]).catch(() => {});
}

// The Work panel (sheprd-panel) open, or closed when it's what shows.
function toggleWork() {
  const root = layout();
  const panel = /** @type {any} */ (find(root, "panel")), body = /** @type {any} */ (find(root, "panel-body"));
  if (!panel) return;
  if (!panel.hidden && body?.active === "sheprd-panel") return run("layout.hide", { id: "panel" });
  run("layout.select", { stack: "panel-body", child: "sheprd-panel" });
  run("layout.show", { id: "panel" });
}

// The next agent that needs you (blocked or done), after the focused one.
function nextNeedingYou() {
  const list = agents();
  const waiting = list.filter((a) => a.status === "blocked" || a.status === "done");
  if (!waiting.length) return;
  const at = list.findIndex((a) => a.focused);
  const next = waiting.find((a) => list.indexOf(a) > at) ?? waiting[0];
  run("pane.focus", { pane: next.pane });
}

// Offload / resume the focused agent: the sidebar takes the request (it asks
// first when the agent is working, and knows where an offloaded one was).
function requestSidebar(kind) {
  const f = focused();
  const address = kind === "offload" ? f?.agent : f?.agent ?? f?.terminal;
  if (address) setShared("sheprd.request", { [kind]: address, at: Date.now() });
}

// A canned reply typed into the focused agent, as if sent from its prompt.
function reply(text) {
  const address = focused()?.agent;
  if (address) exec("hc", ["send", address, "--", text]).catch(() => {});
}

// The clipboard's text: the app's own clipboard when the mod may read it, else
// the system tool (a double-click in a terminal copies the word on release).
async function clipboardText(cx) {
  try {
    const text = cx?.read_from_clipboard?.();
    if (typeof text === "string" && text.trim()) return text;
  } catch {
    // not granted to mods: ask the system
  }
  const tools = window()?.platform === "macos" ? [["pbpaste", []]] : [["wl-paste", ["-n"]], ["xclip", ["-o", "-selection", "clipboard"]]];
  for (const [cmd, args] of tools) {
    try {
      const r = await exec(cmd, args);
      if (r.code === 0 && r.stdout.trim()) return r.stdout;
    } catch {
      // next tool
    }
  }
  return "";
}

// A file path in copied text: `src/x.ts:42`, `(/root/a.md)`, "~/notes.md" or
// `Read(/root/a.md)`. The first token that looks like a path, without its
// quotes and trailing punctuation; `:line[:col]` comes back as the line.
function pathIn(text) {
  const tokens = (text.split("\n")[0].match(/[\w~.@+\-/]+(?::\d+(?::\d+)?)?/g) ?? []).map((x) => x.replace(/[.,;:]+$/, ""));
  const tok = tokens.find((x) => x.includes("/")) ?? tokens.find((x) => /\.[A-Za-z0-9]{1,8}(:\d+)*$/.test(x));
  if (!tok) return null;
  const m = tok.match(/^(.*?)(?::(\d+)(?::\d+)?)?$/);
  return m && m[1] ? { path: m[1], line: m[2] ? Number(m[2]) : null } : null;
}

// Resolves [path] on the terminal's machine: absolute, ~/…, or relative to the
// terminal's folder, then to that folder's git root. Prints the real path.
const RESOLVE = 'p=$2; case $p in "~/"*) p="$HOME/${p#??}";; esac; ' +
  'case $p in /*) ;; *) cd "$1" 2>/dev/null || exit 1; [ -e "$p" ] || cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)";; esac; ' +
  '[ -f "$p" ] && realpath -- "$p"';

// ctrl+space l: the path in the clipboard (double-click it in a terminal
// first) opens beside the focused terminal with the sheprd-doc viewer,
// read from that terminal's machine.
async function openCopiedPath(cx) {
  const f = focused();
  const found = pathIn(await clipboardText(cx));
  if (!found) return notify({ title: "No file path copied", body: "Double-click a path in the terminal, then ctrl+space l.", level: "info" });
  const address = f?.terminal ?? "";
  const i = address.indexOf("/");
  const on = i < 0 ? null : address.slice(0, i);
  let real = "";
  try {
    const r = await exec("sh", ["-c", RESOLVE, "sh", f?.cwd ?? ".", found.path], { on });
    real = r.code === 0 ? r.stdout.trim().split("\n")[0] : "";
  } catch {
    real = "";
  }
  if (!real) return notify({ title: `Not a file${on ? ` on ${on}` : ""}`, body: found.path, level: "warning" });
  run("pane.split", { direction: "right", pane: f?.pane ?? undefined, mod: "sheprd-doc", props: { file: { path: real, on, line: found.line } } });
}

// key (shifted letters in capitals) -> [label, action], grouped as shown.
/** @type {[string, [string, string, (() => unknown) | null][]][]} */
const GROUPS = [
  ["Tabs", [
    ["c", "new tab", () => run("tab.new")],
    ["r", "rename tab", () => run("tab.rename")],
    ["k", "close tab", () => run("tab.close")],
    ["n", "next tab", () => run("tab.next")],
    ["p", "previous tab", () => run("tab.prev")],
    ["1-9", "tab N", null],
  ]],
  ["Spaces", [
    ["C", "new space", () => run("space.new")],
    ["R", "rename space", () => run("space.rename")],
    ["K", "close space", () => run("space.close")],
    ["N", "next space", () => run("space.next")],
    ["P", "previous space", () => run("space.prev")],
  ]],
  ["Panes", [
    ["h", "split right", () => run("pane.split", { direction: "right" })],
    ["v", "split down", () => run("pane.split", { direction: "down" })],
    ["x", "close pane", () => run("pane.close")],
    ["z", "zoom pane", () => run("pane.zoom")],
  ]],
  ["Agents and app", [
    ["u", "next needing you", nextNeedingYou],
    ["m", "mark / unmark ★", toggleMark],
    ["O", "offload agent (keeps its row)", () => requestSidebar("offload")],
    ["Y", "resume offloaded agent", () => requestSidebar("resume")],
    ["w", "Work panel", toggleWork],
    ["d", "agent work / codes", () => setShared("sheprd.info", !shared("sheprd.info"))],
    ["a", "next agent", () => run("agent.next")],
    ["A", "previous agent", () => run("agent.prev")],
    ["g", "go to (picker)", () => run("mod.open", { name: "picker" })],
    ["f", "go to (picker)", () => run("mod.open", { name: "picker" })],
    ["b", "sidebar", toggleSidebar],
    ["s", "settings", () => run("app.settings")],
    ["l", "open copied file path", null],
    ["?", "help", () => run("app.help")],
  ]],
  ["Quick replies", [
    ["e", "\"continue\"", () => reply("continue")],
    ["i", "\"status?\"", () => reply("status? three lines: done, running, waiting on me")],
    ["o", "\"commit and push\"", () => reply("commit and push")],
  ]],
];
const ACTIONS = new Map(GROUPS.flatMap(([, keys]) => keys.filter(([, , act]) => act).map(([k, , act]) => [k, act])));

export default class SheprdLeader extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    const close = () => closeOverlay(props()?.overlay);
    const entry = ([k, label, _act]) => h_flex().h(22).gap(10).items_center()
      .child(div().w(34).flex_none().px(5).h(18).rounded(4).bg(t.raised).text_size(11).font_semibold().text_color(t.foreground).flex().items_center().justify_center().child(k))
      .child(div().text_size(12).text_color(t.muted).child(label));
    return v_flex().id("sheprd-leader").size_full().min_h(0).p(12).gap(2).bg(t.popover).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        let key = e.key;
        if (key.length === 1 && e.modifiers.shift) key = key === "/" ? "?" : key.toUpperCase();
        // Open path: the popup stays until it's done (closing it ends its tasks).
        if (key === "l") return cx.spawn(async (cx) => { try { await openCopiedPath(cx); } finally { close(); } });
        close();
        if (/^[1-9]$/.test(key)) return run("tab.select", { index: Number(key) });
        ACTIONS.get(key)?.();
      })
      .child(div().pb(4).flex_none().text_size(11.5).text_color(t.dim).child("ctrl+space, then a key (Esc closes)"))
      // Two columns (tabs and spaces | panes, agents and app) so it fits without
      // scrolling; it still scrolls if the window is too short.
      .child(h_flex().id("leader-keys").flex_1().min_h(0).gap(18).items_start().overflow_y_scrollbar()
        .children([GROUPS.slice(0, 2), GROUPS.slice(2)].map((col) => v_flex().flex_1().min_w(0).gap(2)
          .children(col.flatMap(([title, keys]) => [
            div().pt(6).text_size(10.5).font_medium().text_color(t.dim).child(title),
            ...keys.filter(([k], i, all) => !(k === "f" && all.some(([x]) => x === "g"))).map(entry),
          ])))));
  }
}
