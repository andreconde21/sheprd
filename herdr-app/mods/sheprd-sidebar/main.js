// sheprd's sidebar: every agent on every machine in one list, grouped by project
// (the same repo on two machines is one project), with a status filter, an
// active-only switch and marks. The layout lives in the hub's `sheprd-view`
// herdr-core document (see herdr-app/CONTRACT.md in the sheprd repo), read and
// written through the `cards` CLI; cards come from each machine's `sheprd-cards`.
//
// Narrowed to a rail (the sidebar toggle, or dragging it under 160 px) it shows
// one tag per project with its most urgent status, a needs-you count and a dot
// per agent, like sheprd's collapsed sidebar.
//
// Opened as a popup with props { menu } (a row's right-click menu),
// { newProject } (name a new project) or { newIn } (a new tab or space for a
// project, from its header's or an agent's right-click).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { agents, terminals, spaces, machines, panes, run, theme, shared, setShared, openOverlay, closeOverlay, props, exec, layout, window, playSound, knownAgents, notify, focused } from "herdr";

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// Each filter's label, and the shorter one for a narrow sidebar.
const FILTERS = [
  ["needs-you", "Needs you", "Needs"],
  ["working", "Working", "Work"],
  ["marked", "Marked", "★"],
  ["all", "All", "All"],
];
const CARDS_EVERY_MS = 5000;

const EMPTY_VIEW = { projects: [], hidden: [], filter: "all", active_only: false, other_collapsed: false, density: "detailed", machine_tags: {}, marks: { unread: [], kept: [], dismissed: [], marked: [], highlighted: [], team: {} } };
const view = () => ({ ...EMPTY_VIEW, .../** @type {object} */ (shared("sheprd.view") ?? {}) });
const marks = (v = view()) => ({ unread: [], kept: [], dismissed: [], marked: [], highlighted: [], team: {}, ...(v.marks ?? {}) });

// A ticket-like card id (HZ-018, CAL-1189); "session" and other made-up ids are not.
const TICKET = /^[A-Z][A-Z0-9]{1,5}-\d+$/;
// The card reader lives in the panel mod (props { reader: { id } }).
const openReader = (id) => openOverlay({ mod: "sheprd-panel", kind: "dialog", width: 680, height: 620, props: { reader: { id } } });

// Chiefs (marks.highlighted, its name kept in the document): a coloured bar
// and tint on the row, and each chief's own team (marks.team: member → chief)
// folded under it. An agent is in a team only when put there.
const HIGHLIGHT = "#a78bfa";
// teams:begin
// Chiefs and teams name an agent by `machine/hc name` when it has one (as
// space placements do), so a team survives a relaunch in a new terminal;
// else by its address. Chiefs marked before this are addresses: still read.
const agentId = (address, name) => (name ? `${address.includes("/") ? address.slice(0, address.indexOf("/")) : "local"}/${name}` : address);
const teamMap = (m) => (m.team && typeof m.team === "object" ? m.team : {});
// Marked as chief, or no longer: a new chief leaves the team it was in; an
// unmarked one lets its team go back to their own places.
function chiefToggled(m, id, address = id) {
  const team = { ...teamMap(m) };
  if (m.highlighted.includes(id) || m.highlighted.includes(address)) {
    for (const k of Object.keys(team)) if (team[k] === id || team[k] === address) delete team[k];
    return { ...m, highlighted: m.highlighted.filter((k) => k !== id && k !== address), team };
  }
  delete team[id];
  delete team[address];
  return { ...m, highlighted: [...m.highlighted, id], team };
}
// Into [chief]'s team: chiefs (and the chief itself) stay out.
function teamJoined(m, chief, ids) {
  const team = { ...teamMap(m) };
  for (const a of ids) if (a !== chief && !m.highlighted.includes(a)) team[a] = chief;
  return { ...m, team };
}
function teamLeft(m, ids) {
  const team = { ...teamMap(m) };
  for (const a of ids) delete team[a];
  return { ...m, team };
}
// A resumed agent in a new terminal keeps its chief mark and its team (when
// they name it by address).
function teamRenamed(m, old, fresh) {
  const team = {};
  for (const [k, c] of Object.entries(teamMap(m))) team[k === old ? fresh : k] = c === old ? fresh : c;
  return { ...m, highlighted: m.highlighted.map((k) => (k === old ? fresh : k)), team };
}
// A group's rows laid out: each chief followed by its team (members in the
// rows' order), every other row in its place. A member whose chief is not in
// [rows] (filtered out) stays a plain row. Rows carry `id` (agentId); with
// no [team], each row's own `chief` (the render's, labels included).
function teamLayout(rows, team, isChief) {
  const here = new Set(rows.filter((r) => isChief(r)).map((r) => r.id));
  const want = (r) => (team ? team[r.id] : r.chief);
  const chiefOf = (r) => (isChief(r) ? null : here.has(want(r)) ? want(r) : null);
  const members = new Map([...here].map((c) => [c, []]));
  for (const r of rows) if (chiefOf(r)) members.get(chiefOf(r)).push(r);
  return rows.filter((r) => !chiefOf(r)).map((r) => ({ row: r, team: here.has(r.id) ? members.get(r.id) : null }));
}
// Where a row goes when the view document doesn't place it (a space opened
// again with a new id, a relaunch in its own space): its terminal's labels,
// stamped by this computer's sidebar under its own keys (sheprd.<host>.project,
// sheprd.<host>.chief: two computers never write each other's); "-" is Other
// on purpose (hc drops an empty value). Else a teammate's place
// (the same sheprd.team, set by the team CLI). [me] is labelHost's. [base] is the document's
// place (a project name, or null/undefined). Returns row id → { project, chief }.
const OTHER_LABEL = "-";
const labelKey = (me, k) => `sheprd.${me}.${k}`;
// A hostname as a label key part.
const labelHost = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
function labelPlaces(rows, base, labelsOf, me, projects, chiefs) {
  const out = new Map();
  const later = [];
  for (const r of rows) {
    const b = base(r);
    if (b) {
      out.set(r.id, { project: b, chief: null });
      continue;
    }
    const l = labelsOf(r) ?? {};
    const project = me ? l[labelKey(me, "project")] : undefined;
    const chief = me && chiefs.has(l[labelKey(me, "chief")]) ? l[labelKey(me, "chief")] : null;
    if (projects.has(project)) out.set(r.id, { project, chief });
    // Moved to Other on purpose: no teammate pulls it back.
    else if (project === OTHER_LABEL) out.set(r.id, { project: null, chief });
    else if (l["sheprd.team"]) later.push([r, l["sheprd.team"]]);
  }
  for (const [r, key] of later) {
    const mate = rows.find((x) => x !== r && (labelsOf(x) ?? {})["sheprd.team"] === key && out.get(x.id)?.project);
    if (mate) out.set(r.id, { project: out.get(mate.id).project, chief: out.get(mate.id).chief, mate: mate.id });
  }
  return out;
}
// A chief label nobody in the document explains came from outside: the
// sidebar stamps sheprd.<host>.chief only on a row it shows in a team, and
// every action that takes a row out of one (a move, Leave team, marking or
// unmarking a chief) clears every computer's chief label on it at once
// (chiefClears). So a live row whose label names a current chief, in no team
// (by id, or by its bare address before its hc name was known), not a chief
// itself, was labelled by its spawner (`hc label`): it joins that team, and
// shows in the chief's project whatever its space (SHE-100035). [held]: a
// clear sent but not seen yet (chiefHeld). Returns { id, chief, drop } to
// apply with adopted(); [drop] is the address entry for the same chief.
function labelAdoptions(rows, labelsOf, me, chiefs, team, held = () => false) {
  const out = [];
  for (const r of rows) {
    if (r.highlighted || r.offloaded || r.closed || team[r.id] || held(r)) continue;
    const chief = (labelsOf(r) ?? {})[labelKey(me, "chief")];
    if (!chief || chief === r.id || !chiefs.has(chief)) continue;
    const address = r.a?.address;
    const byAddress = address && address !== r.id ? team[address] : undefined;
    if (byAddress && byAddress !== chief) continue; // in another chief's team by address
    out.push({ id: r.id, chief, drop: byAddress ? address : null });
  }
  return out;
}
function adopted(m, joins) {
  let out = m;
  for (const j of joins) {
    out = teamJoined(out, j.chief, [j.id]);
    if (j.drop) out = teamLeft(out, [j.drop]);
  }
  return out;
}
// A terminal's labels as the sidebar reads them: [pending] sends (labelPending)
// over what was seen; an offloaded or closed row's from its record.
const withPending = (address, labels, pending) => ({ ...(labels ?? {}), ...(pending?.get(address)?.kv ?? {}) });
const rowLabels = (r, seen, pending) => (r.offloaded ? r.offloaded.rec.labels : r.closed ? r.closed.rec.labels
  : withPending(r.a.address, seen.get(r.a.address), pending));
// Every computer's chief label on a terminal ([labels]: as read, pending
// sends included), and always this computer's ([me]): the keys a move or
// Leave team clears. [only]: just the labels naming one of these chiefs
// (unmarking a chief).
function chiefLabelKeys(labels, me, only = null) {
  const keys = Object.entries(labels ?? {})
    .filter(([k, v]) => /^sheprd\.[^.]+\.chief$/.test(k) && v && (!only || only.includes(v)))
    .map(([k]) => k);
  if (me && !only && !keys.includes(labelKey(me, "chief"))) keys.push(labelKey(me, "chief"));
  return keys;
}
// Holds: address → { label key: the chief value cleared }, kept (shared, so a
// menu popup's clears reach the sidebar) until that label is seen gone or
// changed. A clear that never lands keeps holding: no time limit. The newest
// CHIEF_HOLDS_MAX addresses are kept.
const CHIEF_HOLDS_MAX = 200;
const chiefHeld = (holds, address, seen, key) => {
  const v = holds?.[address]?.[key];
  return Boolean(v) && (seen ?? {})[key] === v;
};
// The clears for [entries] ([address, labels as read]): { sends: [[address,
// kv]], holds } with the values cleared added to [holds].
function chiefClears(entries, me, only, holds) {
  const sends = [];
  const next = { ...(holds ?? {}) };
  for (const [a, labels] of entries) {
    const keys = chiefLabelKeys(labels, me, only);
    if (!keys.length) continue;
    sends.push([a, Object.fromEntries(keys.map((k) => [k, ""]))]);
    const was = Object.fromEntries(keys.filter((k) => labels?.[k]).map((k) => [k, labels[k]]));
    if (!Object.keys(was).length) continue;
    const before = next[a] ?? {};
    delete next[a]; // re-added last: the newest
    next[a] = { ...before, ...was };
  }
  return { sends, holds: Object.fromEntries(Object.entries(next).slice(-CHIEF_HOLDS_MAX)) };
}
// [holds] without the labels seen gone or changed ([seenOf]: an address's
// labels as seen, undefined when not seen: kept); null when nothing went.
function holdsSettled(holds, seenOf) {
  let changed = false;
  const out = {};
  for (const [a, kv] of Object.entries(holds ?? {})) {
    const seen = seenOf(a);
    const left = seen ? Object.fromEntries(Object.entries(kv).filter(([k, v]) => seen[k] === v)) : kv;
    if (Object.keys(left).length !== Object.keys(kv).length) changed = true;
    if (Object.keys(left).length) out[a] = left;
  }
  return changed ? out : null;
}
// Sends [c]'s clears and records their holds. [io]: { holds(), setHolds(h), send(address, kv) }.
function applyClears(c, io) {
  const plan = chiefClears(c.entries, c.me, c.only, io.holds());
  for (const [a, kv] of plan.sends) io.send(a, kv);
  if (plan.sends.length) io.setHolds(plan.holds);
}
// Marking or unmarking [id] (at [address]) as chief: the new marks and the
// clears. Unmarked: every label naming it goes, every computer's. Marked:
// its own chief labels go, or unmarking it later would put it back in the
// team it left. [entries]: [address, labels as read] of every terminal.
function chiefToggleEffects(m, id, address, entries, me) {
  const was = m.highlighted.includes(id) || m.highlighted.includes(address);
  const own = entries.find(([a]) => a === address)?.[1] ?? {};
  return {
    marks: chiefToggled(m, id, address),
    clears: was ? { entries, me: null, only: [id, address] } : { entries: [[address, own]], me, only: null },
  };
}
// The render's adoption: holds settled against what is seen, joins saved
// through [save] (saveMarks), and the team map the render goes on with.
function adoptStep({ team, rows, labelsOf, seenOf, me, chiefs, io, save }) {
  const settled = holdsSettled(io.holds(), seenOf);
  if (settled) io.setHolds(settled);
  const holds = settled ?? io.holds();
  const held = (r) => chiefHeld(holds, r.a.address, seenOf(r.a.address), labelKey(me, "chief"));
  const joins = labelAdoptions(rows, labelsOf, me, chiefs, team, held);
  const out = { ...team };
  if (!joins.length) return out;
  save((x) => adopted(x, joins));
  for (const j of joins) {
    out[j.id] = j.chief;
    if (j.drop) delete out[j.drop];
  }
  return out;
}
// teams:end
function toggleChief(id, address) {
  const entries = terminals().map((t) => [t.address, labelsWithPending(t.address, t.labels)]);
  const fx = chiefToggleEffects(marks(), id, address, entries, labelHost(shared("sheprd.hostname")));
  saveMarks(() => fx.marks);
  applyClears(fx.clears, chiefHoldsIo);
}

// Marked: the user's own flag on an agent, for the Marked filter. Separate
// from `kept`, which only keeps an agent in the active view.
function toggleMarked(address) {
  saveMarks((x) => ({ ...x, marked: x.marked.includes(address) ? x.marked.filter((k) => k !== address) : [...x.marked, address] }));
}

// Changes show at once; the hub's document follows, one write at a time so a
// quick second click can't land before the first. A failed write leaves the
// screen ahead of the document until the next start, which is the lesser harm.
let writes = Promise.resolve();
function saveView(patch) {
  // Until the hub's document is read, the projects shown are empty ones:
  // writing them would wipe every placement.
  if (shared("sheprd.view") == null && ("projects" in patch || "hidden" in patch)) return;
  setShared("sheprd.view", { ...view(), ...patch });
  writes = writes.then(() => exec("cards", ["view-set", JSON.stringify(patch)])).then(() => {}, () => {});
}

function saveMarks(change) {
  saveView({ marks: change(marks()) });
}

// Moves project [name] next to project [target] (before it, or after it with
// [after]). The saved list becomes the order on screen and pins go: once you
// order projects yourself, the list is the order (pins came from sheprd).
function moveProject(name, target, after) {
  const all = view().projects;
  const list = [...all.filter((x) => x.pinned), ...all.filter((x) => !x.pinned)].map(({ pinned: _pinned, ...x }) => x);
  const me = list.find((x) => x.name === name);
  const rest = list.filter((x) => x.name !== name);
  const at = rest.findIndex((x) => x.name === target);
  if (!me || at < 0) return;
  rest.splice(after ? at + 1 : at, 0, me);
  saveView({ projects: rest });
}

// The agents in a space, as the view remembers them: `machine/hc name`
// (`local` for this one). Names survive what space ids don't: a relaunch, a
// resume or bring-back in a new space, a core restart.
function agentKeysIn(space) {
  if (!space) return [];
  const names = hcNames();
  return agents().filter((a) => a.space === space.id).map((a) => {
    const name = names.get(a.address);
    const at = a.address.indexOf("/");
    return name ? `${at >= 0 ? a.address.slice(0, at) : "local"}/${name}` : null;
  }).filter(Boolean);
}

// The live spaces' ids and the machines whose spaces are all known: what tells
// a dead ref from one on a machine that is just offline.
const liveIds = () => ({ ids: new Set(spaces().map((s) => s.id)), ready: new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? "local")) });

// Puts [space] in project [name] (null: Other), out of every other project,
// with its agents' names, so the placement holds when the space comes back
// with a new id. A manual move always wins over what was there.
function moveSpace(space, name) {
  if (!space) return;
  saveView({ projects: placed(view().projects, space, name, agentKeysIn(space), liveIds()) });
  // At once, not on the next stamp: to Other, the old label would win again.
  setLabels(agents().filter((a) => a.space === space.id).map((a) => a.address), { project: name ?? OTHER_LABEL });
}

// Terminal labels (hc label; `key=` removes one), with this computer's
// hostname, so only this sidebar reads them back (SHE-100033).
const LABEL_TICK_MS = 10000;
const LABEL_BATCH = 12;
// Sent but not yet seen back in terminals(): read as if set (so a move does
// not bounce back meanwhile), and sent again until it shows (stampLabels).
const labelPending = new Map();
// [kv]: { project, chief }, "" removes one; this computer's keys only.
function setLabels(addresses, kv) {
  const me = labelHost(shared("sheprd.hostname"));
  if (!me) return; // the hostname is not known yet
  sendLabels(addresses, Object.fromEntries(Object.entries(kv).map(([k, v]) => [labelKey(me, k), v])));
}
const labelsWithPending = (address, labels) => withPending(address, labels, labelPending);
// The chief-label holds (chiefClears), shared with the menu popups.
const chiefHoldsIo = {
  holds: () => /** @type {Record<string, Record<string, string>>} */ (shared("sheprd.labels.chief-holds") ?? {}),
  setHolds: (h) => setShared("sheprd.labels.chief-holds", h),
  send: (address, kv) => sendLabels([address], kv),
};
// Out of a team: every computer's chief label on [addresses] cleared (chiefClears).
function clearChiefLabels(addresses) {
  const seen = new Map(terminals().map((t) => [t.address, t.labels]));
  const entries = addresses.map((a) => [a, labelsWithPending(a, seen.get(a))]);
  applyClears({ entries, me: labelHost(shared("sheprd.hostname")), only: null }, chiefHoldsIo);
}
function sendLabels(addresses, all) {
  const pairs = Object.entries(all).map(([k, v]) => `${k}=${v}`);
  for (const a of addresses) {
    labelPending.set(a, { kv: { ...(labelPending.get(a)?.kv ?? {}), ...all }, at: Date.now() });
    exec("hc", ["label", a, ...pairs]).catch(() => {});
  }
}

