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
// Three players a team, 0-2 and 3-5. The first of each is its captain, who
// bans; the picks then go down the team in order.
const PLAYERS = 6;
const picked = { 1: 0, 2: 0 };
// The same order, one entry per hero, each with the player `p` it belongs to.
const TURNS = ORDER.flatMap((s, of) => Array.from({ length: s.n }, () =>
  ({ ...s, of, p: (s.team - 1) * 3 + (s.act === 'pick' ? picked[s.team]++ : 0) })));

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
              names: Array(PLAYERS).fill(''), moves: [] };
let want = new Set();     // seats this tab believes it holds
let chosen = null;        // hero clicked but not locked in yet
let role = null;          // category filter
let ready = false;        // the relay has had time to send the saved board
let restartArmed = false;
let failed = '';

const turn = () => TURNS[state.moves.length] || null;
const mine = team => state.seats[team] === me;
const seated = () => mine(1) || mine(2);
const solo = () => mine(1) && mine(2);
const bothSeated = () => !!(state.seats[1] && state.seats[2]);
const live = () => online() && ready;
const myTurn = () => live() && bothSeated() && !!turn() && mine(turn().team);
const nameOf = p => state.names[p] || `Player ${p + 1}`;
// Mirror picks: a ban takes the hero from both teams, a pick only from the team
// that made it, so the other one can still have the same hero -- the map's own
// rule (two of each hero in a game, one a team).
const free = (id, at, team, moves) => !moves.slice(0, at).some((m, i) =>
  m === id && (TURNS[i].act === 'ban' || TURNS[at]?.act === 'ban' || TURNS[i].team === team));
const legal = moves => moves.length <= TURNS.length
  && moves.every((id, at) => heroes.has(id) && free(id, at, TURNS[at].team, moves));
// Whose pool the board shows: your own team's, or that of the team to move when
// you are drafting both sides or only watching.
const poolOf = () => solo() || !seated() ? turn()?.team : mine(1) ? 1 : 2;
const available = id => free(id, state.moves.length, poolOf(), state.moves);

// Until the draft is on anyone with the link may fill the names in; after that
// only the two who are drafting.
const canName = () => live() && (seated() || !bothSeated());

const newer = (a, b) =>
  (a.game - b.game) || (a.rev - b.rev) || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0);

// What arrives comes off a public relay, so it is checked before it is used.
function parse(text) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  const id = v => typeof v === 'string' && /^[a-z0-9]{10}$/.test(v);
  const seat = v => v === null || id(v);
  const count = v => Number.isInteger(v) && v >= 0 && v < 1e6;
  if (!s || !count(s.game) || !count(s.rev) || !id(s.by) || !s.seats) return null;
  if (!seat(s.seats[1]) || !seat(s.seats[2]) || !Array.isArray(s.moves)) return null;
  if (!Array.isArray(s.names) || s.names.length !== PLAYERS) return null;
  if (!s.names.every(n => typeof n === 'string')) return null;
  if (!legal(s.moves)) return null;
  return { game: s.game, rev: s.rev, by: s.by, seats: { 1: s.seats[1], 2: s.seats[2] },
           names: s.names.map(cleanName), moves: s.moves };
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
    const seats = { ...state.seats };
    lost.forEach(t => { seats[t] = me; });
    return change({ seats, names: state.names.map((n, p) => n || before.names[p]) });
  }
  want = new Set([1, 2].filter(mine));
  render();
}

// ─── RELAYS ────────────────────────────────────────────────────────────────────
let relays = [];
const base = () => `mini-dota-draft/v2/${room}`;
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
  if (mine(other)) seats[other] = null;   // changing sides frees the old one
  change({ seats });
}

// One person on both sides, until they let a team go again.
const sitBoth = () => change({ seats: { 1: me, 2: me } });
const leave = team => change({ seats: { ...state.seats, [team]: null } });

function rename(p) {
  const name = cleanName($('d-name-' + p).value);
  if (!canName() || name === state.names[p]) return render();
  change({ names: state.names.map((n, i) => i === p ? name : n) });
}

function lockIn() {
  if (!myTurn() || !chosen || !legal([...state.moves, chosen])) return;
  const id = chosen;
  chosen = null;
  change({ moves: [...state.moves, id] });
}

