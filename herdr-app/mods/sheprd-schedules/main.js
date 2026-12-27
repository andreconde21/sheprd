// sheprd's Schedules window: every cron entry and systemd timer on each machine
// the app sees (this one and the ones reached through herdr-core), read-only.
// One section per machine; a row per job: what it does, its schedule in words,
// next run, last run and result (red when it failed, amber "missed" when it has
// missed its last scheduled run), and the card and agent from its
// `sheprd:` tag (herdr-app/CONTRACT.md). The operating system's own jobs stay
// hidden until "show system jobs" is on.
// Data: `schedules` (herdr-app/bin/schedules) on each machine, when the window
// opens and every 5 minutes while it is open. Opened by the clock in sheprd-chrome.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { machines, theme, exec, props, closeOverlay, checking, window } from "herdr";

const EVERY_MS = 5 * 60 * 1000;
const CARD = /^[A-Z][A-Z0-9]*-\d+$/;
const BOARD = "https://projectstasks.outsmartis.dev/tasks/";

const stored = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* not remembered */ } };

// The collector lives in ~/.local/bin, often not on the PATH of a herdr-core reached over SSH.
async function collect(on) {
  try {
    return await exec("sh", ["-c", 'p="$HOME/.local/bin/schedules"; [ -x "$p" ] || p=schedules; exec "$p"'], { on, timeout: 60000 });
  } catch {
    return null;
  }
}

