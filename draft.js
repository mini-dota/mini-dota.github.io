// ─── HERO DRAFT ────────────────────────────────────────────────────────────────
// The Hero Draft tab: two people open the same link and ban/pick against each
// other, on a copy of the map's own hero selector.
//
// The site has no server, so the two browsers talk through public MQTT relays.
// The whole draft is one small message, kept ("retained") by the relay, so
// whoever opens the link late or refreshes gets the current board at once. It
// holds hero ids, random ids and the nicknames typed in, nothing else. There is
// no referee: each browser refuses moves out of turn, which is enough for
// practice between friends.
//
// Nothing here runs, and nothing is downloaded, until the tab is first opened.
(() => {

// The order of the draft. Change it here and the tab follows.
const ORDER = [
  { team: 1, act: 'ban',  n: 1 },
  { team: 2, act: 'ban',  n: 1 },
  { team: 1, act: 'pick', n: 1 },
  { team: 2, act: 'pick', n: 2 },
  { team: 1, act: 'pick', n: 2 },
  { team: 2, act: 'pick', n: 1 },
];
// The same order, one entry per hero.
const TURNS = ORDER.flatMap((s, of) =>
  Array.from({ length: s.n }, (_, i) => ({ ...s, of, i })));

// The selector's category buttons, in the order the map adds them.
const ROLES = ['Carry', 'Tank', 'Support', 'Stun', 'Jungler', 'Summoner', 'Pusher', 'Mage'];

// Both are used at once, so either one can be down.
const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const MQTT_SRC = 'https://cdn.jsdelivr.net/npm/mqtt@5.17.0/dist/mqtt.min.js';
const MQTT_HASH = 'sha384-lZUG9jmSBWAyKNozVczkWRUdfxVgKyhOKY1Do0G71s6q+DxHIsq+JAHZNGb9nFoO';

const $ = id => document.getElementById(id);
const randomId = n => Array.from(crypto.getRandomValues(new Uint8Array(n)),
  b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
const store = (box, key, value) => {
  try { return value === undefined ? box().getItem(key) : box().setItem(key, value); }
  catch { return null; }
};
const heroes = new Map();

// ─── ROOM AND IDENTITY ─────────────────────────────────────────────────────────
// The room is in the address: /?draft=<room>#draft. "Me" belongs to the browser
// tab: it survives a refresh, and two tabs side by side are two players.
let room = null;
let me = null;
const NAME_MAX = 20;
const cleanName = v => String(v).replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

// ─── STATE ─────────────────────────────────────────────────────────────────────
// Every change raises rev, a new draft raises game, and the higher of two
// boards always wins; `by` only breaks a tie, the same way on both sides.
let state = { game: 1, rev: 0, by: '', seats: { 1: null, 2: null },
              names: { 1: '', 2: '' }, moves: [] };
let want = new Set();     // seats this tab believes it holds
let chosen = null;        // hero clicked but not locked in yet
let role = null;          // category filter
let ready = false;        // the relay has had time to send the saved board
let restartArmed = false;
let failed = '';

const turn = () => TURNS[state.moves.length] || null;
const mine = team => state.seats[team] === me;
const seated = () => mine(1) || mine(2);
const bothSeated = () => !!(state.seats[1] && state.seats[2]);
const live = () => online() && ready;
const myTurn = () => live() && bothSeated() && !!turn() && mine(turn().team);
const nameOf = team => state.names[team] || `Player ${team}`;

const newer = (a, b) =>
  (a.game - b.game) || (a.rev - b.rev) || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0);

// What arrives comes off a public relay, so it is checked before it is used.
function parse(text) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  const id = v => typeof v === 'string' && /^[a-z0-9]{10}$/.test(v);
  const seat = v => v === null || id(v);
  const count = v => Number.isInteger(v) && v >= 0 && v < 1e6;
  if (!s || !count(s.game) || !count(s.rev) || !id(s.by) || !s.seats || !s.names) return null;
  if (!seat(s.seats[1]) || !seat(s.seats[2]) || !Array.isArray(s.moves)) return null;
  if (typeof s.names[1] !== 'string' || typeof s.names[2] !== 'string') return null;
  if (s.moves.length > TURNS.length || new Set(s.moves).size !== s.moves.length) return null;
  if (!s.moves.every(h => heroes.has(h))) return null;
  return { game: s.game, rev: s.rev, by: s.by, seats: { 1: s.seats[1], 2: s.seats[2] },
           names: { 1: cleanName(s.names[1]), 2: cleanName(s.names[2]) }, moves: s.moves };
}

function change(patch) {
  state = { ...state, ...patch, rev: state.rev + 1, by: me };
  want = new Set([1, 2].filter(mine));
  relays.forEach(sendState);
  render();
}

function receive(text, relay) {
  const s = parse(text);
  if (!s) return;
  const d = newer(s, state);
  if (d < 0) return sendState(relay);   // it is behind: bring it up to date
  if (d === 0) return;
  const before = state;
  const sameGame = s.game === before.game;
  if (!sameGame || s.moves.length !== before.moves.length) restartArmed = false;
  state = s;
  // Both players sat down in the same instant and the other board won: sit
  // down again, unless the seat has really gone to somebody else.
  const lost = sameGame ? [...want].filter(t => state.seats[t] === null) : [];
  if (lost.length) {
    const seats = { ...state.seats }, names = { ...state.names };
    lost.forEach(t => { seats[t] = me; names[t] = before.names[t]; });
    return change({ seats, names });
  }
  want = new Set([1, 2].filter(mine));
  render();
}

// ─── RELAYS ────────────────────────────────────────────────────────────────────
let relays = [];
const base = () => `mini-dota-draft/v1/${room}`;
const online = () => relays.some(r => r.up);
const present = id => relays.some(r => r.up && [...r.here].some(t => t.split('/')[4] === id));

function sendState(relay) {
  if (relay.up && state.rev > 0)
    relay.client.publish(`${base()}/state`, JSON.stringify(state), { qos: 1, retain: true });
}

function connect() {
  const here = `${base()}/here/${me}/${randomId(6)}`;
  relays = RELAYS.map(url => {
    const relay = { up: false, here: new Set() };
    relay.client = window.mqtt.connect(url, {
      clientId: 'mdd-' + randomId(16), clean: true, keepalive: 30,
      reconnectPeriod: 3000, connectTimeout: 10000,
      // The relay clears this for us when the tab closes or the line drops.
      will: { topic: here, payload: '', retain: true, qos: 1 },
    });
    relay.client.on('connect', () => {
      relay.here.clear();
      relay.client.subscribe([`${base()}/state`, `${base()}/here/#`], { qos: 1 }, err => {
        if (err) return;
        relay.up = true;
        relay.client.publish(here, '1', { qos: 1, retain: true });
        // The saved board arrives right behind the subscription. Until it has
        // had the chance to, nobody sits down on an empty one.
        setTimeout(() => { ready = true; sendState(relay); render(); }, 1200);
        render();
      });
    });
    relay.client.on('message', (topic, payload) => {
      const text = payload.toString();
      if (topic === `${base()}/state`) return receive(text, relay);
      if (text) relay.here.add(topic); else relay.here.delete(topic);
      render();
    });
    relay.client.on('close', () => { if (relay.up) { relay.up = false; render(); } });
    relay.client.on('error', e => console.warn(url, e.message));
    return relay;
  });
}

// ─── MOVES ─────────────────────────────────────────────────────────────────────
function sit(team) {
  const other = team === 1 ? 2 : 1;
  const seats = { ...state.seats, [team]: me };
  const names = { ...state.names, [team]: cleanName($('d-name-' + team).value) };
  if (mine(other)) {                      // changing sides frees the old one
    seats[other] = null;
    names[team] = names[team] || names[other];
    names[other] = '';
  }
  if (names[team]) store(() => localStorage, 'md-draft-name', names[team]);
  change({ seats, names });
}

function rename(team) {
  if (!mine(team) || !live()) return;
  const name = cleanName($('d-name-' + team).value);
  if (name === state.names[team]) return;
  store(() => localStorage, 'md-draft-name', name);
  change({ names: { ...state.names, [team]: name } });
}

function lockIn() {
  if (!myTurn() || !chosen || state.moves.includes(chosen)) return;
  const id = chosen;
  chosen = null;
  change({ moves: [...state.moves, id] });
}

function newDraft(swap) {
  const flip = p => swap ? { 1: p[2], 2: p[1] } : { ...p };
  restartArmed = false;
  chosen = null;
  state = { ...state, game: state.game + 1, rev: 0 };
  change({ moves: [], seats: flip(state.seats), names: flip(state.names) });
}

// ─── DRAWING ───────────────────────────────────────────────────────────────────
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function icon(hero) {
  const i = el('img');
  i.src = hero.icon;
  i.alt = '';
  i.onerror = () => { i.onerror = null; setTimeout(() => { i.src = hero.icon + '?again'; }, 500); };
  return i;
}

const teamMarkup = t => `
  <section class="d-team" data-team="${t}" aria-label="Team ${t}">
    <div class="d-team-head"><span>Team ${t}</span><span class="d-who"></span></div>
    <input class="d-name" id="d-name-${t}" type="text" maxlength="${NAME_MAX}" placeholder="Player ${t}"
           aria-label="Nickname of player ${t}" autocomplete="off" spellcheck="false">
    <button type="button" class="d-btn d-join"></button>
    <div class="d-slots"></div>
  </section>`;

function build() {
  $('tab-draft').innerHTML = `
    <div class="d-bar">
      <p id="d-note"></p>
      <div class="d-tools">
        <button type="button" class="d-btn" id="d-copy">Copy invite link</button>
        <button type="button" class="d-btn" id="d-restart" hidden></button>
        <button type="button" class="d-btn" id="d-swap" hidden>New draft, swap teams</button>
      </div>
    </div>
    <ol class="d-steps" id="d-steps" aria-label="Draft order"></ol>
    <div class="d-board">
      ${teamMarkup(1)}
      <section class="d-box" aria-label="Hero selection">
        <h2 id="d-title" aria-live="polite"></h2>
        <div class="d-roles">${ROLES.map(r => `<button type="button" class="d-role" data-role="${r}" data-tip="${r}"
          aria-label="${r}"><img src="icons/draft/role-${r.toLowerCase()}.png" alt=""></button>`).join('')}</div>
        <div class="d-grid" id="d-grid"></div>
        <button type="button" id="d-lock" disabled></button>
      </section>
      ${teamMarkup(2)}
    </div>`;

  // heroes.json is already in the selector's order.
  heroes.forEach(h => {
    const b = el('button', 'd-hero');
    b.type = 'button';
    b.dataset.id = h.id;
    b.dataset.tip = h.name;
    b.setAttribute('aria-label', h.name);
    b.append(icon(h));
    b.onclick = () => { chosen = h.id; render(); };
    $('d-grid').append(b);
  });
  document.querySelectorAll('.d-role').forEach(b => {
    b.onclick = () => { role = role === b.dataset.role ? null : b.dataset.role; render(); };
  });
  for (const t of [1, 2]) {
    const input = $('d-name-' + t);
    input.value = store(() => localStorage, 'md-draft-name') || '';
    input.onchange = () => rename(t);
    input.onkeydown = e => {
      if (e.key !== 'Enter') return;
      if (!state.seats[t] && live()) sit(t);
      input.blur();
    };
    document.querySelector(`.d-team[data-team="${t}"] .d-join`).onclick = () => sit(t);
  }

  $('d-lock').onclick = lockIn;
  $('d-swap').onclick = () => newDraft(true);
  $('d-restart').onclick = () => {
    if (turn() && !restartArmed) {
      restartArmed = true;
      setTimeout(() => { restartArmed = false; render(); }, 4000);
      return render();
    }
    newDraft(false);
  };
  $('d-copy').onclick = async () => {
    const link = `${location.origin}${location.pathname}?draft=${room}#draft`;
    try { await navigator.clipboard.writeText(link); } catch { prompt('Copy this link:', link); return; }
    $('d-copy').textContent = 'Link copied';
    setTimeout(() => { $('d-copy').textContent = 'Copy invite link'; }, 2000);
  };
}

function drawTeam(box) {
  const team = +box.dataset.team;
  const t = turn();
  const holder = state.seats[team];
  const here = holder === me || (!!holder && present(holder));
  box.classList.toggle('active', !!t && bothSeated() && t.team === team);
  box.querySelector('.d-who').textContent =
    !holder ? '' : holder === me ? 'You' : here ? 'Online' : 'Offline';

  // The field is yours to type in while the seat is free or your own. Text
  // being typed is never overwritten.
  const input = box.querySelector('.d-name');
  input.disabled = !!holder && holder !== me;
  if (holder && document.activeElement !== input) input.value = state.names[team];
  if (!holder && seated()) input.value = '';

  // An empty seat, or one whose player has gone, can be taken.
  const join = box.querySelector('.d-join');
  join.hidden = !live() || here || (!!holder && seated());
  join.textContent = holder ? 'Take this seat' : seated() ? 'Switch to this team' : 'Join';

  box.querySelector('.d-slots').replaceChildren(...TURNS.flatMap((s, i) => {
    if (s.team !== team) return [];
    const now = i === state.moves.length && bothSeated();
    // The hero you have clicked stands in your slot, faded, until you accept --
    // the way the map's own team view shows a selection.
    const hero = heroes.get(state.moves[i] || (now && myTurn() ? chosen : null));
    const slot = el('div', `d-slot ${s.act}` + (now ? ' now' : '') + (state.moves[i] ? ' set' : ''));
    const face = el('span', 'd-face');
    if (hero) face.append(icon(hero));
    const words = el('span', 'd-words');
    words.append(el('small', '', s.act === 'ban' ? 'Ban' : 'Pick'), el('span', '', hero ? hero.name : ''));
    slot.append(face, words);
    return [slot];
  }));
}

function render() {
  if (!$('d-title')) return;
  const t = turn();
  if (chosen && (!t || state.moves.includes(chosen))) chosen = null;
  const can = myTurn();

  $('d-steps').replaceChildren(...ORDER.map((s, i) => {
    const li = el('li', `t${s.team}`);
    if (!t || i < t.of) li.classList.add('done');
    else if (i === t.of && bothSeated()) { li.classList.add('now'); li.setAttribute('aria-current', 'step'); }
    li.append(el('b', '', nameOf(s.team)), ` ${s.act}`, s.n > 1 ? ` ×${s.n}` : '');
    return li;
  }));

  // The box's title line says whose move it is: "Franco pick".
  const title = failed ? 'No connection' : !live() ? (state.rev ? 'Reconnecting…' : 'Connecting…')
    : !t ? 'Draft complete' : !bothSeated() ? 'Hero Selection' : `${nameOf(t.team)} ${t.act}`;
  if ($('d-title').textContent !== title) $('d-title').textContent = title;
  $('d-title').className = live() && t && bothSeated() ? `t${t.team}` : '';

  $('d-note').textContent = failed || (!live() ? ''
    : !bothSeated() ? (seated() ? 'Waiting for your opponent. Send them the invite link.'
        : 'Type a nickname and join a team. The draft starts when both teams have a player.')
    : !t ? '' : can ? `Your turn. Choose a hero to ${t.act}.`
    : seated() ? `Waiting for ${nameOf(t.team)}.` : 'You are watching this draft.');
  $('d-note').classList.toggle('yours', can);

  document.querySelectorAll('.d-team').forEach(drawTeam);

  document.querySelectorAll('.d-role').forEach(b => {
    b.classList.toggle('on', b.dataset.role === role);
    b.setAttribute('aria-pressed', b.dataset.role === role);
  });
  document.querySelectorAll('.d-hero').forEach(b => {
    const at = state.moves.indexOf(b.dataset.id);
    const hero = heroes.get(b.dataset.id);
    b.disabled = at >= 0;
    b.classList.toggle('banned', at >= 0 && TURNS[at].act === 'ban');
    b.classList.toggle('faded', !!role && !(hero.roles || []).includes(role));
    b.classList.toggle('chosen', b.dataset.id === chosen);
    b.classList.toggle('to-ban', !!t && t.act === 'ban');
    b.setAttribute('aria-pressed', b.dataset.id === chosen);
  });

  const lock = $('d-lock');
  lock.disabled = !can || !chosen;
  lock.classList.toggle('ban', !!t && t.act === 'ban');
  lock.textContent = t && t.act === 'ban' ? 'Ban' : 'Accept';

  const restart = $('d-restart');
  restart.hidden = !seated() || !live() || !state.moves.length;
  restart.textContent = !t ? 'New draft' : restartArmed ? 'Click again to restart' : 'Restart draft';
  $('d-swap').hidden = restart.hidden || !!t;

  // A dot on the browser tab while it is your move.
  document.title = (can ? '● ' : '') + document.title.replace(/^● /, '');
}

// ─── START ─────────────────────────────────────────────────────────────────────
const loadMqtt = () => new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = MQTT_SRC;
  s.integrity = MQTT_HASH;
  s.crossOrigin = 'anonymous';
  s.onload = resolve;
  s.onerror = () => reject(new Error('MQTT client did not load'));
  document.head.appendChild(s);
});

let started = false;
async function start() {
  if (started) return;
  started = true;
  room = new URLSearchParams(location.search).get('draft');
  if (!/^[a-z0-9]{6,24}$/.test(room || '')) room = randomId(10);
  history.replaceState(null, '', `${location.pathname}?draft=${room}#draft`);
  me = store(() => sessionStorage, 'md-draft-me');
  if (!/^[a-z0-9]{10}$/.test(me || '')) { me = randomId(10); store(() => sessionStorage, 'md-draft-me', me); }
  try {
    const d = await fetch('data/heroes.json', { cache: 'no-cache' }).then(r => r.json());
    d.heroes.forEach(h => heroes.set(h.id, h));
    build();
    render();
    await loadMqtt();
    connect();
  } catch (e) {
    console.error(e);
    failed = 'The draft could not load. Refresh the page to try again.';
    if ($('d-title')) render(); else $('tab-draft').textContent = failed;
  }
}

// app.js switches the tabs; this only needs to know when its own is opened.
const opened = () => { if ($('tab-draft').classList.contains('active')) start(); };
new MutationObserver(opened).observe($('tab-draft'), { attributes: true, attributeFilter: ['class'] });
opened();
})();