function newDraft(swap) {
  restartArmed = false;
  chosen = null;
  state = { ...state, game: state.game + 1, rev: 0 };
  const { seats, names } = state;
  change(swap ? { moves: [], seats: { 1: seats[2], 2: seats[1] }, names: [...names.slice(3), ...names.slice(0, 3)] }
    : { moves: [] });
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
    <button type="button" class="d-btn d-join"></button>
    <div class="d-slots">${TURNS.map((s, i) => s.team !== t ? '' : `
      <div class="d-slot ${s.act}" data-turn="${i}">
        <span class="d-face"></span>
        <span class="d-words">${s.act === 'ban' ? '<small>Ban</small>' : `
          <input class="d-name" id="d-name-${s.p}" type="text" maxlength="${NAME_MAX}" placeholder="Player ${s.p + 1}"
                 aria-label="Nickname of player ${s.p + 1}" autocomplete="off" spellcheck="false">`}
          <span class="d-what"></span></span>
      </div>`).join('')}</div>
  </section>`;

function build() {
  $('tab-draft').innerHTML = `
    <div class="d-bar">
      <p id="d-note"></p>
      <div class="d-tools">
        <button type="button" class="d-btn" id="d-solo" hidden>Draft alone</button>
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
  for (let p = 0; p < PLAYERS; p++) {
    const input = $('d-name-' + p);
    input.onchange = () => rename(p);
    input.onkeydown = e => { if (e.key === 'Enter') input.blur(); };
  }
  for (const t of [1, 2])
    document.querySelector(`.d-team[data-team="${t}"] .d-join`).onclick = () => solo() ? leave(t) : sit(t);

  $('d-lock').onclick = lockIn;
  $('d-solo').onclick = sitBoth;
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

  // An empty seat, or one whose player has gone, can be taken.
  const join = box.querySelector('.d-join');
  join.hidden = !live() || (!solo() && (here || (!!holder && seated())));
  join.textContent = solo() ? 'Free this team' : holder ? 'Take this seat' : seated() ? 'Switch to this team' : 'Join';

  box.querySelectorAll('.d-slot').forEach(slot => {
    const i = +slot.dataset.turn;
    const now = i === state.moves.length && bothSeated();
    // The hero you have clicked stands in your slot, faded, until you accept --
    // the way the map's own team view shows a selection.
    const hero = heroes.get(state.moves[i] || (now && myTurn() ? chosen : null));
    slot.classList.toggle('now', now);
    slot.classList.toggle('set', !!state.moves[i]);
    slot.querySelector('.d-what').textContent = hero ? hero.name : '';
    const face = slot.querySelector('.d-face');
    if (face.dataset.hero !== (hero ? hero.id : '')) {
      face.dataset.hero = hero ? hero.id : '';
      face.replaceChildren(...(hero ? [icon(hero)] : []));
    }
    // Text being typed is never overwritten.
    const input = slot.querySelector('.d-name');
    if (!input) return;
    input.readOnly = !canName();
    if (document.activeElement !== input) input.value = state.names[TURNS[i].p];
  });
}

function render() {
  if (!$('d-title')) return;
  const t = turn();
  if (chosen && (!t || !available(chosen))) chosen = null;
  const can = myTurn();

  $('d-steps').replaceChildren(...ORDER.map((s, i) => {
    const li = el('li', `t${s.team}`);
    if (!t || i < t.of) li.classList.add('done');
    else if (i === t.of && bothSeated()) { li.classList.add('now'); li.setAttribute('aria-current', 'step'); }
    li.append(el('b', '', TURNS.filter(x => x.of === i).map(x => nameOf(x.p)).join(', ')), ` ${s.act}`);
    return li;
  }));

  // The box's title line says whose move it is: "Franco pick".
  const title = failed ? 'No connection' : !live() ? (state.rev ? 'Reconnecting…' : 'Connecting…')
    : !t ? 'Draft complete' : !bothSeated() ? 'Hero Selection' : `${nameOf(t.p)} ${t.act}`;
  if ($('d-title').textContent !== title) $('d-title').textContent = title;
  $('d-title').className = live() && t && bothSeated() ? `t${t.team}` : '';

  $('d-note').textContent = failed || (!live() ? ''
    : !bothSeated() ? (seated() ? 'Waiting for your opponent. Send them the invite link, or draft alone.'
        : 'Fill in the nicknames and join a team. One person drafts for each team.')
    : !t ? '' : can ? `Your turn. Choose a hero to ${t.act}.`
    : seated() ? `Waiting for ${nameOf(t.p)}.` : 'You are watching this draft.');
  $('d-note').classList.toggle('yours', can);

  document.querySelectorAll('.d-team').forEach(drawTeam);

  document.querySelectorAll('.d-role').forEach(b => {
    b.classList.toggle('on', b.dataset.role === role);
    b.setAttribute('aria-pressed', b.dataset.role === role);
  });
  document.querySelectorAll('.d-hero').forEach(b => {
    const by = TURNS.filter((x, i) => state.moves[i] === b.dataset.id);
    const hero = heroes.get(b.dataset.id);
    b.disabled = !available(b.dataset.id);
    b.classList.toggle('banned', by.some(x => x.act === 'ban'));
    // A bar in the team's colour marks who has the hero already.
    for (const team of [1, 2])
      b.classList.toggle('by' + team, by.some(x => x.act === 'pick' && x.team === team));
    b.classList.toggle('faded', !!role && !(hero.roles || []).includes(role));
    b.classList.toggle('chosen', b.dataset.id === chosen);
    b.classList.toggle('to-ban', !!t && t.act === 'ban');
    b.setAttribute('aria-pressed', b.dataset.id === chosen);
  });

  const lock = $('d-lock');
  lock.disabled = !can || !chosen;
  lock.classList.toggle('ban', !!t && t.act === 'ban');
  lock.textContent = t && t.act === 'ban' ? 'Ban' : 'Accept';

  // Only while no one else is sitting at the table.
  $('d-solo').hidden = !live() || solo()
    || [1, 2].some(x => state.seats[x] && !mine(x) && present(state.seats[x]));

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