// Agents onto project [name] (null: Other), from a drag or the menu: they
// leave their teams, and each one's space joins the project.
function moveAgents(addresses, name) {
  saveMarks((x) => teamLeft(x, idsOf(addresses)));
  clearChiefLabels(addresses);
  const ids = new Set(agents().filter((a) => addresses.includes(a.address)).map((a) => a.space));
  for (const s of spaces()) if (ids.has(s.id)) moveSpace(s, name);
}

// Live agents' ids (agentId) for [addresses], and the addresses themselves.
function idsOf(addresses) {
  const names = hcNames();
  return [...new Set(addresses.flatMap((k) => [k, agentId(k, names.get(k))]))];
}

// The 30 s relink, with this machine's facts.
function agentKeysBySpace() {
  const out = new Map();
  for (const s of spaces()) out.set(s.id, agentKeysIn(s));
  return out;
}

// relink:begin (run in node by tests/test_cards.py)
// A space's name key: its machine (`local` for this one) and its name. Two
// spaces can share it, so the sidebar writes `spaceRef` (name key + `#` + the
// space's id) and still reads plain name keys from older views. A ref names
// its space by machine and id only: a space's name follows its folder (`~`,
// then `Bank`, then `2026`), and a ref that also needed the name lost its
// space at every cd, and the space fell to Other.
const spaceKey = (s) => `${s?.machine ?? "local"}/${s?.name ?? ""}`;
const spaceRef = (s) => `${spaceKey(s)}#${s?.id ?? ""}`;
const refId = (key) => {
  const id = key.includes("#") ? key.slice(key.lastIndexOf("#") + 1) : "";
  return id || null; // `local/C#` is a name key, not a ref
};
const refMachine = (key) => key.slice(0, key.indexOf("/"));
const isRef = (key, s) => Boolean(s) && refId(key) === s.id && refMachine(key) === (s.machine ?? "local");
const isNameKey = (key, s) => Boolean(s) && key.toLowerCase() === spaceKey(s).toLowerCase();
const names = (key, s) => isRef(key, s) || isNameKey(key, s);
const isHiddenSpace = (s, hidden) => hidden.some((key) => names(key, s));

// [keys] without those naming [space]. A name key it shared with other spaces
// becomes their refs, so they stay where they were.
function untie(keys, space) {
  const out = keys.filter((key) => !names(key, space));
  for (const key of keys) {
    if (!isNameKey(key, space)) continue;
    for (const twin of spaces()) {
      if (twin.id !== space.id && isNameKey(key, twin) && !out.includes(spaceRef(twin))) out.push(spaceRef(twin));
    }
  }
  return out;
}

const deadRef = (key, live) => {
  const id = refId(key);
  return id != null && live.ready.has(refMachine(key)) && !live.ids.has(id);
};

// [projects] with [space] in project [name] (null: Other) and out of every
// other one; its agents' [keys] move with it. A project it leaves also drops
// dead refs with its name: those would pull it back on the next relink.
function placed(projects, space, name, keys, live) {
  const sameName = (k) => k.includes("#") && k.slice(0, k.lastIndexOf("#")).toLowerCase() === spaceKey(space).toLowerCase();
  // Two projects can share a name: the first one takes it.
  const target = name == null ? -1 : projects.findIndex((x) => x.name === name);
  return projects.map((x, i) => {
    const had = (x.members ?? []).some((k) => names(k, space));
    let members = untie(x.members ?? [], space);
    if (had && i !== target) members = members.filter((k) => !(sameName(k) && deadRef(k, live)));
    const agents = (x.agents ?? []).filter((k) => !keys.includes(k));
    if (i !== target) return { ...x, members, ...(x.agents || keys.length ? { agents } : {}) };
    return { ...x, members: [...members, spaceRef(space)], agents: [...agents, ...keys].slice(-200) };
  });
}

// A space's project: the first project naming it by ref (its machine and id), else
// the first naming it by machine/name (any case), else the first whose match
// words are in its name or folder. Looked up in an index built once per
// projects list: walking every project's members for each space cost ~9 ms a
// render with 60 agents.
const projectIndexes = new WeakMap();
function projectIndex(projects) {
  let index = projectIndexes.get(projects);
  if (!index) {
    const byRef = new Map();
    const byName = new Map();
    for (const p of projects) {
      for (const m of p.members ?? []) {
        const id = refId(m);
        const at = id == null ? null : `${refMachine(m)}#${id}`;
        if (at != null && !byRef.has(at)) byRef.set(at, p);
        const low = m.toLowerCase();
        if (!byName.has(low)) byName.set(low, p);
      }
    }
    const words = projects.map((p) => [p, (p.match ?? []).filter(Boolean).map((m) => m.toLowerCase())]);
    index = { byRef, byName, words };
    projectIndexes.set(projects, index);
  }
  return index;
}
function projectOf(space, projects) {
  if (!space) return null;
  const index = projectIndex(projects);
  const byMember = index.byRef.get(`${space.machine ?? "local"}#${space.id}`) ?? index.byName.get(spaceKey(space).toLowerCase());
  if (byMember) return byMember;
  const hay = `${space.name} ${space.folder ?? ""}`.toLowerCase();
  return index.words.find(([, words]) => words.some((m) => hay.includes(m)))?.[0] ?? null;
}

// A space Herdr recreates (after a restart, say) gets a new id, so the ref the
// sidebar saved for it names nobody and the space falls to Other. Each such
// space takes over a dead ref with its name key, when exactly one project (or
// the hidden list) holds dead refs with that key: `~` or `Projects` dead in
// two projects stays in Other rather than guess. A ref is dead only when its
// machine's spaces are known (layout "ready") and none has its id, so a
// machine that is just offline keeps its refs. Returns the changed view
// fields, or null when nothing moved.
function relinked(v, live, ready, keysBySpace = new Map()) {
  const ids = new Set(live.map((s) => s.id));
  const dead = (key) => deadRef(key, { ids, ready });
  const nameOf = (key) => key.slice(0, key.lastIndexOf("#")).toLowerCase();
  const lists = [...v.projects.map((p) => p.members ?? []), v.hidden ?? []];
  const held = (s) => lists.some((keys) => keys.some((k) => names(k, s)));
  const out = lists.map((keys) => [...keys]);
  let moved = false;
  for (const s of live) {
    const want = spaceKey(s).toLowerCase();
    // Held by an old name key only, the one live space with that name: the
    // key becomes its ref, once, so a later rename (the name follows the
    // folder) doesn't drop it. A key two live spaces share stays a name key.
    // The hidden list is asked first: hidden wins over a project.
    // Only once its machine's spaces are all known: a twin still loading
    // would otherwise be left out of the key and fall to Other.
    if (ready.has(s.machine ?? "local") && !out.some((keys) => keys.some((k) => isRef(k, s)))) {
      const order = [out.length - 1, ...out.slice(0, -1).map((_, i) => i)];
      const i = order.find((x) => out[x].some((k) => isNameKey(k, s)));
      const j = i == null ? -1 : out[i].findIndex((k) => isNameKey(k, s));
      if (j >= 0 && live.filter((sp) => isNameKey(out[i][j], sp)).length === 1) {
        out[i][j] = spaceRef(s);
        moved = true;
        continue;
      }
    }
    if (held(s)) continue;
    // First its agents: a space no project or the hidden list names (a new
    // one: a relaunch, a resume, a core restart) holding an agent remembered
    // in exactly one project goes there, whatever dead refs, name keys or
    // match words say. It takes that project's dead ref with its name if
    // there is one, else a new ref.
    const mine = keysBySpace.get(s.id) ?? [];
    const homes = mine.length ? v.projects.map((p, i) => i).filter((i) => (v.projects[i].agents ?? []).some((k) => mine.includes(k))) : [];
    if (homes.length === 1) {
      const j = out[homes[0]].findIndex((k) => dead(k) && nameOf(k) === want);
      if (j >= 0) out[homes[0]][j] = spaceRef(s);
      else out[homes[0]].push(spaceRef(s));
      moved = true;
      continue;
    }
    const owners = out.map((keys, i) => [i, keys.findIndex((k) => dead(k) && nameOf(k) === want)]).filter(([, j]) => j >= 0);
    if (owners.length !== 1) continue;
    const [i, j] = owners[0];
    out[i][j] = spaceRef(s);
    moved = true;
  }
  if (!moved) return null;
  return {
    projects: v.projects.map((p, i) => ({ ...p, members: out[i] })),
    hidden: out[out.length - 1],
  };
}

// [projects] with each agent remembered in the project its space is in by
// hand (a ref or a name key, not match words), and in no other; null when
// nothing changed. An agent that is not running keeps where it was, so a
// space that comes back with a new id finds its project through it. Without
// this only a move by hand wrote agents, and one placed before that, or
// started in a placed space since, was not remembered.
function remembered(projects, live, keysBySpace) {
  const index = new Map();
  projects.forEach((p, i) => {
    for (const m of p.members ?? []) {
      const id = refId(m);
      const at = id == null ? `n:${m.toLowerCase()}` : `r:${refMachine(m)}#${id}`;
      if (!index.has(at)) index.set(at, i);
    }
  });
  const home = new Map();
  const torn = new Set();
  for (const s of live) {
    const i = index.get(`r:${s.machine ?? "local"}#${s.id}`) ?? index.get(`n:${spaceKey(s).toLowerCase()}`);
    if (i == null) continue;
    for (const k of keysBySpace.get(s.id) ?? []) {
      if (home.has(k) && home.get(k) !== i) torn.add(k);
      home.set(k, i);
    }
  }
  for (const k of torn) home.delete(k);
  if (!home.size) return null;
  let changed = false;
  const out = projects.map((p, i) => {
    const had = p.agents ?? [];
    const kept = had.filter((k) => !home.has(k) || home.get(k) === i);
    const add = [...home].filter(([k, at]) => at === i && !kept.includes(k)).map(([k]) => k);
    if (kept.length === had.length && !add.length) return p;
    changed = true;
    return { ...p, agents: [...kept, ...add].slice(-200) };
  });
  return changed ? out : null;
}

// relink:end

// Saves what relinked() moved, if anything.
function relink() {
  const ready = new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? "local"));
  if (shared("sheprd.view") == null) return; // not read yet
  const bySpace = agentKeysBySpace();
  const live = spaces();
  const patch = relinked(view(), live, ready, bySpace);
  if (patch) saveView(patch);
  // Then remember who is where now, from the view as just relinked.
  const agents = remembered(patch?.projects ?? view().projects, live, bySpace);
  if (agents) saveView({ projects: agents });
}

// The agent menu's height: room for every project (28 px a line, plus mark,
// read, hide, the divider, the label, Other and New project), capped so a long
// list scrolls instead of leaving the window.
const MENU_FIXED = 7 * 28 + 9 + 22 + 10; // new, copy, mark, chief, read, hide, offload (Claude) or close (others), divider, label, padding
const MENU_MULTI = 22 + 2 * 28 + 9 + 10; // label, leave, clear, divider, padding
const menuHeight = (projects) => Math.min(MENU_FIXED + 28 * (projects + 3), 560);

// Where a new tab or space can go for a project (null: Other): a tab in each of
// its spaces, then a new space on each machine, starting in the folder the
// project already uses there.
function placesFor(name) {
  const v = view();
  const mine = spaces().filter((s) => !isHiddenSpace(s, v.hidden) && (projectOf(s, v.projects)?.name ?? null) === name);
  const out = mine.map((s) => ({ space: s.id, machine: s.machine ?? null, label: s.name, folder: s.folder }));
  // Every machine the app reaches, and any a space already lives on.
  const names = new Set(machines().filter((x) => x.layout !== "unavailable").map((x) => x.name ?? null));
  for (const s of spaces()) names.add(s.machine ?? null);
  for (const m of [null, ...[...names].filter(Boolean).sort()]) {
    const there = mine.find((s) => (s.machine ?? null) === m);
    out.push({ space: null, machine: m, label: `New space on ${m ?? shared("sheprd.hostname") ?? "this machine"}`, folder: there?.folder ?? "" });
  }
  return out;
}

// The agents a machine can start (installed ones).
async function startable(machine) {
  try {
    return (await knownAgents({ on: machine })).filter((a) => a.agent && a.installed);
  } catch {
    return [];
  }
}

// How many lines the What chips take in the dialog (Terminal first; about
// 7 px a character plus 20 px padding, 6 px apart, 352 px a line).
function chipLines(list) {
  let lines = 1;
  let x = 0;
  for (const label of ["Terminal", ...list.map((a) => a.name)]) {
    const w = 20 + 7 * label.length;
    if (x && x + 6 + w > 352) {
      lines++;
      x = w;
    } else x += (x ? 6 : 0) + w;
  }
  return lines;
}

// A dialog can't fit its content, so it opens frameless at the most it can
// need (places, 8 before they scroll; the widest machine's chip lines, from
// the agents the sidebar keeps in "sheprd.startable"; the fixed rows) and
// draws its own panel, as tall as what it shows, centred in that space.
function openNew(project, space = null) {
  const places = placesFor(project);
  const known = /** @type {Record<string, any[]>} */ (shared("sheprd.startable") ?? {});
  const agentsOn = Object.fromEntries([...new Set(places.map((x) => x.machine ?? ""))].filter((m) => known[m]).map((m) => [m, known[m]]));
  const lines = Math.max(1, ...Object.values(agentsOn).map(chipLines));
  const height = 236 + 28 * Math.min(places.length, 8) + 26 * lines + 6 * (lines - 1);
  openOverlay({ mod: "sheprd-sidebar", kind: "dialog", frame: "none", width: 380, height, props: { newIn: { project, space, agents: agentsOn } } });
}

// What a row shows of each agent's cards (open questions, summary, ticket), by
// address (`t7` here, `dev/t7` elsewhere). Worked out when a load stores new
// cards, outside render, and kept small in "sheprd.cards.info": walking every
// card inside render ran past the host's script deadline, the half-built memo
// was thrown away, and every later render started over and was cut off too
// ("This view could not be re-rendered … interrupted", frozen for good).
function cardsInfo(docs) {
  const byAddress = new Map();
  for (const [machine, doc] of Object.entries(/** @type {Record<string, any>} */ (docs ?? {}))) {
    for (const card of Object.values(doc?.cards ?? {})) {
      const address = machine === "local" ? card.terminal : `${machine}/${card.terminal}`;
      if (!byAddress.has(address)) byAddress.set(address, []);
      byAddress.get(address).push(card);
    }
  }
  const info = {};
  for (const [address, cards] of byAddress) {
    const summary = cards.find((c) => !c.dismissed && c.summary)?.summary;
    // The ticket it works on: its open card with a ticket id, latest first.
    const ticket = cards.filter((c) => !c.dismissed && !c.done && TICKET.test(c.id))
      .sort((x, y) => String(y.updated_at ?? "").localeCompare(String(x.updated_at ?? "")))[0];
    info[address] = { questions: openQuestions(cards).length, summary, ticket: ticket ? { id: ticket.id, title: ticket.title ?? "" } : null };
  }
  return info;
}

let cardsMemo = { rev: undefined, info: new Map() };
function cardsByAddress() {
  const rev = shared("sheprd.cards.rev");
  if (rev != null && rev === cardsMemo.rev) return cardsMemo;
  cardsMemo = { rev, info: new Map(Object.entries(/** @type {object} */ (shared("sheprd.cards.info") ?? {}))) };
  return cardsMemo;
}

const hcNames = () => new Map(terminals().filter((x) => x.name).map((x) => [x.address, x.name]));

// Stores freshly loaded cards and a new revision, so every mod's memo rebuilds;
// nothing when no machine's cards changed (null).
function storeCards(docs) {
  if (!docs) return;
  setShared("sheprd.cards", docs);
  setShared("sheprd.cards.info", cardsInfo(docs));
  setShared("sheprd.cards.rev", `${Date.now()}-${Math.random()}`);
}

const live = (q) => q.state === "open" || q.state === "staged" || q.state === "sending";
const openQuestions = (cards) => (cards ?? []).filter((c) => !c.dismissed).flatMap((c) => c.questions.filter(live));

// `cards` lives in ~/.local/bin, which the herdr-core of a machine reached over SSH often does not
// have on its PATH. Try the PATH first, then that file. Resolves to the result, or null when it
// could not be run at all.
async function runCards(args, on, timeout) {
  const missing = (r) => r.code === 127 || /not found|no such file/i.test(r.stderr ?? "");
  let first = null;
  try {
    first = await exec("cards", args, { on, timeout });
    if (first.code === 0 || !missing(first)) return first;
  } catch {
    first = null;
  }
  try {
    return await exec("sh", ["-c", 'exec "$HOME/.local/bin/cards" "$@"', "cards", ...args], { on, timeout });
  } catch {
    return first;
  }
}

// `cards json --app`: only the cards the app shows (a busy machine's whole
// document reached 2k cards, 1.5 MB, moved through shared state every poll);
// a machine with an older `cards` answers plain `json`.
const SAME = Symbol("same");
const lastRaw = new Map();
async function cardsJson(machine) {
  const r = await runCards(["json", "--app"], machine);
  if (r && r.code !== 0 && /unrecognized arguments|invalid choice|usage:/i.test(r.stderr ?? "")) return runCards(["json"], machine);
  return r;
}

// ---- closed agents -------------------------------------------------------------
// Each machine's `cards closed`: agents whose terminal is gone (closed here, a tab
// closed, a kill or a crash), kept until deleted. Bring back resumes the same
// Claude session with the same hc name in its old space (`herdr.space` label),
// or in a new space that then joins its project.
const CLOSED_EVERY_MS = 30000;
// Rows are left out only once the render is this far in: the host cuts it off
// at ~50 ms. Counted from the render's start, not the first row, but late enough
// that a slow start (32 ms seen on a loaded omarchy, where rows then take ~4 ms)
// still draws every row.
const ROW_BUDGET_MS = 40;