const failure = (r) => {
  if (!r) return "could not reach it";
  if (r.code === 127 || /not found|no such file/i.test(r.stderr ?? "")) return "the schedules collector is not installed there (herdr-app/install.sh)";
  return (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n")[0].slice(0, 160);
};

function clock(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const hm = d.toTimeString().slice(0, 5);
  if (d.toDateString() === now.toDateString()) return hm;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `tmrw ${hm}`;
  return `${d.getDate()}/${d.getMonth() + 1} ${hm}`;
}

function ago(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 2 * 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// Problems first (failed, then missed), then by the next run.
function order(a, b) {
  const rank = (j) => (j.failed ? 0 : j.missed ? 1 : 2);
  return rank(a) - rank(b) || (a.next ?? Infinity) - (b.next ?? Infinity) || String(a.what).localeCompare(String(b.what));
}

function openUrl(url) {
  exec(window()?.platform === "macos" ? "open" : "xdg-open", [url]).catch(() => {});
}

export default class SheprdSchedules extends View {
  init(_props, cx) {
    this.showSystem = stored("showSystem", "0") === "1";
    this.byMachine = {}; // machine key -> collector document
    this.errors = {};
    this.loading = false;
    this.loadedAt = null;
    if (checking()) return;
    this.load(cx);
    cx.timer.every(EVERY_MS, (cx) => { if (window()?.visible !== false) this.load(cx); });
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const list = machines().filter((m) => m.layout !== "unavailable");
        const keys = new Set(list.map((m) => m.name ?? "local"));
        // Machines that went away drop out; the others keep their last answer until the new one.
        this.byMachine = Object.fromEntries(Object.entries(this.byMachine).filter(([k]) => keys.has(k)));
        this.errors = Object.fromEntries(Object.entries(this.errors).filter(([k]) => keys.has(k)));
        // Each machine shows as soon as it answers: one that hangs doesn't hold the others back.
        await Promise.all(list.map(async (m) => {
          const key = m.name ?? "local";
          const r = await collect(m.name);
          let doc = null;
          let err = null;
          if (r && r.code === 0) {
            try {
              doc = JSON.parse(r.stdout);
              if (!doc || !Array.isArray(doc.jobs)) { doc = null; err = "unreadable answer"; }
            } catch { err = "unreadable answer"; }
          } else {
            err = failure(r);
          }
          const byMachine = { ...this.byMachine };
          const errors = { ...this.errors };
          if (doc) { byMachine[key] = doc; delete errors[key]; } else { delete byMachine[key]; errors[key] = err; }
          this.byMachine = byMachine;
          this.errors = errors;
          cx.notify();
        }));
        this.loadedAt = Date.now();
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  button(t, id, label, action, tip) {
    return h_flex().id(id).h(24).px(8).rounded(6).items_center().text_size(11.5).flex_none()
      .bg(t.raised).text_color(t.muted).border_1().border_color(t.border)
      .cursor_pointer().hover((s) => s.text_color(t.foreground)).when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(label);
  }

  // Last run and its result, in the row's colour.
  last(t, j, now) {
    if (j.missed) return { text: j.last ? `missed: last ${ago(now - j.last)}` : "missed: no run seen", color: t.ansi3 };
    if (j.result === "failed") {
      const why = j.exit_code != null ? `(${j.exit_code})` : j.result_text ? `(${j.result_text})` : "";
      return { text: `last FAIL ${why}${j.last ? ` ${clock(j.last)}` : ""}`.replace(/\s+/g, " "), color: t.ansi1 };
    }
    if (j.result === "running") return { text: "running now", color: t.working };
    if (j.last) return { text: `last ${j.result === "ok" ? "ok " : ""}${clock(j.last)}`, color: t.muted };
    return { text: j.kind === "cron" && !j.last_known ? "last: unknown" : "last: not seen", color: t.dim };
  }

  who(t, j, key) {
    const card = j.card && CARD.test(j.card) ? j.card : null;
    if (!card && !j.agent) return div().flex_none().w(150).text_size(11).text_color(t.dim).truncate().child("untagged");
    return h_flex().flex_none().w(150).gap(4).min_w(0).text_size(11)
      .when(Boolean(card), (el) => el.child(div().id(`card-${key}`).flex_none().font_semibold().text_color(t.accent).cursor_pointer()
        .hover((s) => s.opacity(0.8)).tooltip(`Open ${card} on the board`)
        .on_click((_e, cx) => { cx.stop_propagation(); openUrl(BOARD + card); }).child(card)))
      .when(Boolean(card && j.agent), (el) => el.child(div().flex_none().text_color(t.dim).child("·")))
      .when(Boolean(j.agent), (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(j.agent)));
  }

  row(t, j, key, now) {
    const last = this.last(t, j, now);
    const dot = j.failed ? t.ansi1 : j.missed ? t.ansi3 : j.result === "running" ? t.working : t.done;
    const detail = [
      j.unit ?? null,
      j.program ? `runs ${j.program}` : null,
      j.schedule ? `schedule: ${j.schedule}` : null,
      j.source ? `from ${j.source}${j.line ? `:${j.line}` : ""}` : null,
      j.user ? `runs as ${j.user}` : null,
      j.package ? `package ${j.package}` : null,
    ].filter(Boolean).join("\n");
    return h_flex().id(`job-${key}`).h(26).px(8).gap(10).items_center().rounded(6).text_size(12)
      .hover((s) => s.bg(t.hover)).tooltip(detail)
      .child(div().flex_none().w(12).text_size(10).text_color(dot).child(j.missed && !j.failed ? "▲" : "●"))
      .child(div().flex_1().min_w(0).truncate().text_color(j.system ? t.muted : t.foreground).child(String(j.what ?? "")))
      .child(div().flex_none().w(150).truncate().text_size(11.5).text_color(t.muted).child(j.every ?? ""))
      .child(div().flex_none().w(96).truncate().text_size(11.5).text_color(t.muted).child(j.next ? `next ${clock(j.next)}` : ""))
      .child(div().flex_none().w(150).truncate().text_size(11.5).text_color(last.color).child(last.text))
      .child(this.who(t, j, key));
  }

  section(t, key, doc) {
    const now = Date.now() / 1000;
    const all = doc.jobs ?? [];
    const shown = all.filter((j) => this.showSystem || !j.system).sort(order);
    const hidden = all.length - shown.length;
    const untagged = shown.filter((j) => !j.tagged).length;
    const problems = shown.filter((j) => j.failed || j.missed).length;
    const name = key === "local" ? doc.host : key;
    const localOffset = -new Date().getTimezoneOffset() * 60;
    const zone = doc.utc_offset != null && doc.utc_offset !== localOffset ? `schedules in ${doc.tz || "its time zone"}` : null;
    const facts = [
      `${shown.length} job${shown.length === 1 ? "" : "s"}`,
      problems ? `${problems} need${problems === 1 ? "s" : ""} a look` : null,
      untagged ? `${untagged} untagged` : null,
      hidden ? `${hidden} system hidden` : null,
      zone,
    ].filter(Boolean).join(" · ");
    return v_flex().id(`sec-${key}`).gap(2).pb(10)
      .child(h_flex().gap(8).items_end().pb(4).px(4)
        .child(div().text_size(13).font_semibold().child(name))
        .when(key !== "local" && doc.host && doc.host !== key, (el) => el.child(div().text_size(11).text_color(t.dim).child(doc.host)))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(facts)))
      .children(shown.length
        ? shown.map((j, i) => this.row(t, j, `${key}-${i}`, now))
        : [div().px(8).text_size(11.5).text_color(t.dim).child(hidden ? "Only system jobs here." : "No cron entries or timers.")])
      .when((doc.errors ?? []).length > 0, (el) => el.children(doc.errors.map((e, i) =>
        div().id(`err-${key}-${i}`).px(8).text_size(10.5).text_color(t.dim).child(e))));
  }

  render(cx) {
    const t = theme();
    // In the app's machine order, whichever answered first.
    const order = machines().map((m) => m.name ?? "local");
    const keys = Object.keys(this.byMachine).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const toggle = h_flex().id("system").gap(6).items_center().text_size(11.5).cursor_pointer()
      .text_color(this.showSystem ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.showSystem = !this.showSystem; store("showSystem", this.showSystem ? "1" : "0"); cx.notify(); })
      .child(div().size(13).flex_none().rounded(3).border_1().border_color(this.showSystem ? t.accent : t.border)
        .when(this.showSystem, (el) => el.bg(t.accent)))
      .child("show system jobs");
    const header = h_flex().flex_none().gap(10).items_center().px(4).pb(8)
      .child(div().text_size(15).font_semibold().child("Schedules"))
      .child(div().text_size(11).text_color(t.dim).child(this.loading ? "loading…" : this.loadedAt ? `as of ${new Date(this.loadedAt).toTimeString().slice(0, 5)}` : ""))
      .child(div().flex_1())
      .child(toggle)
      .child(this.button(t, "refresh", svg("mods/sheprd-chrome/refresh.svg").size(13), (cx) => { this.load(cx); cx.notify(); }, "Read the schedules again"))
      .child(this.button(t, "close", "✕", () => closeOverlay(props()?.overlay)));
    const errors = Object.entries(this.errors);
    const body = v_flex().gap(4)
      .children(keys.map((key) => this.section(t, key, this.byMachine[key])))
      .when(!keys.length && !errors.length, (el) => el.child(div().px(8).text_size(12).text_color(t.dim).child(this.loading ? "Reading the schedules…" : "No machine answered.")))
      .when(errors.length > 0, (el) => el.child(v_flex().pt(4).gap(2).children(errors.map(([m, e]) =>
        div().id(`merr-${m}`).px(8).text_size(11).text_color(t.dim).child(`${m === "local" ? "here" : m}: ${e}`)))));
    return v_flex().id("sheprd-schedules").size_full().min_h(0).p(14).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(header)
      .child(div().h(1).flex_none().bg(t.border).mb(8))
      .child(v_flex().id("schedules-body").flex_1().min_h(0).overflow_y_scrollbar().child(body));
  }
}