// redraw:begin (run in node by tests/test_cards.py)
// A render that left rows out may draw again, but only a few times and spaced
// out: under load every render can run long, and redrawing on a timer then
// swaps the list every second (rows vanishing, the list jumping). A render
// the host cuts off is not retried at all: it keeps its last good frame.
const REDRAW_TRIES = 2;
const REDRAW_GAP_MS = 3000;
const redrawDue = (st, now) => Boolean(st) && st.left > 0 && st.tries < REDRAW_TRIES && now - st.at >= REDRAW_GAP_MS;
// What a finished render leaves for the timer: nothing to do when it drew
// every row (which also resets the tries).
const afterRender = (st, skipped, now) => (skipped > 0 ? { left: skipped, tries: st?.tries ?? 0, at: now } : { left: 0, tries: 0, at: now });
// Hover redraws only once the pointer rests: every row the pointer crossed
// redrew the whole list, and under load each redraw could run long, leave the
// last projects out and bring them back on the next row (the list flashing
// while the mouse moved over it). The hovered row's details and ★ come after
// HOVER_REST_MS of rest; the plain tooltip needs no redraw.
const HOVER_REST_MS = 250;
const HOVER_TICK_MS = 120;
const hoverDue = (want, hovered, now) => Boolean(want) && want.address !== hovered && now - want.at >= HOVER_REST_MS;
// redraw:end
const machineOf = (key) => (key === "local" ? undefined : key);
const closedId = (row) => `${row.machine}:${row.rec.key}`;
const closedName = (rec) => rec.name || rec.title || rec.terminal;
function closedWhen(rec, now) {
  const at = Date.parse(rec.closed_at ?? "");
  const how = rec.superseded ? "replaced by a newer session" : rec.closed_by === "closed" ? "closed"
    : rec.closed_by === "imported" ? "from history" : rec.closed_by === "exited" ? "exited" : "gone";
  return `${how}${Number.isFinite(at) ? ` ${duration(now - at)} ago` : ""}`;
}
const openPreview = (row) => openOverlay({ mod: "sheprd-sidebar", kind: "dialog", width: 640, height: 560, props: { preview: row } });

// Each machine's closed agents and offloaded ones (`cards offload`), from one
// `cards closed --json`; a machine that fails keeps its last lists.
async function fetchClosed(list) {
  const out = { .../** @type {object} */ (shared("sheprd.closed") ?? {}) };
  const off = { .../** @type {object} */ (shared("sheprd.offloaded") ?? {}) };
  const present = new Set(machines().map((m) => m.name ?? "local"));
  for (const key of Object.keys(out)) if (!present.has(key)) delete out[key];
  for (const key of Object.keys(off)) if (!present.has(key)) delete off[key];
  await Promise.all(list.filter((m) => m.layout !== "unavailable").map(async (m) => {
    const r = await runCards(["closed", "--json"], m.name).catch(() => null);
    if (!r || r.code !== 0) return; // older cards there, or unreachable: keep the last list
    try {
      const got = JSON.parse(r.stdout);
      out[m.name ?? "local"] = got.agents ?? [];
      off[m.name ?? "local"] = got.offloaded ?? [];
    } catch {
      // unreadable: keep the last list
    }
  }));
  return { closed: out, offloaded: off };
}

// Closed agents with their place: the live space their label names, else the
// project whose members still name that space, else what was recorded at close.
function closedRows(projects, all = spaces(), closed = shared("sheprd.closed")) {
  const bySpace = new Map(all.map((x) => [x.id, x]));
  const members = projects.flatMap((x) => (x.members ?? []).map((m) => [x.name, m]));
  const rows = [];
  for (const [machine, list] of Object.entries(/** @type {Record<string, any[]>} */ (closed ?? {}))) {
    for (const rec of list ?? []) {
      const raw = rec.labels?.["herdr.space"];
      const id = raw ? (machine === "local" ? raw : `${machine}/${raw}`) : null;
      const space = id ? bySpace.get(id) : null;
      const member = id ? members.find(([, m]) => m.endsWith(`#${id}`)) : null;
      // Imported from history (`cards import-sessions`): no space ever held it, so its folder decides.
      const byFolder = () => projectOf({ id: null, machine: machine === "local" ? null : machine, name: "", folder: rec.cwd ?? "" }, projects)?.name;
      const project = (space ? projectOf(space, projects)?.name : null) ?? member?.[0] ?? rec.project ?? byFolder() ?? null;
      const spaceName = space?.name ?? (member ? member[1].replace(/^[^/]*\//, "").replace(/#[^#]*$/, "") : null) ?? rec.space_name ?? null;
      rows.push({ machine, rec, project, spaceName, spaceAlive: Boolean(space) });
    }
  }
  return rows;
}

// The closed rows, worked out again only when the records, the projects or
// the spaces change: on omarchy (45 records) they took 9 ms of a render the
// host cuts off at ~50 ms. The key lists what a row is made of; a record's
// own fields are fixed for its key and closing time.
let closedMemo = { key: null, rows: [] };
function closedRowsCached(projects, all, closed) {
  const recs = Object.entries(closed).map(([machine, list]) => `${machine}:${(list ?? []).map((r) => `${r.key}@${r.closed_at}@${r.superseded ? 1 : 0}${r.resumable ? 1 : 0}@${r.name ?? ""}`).join(",")}`);
  const named = projects.map((p) => `${p.name}=${(p.members ?? []).join(",")}~${(p.match ?? []).join(",")}`);
  const key = [recs.join("|"), named.join("|"), all.map((x) => `${x.id}/${x.name}/${x.machine ?? ""}/${x.folder ?? ""}`).join("|")].join("\n");
  if (key !== closedMemo.key) closedMemo = { key, rows: closedRows(projects, all, closed) };
  return closedMemo.rows;
}

function closedBusy(id, text) {
  const busy = { .../** @type {object} */ (shared("sheprd.closed.busy") ?? {}) };
  if (text) busy[id] = text;
  else delete busy[id];
  setShared("sheprd.closed.busy", busy);
}

function dropClosed(row) {
  const all = { .../** @type {object} */ (shared("sheprd.closed") ?? {}) };
  all[row.machine] = (all[row.machine] ?? []).filter((r) => r.key !== row.rec.key);
  setShared("sheprd.closed", all);
}

const firstLine = (r) => {
  if (!r) return "could not run cards";
  const text = (r.stderr || r.stdout || `exit ${r.code}`).trim();
  if (/invalid choice/.test(text)) return "cards on that machine is older: run git pull && herdr-app/install.sh there";
  return text.split("\n").pop().replace(/^cards: /, "").slice(0, 160);
};

function bringBack(row) {
  const id = closedId(row);
  if (shared("sheprd.closed.busy")?.[id]) return;
  closedBusy(id, "bringing back…");
  runCards(["bring-back", row.rec.key], machineOf(row.machine), 60000).then((r) => {
    closedBusy(id, null);
    if (!r || r.code !== 0) {
      notify({ title: `Could not bring back ${row.rec.name || row.rec.terminal}`, body: firstLine(r), level: "error" });
      return;
    }
    let out = {};
    try {
      out = JSON.parse(r.stdout);
    } catch {
      // started, but no address: nothing to rename or join
    }
    dropClosed(row);
    if (out.address) {
      const address = row.machine === "local" ? out.address : `${row.machine}/${out.address}`;
      const back = /** @type {any[]} */ (shared("sheprd.back") ?? []);
      setShared("sheprd.back", [...back, { address, tab: row.rec.tab_name ?? null, project: row.project, at: Date.now() }]);
    }
  }, () => closedBusy(id, null));
}

function forgetClosed(row) {
  runCards(["forget", row.rec.key], machineOf(row.machine)).then((r) => {
    if (r?.code === 0) dropClosed(row);
    else notify({ title: "Could not delete it from the list", body: firstLine(r), level: "error" });
  }, () => {});
}

// Close an agent and keep it in the closed list: `cards close` on its machine
// asks it to save its notes, waits until it stops, then ends it.
function closeAgent(address, space, tabName, project) {
  const at = address.indexOf("/");
  const machine = at >= 0 ? address.slice(0, at) : undefined;
  const terminal = at >= 0 ? address.slice(at + 1) : address;
  const closing = new Set(/** @type {string[]} */ (shared("sheprd.closing") ?? []));
  if (closing.has(address)) return;
  setShared("sheprd.closing", [...closing, address]);
  const args = ["close", terminal, "--save"];
  if (tabName && !/^\d+$/.test(tabName)) args.push("--tab-name", tabName);
  if (space?.name) args.push("--space-name", space.name);
  if (project) args.push("--project", project);
  const done = () => setShared("sheprd.closing", (shared("sheprd.closing") ?? []).filter((x) => x !== address));
  runCards(args, machine, 300000).then((r) => {
    done();
    if (!r || r.code !== 0) notify({ title: "Not closed", body: firstLine(r), level: "warning" });
    else setShared("sheprd.closed.refresh", Date.now());
  }, done);
}

// What to run by hand for a resumable closed agent: on its machine, in its folder.
// ---- offloaded agents -----------------------------------------------------------
// Offload ends an agent's Claude process and its terminal (its tab goes) to
// free its memory, and keeps its row where it was, greyed ("offloaded");
// Resume brings the same session back in a new tab of its space (`cards
// offload`/`resume` on its machine, which agents can call too). Offloaded rows
// count as no agent. It is the one way to put a Claude agent away: Close, keep
// for later is only for other terminals.

const splitAddress = (address) => {
  const at = address.indexOf("/");
  return at >= 0 ? { machine: address.slice(0, at), terminal: address.slice(at + 1) } : { machine: undefined, terminal: address };
};
const ghostAddress = (machine, rec) => (machine === "local" ? rec.terminal : `${machine}/${rec.terminal}`);
// A row's identity: its address, unless that address now belongs to another
// terminal (another agent in its shell, an id reused after a core restart).
const ghostRowAddress = (machine, rec) => (rec.address_taken ? `${ghostAddress(machine, rec)}#${rec.born}` : ghostAddress(machine, rec));
const ghostId = (row) => `${row.machine}:${row.rec.key}`;

// The offloaded agents as rows of the list: an agent-like record built from where
// it was (its space and tab labels), so it sorts into the same place.
function ghostAgents(offloaded, live) {
  const out = [];
  for (const [machine, list] of Object.entries(/** @type {Record<string, any[]>} */ (offloaded ?? {}))) {
    for (const rec of list ?? []) {
      const address = ghostRowAddress(machine, rec);
      if (!rec.address_taken && live.has(address)) continue; // running again
      const on = (raw) => (raw ? (machine === "local" ? raw : `${machine}/${raw}`) : null);
      const o = rec.offload ?? {};
      out.push({
        address, pane: null, space: on(rec.labels?.["herdr.space"]), space_name: o.space_name ?? "",
        tab: on(rec.labels?.["herdr.tab"]), tab_index: o.tab_index ?? 1e6, tab_name: o.tab_name ?? "",
        status: "offloaded", since: null, app: rec.app ?? "claude-code", program: { name: "claude" },
        title: o.title ?? rec.title ?? "", pane_name: null, seq: 0, pinned: false, focused: false,
        offloaded: { machine, rec },
      });
    }
  }
  return out;
}

// The closed agents as rows of the list, where they were: like an offloaded
// row, greyed, in its project and space (shown when the header's "show closed"
// is on). A row's id is its old address while nothing else has it, so a
// dragged order keeps its slot; else address#born.
function closedAgents(crows, taken) {
  const out = [];
  // Newest first: when ids were reused, the agent that closed last keeps its
  // plain address (its marks and its place in a dragged order).
  const when = (row) => Date.parse(row.rec.closed_at ?? "") || row.rec.born || 0;
  for (const row of [...crows].sort((x, y) => when(y) - when(x))) {
    const rec = row.rec;
    const on = (raw) => (raw ? (row.machine === "local" ? raw : `${row.machine}/${raw}`) : null);
    let address = ghostAddress(row.machine, rec);
    if (taken.has(address)) address = `${address}#${rec.born ?? rec.key}`;
    if (taken.has(address)) continue; // the same record twice: should not happen
    taken.add(address);
    out.push({
      address, pane: null, space: row.spaceAlive ? on(rec.labels?.["herdr.space"]) : null, space_name: row.spaceName ?? "",
      tab: on(rec.labels?.["herdr.tab"]), tab_index: 1e6, tab_name: rec.tab_name ?? "",
      status: "closed", since: null, app: rec.app ?? "claude-code", program: { name: rec.app === "claude-code" ? "claude" : rec.app ?? "" },
      title: rec.title ?? "", pane_name: null, seq: 0, pinned: false, focused: false,
      closed: row,
    });
  }
  return out;
}

// A dragged order, saved: the entries it could not see (closed rows while
// show closed is off, agents in hidden spaces) stay after the entry they
// followed. address#born ids are never saved: they are only a closed row's
// stand-in and come back by space order.
function keepUnseen(old, order) {
  const out = order.filter((k) => !k.includes("#"));
  const seen = new Set(order);
  let after = -1;
  for (const k of old) {
    if (seen.has(k)) after = out.indexOf(k);
    else if (!k.includes("#")) out.splice(++after, 0, k);
  }
  return out;
}

// filter:begin (run in node by tests/test_cards.py)
// Whether a row shows under [filter]. A closed agent shows only in All (when
// the header's show closed is on): never in Marked, Needs you or Working,
// whatever its marks. An offloaded one shows in All, and in Marked when marked.
function inFilter(r, filter) {
  if (r.closed) return filter === "all";
  if (r.offloaded && filter !== "all" && !(filter === "marked" && r.marked)) return false;
  if (filter === "needs-you" && !r.needs && !r.held) return false;
  if (filter === "working" && r.a.status !== "working") return false;
  if (filter === "marked" && !r.marked) return false;
  return true;
}
// filter:end

function busyOffload(address, on) {
  const now = new Set(/** @type {string[]} */ (shared("sheprd.offloading") ?? []));
  if (on) now.add(address);
  else now.delete(address);
  setShared("sheprd.offloading", [...now]);
}

// Asks first when the agent is working or waiting on you (or runs jobs an end
// would stop); otherwise offloads at once.
function requestOffload(address) {
  const a = agents().find((x) => x.address === address);
  if (!a) return;
  if (a.status === "working" || a.status === "blocked") {
    return openConfirmOffload(address, a.status === "working" ? "is working: offloading stops its current turn." : "is waiting on you.");
  }
  offloadAgent(address, false);
}

const openConfirmOffload = (address, reason) => openOverlay({ mod: "sheprd-sidebar", kind: "dialog", width: 400, height: 190, props: { offload: { address, reason } } });

function offloadAgent(address, force) {
  const offloading = /** @type {string[]} */ (shared("sheprd.offloading") ?? []);
  if (offloading.includes(address)) return;
  const a = agents().find((x) => x.address === address);
  const space = a ? spaces().find((s) => s.id === a.space) : null;
  const v = view();
  const project = space ? projectOf(space, v.projects) : null;
  const { machine, terminal } = splitAddress(address);
  const args = ["offload", terminal];
  if (force) args.push("--force");
  if (a?.tab_name && !/^\d+$/.test(a.tab_name)) args.push("--tab-name", a.tab_name);
  if (space?.name) args.push("--space-name", space.name);
  if (project) args.push("--project", project.name);
  if (Number.isInteger(a?.tab_index)) args.push("--tab-index", String(a.tab_index));
  const order = project?.order?.indexOf(address) ?? -1;
  if (order >= 0) args.push("--order", String(order));
  busyOffload(address, true);
  runCards(args, machine, 120000).then((r) => {
    busyOffload(address, false);
    if (r && (r.code === 2 || r.code === 3)) return openConfirmOffload(address, `${firstLine(r)}.`.replace(/; offload it anyway with --force\.$/, "."));
    // No Claude session to offload (just started, a wrapper): close it and keep it for later instead.
    if (r && r.code === 1 && /not running a Claude session/.test(firstLine(r))) return closeAgent(address, space, a?.tab_name, project?.name ?? null);
    if (!r || r.code !== 0) return notify({ title: "Not offloaded", body: firstLine(r), level: "warning" });
    setShared("sheprd.closed.refresh", Date.now());
  }, () => busyOffload(address, false));
}

// Resume: the same session in its own terminal when it is still there, else a
// new tab in its space, with its tab name, project and place in the list.
function resumeOffloaded(row) {
  const id = ghostId(row);
  const address = ghostRowAddress(row.machine, row.rec);
  if (/** @type {string[]} */ ((shared("sheprd.offloading") ?? [])).includes(address)) return;
  busyOffload(address, true);
  runCards(["resume", row.rec.key], machineOf(row.machine), 120000).then((r) => {
    busyOffload(address, false);
    if (!r || r.code !== 0) return notify({ title: "Not resumed", body: firstLine(r), level: "warning" });
    let out = {};
    try {
      out = JSON.parse(r.stdout);
    } catch {
      // resumed; nothing more to place
    }
    const all = { .../** @type {object} */ (shared("sheprd.offloaded") ?? {}) };
    all[row.machine] = (all[row.machine] ?? []).filter((x) => x.key !== row.rec.key);
    setShared("sheprd.offloaded", all);
    if (out.resumed && !out.in_place) {
      // A new terminal: it takes the old one's place in its project's order, its tab name and project.
      const fresh = row.machine === "local" ? out.resumed : `${row.machine}/${out.resumed}`;
      saveView({ projects: view().projects.map((x) => (x.order?.includes(address) ? { ...x, order: x.order.map((k) => (k === address ? fresh : k)) } : x)), marks: teamRenamed(marks(), address, fresh) });
      const back = /** @type {any[]} */ (shared("sheprd.back") ?? []);
      setShared("sheprd.back", [...back, { address: fresh, tab: row.rec.offload?.tab_name ?? null, project: row.rec.offload?.project ?? null, at: Date.now() }]);
    }
    setShared("sheprd.closed.refresh", Date.now());
  }, () => busyOffload(address, false));
  return id;
}

function forgetOffloaded(row) {
  runCards(["forget", row.rec.key], machineOf(row.machine)).then((r) => {
    if (r?.code !== 0) return notify({ title: "Could not delete it", body: firstLine(r), level: "error" });
    const all = { .../** @type {object} */ (shared("sheprd.offloaded") ?? {}) };
    all[row.machine] = (all[row.machine] ?? []).filter((x) => x.key !== row.rec.key);
    setShared("sheprd.offloaded", all);
  }, () => {});
}

const openOffloaded = (row) => openOverlay({ mod: "sheprd-sidebar", kind: "dialog", width: 640, height: 560, props: { offloaded: { machine: row.machine, rec: row.rec } } });

function resumeCommand(rec) {
  const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
  return `${rec.cwd ? `cd ${q(rec.cwd)} && ` : ""}claude --resume ${rec.session}`;
}

// Why a machine's cards could not be read: a line to show instead of an empty list.
const cardsFailure = (r) => (r ? (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n")[0].slice(0, 120) : "could not run it");

// `cards json` from the given machines, merged over the last good result.
async function fetchCards(list) {
  const docs = { .../** @type {object} */ (shared("sheprd.cards") ?? {}) };
  const errs = { .../** @type {object} */ (shared("sheprd.cards.err") ?? {}) };
  const present = new Set(machines().map((m) => m.name ?? "local"));
  let changed = false;
  for (const key of Object.keys(docs)) if (!present.has(key)) { delete docs[key]; changed = true; }
  const got = await Promise.all(list.filter((m) => m.layout !== "unavailable").map(async (m) => {
    const name = m.name ?? "local";
    try {
      const r = await cardsJson(m.name);
      if (r && r.code === 0) {
        delete errs[name];
        return [name, r.stdout === lastRaw.get(name) ? SAME : (lastRaw.set(name, r.stdout), JSON.parse(r.stdout))];
      }
      errs[name] = cardsFailure(r); // not installed there, or the machine went away
    } catch {
      errs[name] = "unreadable answer";
    }
    return null;
  }));
  for (const entry of got) {
    if (!entry || entry[1] === SAME) continue;
    docs[entry[0]] = entry[1];
    changed = true;
  }
  setShared("sheprd.cards.err", errs);
  return changed ? docs : null;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The rail goes by the sidebar's width, as in Herdr's own sidebar mods.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail, or back to the width it had (the same toggle as workspace-chrome's).
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 300) : window()?.platform === "macos" ? 76 : 44 });
}

// A project's rail tag, as sheprd makes it: `short`, else the first letters of
// the first two words ("Acme ops" -> "AO"), else two capitals ("StoreFront" ->
// "SF"), else the first two letters ("Infrastructure" -> "In").
function projectTag(name, short) {
  if (short?.trim()) return [...short.trim()].slice(0, 2).join("");
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return words.slice(0, 2).map((w) => [...w][0].toUpperCase()).join("");
  const capitals = [...name].filter((c) => c !== c.toLowerCase() && c === c.toUpperCase()).slice(0, 2);
  if (capitals.length === 2) return capitals.join("");
  const [first = "", second = ""] = [...name];
  return first.toUpperCase() + second;
}

// A machine's short tag: its `machine_tags` entry, else the name's first part,
// cut to 3 letters when longer than 5 ("development-central" -> "dev").
function machineTag(name) {
  if (!name) return "";
  const tag = view().machine_tags?.[name];
  if (tag) return tag;
  const first = name.split(/[-_.\s]/)[0] || name;
  return first.length > 5 ? first.slice(0, 3) : first;
}

// An agent's work: its card summary, else the terminal's title, else a named
// tab, else [fallback].
const workOf = (r, fallback) => r.summary || r.a.title || (r.a.tab_name && !/^\d+$/.test(r.a.tab_name) ? r.a.tab_name : "") || fallback;

// An agent's hc address as other machines write it: `dev/t7` stays, a local
// `t7` gets this machine's name (once known).
const pingAddress = (address) => (address.includes("/") || !shared("sheprd.hostname") ? address : `${shared("sheprd.hostname")}/${address}`);

function copyText(text, label) {
  exec("wl-copy", [text]).then(
    () => notify({ title: `Copied ${label}`, level: "success", timeout: 2000 }),
    () => notify({ title: label, body: text, level: "info" }));
}

function copyAddress(address) {
  const text = pingAddress(address);
  exec("wl-copy", [text]).catch(() => exec("pbcopy", [])).then(
    () => notify({ title: `Copied ${text}`, level: "success", timeout: 2000 }),
    () => notify({ title: `Address: ${text}`, body: "No clipboard tool here (wl-copy)", level: "info" }));
}

const tokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// groups:begin (run in node by tests/test_cards.py)
// Each project draws in its own retained child view. One render that built
// every row ran 42-81 ms with ~70 agents (about 20 ms of setup, then ~1.5 ms a
// row), the host cuts a render at ~50 ms, and the rows left out changed from
// one render to the next: the list flashed, and a project opened low in the
// list stayed empty. Now the sidebar's render works out the groups and a
// signature of what each one shows; a timer redraws only the groups whose
// signature changed, each in a render of its own.
const GROUP_TICK_MS = 60;
const groupKey = (g) => (g.other ? "\u0000other" : `p:${g.project.name}`);
// The groups to create, redraw and release, given the last render's
// signatures (want) and what each group last drew (have: key -> { sig, redraw }).
function groupWork(want, have, now) {
  const create = [], redraw = [], release = [];
  for (const [key, sig] of want) {
    const g = have.get(key);
    if (!g) create.push(key);
    else if (g.sig !== sig || redrawDue(g.redraw, now)) redraw.push(key);
  }
  for (const key of have.keys()) if (!want.has(key)) release.push(key);
  return { create, redraw, release };
}
// groups:end

// The sidebar (not one of its overlays) whose last render the groups draw from.
let sidebarMain = null;
class ProjectGroup extends View {
  init(p) { this.key = p?.key; }
  update(p) { this.key = p?.key; }
  render() { return sidebarMain?.groupDraw?.(this.key) ?? div(); }
}

export default class SheprdSidebar extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.newProject) return this.initPrompt(cx);
    if (p.newIn) return this.initNew(cx);
    if (p.preview) return this.initPreview(cx);
    if (p.offloaded) return this.initOffloaded(cx);
    if (p.offload) return this.initConfirmOffload(cx);
    if (p.menu) return;
    sidebarMain = this;
    this.groups = new Map();
    this.selected = new Set(); // rows picked with ctrl-click (cmd on macOS), by address
    cx.timer.every(GROUP_TICK_MS, (cx) => this.syncGroups(cx));
    cx.timer.every(LABEL_TICK_MS, () => this.stampLabels());
    this.folded = new Set();
    this.showHidden = localStorage.getItem("showHidden") === "1";
    // Each agent's last state and when it changed (ms; 0 = unknown), kept
    // across restarts. v2: "changed" stamped every first sighting as now.
    this.changed = JSON.parse(localStorage.getItem("changed.v2") ?? "{}");
    for (const c of Object.values(this.changed)) c.first ??= Date.now();
    localStorage.removeItem("changed");
    cx.spawn(async (cx) => {
      try {
        const r = await exec("cards", ["view"]);
        if (r.code === 0) {
          setShared("sheprd.view", JSON.parse(r.stdout));
          relink();
        }
        else this.problem = "cards is not installed here (see herdr-app/README.md)";
      } catch {
        this.problem = "cards is not installed here (see herdr-app/README.md)";
      }
      cx.notify();
    });
    this.loadCards(cx);
    // The companion's view of each agent (context, permission mode, last
    // tool), by address: asked of a machine on hover, at most every 10 s.
    this.facts = new Map();
    this.factsAt = new Map();
    // Read at every start: shared state moved to a new computer (26/12, omarchy
    // to framework) kept the old name, and labels went under the old one's keys.
    exec("hostname", []).then((r) => {
      const name = r.code === 0 ? r.stdout.trim() : "";
      if (name && name !== shared("sheprd.hostname")) setShared("sheprd.hostname", name);
    }, () => {});
    cx.timer.every(CARDS_EVERY_MS, (cx) => this.loadCards(cx));
    // A render that left rows out draws again, at most REDRAW_TRIES times,
    // REDRAW_GAP_MS apart (redrawDue).
    cx.timer.every(1000, (cx) => {
      const now = Date.now();
      if (!redrawDue(this.redraw, now)) return;
      this.redraw = { ...this.redraw, tries: this.redraw.tries + 1, at: now };
      cx.notify();
    });
    // The hovered row, once the pointer rests on it (hoverDue): one redraw.
    cx.timer.every(HOVER_TICK_MS, (cx) => {
      const want = this.hoverWant;
      if (!hoverDue(want, this.hovered, Date.now())) return;
      this.hovered = want.address;
      if (want.address) this.loadFacts(want.address.includes("/") ? want.address.split("/")[0] : null, cx);
      cx.notify();
    });
    this.loadClosed(cx);
    cx.timer.every(CLOSED_EVERY_MS, (cx) => this.loadClosed(cx));
    // What each machine can start, for the New tab or space dialog.
    const loadStartable = async () => {
      const list = machines().filter((x) => x.layout !== "unavailable");
      setShared("sheprd.startable", Object.fromEntries(await Promise.all(list.map(async (m) => [m.name ?? "", await startable(m.name ?? null)]))));
    };
    loadStartable();
    cx.timer.every(60000, () => { loadStartable(); });
    cx.timer.every(30000, (cx) => { relink(); cx.notify(); });
  }

  // Each live agent the document places carries its project and chief as
  // terminal labels, so a reopen elsewhere keeps both (labelPlaces). A few
  // writes a tick; one already sent waits for the labels to come back.
  stampLabels() {
    const have = this.termLabels ?? new Map();
    let n = 0;
    // Sent ones: done once seen, sent again after 30 s (a machine was offline).
    for (const [address, p] of labelPending) {
      const now = have.get(address);
      if (Date.now() - p.at > 300000) labelPending.delete(address); // never seen back: given up after 5 min
      else if (!now) continue;
      else if (Object.entries(p.kv).every(([k, v]) => (now[k] ?? "") === v)) labelPending.delete(address);
      else if (Date.now() - p.at > 30000 && n++ < LABEL_BATCH) sendLabels([address], p.kv);
    }
    for (const [address, want] of this.labelWant ?? []) {
      if (labelPending.has(address)) continue;
      const now = have.get(address);
      if (!now) continue; // not seen with its labels yet: nothing to compare
      const diff = Object.entries(want).filter(([k, v]) => (now[k] ?? "") !== v);
      if (!diff.length) continue;
      sendLabels([address], Object.fromEntries(diff));
      if (++n >= LABEL_BATCH) break;
    }
  }

  // Creates, redraws and releases the project groups (groupWork). A drag
  // moving between groups is noticed here: its handlers ran in a group's own
  // view, so the sidebar draws again to tint and line the right groups.
  syncGroups(cx) {
    const ui = this.drag?.moved ? JSON.stringify([this.drag.over, this.drag.overRow ?? null]) : "";
    if (ui !== (this.uiSeen ?? "")) {
      this.uiSeen = ui;
      cx.notify();
    }
    const want = this.groupSigs;
    if (!want) return;
    const now = Date.now();
    const work = groupWork(want, this.groups, now);
    for (const key of work.release) {
      this.groups.get(key)?.entity.release();
      this.groups.delete(key);
    }
    for (const key of work.redraw) {
      const g = this.groups.get(key);
      if (g.sig === want.get(key)) g.redraw = { ...g.redraw, tries: g.redraw.tries + 1, at: now };
      g.sig = want.get(key);
      cx.notify(g.entity);
    }
    for (const key of work.create) this.groups.set(key, { entity: cx.new(ProjectGroup, { key }), sig: want.get(key), redraw: null });
    if (work.create.length || work.release.length) cx.notify();
  }

  loadFacts(machine, cx) {
    const key = machine ?? "local";
    if (Date.now() - (this.factsAt.get(key) ?? 0) < 10000) return;
    this.factsAt.set(key, Date.now());
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-lc", "conductore-hostd status --json"], { on: machine });
        if (r.code !== 0) return;
        for (const x of JSON.parse(r.stdout).agents ?? []) {
          if (x.hc?.terminal) this.facts.set(machine ? `${machine}/${x.hc.terminal}` : x.hc.terminal, x);
        }
      } catch {
        // no companion there: the details go without it
      }
      cx.notify();
    });
  }

  // A row's hover tooltip: how to ping it, where it runs and what it's doing.
  details(r, now) {
    const a = r.a;
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pane = panes().find((x) => x.pane === a.pane);
    const f = this.facts.get(a.address);
    const since = this.changed[a.address]?.at;
    const lines = [r.name ? `${r.name}: ${workOf(r, a.space_name || a.address)}` : workOf(r, a.space_name || a.address)];
    lines.push(`Ping: ${pingAddress(a.address)}${machine ? "" : `  (here: ${a.address})`}`);
    lines.push(`${a.space_name || "?"} · tab ${a.tab_index}${machine ? ` · ${machine}` : ""}`);
    if (pane?.cwd) lines.push(`${pane.cwd}${pane.branch ? ` (${pane.branch})` : ""}`);
    lines.push(`${a.app || a.program?.name || "agent"} · ${a.status}${since ? ` for ${duration(now - since)}` : ""}`);
    if (f?.usage?.contextUsedPct != null) lines.push(`Context ${f.usage.contextUsedPct}% of ${f.usage.windowLabel ?? "?"} (${tokens(f.usage.contextTokens ?? 0)} tokens)`);
    if (f?.permissionMode) lines.push(`Permissions: ${f.permissionMode}`);
    if (f?.lastToolName && a.status === "working") lines.push(`Last tool: ${f.lastToolName}`);
    if (f?.startedAt) lines.push(`Session started ${duration(now - f.startedAt)} ago`);
    if (r.questions) lines.push(`${r.questions} open question${r.questions > 1 ? "s" : ""}`);
    if (!f) lines.push(this.factsAt.has(machine ?? "local") ? "No companion facts for it" : "Asking the companion…");
    lines.push("Shift-click: copy the address");
    return lines.join("\n");
  }

  // Every reachable machine's cards, into shared state for the panel too. One
  // load at a time, machines asked in parallel; a machine that fails this time
  // keeps its last cards.
  loadCards(cx) {
    this.hcNames = hcNames();
    const ts = terminals();
    // Only terminals that come with labels: without, nothing is compared.
    this.termLabels = new Map(ts.filter((x) => x.labels).map((x) => [x.address, x.labels]));
    setShared("sheprd.labels.seen", [ts.length, this.termLabels.size]); // checked on the device (SHE-100033)
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        storeCards(await fetchCards(machines()));
        setShared("sheprd.cards.at", Date.now());
        this.openDocs();
      } finally {
        this.loading = false;
      }
      cx.notify();
    });
  }

  loadClosed(cx) {
    if (this.loadingClosed) return;
    this.loadingClosed = true;
    this.closedAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const got = await fetchClosed(machines());
        setShared("sheprd.closed", got.closed);
        setShared("sheprd.offloaded", got.offloaded);
      } finally {
        this.loadingClosed = false;
      }
      cx.notify();
    });
  }

  // An agent brought back shows up as a new terminal: give its tab its old
  // name and, when its space was new, put that space in its old project.
  welcomeBack(all, spaceById, projects) {
    const back = /** @type {any[]} */ (shared("sheprd.back") ?? []);
    if (!back.length) return;
    const now = Date.now();
    const left = back.filter((b) => {
      const a = all.find((x) => x.address === b.address);
      if (!a) return now - b.at < 60000;
      if (b.tab && /^\d+$/.test(a.tab_name ?? "")) run("tab.rename", { id: a.tab, name: b.tab });
      const space = spaceById.get(a.space);
      // Only a space no project holds by ref (a new one): one that is still
      // there keeps where it was put since, not where it was at close time.
      const placedByRef = space && projects.some((x) => (x.members ?? []).some((k) => isRef(k, space)));
      if (b.project && space && !placedByRef && projectOf(space, projects)?.name !== b.project) moveSpace(space, b.project);
      return false;
    });
    if (left.length !== back.length) setShared("sheprd.back", left);
  }

  // A closed agent in its place, like an offloaded one: greyed, a hollow dot,
  // "closed" and when in the age's place, ↺ to bring it back. Click: how its
  // conversation ended, and Bring back; right-click: the menu.
  closedRow(t, r, detailed, busyAll, now) {
    const row = r.a.closed;
    const rec = row.rec;
    const id = closedId(row);
    const busy = busyAll[id];
    const machine = row.machine !== "local" ? machineTag(row.machine) : "";
    const space = row.spaceName || rec.tab_name || rec.cwd || "";
    const label = closedName(rec);
    const when = closedWhen(rec, now);
    const marker = div().flex_none().text_size(10.5).text_color(t.dim).child(busy ?? (rec.superseded ? "replaced" : "closed"));
    const back = rec.superseded ? null
      : div().id(`cb-${id}`).flex_none().w(22).h(20).rounded(5).flex().items_center().justify_center().text_size(13)
        .text_color(busy ? t.dim : t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground))
        .tooltip(busy ?? (row.spaceAlive ? "Bring back, into its space" : "Bring back, into a new space in its project"))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          bringBack(row);
        })
        .child(busy ? "…" : "↺");
    const dot = div().size(7).mx(3).flex_none().rounded(4).border(1).border_color(t.dim);
    const base = h_flex().id(`cg-${id}`).px(8).flex_none().rounded(8).items_center().gap(8)
      .opacity(busy ? 0.35 : 0.5).cursor_pointer().hover((s) => s.bg(t.hover).opacity(0.9))
      .tooltip(`${label} — closed${when ? ` ${when}` : ""}: its terminal is gone.\n${rec.cwd ?? ""}\nClick: how it ended, and Bring back.`)
      .on_click(() => openPreview(row))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "sheprd-sidebar", kind: "popup", width: 220, height: (rec.superseded ? 2 : rec.resumable ? 4 : 3) * 28 + 10, props: { menu: { closed: row } } });
      });
    if (!detailed) {
      return base.h(28).child(dot)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label))
        .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
        .child(marker)
        .when(Boolean(back), (el) => el.child(back));
    }
    return base.py(4).items_start()
      .child(div().pt(3).flex_none().child(dot))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label))
          .child(marker))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child([space, when, machine].filter(Boolean).join(" · "))))
      .when(Boolean(back), (el) => el.child(back));
  }

  // The preview dialog: how a closed agent's conversation ended, read from its
  // transcript on its own machine (`cards preview`).
  initPreview(cx) {
    const row = props().preview;
    this.preview = { loading: true, messages: [], error: null };
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      const r = await runCards(["preview", row.rec.key, "--messages", "10"], machineOf(row.machine), 20000);
      try {
        if (r?.code !== 0) throw new Error(firstLine(r) || "could not read it");
        this.preview = { loading: false, messages: JSON.parse(r.stdout).messages ?? [], error: null };
      } catch (err) {
        this.preview = { loading: false, messages: [], error: String(err?.message ?? err) };
      }
      cx.notify();
    });
  }

  previewView(t) {
    const p = props();
    const row = p.preview;
    const rec = row.rec;
    const pv = this.preview ?? { loading: true, messages: [] };
    const meta = [row.project ?? "Other", row.spaceName, closedWhen(rec, Date.now()), row.machine !== "local" ? machineTag(row.machine) : null].filter(Boolean).join(" · ");
    const stamp = (at) => {
      const d = new Date(at ?? "");
      return Number.isFinite(d.getTime()) ? ` · ${d.toLocaleString([], { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}` : "";
    };
    const body = pv.loading ? "_Reading the transcript…_"
      : pv.error ? `_${pv.error}_`
      : pv.messages.length ? pv.messages.map((m) => `**${m.role === "you" ? "You" : "Claude"}**${stamp(m.at)}\n\n${m.text}`).join("\n\n---\n\n")
      : "_Nothing to show: no messages in its transcript._";
    const button = (id, label, action, primary) => div().id(id).px(12).h(30).flex().items_center().rounded(7).cursor_pointer()
      .bg(primary ? t.solid : t.raised).when(primary, (el) => el.text_color(t.solid_foreground))
      .on_click(() => { closeOverlay(p.overlay); action(); }).child(label);
    const close = () => closeOverlay(p.overlay);
    const back = () => { close(); bringBack(row); };
    const where = row.spaceAlive ? "in a new tab of its space" : "in a new space in its project";
    return v_flex().size_full().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(12.8)
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "enter" && !rec.superseded) back();
        if (e.key === "escape") close();
      })
      .child(v_flex().gap(2).flex_none()
        .child(div().text_size(14).font_semibold().truncate().child(closedName(rec)))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(meta)))
      .child(v_flex().id("pv-body").flex_1().min_h(0).overflow_y_scrollbar().child(TextView.markdown(`pv-${closedId(row)}`, body).selectable(true)))
      // The big one, as on an offloaded agent: the same session, back in its place.
      .when(!rec.superseded, (el) => el.child(div().id("pv-back").h(44).flex_none().rounded(9).flex().items_center().justify_center().gap(8).cursor_pointer()
        .bg(t.solid).text_color(t.solid_foreground).text_size(14).font_semibold()
        .tooltip(`The same session, ${where} (Enter)`)
        .on_click(back)
        .child(div().child("Bring back"))
        .child(div().text_size(11).font_normal().opacity(0.8).child(where))))
      .child(h_flex().gap(8).flex_none().items_center()
        .child(button("pv-forget", "Delete it", () => forgetClosed(row)))
        .child(div().flex_1())
        .child(button("pv-close", "Close", () => {})));
  }

  // ---- offloaded agents -----------------------------------------------------

  // Requests from the leader keys (ctrl+space O offload, Y resume), which run in
  // another mod: taken once, by the list.
  takeRequests() {
    const req = /** @type {any} */ (shared("sheprd.request"));
    if (!req || req.at <= (this.requestAt ?? 0)) return;
    this.requestAt = req.at;
    setShared("sheprd.request", null);
    if (req.offload) return requestOffload(req.offload);
    if (req.resume) {
      for (const [machine, list] of Object.entries(/** @type {Record<string, any[]>} */ (shared("sheprd.offloaded") ?? {}))) {
        const rec = (list ?? []).find((x) => !x.address_taken && ghostAddress(machine, x) === req.resume);
        if (rec) return resumeOffloaded({ machine, rec });
      }
    }
  }

  // Greyed, where it was: the name, its space under it, "offloaded" in the
  // age's place. Click: what it last said, and Resume; right-click: the menu.
  ghostRow(t, r, busy, detailed) {
    const a = r.a;
    const ghost = { machine: a.offloaded.machine, rec: a.offloaded.rec };
    const machine = a.address.includes("/") ? machineTag(a.address.split("/")[0]) : "";
    const space = a.space_name || a.tab_name || r.space?.name || a.address;
    const label = r.name || r.summary || a.title || space;
    const at = Date.parse(ghost.rec.offloaded_at ?? "");
    const ago = Number.isFinite(at) ? ` ${duration(Date.now() - at)} ago` : "";
    const marker = div().flex_none().text_size(10.5).text_color(t.dim).child(busy ? "…" : "offloaded");
    const dot = div().size(7).mx(3).flex_none().rounded(4).border(1).border_color(t.dim);
    const base = h_flex().id(`og-${a.address}`).px(8).flex_none().rounded(8).items_center().gap(8)
      .opacity(busy ? 0.35 : 0.6).cursor_pointer().hover((s) => s.bg(t.hover).opacity(0.9))
      .when(r.highlighted, (el) => el.border_l_2().border_color(HIGHLIGHT))
      .tooltip(`${label} — offloaded${ago}: its process ended to free memory.\nClick: what it last said, and Resume.`)
      .on_click(() => openOffloaded(ghost))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "sheprd-sidebar", kind: "popup", width: 240, height: 4 * 28 + 10, props: { menu: { offloaded: ghost, address: a.address } } });
      });
    if (!detailed) {
      return base.h(28).child(dot)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label))
        .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
        .child(marker);
    }
    return base.py(4).items_start()
      .child(div().pt(3).flex_none().child(dot))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(label))
          .child(marker))
        .child(h_flex().gap(4).min_w(0).text_size(11).text_color(t.dim)
          .when(Boolean(r.ticket), (el) => el.child(div().flex_none().child(r.ticket.id)).child(div().flex_none().child("·")))
          .child(div().flex_1().min_w(0).truncate().child(machine ? `${space} · ${machine}` : space))));
  }

  // The dialog of an offloaded agent: what it last said (saved when it was
  // offloaded), its last screen lines, and Resume (Enter).
  initOffloaded(cx) {
    const { machine, rec } = props().offloaded;
    this.saved = { loading: true, messages: [], screen: null, error: null };
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      const r = await runCards(["preview", rec.key, "--messages", "12"], machineOf(machine), 20000);
      try {
        if (r?.code !== 0) throw new Error(firstLine(r) || "could not read it");
        const got = JSON.parse(r.stdout);
        this.saved = { loading: false, messages: got.messages ?? [], screen: got.screen ?? null, error: null };
      } catch (err) {
        this.saved = { loading: false, messages: [], screen: null, error: String(err?.message ?? err) };
      }
      cx.notify();
    });
  }

  offloadedView(t) {
    const p = props();
    const ghost = p.offloaded;
    const rec = ghost.rec;
    const sv = this.saved ?? { loading: true, messages: [] };
    const o = rec.offload ?? {};
    const at = Date.parse(rec.offloaded_at ?? "");
    const meta = [o.project ?? null, o.space_name || null, o.tab_name || null, Number.isFinite(at) ? `offloaded ${duration(Date.now() - at)} ago` : "offloaded",
      ghost.machine !== "local" ? machineTag(ghost.machine) : null].filter(Boolean).join(" · ");
    const fence = (text) => "```\n" + String(text).replace(/```/g, "ˋˋˋ") + "\n```";
    const body = sv.loading ? "_Reading what it saved…_"
      : sv.error ? `_${sv.error}_`
      : [sv.messages.length ? sv.messages.map((m) => `**${m.role === "you" ? "You" : "Claude"}**\n\n${m.text}`).join("\n\n---\n\n") : "_No messages saved._",
        sv.screen ? `**Its last screen lines**\n\n${fence(sv.screen)}` : ""].filter(Boolean).join("\n\n---\n\n");
    const close = () => closeOverlay(p.overlay);
    const resume = () => { close(); resumeOffloaded(ghost); };
    const where = rec.in_place_alive ? "in its own terminal and tab" : "in a new tab of its space";
    const button = (id, label, action) => div().id(id).px(12).h(30).flex().items_center().rounded(7).cursor_pointer()
      .bg(t.raised).hover((s) => s.bg(t.hover)).on_click(() => { close(); action(); }).child(label);
    return v_flex().size_full().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(12.8)
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "enter") resume();
        if (e.key === "escape") close();
      })
      .child(v_flex().gap(2).flex_none()
        .child(div().text_size(14).font_semibold().truncate().child(rec.name || o.title || rec.title || rec.terminal))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(meta)))
      .child(v_flex().id("og-body").flex_1().min_h(0).overflow_y_scrollbar().child(TextView.markdown(`og-${ghostId(ghost)}`, body).selectable(true)))
      // The big one: the same session, back where it was.
      .child(div().id("og-resume").h(44).flex_none().rounded(9).flex().items_center().justify_center().gap(8).cursor_pointer()
        .bg(t.solid).text_color(t.solid_foreground).text_size(14).font_semibold()
        .tooltip(`The same Claude session, ${where} (Enter)`)
        .on_click(resume)
        .child(div().child("Resume"))
        .child(div().text_size(11).font_normal().opacity(0.8).child(where)))
      .child(h_flex().gap(8).flex_none().items_center()
        .child(button("og-forget", "Delete it", () => forgetOffloaded(ghost)))
        .child(div().flex_1())
        .child(button("og-close", "Close", () => {})));
  }

  // Offload asks first when the agent works, waits on you or runs jobs.
  initConfirmOffload(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  confirmOffloadView(t) {
    const p = props();
    const { address, reason } = p.offload;
    const a = agents().find((x) => x.address === address);
    const name = (this.hcNames ?? hcNames()).get(address) || a?.title || a?.space_name || address;
    const close = () => closeOverlay(p.overlay);
    const go = () => { close(); offloadAgent(address, true); };
    const button = (id, label, action, primary) => div().id(id).px(14).h(32).flex().items_center().rounded(7).cursor_pointer()
      .bg(primary ? t.solid : t.raised).when(primary, (el) => el.text_color(t.solid_foreground)).on_click(action).child(label);
    return v_flex().size_full().p(16).gap(10).bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "enter") go();
        if (e.key === "escape") close();
      })
      .child(div().text_size(14).font_semibold().truncate().child(`Offload ${name}?`))
      .child(div().text_color(t.muted).child(`It ${reason} Its row stays where it is; Resume brings the same session back.`))
      .child(div().flex_1())
      .child(h_flex().gap(8).flex_none().items_center()
        .child(div().flex_1())
        .child(button("ofc-cancel", "Cancel", close))
        .child(button("ofc-go", "Offload anyway", go, true)));
  }

  // sheprd-doc: an agent recorded a document to show (`cards doc`). Each new one
  // opens a split right of that agent with the sheprd-doc mod, unless the
  // agent's document pane is still open (it beats sheprd.doc.open), which then
  // shows the new file itself. A fresh install marks what is there as seen.
  openDocs() {
    let seen = null;
    try { seen = JSON.parse(localStorage.getItem("docsSeen") ?? "null"); } catch { seen = null; }
    const fresh = seen === null;
    seen = seen ?? {};
    const open = /** @type {Record<string, number>} */ (shared("sheprd.doc.open") ?? {});
    let changed = fresh;
    for (const [machine, doc] of Object.entries(/** @type {Record<string, any>} */ (shared("sheprd.cards") ?? {}))) {
      for (const [terminal, d] of Object.entries(doc?.docs ?? {})) {
        const address = machine === "local" ? terminal : `${machine}/${terminal}`;
        const key = `${d.seq}@${d.at}`;
        if (seen[address] === key) continue;
        seen[address] = key;
        changed = true;
        if (fresh || Date.now() - (open[address] ?? 0) < 6000) continue;
        const a = agents().find((x) => x.address === address);
        if (a) run("pane.split", { direction: "right", pane: a.pane, mod: "sheprd-doc", props: { address } });
      }
    }
    if (changed) try { localStorage.setItem("docsSeen", JSON.stringify(seen)); } catch { /* not remembered */ }
  }

  // Stamps agents whose state changed (for the age column and the sort); done
  // and idle count as one. A first sighting isn't a change: a working agent
  // counts from now, anything else from its tab's last change if the app saw
  // one, else unknown (0). Returns the agents never seen before, once the
  // sidebar has seen any (so a fresh install doesn't count everyone as new).
  track(list, now) {
    let dirty = false;
    const fresh = [];
    const known = Object.keys(this.changed).length > 0;
    let tabById = null;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      const prev = this.changed[a.address];
      if (prev?.s === s) continue;
      let at = now;
      if (!prev && s !== "working") {
        tabById ??= new Map(spaces().flatMap((sp) => sp.tabs ?? []).map((x) => [x.id, x]));
        at = tabById.get(a.tab)?.changed_at ?? 0;
      }
      if (!prev && known) fresh.push(a.address);
      this.changed[a.address] = { s, at, first: prev?.first ?? now };
      dirty = true;
    }
    if (!dirty) return fresh;
    // Forgotten 30 days after first seen once gone, so an agent on a machine
    // that drops off for a while isn't "new" when it comes back.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - (c.first ?? c.at) > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed.v2", JSON.stringify(this.changed));
    return fresh;
  }

  // An agent that turns blocked or done: the attention sound and, when the app
  // isn't in front, a desktop notification. Per project: a muted project
  // (right-click its header) stays quiet. The first look at each agent only
  // records its state.
  attend(list, spaceById) {
    this.seen ??= new Map();
    const v = view();
    for (const a of list) {
      const before = this.seen.get(a.address);
      this.seen.set(a.address, a.status);
      if (before === undefined || before === a.status) continue;
      if (a.status !== "blocked" && a.status !== "done") continue;
      const active = window()?.active;
      if (active && a.focused) continue;
      if (isHiddenSpace(spaceById.get(a.space), v.hidden)) continue; // hidden: quiet too
      const project = projectOf(spaceById.get(a.space), v.projects);
      if (project ? project.muted : v.other_muted) continue;
      playSound(a.status === "done" ? "done" : "blocked");
      if (!active) {
        const machine = a.address.includes("/") ? ` · ${machineTag(a.address.split("/")[0])}` : "";
        exec("notify-send", ["-a", "sheprd", `${a.space_name || a.address}${machine}: ${a.status === "done" ? "finished" : "needs you"}`, a.title || ""]).catch(() => {});
      }
    }
  }

  // ---- popups -------------------------------------------------------------

  initPrompt(_cx) {
    this.text = "";
    this.input = InputState.new({ value: "" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", () => this.createProject());
    this.input.focus();
  }

  createProject() {
    const p = props();
    const name = this.text.trim();
    closeOverlay(p.overlay);
    if (!name) return;
    const space = spaces().find((s) => s.id === p.newProject.space);
    if (!space) return;
    const projects = placed(view().projects, space, null, agentKeysIn(space), liveIds());
    projects.push({ name, members: [spaceRef(space)], match: [], agents: agentKeysIn(space) });
    saveView({ projects });
  }

  // ---- new tab or space ---------------------------------------------------

  initNew(cx) {
    const p = props().newIn;
    this.places = placesFor(p.project);
    this.pick = p.space ? Math.max(0, this.places.findIndex((x) => x.space === p.space)) : 0;
    this.what = localStorage.getItem("new.what") ?? "shell";
    // machine (null: this one) -> agents installed there, as asked before opening
    this.agentsOn = new Map(Object.entries(p.agents ?? {}).map(([m, list]) => [m || null, list]));
    this.folder = InputState.new({ value: this.places[this.pick]?.folder ?? "", placeholder: "Folder (empty: home)" });
    this.task = InputState.new({ value: "", placeholder: "First message (agents only, optional)" });
    this.task.on("submit", () => this.createNew());
    this.loadAgents(cx);
  }

  loadAgents(cx) {
    const machine = this.places[this.pick]?.machine ?? null;
    if (this.agentsOn.has(machine)) return;
    this.agentsOn.set(machine, null);
    cx.spawn(async (cx) => {
      try {
        this.agentsOn.set(machine, await startable(machine));
      } finally {
        cx.notify();
      }
    });
  }

  createNew() {
    const p = props();
    const place = this.places[this.pick];
    closeOverlay(p.overlay);
    if (!place) return;
    const agent = (this.agentsOn.get(place.machine) ?? []).find((a) => a.key === this.what);
    const task = agent ? this.task.value().trim() : "";
    const start = { ...(agent ? { argv: agent.run } : {}), ...(task ? { task } : {}) };
    localStorage.setItem("new.what", agent ? agent.key : "shell");
    const folder = this.folder.value().trim();
    if (place.space) return run("tab.new", { space: place.space, ...(folder ? { folder } : {}), ...start });
    // The new space joins the project once it shows up (render picks it up).
    if (p.newIn.project !== null) setShared("sheprd.joining", { project: p.newIn.project, machine: place.machine, before: spaces().map((s) => s.id), at: Date.now() });
    // Always name the machine: without one, space.new from a click goes to the
    // focused space's machine, not the one picked ("": this computer).
    run("space.new", { ...(folder ? { folder } : {}), machine: place.machine ?? "", ...start });
  }

  newView(t) {
    const p = props();
    const place = this.places[this.pick];
    const agents = place ? this.agentsOn.get(place.machine) : [];
    const pill = (id, label, on, action) => h_flex().id(id).h(26).px(10).rounded(6).items_center().text_size(12)
      .bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .cursor_pointer().hover((el) => el.text_color(t.foreground))
      .on_click((_e, cx) => { action(); cx.notify(); }).child(label);
    const line = (x, i) => h_flex().id(`ni-${i}`).h(28).px(8).gap(8).flex_none().rounded(6).items_center()
      .when(i === this.pick, (el) => el.bg(t.selected))
      .cursor_pointer().hover((el) => el.bg(t.hover))
      .on_click((_e, cx) => {
        this.pick = i;
        this.folder.set_value(x.folder);
        this.loadAgents(cx);
        cx.notify();
      })
      .child(div().flex_none().text_color(t.dim).child(x.space ? "Tab in" : "+"))
      .child(div().flex_1().min_w(0).truncate().text_color(x.space ? t.foreground : t.muted).child(x.label))
      .when(Boolean(x.machine && x.space), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(machineTag(x.machine))));
    const name = p.newIn.project ?? "Other";
    const picked = (agents ?? []).some((a) => a.key === this.what);
    const panel = v_flex().w_full().p(14).gap(8).rounded(10).border_1().border_color(t.border).shadow_lg()
      .bg(t.popover).text_color(t.foreground).text_size(12.8)
      .child(div().text_size(14).font_semibold().child(`New in ${name}`))
      .child(div().text_size(11).text_color(t.dim).child("Where"))
      .child(v_flex().id("ni-places").h(28 * Math.min(this.places.length, 8)).flex_none().overflow_y_scrollbar().children(this.places.map(line)))
      .child(Input.new(this.folder).h(30).px(8).rounded(7).border_1().border_color(t.border).bg(t.background))
      .child(div().text_size(11).text_color(t.dim).child("What"))
      .child(h_flex().gap(6).flex_wrap()
        .child(pill("nw-shell", "Terminal", !picked, () => { this.what = "shell"; }))
        .children((agents ?? []).map((a) => pill(`nw-${a.key}`, a.name, a.key === this.what, () => { this.what = a.key; })))
        .when(agents === null, (el) => el.child(div().text_size(11).text_color(t.dim).child("finding agents…"))))
      .when(picked, (el) => el.child(Input.new(this.task).h(30).px(8).rounded(7).border_1().border_color(t.border).bg(t.background)))
      .child(h_flex().gap(8).justify_end()
        .child(div().id("ni-cancel").px(12).h(30).flex().items_center().rounded(7).bg(t.raised).cursor_pointer().on_click(() => closeOverlay(p.overlay)).child("Cancel"))
        .child(div().id("ni-go").px(12).h(30).flex().items_center().rounded(7).bg(t.solid).text_color(t.solid_foreground).cursor_pointer().on_click(() => this.createNew()).child("Create")));
    return v_flex().size_full().justify_center().child(panel);
  }

  promptView(t) {
    const p = props();
    return v_flex().w_full().p(16).gap(10).bg(t.popover).text_color(t.foreground)
      .child(div().text_size(14).font_semibold().child("New project"))
      .child(div().text_size(11.5).text_color(t.dim).child(`Starts with ${p.newProject.key}. Add more spaces from their right-click menu.`))
      .child(Input.new(this.input).h(34).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(12.8))
      .child(h_flex().gap(8).justify_end()
        .child(div().id("np-cancel").px(12).h(30).flex().items_center().rounded(7).bg(t.raised).cursor_pointer().on_click(() => closeOverlay(p.overlay)).child("Cancel"))
        .child(div().id("np-save").px(12).h(30).flex().items_center().rounded(7).bg(t.solid).text_color(t.solid_foreground).cursor_pointer().on_click(() => this.createProject()).child("Create")));
  }

  menuView(t) {
    const p = props();
    const { address, seq, key, unhideOnly } = p.menu;
    const space = spaces().find((s) => s.id === p.menu.space);
    const isHidden = space ? isHiddenSpace(space, view().hidden) : view().hidden.includes(key);
    // Unhide: this space only (its twins stay hidden); a key with no live space goes.
    const unhide = () => saveView({ hidden: space ? untie(view().hidden, space) : view().hidden.filter((h) => h !== key) });
    const m = marks();
    const marked = m.marked.includes(address);
    const projects = view().projects;
    const item = (id, label, action, dim = false) => h_flex().id(id).h(28).px(8).rounded(6).items_center()
      .text_color(dim ? t.muted : t.foreground).hover((el) => el.bg(t.hover)).cursor_pointer()
      .on_click(() => { closeOverlay(p.overlay); action(); }).child(label);
    // Moved to a project: out of its team too, as a drag does.
    const moveTo = (name) => moveAgents([address], name);
    if (p.menu.project !== undefined) {
      const name = p.menu.project;
      const other = name === null;
      const muted = other ? Boolean(view().other_muted) : Boolean(projects.find((x) => x.name === name)?.muted);
      const setMuted = (on) => other
        ? saveView({ other_muted: on })
        : saveView({ projects: view().projects.map((x) => (x.name === name ? { ...x, muted: on } : x)) });
      // Up and down go past the next project on screen (empty ones are not
      // shown); Other stays last.
      const peers = other ? [] : (p.menu.shown ?? []);
      const at = peers.indexOf(name);
      return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
        .child(item("m-new", "New tab or space…", () => openNew(name)))
        .child(item("m-mute", muted ? "Unmute: sound and notify again" : "Mute: no sound or notification", () => setMuted(!muted)))
        .when(at > 1, (el) => el.child(item("m-top", "Move to top", () => moveProject(name, peers[0], false))))
        .when(at > 0, (el) => el.child(item("m-up", "Move up", () => moveProject(name, peers[at - 1], false))))
        .when(at >= 0 && at < peers.length - 1, (el) => el.child(item("m-down", "Move down", () => moveProject(name, peers[at + 1], true))))
        .when(at >= 0 && at < peers.length - 2, (el) => el.child(item("m-bottom", "Move to bottom", () => moveProject(name, peers[peers.length - 1], true))));
    }
    if (p.menu.offloaded) {
      const ghost = p.menu.offloaded;
      return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
        .child(item("m-resume", "Resume", () => resumeOffloaded(ghost)))
        .child(item("m-read", "What it last said…", () => openOffloaded(ghost)))
        .child(item("m-cmd", "Copy resume command", () => copyText(resumeCommand(ghost.rec), "the resume command")))
        .child(item("m-forget", "Delete it", () => forgetOffloaded(ghost), true));
    }
    if (p.menu.closed) {
      const row = p.menu.closed;
      // Superseded: its name runs a newer session now; resuming this one would act on old state.
      return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
        .child(item("m-preview", "Read how it ended", () => openPreview(row)))
        .when(!row.rec.superseded, (el) => el.child(item("m-back", "Bring back", () => bringBack(row))))
        .when(!row.rec.superseded && Boolean(row.rec.resumable), (el) => el.child(item("m-cmd", "Copy resume command", () => copyText(resumeCommand(row.rec), "the resume command"))))
        .child(item("m-forget", "Delete it", () => forgetClosed(row), true));
    }
    if (unhideOnly) {
      return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
        .child(item("m-unhide", "Unhide this space", unhide));
    }
    // Chiefs and teams go by id (agentId); the opener sent each address's.
    const addresses = p.menu.addresses ?? [address];
    const ids = p.menu.ids ?? addresses;
    const myId = ids[0] ?? address;
    const team = teamMap(m);
    const chief = m.highlighted.includes(myId) || m.highlighted.includes(address);
    const member = p.menu.member ?? ids.some((k) => team[k]);
    const chiefs = p.menu.chiefs ?? [];
    const extra = p.menu.extra ?? 0;
    const label = (id, text) => div().id(id).px(8).pt(2).pb(4).text_size(11).text_color(t.dim).truncate().child(text);
    // A menu from a selection: what can be done to all of them at once.
    const cleared = () => setShared("sheprd.selected.cleared", Date.now());
    const chiefItems = chiefs.length
      ? [label("m-cl", addresses.length > 1 ? `Put ${addresses.length} agents in a chief's team` : "Put in a chief's team"),
        ...chiefs.map((c, i) => item(`m-c${i}`, c.label, () => { saveMarks((x) => teamJoined(x, c.id, p.menu.joinIds ?? ids)); cleared(); }))]
      : [];
    if (addresses.length > 1) {
      return v_flex().size_full().p(5).bg(t.popover).text_size(12.8)
        .child(label("m-sel", `${addresses.length} agents selected`))
        .when(member, (el) => el.child(item("m-leave", "Leave their chiefs' teams", () => { saveMarks((x) => teamLeft(x, ids)); clearChiefLabels(addresses); cleared(); })))
        .child(item("m-clear", "Clear the selection", cleared, true))
        .child(div().pt(4).pb(4).child(div().h(1).bg(t.border)))
        .child(v_flex().id("m-projects").h(menuHeight(projects.length + extra) - MENU_MULTI).flex_none().overflow_y_scrollbar()
          .children(chiefItems)
          .child(label("m-pl", `Move ${addresses.length} agents to`))
          .children(projects.map((x, i) => item(`m-p${i}`, x.name, () => { moveAgents(addresses, x.name); cleared(); })))
          .child(item("m-other", "Other", () => { moveAgents(addresses, null); cleared(); }, true)));
    }
    // Mark, read and hide first, so they never scroll away; the projects
    // scroll when the window is too short for all of them.
    return v_flex().size_full().p(5).bg(t.popover).text_size(12.8)
      .child(item("m-new", "New tab or space here…", () => openNew(space ? projectOf(space, projects)?.name ?? null : null, space?.id ?? null)))
      .child(item("m-copy", `Copy address ${pingAddress(address)}`, () => copyAddress(address)))
      .child(item("m-mark", marked ? "Unmark" : "Mark", () => toggleMarked(address)))
      .child(item("m-hl", chief ? "Unmark chief" : "Mark as chief", () => toggleChief(myId, address)))
      .when(member, (el) => el.child(item("m-leave", "Leave its chief's team", () => { saveMarks((x) => teamLeft(x, ids)); clearChiefLabels(addresses); })))
      // Read: out of Needs you until its next change. Unread: in it until opened.
      .child(p.menu.needs
        ? item("m-read", "Mark read", () => saveMarks((x) => ({ ...x, unread: x.unread.filter((u) => u !== address), dismissed: [...x.dismissed.filter((d) => !d.startsWith(`${address}@`)), `${address}@${seq}`].slice(-200) })))
        : item("m-read", "Mark unread", () => saveMarks((x) => ({ ...x, unread: [...x.unread.filter((u) => u !== address), address], dismissed: x.dismissed.filter((d) => !d.startsWith(`${address}@`)) }))))
      .child(isHidden
        ? item("m-unhide", "Unhide this space", unhide)
        : item("m-hide", "Hide this space", () => space && saveView({ hidden: [...view().hidden, spaceRef(space)] }), true))
      .when(agents().find((x) => x.address === address)?.app === "claude-code", (el) => el.child(item("m-offload", "Offload: end it, keep its row (ctrl+space O)", () => requestOffload(address))))
      .when(agents().find((x) => x.address === address)?.app !== "claude-code", (el) => el.child(item("m-close", "Close, keep for later", () => {
        const a = agents().find((x) => x.address === address);
        closeAgent(address, space, a?.tab_name, space ? projectOf(space, projects)?.name ?? null : null);
      }, true)))
      .child(div().pt(4).pb(4).child(div().h(1).bg(t.border)))
      .child(div().px(8).pt(2).pb(4).text_size(11).text_color(t.dim).truncate().child(`Move ${key} to`))
      // An explicit height: a flex_1 list inside the popup collapsed to nothing.
      .child(v_flex().id("m-projects").h(menuHeight(projects.length + extra) - MENU_FIXED - (member ? 28 : 0)).flex_none().overflow_y_scrollbar()
        .when(!chief, (el) => el.children(chiefItems))
        .children(projects.map((x, i) => item(`m-p${i}`, x.name, () => moveTo(x.name))))
        .child(item("m-other", "Other", () => moveTo(null), true))
        .child(item("m-new", "New project…", () => openOverlay({ mod: "sheprd-sidebar", kind: "dialog", width: 360, height: 190, props: { newProject: { key, space: p.menu.space } } }))));
  }

  // ---- chiefs of staff ---------------------------------------------------------

  // Each chief, then one line for its team ("6 agents · 2 need you"), which
  // opens all of them below it, indented. Folded, a filtered view still shows
  // the members in its filter (a marked member in Marked, one that needs you
  // in Needs you); All shows none. Being a chief marks nobody: a member is
  // marked or not on its own. Agents in no team keep their own place. Open
  // teams are remembered per chief on this computer.
  teamRows(t, g, row) {
    const layout = teamLayout(g.rows, null, (r) => r.highlighted);
    if (!layout.some((x) => x.team?.length)) return g.rows.map(row).filter(Boolean);
    const opened = this.openTeams();
    const filtered = view().filter !== "all";
    const out = [];
    for (const { row: chief, team: members } of layout) {
      out.push(row(chief));
      if (!members?.length) continue;
      const key = chief.id;
      const open = opened.has(key);
      const needs = members.filter((r) => r.needs).length;
      const live = members.filter((r) => !r.offloaded && !r.closed).length;
      const off = members.filter((r) => r.offloaded).length;
      const gone = members.filter((r) => r.closed).length;
      // "3 agents · 1 offloaded · 2 closed": the counts that are there.
      const what = [live || !(off + gone) ? `${live} agent${live === 1 ? "" : "s"}` : null, off ? `${off} offloaded` : null, gone ? `${gone} closed` : null].filter(Boolean).join(" · ");
      const top = members.reduce((best, r) => (r.rank > best.rank ? r : best), { rank: 0 });
      out.push(h_flex().id(`tm-${key}`).h(24).pl(10).pr(8).flex_none().gap(6).rounded(6).items_center()
        .text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(open ? "Fold the team under its chief" : "Show the whole team")
        .on_click((_e, cx) => {
          const now = this.openTeams();
          now.has(key) ? now.delete(key) : now.add(key);
          try {
            localStorage.setItem("chiefs.open", JSON.stringify([...now]));
          } catch {
            // not remembered
          }
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(10).flex_none())
        .child(div().flex_none().child(what))
        .when(needs > 0, (el) => el.child(div().flex_none().text_color(t.blocked).child(`· ${needs} need${needs === 1 ? "s" : ""} you`)))
        .child(div().flex_1())
        .when(!open && top.rank >= 3, (el) => el.child(this.status(t, top.dot ?? "done", top.questions ?? 0))));
      for (const r of open ? members : filtered ? members.filter((x) => !x.outside) : []) {
        const el = row(r);
        if (el) out.push(v_flex().w_full().flex_none().pl(12).child(el));
      }
    }
    return out.filter(Boolean);
  }

  // The chiefs whose team is open, read once from this computer.
  openTeams() {
    if (!this.teamOpen) {
      try {
        this.teamOpen = new Set(JSON.parse(localStorage.getItem("chiefs.open") ?? "[]"));
      } catch {
        this.teamOpen = new Set();
      }
    }
    return this.teamOpen;
  }

  // ---- dragging a project or an agent -------------------------------------

  // A project's header and rows: where a drag lands. A dragged header shows a
  // line where it will go (above when dragged up, below when dragged down); a
  // dragged agent tints the project its space will join (Other included).
  // this.drag: { name } for a project, { space, from } for an agent's space;
  // `over` is the project under the pointer (null: Other, undefined: none).
  dropTarget(t, g, children) {
    const d = this.drag?.moved ? this.drag : null;
    const name = g.other ? null : g.project.name;
    const isOver = Boolean(d) && d.over === name;
    const line = isOver && d.space === undefined && name !== null && name !== d.name;
    const down = line && this.shownOrder.indexOf(name) > this.shownOrder.indexOf(d.name);
    const tint = isOver && d.space !== undefined && name !== d.from;
    return v_flex().id(`dt-${g.project.name}`).w_full().flex_none().rounded(8)
      .when(line && !down, (el) => el.border_t_2().border_color(t.solid))
      .when(line && down, (el) => el.border_b_2().border_color(t.solid))
      .when(tint, (el) => el.bg(t.hover).border_1().border_color(t.solid))
      .on_mouse_move((e, cx) => {
        const x = this.drag;
        if (!x) return;
        if (!x.moved && Math.abs(e.position.y - x.y) < 5) return;
        const was = x.moved ? x.over : undefined;
        x.moved = true;
        // Into another project: the row it was over (a chief, say) is left behind.
        // (A row of this project, entered on this same move, is kept.)
        if (was !== name && (this.shownInOf?.get(x.overRow) ?? null) !== name) x.overRow = null;
        x.over = name;
        if (was !== name) cx.notify();
      })
      .children(children);
  }

  dropProject(cx) {
    const d = this.drag;
    this.drag = null;
    if (!d?.moved) return;
    this.droppedAt = Date.now();
    if (d.space !== undefined) {
      const addresses = d.addresses ?? [d.address];
      const elsewhere = addresses.some((k) => {
        const at = this.shownInOf?.get(k); // null: Other
        return (at === undefined ? d.from : at) !== d.over;
      });
      if (this.dropsOnChief(d.overRow, d)) saveMarks((x) => teamJoined(x, this.idOf.get(d.overRow), addresses.filter((k) => !this.chiefAddresses.has(k)).map((k) => this.idOf.get(k) ?? k)));
      else if (d.over !== undefined && elsewhere) moveAgents(addresses, d.over);
      else if (addresses.length === 1 && this.reorderLine(d.overRow, d) !== 0) this.reorderAgent(d);
      if (addresses.length > 1) this.selected.clear();
    } else {
      const order = this.shownOrder ?? [];
      if (d.over && d.over !== d.name) moveProject(d.name, d.over, order.indexOf(d.over) > order.indexOf(d.name));
    }
    cx.notify();
  }

  // Where a dragged agent would land relative to row [address]: -1 above it,
  // 1 below it, 0 not a reorder (another project, itself, Other, Needs you).
  reorderLine(address, d = this.drag?.moved ? this.drag : null) {
    if (!d || d.space === undefined || !address || d.overRow !== address || address === d.address) return 0;
    if ((d.addresses ?? []).length > 1 || this.dropsOnChief(address, d)) return 0;
    if (d.from === null || d.over !== d.from || !this.agentOrderOf?.()) return 0;
    const shown = this.shownAgents?.get(d.from) ?? [];
    const to = shown.indexOf(address), from = shown.indexOf(d.address);
    if (to < 0) return 0;
    return from >= 0 && to > from ? 1 : -1;
  }

  // Dragged agents over chief [address]: they join its team on release (not
  // when only chiefs are dragged: a chief is never in a team).
  dropsOnChief(address, d = this.drag?.moved ? this.drag : null) {
    if (!d || d.space === undefined || !address || d.overRow !== address) return false;
    const chiefs = this.chiefAddresses ?? new Set();
    if (!chiefs.has(address) || (this.shownInOf?.get(address) ?? null) !== d.over) return false;
    return (d.addresses ?? [d.address]).some((k) => k !== address && !chiefs.has(k));
  }

  // Saves the project's agent order with the dragged agent next to the row it
  // was dropped on.
  reorderAgent(d) {
    const all = this.agentOrderOf?.()?.get(d.from) ?? [];
    const below = this.reorderLine(d.overRow, d) > 0;
    const rest = all.filter((k) => k !== d.address);
    const at = rest.indexOf(d.overRow);
    if (at < 0) return;
    rest.splice(below ? at + 1 : at, 0, d.address);
    const old = view().projects.find((x) => x.name === d.from)?.order ?? [];
    saveView({ projects: view().projects.map((x) => (x.name === d.from ? { ...x, order: keepUnseen(old, rest) } : x)) });
  }

  // ---- the list -----------------------------------------------------------

  status(t, s, questions = 0) {
    if (questions > 0) return div().flex_none().px(5).h(17).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child(`?${questions}`);
    if (s === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (s === "blocked") return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (s === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(s === "done" ? t.done : t.dim + "00");
  }

  // ---- the rail ----------------------------------------------------------

  // One column: each project's tag in the colour of its most urgent agent
  // (blocked > done > working > idle) with a needs-you count, then a dot per
  // agent (tooltip: space and summary, click: focus). Other comes last.
  rail(t, list, m) {
    const colour = (s) => ({ blocked: t.blocked, done: t.done, working: t.working })[s] ?? t.idle ?? t.dim;
    const dot = (r) => {
      const a = r.a;
      const machine = a.address.includes("/") ? `${machineTag(a.address.split("/")[0])} · ` : "";
      const name = a.space_name || a.title || a.program?.name || a.address;
      return div().id(`rd-${a.address}`).size(14).flex_none().flex().items_center().justify_center().rounded(4)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer().hover((el) => el.bg(t.hover))
        .tooltip(`${machine}${name}${r.summary ? ` — ${r.summary}` : ""}`)
        .on_click(() => {
          run("pane.focus", { pane: a.pane });
          if (m.unread.includes(a.address)) saveMarks((x) => ({ ...x, unread: x.unread.filter((u) => u !== a.address) }));
        })
        .child(div().size(7).rounded(4).bg(colour(r.dot)));
    };
    const block = (g) => {
      const top = g.rows.reduce((best, r) => ((RANK[r.dot] ?? 0) > (RANK[best] ?? 0) ? r.dot : best), "idle");
      const waiting = g.rows.filter((r) => r.needs).length;
      const tag = g.other ? "··" : projectTag(g.project.name, g.project.short);
      const dots = [];
      for (let i = 0; i < g.rows.length; i += 2) dots.push(h_flex().gap(2).justify_center().children(g.rows.slice(i, i + 2).map(dot)));
      return v_flex().id(`rp-${g.project.name}`).flex_none().items_center().gap(3).pt(6)
        .child(div().relative().w(30).h(22).flex().items_center().justify_center().rounded(6)
          .bg(colour(top) + "26").text_color(colour(top)).text_size(11).font_semibold()
          .tooltip(`${g.project.name}: ${g.rows.length} agent${g.rows.length === 1 ? "" : "s"}${waiting ? `, ${waiting} need you` : ""}`)
          .child(tag)
          .when(waiting > 0, (el) => el.child(div().absolute().top(-5).right(-6).min_w(14).h(14).px(3).rounded(7)
            .bg(t.blocked).text_color(t.solid_foreground ?? t.background).text_size(9).font_bold()
            .flex().items_center().justify_center().child(String(waiting)))))
        .children(dots);
    };
    // Other at the bottom; the list already puts it last.
    return v_flex().size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border)
      .child(v_flex().id("sp-rail").flex_1().min_h(0).pb(6).overflow_y_scrollbar().children(list.map(block)))
      .child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("rail-expand").text_size(13).text_color(t.dim).cursor_pointer()
          .hover((el) => el.text_color(t.foreground)).tooltip("Expand the sidebar").on_click(toggleSidebar).child("»")));
  }

  // Hidden spaces, folded at the bottom: one entry each with what its agents
  // work on (so two spaces with one name tell apart), its agents count and
  // Unhide. A click focuses the first agent.
  hiddenSection(t, v, everyRow) {
    const open = this.showHidden;
    const head = h_flex().id("pj-hidden").px(8).pt(8).h(30).flex_none().gap(6).items_center()
      .text_size(11).font_medium().text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        this.showHidden = !open;
        localStorage.setItem("showHidden", this.showHidden ? "1" : "0");
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
      .child(div().child("Hidden"))
      .child(div().child(String(v.hidden.length)));
    if (!open) return [head];
    const line = (key) => {
      const agentsThere = everyRow.filter((r) => names(key, r.space));
      const [machine, ...rest] = key.split("/");
      const name = (rest.join("/") || key).replace(/#[^#]*$/, "");
      const first = agentsThere[0]?.a;
      const works = [...new Set(agentsThere.map((r) => workOf(r, "")).filter(Boolean))];
      return h_flex().id(`hd-${key}`).px(8).py(4).flex_none().rounded(8).items_center().gap(8)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => first && run("pane.focus", { pane: first.pane }))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "sheprd-sidebar", kind: "popup", width: 200, height: 60, props: { menu: { key, space: agentsThere[0]?.space?.id, unhideOnly: true } } });
        })
        .tooltip(works.length ? `${name} — ${works.join(" · ")}` : name)
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_color(t.muted).child(works[0] ?? name))
          .when(works.length > 0, (el) => el.child(div().truncate().text_size(11).text_color(t.dim)
            .child([works.length > 1 ? `+${works.length - 1} more` : "", name].filter(Boolean).join(" · ")))))
        .when(machine !== "local", (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machineTag(machine))))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(agentsThere.length ? String(agentsThere.length) : "–"))
        .child(div().id(`uh-${key}`).flex_none().px(6).h(20).rounded(5).flex().items_center().text_size(11)
          .bg(t.raised).text_color(t.foreground).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            saveView({ hidden: view().hidden.filter((h) => h !== key) }); // the whole entry, as listed
          })
          .child("Unhide"));
    };
    return [head, ...v.hidden.map(line)];
  }

  // A space made from "New tab or space" joins its project when it shows up
  // (space.new doesn't return its id); given up after 30 s.
  join(now) {
    const joining = shared("sheprd.joining");
    if (!joining) return;
    const added = spaces().find((s) => !joining.before.includes(s.id) && (s.machine ?? null) === joining.machine);
    if (!added && now - joining.at < 30000) return;
    setShared("sheprd.joining", null);
    if (added) moveSpace(added, joining.project);
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    if (p.newProject) return this.promptView(t);
    if (p.newIn) return this.newView(t);
    if (p.preview) return this.previewView(t);
    if (p.offloaded) return this.offloadedView(t);
    if (p.offload) return this.confirmOffloadView(t);
    if (p.menu) return this.menuView(t);

    const now = Date.now();
    // The host interrupts a render at ~50 ms of wall time and then keeps the
    // last good one, frozen, until a render finishes. Past ROW_BUDGET_MS rows
    // are left out (and counted) so this one always finishes.
    let skipped = 0;
    const budget = (item, build) => {
      if (Date.now() - now > ROW_BUDGET_MS) {
        skipped++;
        return null;
      }
      return build(item);
    };
    const left = () => {
      this.redraw = afterRender(this.redraw, skipped, now); // read by the 1 s timer
      return skipped;
    };
    this.join(now);
    this.takeRequests();
    const v = view();
    const all = agents();
    const fresh = this.track(all, now);
    // A new agent started while showing Marked is marked, so it stays in view.
    if (v.filter === "marked" && fresh.length) {
      saveMarks((x) => ({ ...x, marked: [...x.marked, ...fresh.filter((a) => !x.marked.includes(a))] }));
    }
    const m = v.filter === "marked" && fresh.length ? marks() : marks(v); // just saved: read it back
    const allSpaces = spaces();
    const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
    // A space's project, worked out once per render: rows, groupings and the
    // closed list all ask, and each ask walks every project's members.
    const projectBySpace = new Map();
    const projectFor = (space) => {
      if (!space) return null;
      if (!projectBySpace.has(space.id)) projectBySpace.set(space.id, projectOf(space, v.projects));
      return projectBySpace.get(space.id);
    };
    this.attend(all, spaceById);
    this.welcomeBack(all, spaceById, v.projects);
    if ((shared("sheprd.closed.refresh") ?? 0) > (this.closedAt ?? 0)) this.loadClosed(cx);
    // Closed agents sit in their place when the header's "show closed" is on
    // (the view's show_closed; missing means off).
    const closed = /** @type {Record<string, any[]>} */ (shared("sheprd.closed") ?? {});
    const crows = v.show_closed === true ? closedRowsCached(v.projects, allSpaces, closed) : [];
    const closedBusyNow = /** @type {Record<string, string>} */ (shared("sheprd.closed.busy") ?? {});
    const closing = new Set([.../** @type {string[]} */ (shared("sheprd.closing") ?? []), .../** @type {string[]} */ (shared("sheprd.offloading") ?? [])]);
    const cards = cardsByAddress();
    const dismissed = new Set(m.dismissed);

    // Each terminal's hc name (`hc name`, `hc run --name`), by address: the
    // agent's fixed name in the list, when it has one. Read with the cards
    // (every 5 s), not here: terminals() took up to 6 ms of a loaded render.
    this.hcNames ??= hcNames();
    const hcName = this.hcNames;
    const chiefSet = new Set(m.highlighted);
    const isChief = (address, name) => chiefSet.has(agentId(address, name)) || chiefSet.has(address);
    const everyRow = all
      .map((a) => {
        const space = spaceById.get(a.space);
        const c = cards.info.get(a.address);
        const questions = c?.questions ?? 0;
        const isDismissed = dismissed.has(`${a.address}@${a.seq}`);
        const needs = !isDismissed && (a.status === "blocked" || a.status === "done" || questions > 0 || m.unread.includes(a.address));
        // The circle follows read state: a finished agent marked read shows
        // idle, an idle one marked unread shows finished.
        const dot = a.status === "done" && isDismissed ? "idle" : a.status === "idle" && m.unread.includes(a.address) ? "done" : a.status;
        return { a, space, dot, key: spaceKey(space), questions, needs, summary: c?.summary, ticket: c?.ticket ?? null, name: hcName.get(a.address), id: agentId(a.address, hcName.get(a.address)), marked: m.marked.includes(a.address), highlighted: isChief(a.address, hcName.get(a.address)), rank: needs ? Math.max(RANK[a.status] ?? 0, 3) : RANK[a.status] ?? 0 };
      });
    const hiddenBySpace = new Map();
    const hiddenSpace = (space) => {
      if (!space) return false;
      if (!hiddenBySpace.has(space.id)) hiddenBySpace.set(space.id, isHiddenSpace(space, v.hidden));
      return hiddenBySpace.get(space.id);
    };
    const rows = everyRow.filter((r) => !hiddenSpace(r.space));
    // Offloaded agents: in their old place, in All (and Marked when marked),
    // counted nowhere.
    const liveAddresses = new Set(all.map((a) => a.address));
    const ghosts = ghostAgents(shared("sheprd.offloaded"), liveAddresses).map((a) => {
      const space = spaceById.get(a.space);
      const c = cards.info.get(a.address);
      return { a, space, dot: "offloaded", key: spaceKey(space), questions: 0, needs: false, summary: c?.summary, ticket: c?.ticket ?? null, name: a.offloaded.rec.name, id: agentId(a.address, a.offloaded.rec.name), marked: m.marked.includes(a.address), highlighted: isChief(a.address, a.offloaded.rec.name), rank: -1, offloaded: a.offloaded };
    }).filter((r) => !hiddenSpace(r.space));
    const taken = new Set([...liveAddresses, ...ghosts.map((r) => r.a.address)]);
    for (const a of closedAgents(crows, taken)) {
      const space = a.space ? spaceById.get(a.space) : null;
      if (hiddenSpace(space)) continue;
      ghosts.push({ a, space, dot: "closed", key: spaceKey(space), questions: 0, needs: false, summary: null, ticket: null, name: closedName(a.closed.rec), id: agentId(a.address, a.closed.rec.name), marked: m.marked.includes(a.address), highlighted: isChief(a.address, a.closed.rec.name), rank: -1, closed: a.closed });
    }

    const counts = {
      "needs-you": rows.filter((r) => r.needs).length,
      working: rows.filter((r) => r.a.status === "working").length,
      marked: rows.filter((r) => r.marked).length,
      all: rows.length,
    };
    // Needs you: the agent opened last stays in its place, greyed, until the
    // next one is opened, so working down the queue never jumps.
    const held = v.filter === "needs-you" ? this.held : null;
    for (const r of rows) r.held = held?.address === r.a.address && !r.needs;
    const shown = [...rows, ...ghosts].filter((r) => inFilter(r, v.filter));

    // Projects in their saved order, pinned first; Other last.
    const order = [...v.projects.filter((x) => x.pinned), ...v.projects.filter((x) => !x.pinned)];
    // Inside a project: Needs you by urgency, then latest change (a held row
    // keeps the place it had when opened). Every other view, and the rail, in
    // the spaces' own order, so reading or a state change never moves a row.
    const spaceAt = new Map(allSpaces.map((s, i) => [s.id, i]));
    const tabAt = new Map(allSpaces.flatMap((s) => (s.tabs ?? []).map((x, i) => [x.id, i])));
    const fixed = (x, y) => (spaceAt.get(x.a.space) ?? 1e9) - (spaceAt.get(y.a.space) ?? 1e9)
      // An offloaded agent whose tab is gone: where its tab was.
      || (tabAt.get(x.a.tab) ?? x.a.tab_index ?? 1e9) - (tabAt.get(y.a.tab) ?? y.a.tab_index ?? 1e9)
      || x.a.address.localeCompare(y.a.address, undefined, { numeric: true });
    const placed = (r) => (r.held ? held : { rank: r.rank, at: this.changed[r.a.address]?.at ?? 0, seq: r.a.seq });
    const urgent = (x, y) => {
      const a = placed(x), b = placed(y);
      return b.rank - a.rank || b.at - a.at || b.seq - a.seq;
    };
    // A project's own agent order (dragged in the sidebar) first, by address;
    // agents it doesn't list yet follow in the spaces' order.
    const ordered = (g) => {
      const at = new Map((g.project.order ?? []).map((k, i) => [k, i]));
      return (x, y) => (at.get(x.a.address) ?? 1e9) - (at.get(y.a.address) ?? 1e9) || fixed(x, y);
    };
    const basePlace = (r) => projectFor(r.space)?.name ?? r.offloaded?.rec.offload?.project ?? r.closed?.project;
    // A row the document doesn't place keeps its project and chief from its
    // labels (SHE-100033): a reopen in a new space changes nothing.
    const me = labelHost(shared("sheprd.hostname"));
    const termLabels = this.termLabels ?? new Map();
    const labelsOf = (r) => rowLabels(r, termLabels, labelPending);
    const chiefIds = new Set([...rows, ...ghosts].filter((r) => r.highlighted).map((r) => r.id));
    // A team member sits in its chief's project, wherever its own space is.
    // A terminal its spawner labelled with a chief joins that team (SHE-100035).
    const team = shared("sheprd.view") == null ? { ...teamMap(m) }
      : adoptStep({ team: teamMap(m), rows, labelsOf, seenOf: (a) => termLabels.get(a), me, chiefs: chiefIds, io: chiefHoldsIo, save: saveMarks });
    const placed_ = labelPlaces([...rows, ...ghosts], basePlace, labelsOf, me, new Set(v.projects.map((x) => x.name)), chiefIds);
    for (const [id, x] of placed_) if (x.mate && !x.chief && chiefIds.has(team[x.mate])) x.chief = team[x.mate];
    const placeOf = (r) => placed_.get(r.id)?.project;
    const chiefOfRow = (r) => (team[r.id] ?? placed_.get(r.id)?.chief ?? null);
    const chiefAt = new Map([...rows, ...ghosts].filter((r) => r.highlighted).map((r) => [r.id, placeOf(r)]));
    for (const r of [...rows, ...ghosts]) r.chief = r.highlighted ? null : chiefOfRow(r);
    const groupOf = (r) => (!r.highlighted && chiefAt.has(r.chief) ? chiefAt.get(r.chief) : placeOf(r));
    // The labels each live agent should carry: where it is shown (document,
    // team or labels), stamped every 10 s. Nothing is cleared here: a project
    // or chief not seen this render (renamed, offline, closed) keeps its label;
    // only a move, leaving a team or unmarking a chief clears one, at once.
    this.labelWant = new Map(rows.map((r) => {
      const want = {};
      if (me && groupOf(r)) want[labelKey(me, "project")] = groupOf(r);
      if (me && r.chief && chiefIds.has(r.chief)) want[labelKey(me, "chief")] = r.chief;
      return [r.a.address, want];
    }).filter(([, w]) => Object.keys(w).length));
    this.rowChief = new Map([...rows, ...ghosts].filter((r) => r.chief && chiefIds.has(r.chief)).map((r) => [r.a.address, r.chief]));
    // The chiefs, for the menu's "Into a chief's team" list.
    this.chiefList = [...rows, ...ghosts].filter((r) => r.highlighted)
      .map((r) => ({ address: r.a.address, id: r.id, label: `${r.name || r.a.space_name || r.a.tab_name || r.a.address}${placeOf(r) ? ` · ${placeOf(r)}` : ""}` }));
    // The selection: live agents only, emptied after a menu acted on it.
    const cleared = /** @type {number} */ (shared("sheprd.selected.cleared") ?? 0);
    if (cleared > (this.clearedAt ?? 0)) {
      this.clearedAt = cleared;
      this.selected.clear();
    }
    for (const k of this.selected) if (!liveAddresses.has(k)) this.selected.delete(k);
    // Live and offloaded agents' ids and chiefs, by address, for drops and the menu.
    this.idOf = new Map([...rows, ...ghosts].map((r) => [r.a.address, r.id]));
    this.chiefAddresses = new Set([...rows, ...ghosts].filter((r) => r.highlighted).map((r) => r.a.address));
    const grouped = (source, sort) => {
      const groups = new Map(order.map((x) => [x.name, { project: x, rows: [] }]));
      const other = { project: { name: "Other", collapsed: v.other_collapsed }, rows: [], other: true };
      for (const r of source) {
        const g = groups.get(groupOf(r)) ?? other;
        r.shownIn = g.other ? null : g.project.name;
        g.rows.push(r);
      }
      const out = [...groups.values(), other].filter((g) => g.rows.length > 0);
      for (const g of out) g.rows.sort(sort === fixed ? ordered(g) : sort);
      return out;
    };
    // The rail has no filter chips, so it shows every agent that isn't hidden.
    if (narrow()) {
      const rail = this.rail(t, grouped(rows, fixed), m);
      this.redraw = afterRender(this.redraw, 0, now); // the rail draws everything
      this.groupSigs = null;
      return rail;
    }
    // A shown chief's whole team is behind its fold, filter or not: members
    // outside the filter (not marked, in Marked) show only when it is open.
    const inView = new Set(shown);
    const chiefsShown = new Set(shown.filter((r) => r.highlighted).map((r) => r.id));
    const withTeams = [...shown];
    for (const r of [...rows, ...ghosts]) {
      if (inView.has(r) || r.highlighted || !chiefsShown.has(r.chief)) continue;
      r.outside = true;
      withTeams.push(r);
    }
    const list = grouped(withTeams, v.filter === "needs-you" ? urgent : fixed);
    this.shownOrder = list.filter((g) => !g.other).map((g) => g.project.name);
    // The project each row is shown in (null: Other), for drops.
    this.shownInOf = new Map(list.flatMap((g) => g.rows.map((r) => [r.a.address, g.other ? null : g.project.name])));
    // Every agent of each project in its order, filter or not, for a drop to
    // place the dragged one among all of them. Needs you sorts by urgency, so
    // agents are not reordered there.
    // Worked out on the first ask (a drag), not on every render.
    let order_ = null;
    this.agentOrderOf = v.filter === "needs-you" ? () => null
      // Offloaded rows too, so saving a dragged order keeps their places.
      : () => (order_ ??= new Map(grouped([...rows, ...ghosts], fixed).filter((g) => !g.other).map((g) => [g.project.name, g.rows.map((r) => r.a.address)])));
    this.shownAgents = new Map(list.map((g) => [g.other ? null : g.project.name, g.rows.map((r) => r.a.address)]));

    const fold = (g) => {
      if (this.drag?.moved || Date.now() - (this.droppedAt ?? 0) < 400) return;
      // Read now: a group's handlers come from the render that last drew it.
      if (g.other) return saveView({ other_collapsed: !view().other_collapsed });
      saveView({ projects: view().projects.map((x) => (x.name === g.project.name ? { ...x, collapsed: !x.collapsed } : x)) });
    };

    const header = (g) => {
      const open = !g.project.collapsed;
      const top = g.rows.reduce((best, r) => (r.rank > best.rank ? r : best), { rank: 0 });
      const waiting = g.rows.filter((r) => r.needs).length;
      return h_flex().id(`pj-${g.project.name}`).px(8).pt(8).h(30).flex_none().gap(6).items_center()
        .text_size(11).font_medium().cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click(() => fold(g))
        // Press and drag a header onto another project to move it there.
        .on_mouse_down("left", (e) => {
          if (!g.other) this.drag = { name: g.project.name, y: e.position.y, moved: false, over: undefined };
        })
        .when(this.drag?.moved && this.drag.name === g.project.name, (el) => el.opacity(0.5))
        .on_mouse_move((_e, cx) => {
          if (this.drag?.overRow) {
            this.drag.overRow = null;
            cx.notify();
          }
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          // The menu's height follows its items: 28 px each, plus padding.
          const shown = this.shownOrder ?? [];
          const at = g.other ? -1 : shown.indexOf(g.project.name);
          const moves = at < 0 ? 0 : [at > 1, at > 0, at < shown.length - 1, at < shown.length - 2].filter(Boolean).length;
          openOverlay({ mod: "sheprd-sidebar", kind: "popup", width: 260, height: 78 + 28 * moves, props: { menu: { project: g.other ? null : g.project.name, shown } } });
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().truncate().text_color(waiting ? t.blocked : t.muted).child(g.project.name))
        .child(div().text_color(t.dim).child(String(g.rows.filter((r) => !r.offloaded && !r.closed).length))) // offloaded and closed rows count nowhere
        .when(g.other ? Boolean(v.other_muted) : Boolean(g.project.muted), (el) => el.child(div().text_color(t.dim).child("muted")))
        .when(Boolean(g.project.note), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${g.project.note}`)))
        .child(div().flex_1())
        .when(!open && top.rank >= 3, (el) => el.child(this.status(t, top.dot ?? "done", top.questions ?? 0)));
    };

    const detailed = v.density !== "compact";
    // Names and addresses in place of the work: while Shift is held with the
    // pointer over the list, or switched on with the prefix key (ctrl+space d).
    // A held Shift reaches the list only through mouse moves: the keyboard
    // belongs to the terminal.
    const info = Boolean(shared("sheprd.info")) || Boolean(this.shiftInfo);
    const row = (r) => {
      if (r.offloaded) return this.ghostRow(t, r, closing.has(r.a.address), detailed);
      if (r.closed) return this.closedRow(t, r, detailed, closedBusyNow, now);
      const a = r.a;
      const machine = a.address.includes("/") ? machineTag(a.address.split("/")[0]) : "";
      const when = this.changed[a.address]?.at;
      const quiet = (a.status === "idle" && !a.focused && !r.needs) || r.held;
      const space = a.space_name || a.tab_name || a.program?.name || a.address;
      const work = workOf(r, space);
      const base = h_flex().id(`ag-${a.address}`).px(8).flex_none().rounded(8).items_center().gap(8)
        .when(a.focused, (el) => el.bg(t.selected))
        // Highlighted: a bar on the left and a tint (the focus colour wins).
        .when(r.highlighted, (el) => el.border_l_2().border_color(HIGHLIGHT).when(!a.focused, (x) => x.bg(HIGHLIGHT + "1a")))
        .cursor_pointer().hover((s) => s.bg(t.hover))
        // Hover: the details (Shift-hover never worked: a held Shift sends no
        // event to a row the pointer rests on). Only the hovered row builds them.
        .tooltip(this.hovered === a.address
          ? this.details(r, now)
          : `${r.name ? `${r.name} · ` : ""}${space}${machine ? ` · ${machine}` : ""}${work !== space ? ` — ${work}` : ""}\n${pingAddress(a.address)} · Shift over the list: work and code`)
        // No redraw here: the hover timer draws it once the pointer rests.
        .on_hover((on) => {
          if (on) this.hoverWant = { address: a.address, at: Date.now() };
          else if ((this.hoverWant?.address ?? this.hovered) === a.address) this.hoverWant = { address: null, at: Date.now() };
        })
        // Press and drag onto another project: the agent's space joins it
        // (like right-click > Move to). The click that ends a drag does nothing.
        .on_mouse_down("left", (e) => {
          // A selected row drags the whole selection with it.
          const addresses = this.selected.has(a.address) ? [...this.selected] : [a.address];
          if (r.space) this.drag = { space: r.space.id, address: a.address, addresses, from: r.shownIn ?? null, y: e.position.y, moved: false, over: undefined, overRow: null };
        })
        .when(Boolean(this.drag?.moved && (this.drag.addresses ?? []).includes(a.address)), (el) => el.opacity(0.5))
        // Selected (ctrl-click): an outline, so a drag or the menu acts on all of them.
        .when(this.selected.has(a.address), (el) => el.border_1().border_color(t.accent ?? t.solid).when(!a.focused, (x) => x.bg(t.hover)))
        // A chief under dragged agents: they join its team on release.
        .when(this.dropsOnChief(a.address), (el) => el.border_1().border_color(HIGHLIGHT).bg(HIGHLIGHT + "33"))
        // Being closed (saving its notes first): dimmed until it is gone.
        .when(closing.has(a.address), (el) => el.opacity(0.45))
        // Another agent of the same project under a dragged agent: it goes
        // there (line above when dragged up, below when dragged down).
        .on_mouse_move((_e, cx) => {
          const x = this.drag;
          if (!x?.moved || x.space === undefined || x.overRow === a.address) return;
          x.overRow = a.address;
          cx.notify();
        })
        .when(this.reorderLine(a.address) !== 0, (el) => (this.reorderLine(a.address) < 0 ? el.border_t_2() : el.border_b_2()).border_color(t.solid))
        .on_click((e, cx) => {
          if (this.drag?.moved || Date.now() - (this.droppedAt ?? 0) < 400) return;
          if (e.modifiers.control || e.modifiers.platform) {
            this.selected.has(a.address) ? this.selected.delete(a.address) : this.selected.add(a.address);
            return cx.notify();
          }
          if (e.modifiers.shift) return copyAddress(a.address);
          if (this.selected.size) {
            this.selected.clear();
            cx.notify();
          }
          if (view().filter === "needs-you" && !r.held) this.held = { address: a.address, ...placed(r) };
          run("pane.focus", { pane: a.pane });
          if (marks().unread.includes(a.address)) saveMarks((x) => ({ ...x, unread: x.unread.filter((u) => u !== a.address) }));
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          // On a selected row the menu acts on the whole selection.
          const addresses = this.selected.has(a.address) && this.selected.size > 1 ? [...this.selected] : [a.address];
          const ids = addresses.map((k) => this.idOf?.get(k) ?? k);
          // Chiefs among them never join a team (a chief marked by address included).
          const joinIds = addresses.filter((k) => !this.chiefAddresses?.has(k)).map((k) => this.idOf?.get(k) ?? k);
          // A chief's menu has no chiefs to join; the others list every other chief.
          const chiefs = r.highlighted && addresses.length === 1 ? [] : (this.chiefList ?? []).filter((c) => !addresses.includes(c.address));
          const member = ids.some((k) => teamMap(marks())[k]) || addresses.some((k) => this.rowChief?.has(k));
          const extra = (chiefs.length ? chiefs.length + 1 : 0) + (member ? 1 : 0);
          openOverlay({ mod: "sheprd-sidebar", kind: "popup", width: 320, height: menuHeight(view().projects.length + extra), props: { menu: { address: a.address, addresses, ids, joinIds, chiefs, member, extra, seq: a.seq, key: r.key, space: r.space?.id, needs: r.needs } } });
        });
      // Hovered or marked: the mark toggle (★) in place of the age.
      const age = r.marked || this.hovered === a.address
        ? div().id(`mk-${a.address}`).flex_none().px(2).rounded(4).text_size(12)
          .text_color(r.marked ? t.accent ?? t.foreground : t.dim).hover((el) => el.bg(t.hover).text_color(t.foreground))
          .tooltip(r.marked ? "Unmark" : "Mark (shows under Marked)")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            toggleMarked(a.address);
          })
          .child(r.marked ? "★" : "☆")
        // The ☆ comes only once the pointer rests (hoverDue): a click on the
        // age before that marks too, as the ☆ in its place would, and does not
        // fall through to the row (focus).
        : div().id(`mk-${a.address}`).flex_none().text_size(11).text_color(t.dim)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            toggleMarked(a.address);
          })
          .child(when ? duration(now - when) : "");
      // Shift (or ctrl+space d): the agent's current work in bold (its card
      // summary, else what it would show without a name), then its terminal
      // code (t1d) and machine tag small, in place of the space.
      if (info) {
        const code = a.address.split("/").pop();
        const ref = machine ? `${code} · ${machine}` : code;
        if (!detailed) {
          return base.h(28)
            .child(this.status(t, r.dot, r.questions))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).font_semibold().child(work))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(ref));
        }
        return base.py(4).items_start()
          .child(div().pt(3).flex_none().child(this.status(t, r.dot, r.questions)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).font_semibold().child(work))
              .child(age))
            .child(div().truncate().text_size(11).text_color(t.muted).child(ref)));
      }
      if (!detailed) {
        return base.h(28)
          .child(this.status(t, r.dot, r.questions))
          .child(div().flex_1().min_w(0).truncate().text_color(quiet ? t.muted : t.foreground).when(r.needs, (el) => el.font_semibold()).child(r.name || space))
          .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
          .child(age);
      }
      return base.py(4).items_start()
        .child(div().pt(3).flex_none().child(this.status(t, r.dot, r.questions)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().text_color(quiet ? t.muted : t.foreground).when(r.needs, (el) => el.font_semibold()).child(r.name || work))
            .child(age))
          .child(h_flex().gap(4).min_w(0).text_size(11).text_color(t.dim)
            // The ticket first; click it to read the card.
            .when(Boolean(r.ticket), (el) => el.child(div().id(`tk-${a.address}`).flex_none().text_color(t.accent).cursor_pointer()
              .hover((s) => s.underline()).tooltip(`${r.ticket.id}${r.ticket.title ? ` — ${r.ticket.title}` : ""}\nClick to read the card`)
              .on_click((_e, cx) => { cx.stop_propagation(); openReader(r.ticket.id); })
              .child(r.ticket.id)).child(div().flex_none().child("·")))
            .child(div().flex_1().min_w(0).truncate().child(machine ? `${space} · ${machine}` : space))));
    };

    // Narrower than the default width: short labels, and chips shrink before
    // anything is cut.
    const short = (find(layout(), "sidebar")?.size?.px ?? Infinity) < 280;
    const chip = ([id, long, brief]) => {
      const on = v.filter === id;
      const label = short ? brief : long;
      return h_flex().id(`f-${id}`).h(22).px(short ? 6 : 8).gap(4).rounded(6).items_center().text_size(11).min_w(0)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.dim)
        .cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click(() => {
          this.held = null;
          saveView({ filter: id });
        })
        .child(div().min_w(0).truncate().child(label))
        .child(div().flex_none().text_color(id === "needs-you" && counts[id] ? t.blocked : t.dim).child(String(counts[id])));
    };

    // What each group shows, as one string: a group draws again only when it
    // changes (syncGroups). Anything a row or header reads goes in.
    // Teams, open teams and the selection change rarely: every group redraws.
    const ui = JSON.stringify([info, detailed, v.filter, v.machine_tags ?? null, v.other_muted ?? null, t, team, [...this.openTeams()], [...this.selected],
      this.drag?.moved ? [this.drag.name ?? null, this.drag.space ?? null, this.drag.from ?? null, this.drag.over ?? null, this.drag.overRow ?? null, this.drag.address ?? null] : null]);
    const minute = Math.floor(now / 60000);
    const rowSig = (r) => {
      const a = r.a;
      const when = this.changed[a.address]?.at;
      const gone = r.offloaded ? JSON.stringify(r.offloaded) : r.closed ? JSON.stringify([r.closed, closedBusyNow[closedId(r.closed)] ?? null]) : "";
      return [a.address, a.status, a.focused ? 1 : 0, a.seq, a.pane, a.space, a.tab, a.tab_index, a.space_name, a.tab_name, a.title, a.app, a.program?.name,
        r.dot, r.questions, r.needs ? 1 : 0, r.held ? 1 : 0, r.outside ? 1 : 0, r.chief ?? "", r.name, r.summary, r.ticket?.id, r.ticket?.title, r.marked ? 1 : 0, r.highlighted ? 1 : 0,
        r.space?.id, r.space?.name, closing.has(a.address) ? 1 : 0, when ? duration(now - when) : "", gone, gone ? minute : ""].join("\u0001");
    };
    const sigs = new Map();
    const byKey = new Map();
    for (const g of list) {
      const key = groupKey(g);
      const hov = g.rows.some((r) => r.a.address === this.hovered) ? this.hovered : "";
      byKey.set(key, g);
      sigs.set(key, [ui, JSON.stringify(g.project), g.other ? 1 : 0, hov,
        hov ? JSON.stringify([this.facts.get(hov) ?? null, this.factsAt.get(hov.includes("/") ? hov.split("/")[0] : "local") ?? null, ((pn) => (pn ? [pn.cwd ?? null, pn.branch ?? null] : null))(panes().find((x) => x.pane === g.rows.find((r) => r.a.address === hov)?.a.pane))]) : "",
        ...g.rows.map(rowSig)].join("\u0002"));
    }
    // A group's own render: its header and rows, with a budget of its own.
    const groupDraw = (key) => {
      const g = byKey.get(key);
      if (!g) return div();
      const start = Date.now();
      let missed = 0;
      const fits = (r) => {
        if (Date.now() - start > ROW_BUDGET_MS) {
          missed++;
          return null;
        }
        return row(r);
      };
      const el = this.dropTarget(t, g, [header(g), ...(g.project.collapsed ? [] : this.teamRows(t, g, fits))]);
      const slot = this.groups.get(key);
      if (slot) slot.redraw = afterRender(slot.redraw, missed, Date.now());
      return missed ? el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(`${missed} more not drawn: this update ran long. They come back in a few seconds.`)) : el;
    };
    // No group views yet (nothing to release): start them now, so a first
    // render the host cuts still gets them made.
    if (this.groups.size === 0) {
      this.groupDraw = groupDraw;
      this.groupSigs = sigs;
    }

    const out = v_flex().size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      // Settings (detailed/compact) sit in the header (sheprd-chrome); the
      // filters stay here.
      .child(h_flex().px(10).pt(10).pb(6).gap(4).flex_none().items_center().min_w(0)
        .children(FILTERS.map(chip)))
      .when(Boolean(this.problem), (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(t.blocked).child(this.problem)))
      .when(list.length === 0, (el) => el.child(div().px(12).py(8).text_size(12).text_color(t.dim)
        .child(rows.length === 0 ? "No agents yet. They show up here when they report their status." : "Nothing here with this filter.")))
      .when(Boolean(shared("sheprd.info")), (el) => el.child(h_flex().id("info-off").mx(10).mb(4).px(8).h(22).flex_none().gap(6).rounded(6).items_center()
        .bg(t.raised).text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .tooltip("Switch off (ctrl+space d)")
        .on_click(() => setShared("sheprd.info", false))
        .child(div().flex_1().min_w(0).truncate().child("Showing work and terminal codes"))
        .child(div().flex_none().child("✕"))))
      .child(v_flex().id("sp-list").flex_1().min_h(0).px(8).overflow_y_scrollbar()
        .on_mouse_up("left", (_e, cx) => this.dropProject(cx))
        .on_mouse_move((e, cx) => {
          if (e.modifiers.shift === Boolean(this.shiftInfo)) return;
          this.shiftInfo = e.modifiers.shift;
          cx.notify();
        })
        // Released outside the list: no mouse-up reaches it, so leaving ends
        // the drag (and a Shift view: its release would go unseen).
        .on_hover((on, cx) => {
          if (on || (!this.drag && !this.shiftInfo)) return;
          this.drag = null;
          this.shiftInfo = false;
          cx.notify();
        })
        // A group's own view once it has one (syncGroups makes it within
        // GROUP_TICK_MS); until then drawn here, within this render's budget.
        .children(list.map((g) => this.groups.get(groupKey(g))?.entity ?? this.dropTarget(t, g, [header(g), ...(g.project.collapsed ? [] : this.teamRows(t, g, (r) => budget(r, row)))])))
        .when(v.hidden.length > 0, (el) => el.children(this.hiddenSection(t, v, everyRow)))
        .when(left() > 0, (el) => el.child(div().px(12).py(6).text_size(11).text_color(t.dim)
          .child(`${left()} more not drawn: this update ran long. They come back in a second, or fold a project.`))));
    // Only a render that got this far is the one shown: one the host cut keeps
    // the frame before it, whose groups must stay (syncGroups releases the rest).
    this.groupDraw = groupDraw;
    this.groupSigs = sigs;
    return out;
  }
}
