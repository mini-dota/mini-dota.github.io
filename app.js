// ─── SUPABASE ──────────────────────────────────────────────────────────────────
// Community builds live in Supabase, behind the two tabs that are hidden for
// now. Its client library is 218 KB of script, and every visit used to fetch it
// and then ask for builds it would never show -- so it is fetched the first
// time a builds tab is opened, and not before.
let sbClient = null;
function supabaseClient() {
  if (!sbClient) sbClient = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    s.onload = () => resolve(window.supabase.createClient(
      'https://egtlxndritlrinyicapf.supabase.co',
      'sb_publishable_HpgY5OAIqX5JSb5CQ_nGmw_czK8Xezj'));
    s.onerror = () => { sbClient = null; s.remove(); reject(new Error('Supabase client did not load')); };
    document.head.appendChild(s);
  });
  return sbClient;
}

let heroes = [];
let items = [];
let builds = [];
// Whether the last builds fetch failed, so the empty screen can tell "could not
// load" apart from "nobody has saved one yet".
let buildsError = false;
// Whether the builds tab has asked Supabase yet -- see SUPABASE above.
let buildsAsked = false;
let mercs = [];
let structures = [];
// The Rebirth campaign's items -- base-game data, not the map's, so they are
// their own list rather than more entries in `items` (nothing in a build can
// point at them).
let campaignItems = [];
let activeSlot = null;
let activePhase = null;
let pickerMode = 'item'; // 'item' or 'legendary'
let detailHeroId = null;

// The data files carry no version in their URL the way app.js does, so a
// browser was free to keep serving the copy it downloaded yesterday -- edits to
// items.json only showed up once the cache expired on its own. `no-cache` still
// caches, it just asks the server first, so an unchanged file costs a 304.
const loadJson = (file, key) =>
  fetch(`data/${file}.json`, { cache: 'no-cache' }).then(r => r.json()).then(d => d[key]);

// Campaign items are not in here: they wait until something asks for them --
// see loadCampaignItems().
async function loadData() {
  [heroes, items, mercs, structures] = await Promise.all([
    loadJson('heroes', 'heroes'),
    loadJson('items', 'items'),
    loadJson('mercs', 'mercs'),
    loadJson('structures', 'structures'),
  ]);
  fillRoleFilter();
  renderHeroes();
  renderItems();
  renderMercs();
  renderStructures();
  populateBuildCreator();
  try { renderDamageCalc(); } catch (e) { console.error(e); }
  find.build();
  dataReady = true;
  // An address that names a panel opens it; any other is tidied to its tab.
  const { id } = parseRoute(location.hash);
  if (id) land(curTab, id);
  else announce(curTab);
}

// Arriving on a link to one entry. The page is still settling when the panel
// opens: the webfonts swap in and the icons load, and both change the height of
// everything above the card. A smooth scroll aims once, at the start, so it came
// to rest a slice too high, with the card's top under the shop bar. The jump is
// made at once instead, and made again whenever the page shifts, until the
// reader takes the scroll into their own hands.
let landing = false;
async function land(tab, id) {
  landing = true;
  try { await openEntry(tab, id); } finally { landing = false; }
  let mine = true;
  const stop = () => { mine = false; };
  const evs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
  evs.forEach(e => window.addEventListener(e, stop, { once: true, passive: true }));
  const again = () => {
    if (!mine || curTab !== tab || openId[tab] !== id) return;
    const card = cardOf(tab, id);
    if (card && !(tab === 'heroes' && rail.on())) card.scrollIntoView({ block: 'start' });
  };
  document.fonts.ready.then(again);
  if (document.readyState === 'complete') again();
  else window.addEventListener('load', again, { once: true });
  setTimeout(() => { again(); stop(); evs.forEach(e => window.removeEventListener(e, stop)); }, 1500);
}

async function loadBuildsFromSupabase() {
  const grid = document.getElementById('build-list');
  grid.innerHTML = '<p style="color:var(--text-dim); padding:16px;">Loading builds…</p>';
  let data = null, error = null;
  try {
    ({ data, error } = await (await supabaseClient())
      .from('community_builds')
      .select('*')
      .order('created_at', { ascending: false }));
  } catch (e) { error = e; }
  // a failed fetch just means no builds to show; the console keeps the detail.
  // The flag is what lets the empty screen say "could not load" rather than
  // "none saved yet" -- from a blank grid the two are indistinguishable.
  if (error) console.error(error);
  buildsError = !!error;
  builds = error ? [] : (data || []);
  renderBuilds();
}

// Every card opens a panel on click, which made the whole database unreachable
// without a mouse: a div has no keyboard behaviour of its own, so tabbing
// through the page skipped 24 heroes and 98 items entirely. The cards now carry
// role="button" and a tab stop, and this supplies the half a real button would
// have given for free -- Enter and Space activate, and Space does not also
// scroll the page while the card has focus.
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest?.('.card[role="button"]');
  if (!card) return;
  e.preventDefault();
  card.click();
});

// ─── EMPTY STATES ──────────────────────────────────────────────────────────────
// A filter that matches nothing used to leave the grid blank -- no message, no
// hint that the search was the reason, just a page that looked broken. What
// goes here says which list came back empty and what to do about it, and never
// apologises: the reader typed something, and the answer is that this map has
// no such thing in it.
function emptyState(title, hint) {
  return `<div class="empty-state">
      <div class="empty-title">${title}</div>
      <div class="empty-hint">${hint}</div>
    </div>`;
}

function noMatches(what, query) {
  return emptyState(
    query ? `No ${what} match “${query}”.` : `No ${what} to show.`,
    'Try fewer letters, or clear the filters above.');
}

// ─── NAV ───────────────────────────────────────────────────────────────────────
// Which tab is open lives in the URL, and so does the panel open in it:
// #heroes/paladin reopens Paladin's sheet, so a link someone pastes lands on
// the thing they were looking at rather than on the tab around it. Opening and
// closing a panel rewrites the address in place instead of adding to the
// history, so Back still steps between tabs, not between every card clicked.
// Campaign Items are off the menu for now (style.css hides the button), so the
// search must not offer them either. To bring them back: false here, and drop
// the tab from that rule in style.css.
const CAMPAIGN_HIDDEN = true;
const TAB_NAMES = [...document.querySelectorAll('.nav-btn')].map(b => b.dataset.tab);

// The five tabs whose cards open a panel, and the list each one opens in.
const DETAIL = {
  heroes: 'hero-list', items: 'item-list', mercs: 'merc-list',
  structures: 'structure-list', 'campaign-items': 'citem-list',
};
const tabOfGrid = gridId => Object.keys(DETAIL).find(t => DETAIL[t] === gridId);
const headerH = () => document.querySelector('header').offsetHeight;

let curTab = null;
let dataReady = false;
const openId = {};       // tab -> id of the panel open in it
const scrollPos = {};    // tab -> how far down the reader left it

function parseRoute(hash) {
  const [tab, id] = String(hash || '').replace(/^#/, '').split('/');
  return { tab, id: id ? decodeURIComponent(id) : null };
}

function showTab(tab) {
  if (!TAB_NAMES.includes(tab)) tab = TAB_NAMES[0];
  if (tab === curTab) return;
  const first = curTab === null;
  if (!first) scrollPos[curTab] = window.scrollY;
  curTab = tab;
  document.querySelectorAll('.nav-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab').forEach(t =>
    t.classList.toggle('active', t.id === 'tab-' + tab));
  // Each tab is its own page and opens where you left it, or at the top. It
  // used to inherit the scroll of the tab before: leave Items from deep down
  // and Campaign Items opened somewhere in its middle.
  if (!first) window.scrollTo(0, scrollPos[tab] || 0);
  if (tab === 'campaign-items') showCampaignItems();
  if (tab === 'builds' && !buildsAsked) { buildsAsked = true; loadBuildsFromSupabase(); }
  announce(tab);
  jumpVar();
  onScroll();
}

document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.dataset.tab === curTab) return;
    location.hash = btn.dataset.tab;
    showTab(btn.dataset.tab);
  });
});

// Back and forward buttons, and a hand-edited address bar, land here too.
window.addEventListener('hashchange', () => {
  const { tab, id } = parseRoute(location.hash);
  showTab(tab);
  if (dataReady && id && openId[curTab] !== id) openEntry(curTab, id);
  else announce(curTab);
});

// ─── PANELS: ADDRESS, LINK, CLOSE ──────────────────────────────────────────────
const nameOf = (tab, id) => {
  const list = { heroes, items, mercs, structures, 'campaign-items': campaignItems }[tab] || [];
  return (list.find(x => x.id === id) || {}).name || '';
};
const tabLabel = tab => {
  const b = document.querySelector(`.nav-btn[data-tab="${tab}"]`);
  return b ? b.textContent.trim() : '';
};

// The address and the browser tab both say what is on screen -- "Mountain King
// | Mini-Dota WC3" -- instead of one title for every page of the site.
function setHash(tab, id) {
  const want = '#' + tab + (id ? '/' + encodeURIComponent(id) : '');
  // A plain visit to the site keeps its plain address until something moves.
  const bare = !location.hash && !id && tab === TAB_NAMES[0];
  if (!bare && location.hash !== want) history.replaceState(null, '', want);
  document.title = ((id && nameOf(tab, id)) || tabLabel(tab)) + ' | Mini-Dota WC3';
}

function announce(tab) {
  if (dataReady && tab === curTab) setHash(tab, openId[tab]);
}

// A list drawn afresh has dropped whatever panel was open in it.
function listRendered(tab) {
  delete openId[tab];
  if (tab === 'items' || tab === 'campaign-items') buildJump(DETAIL[tab]);
  announce(tab);
}

// What every opened panel gets on top of its own markup: a link to itself and
// a way out, on the title's own line.
function dress(panel, tab, id, cardEl, inRail) {
  if (cardEl) cardEl.setAttribute('aria-expanded', 'true');
  const name = esc(nameOf(tab, id));
  const head = panel.querySelector('.detail-header');
  if (head) head.insertAdjacentHTML('beforeend', `
    <div class="panel-tools">
      <button type="button" class="panel-tool panel-copy">Copy link</button>
      ${inRail ? '' : `<button type="button" class="panel-tool panel-close" aria-label="Close ${name}">Close</button>`}
    </div>`);
  // A hero sheet is several screens long. In the grid, its name and the way out
  // stay pinned under the header once the title has scrolled away.
  if (tab === 'heroes' && !inRail) {
    const h = heroes.find(x => x.id === id) || {};
    panel.insertAdjacentHTML('afterbegin', `
      <div class="panel-stick"><div class="panel-stickbar">
        ${h.icon ? `<img src="${esc(h.icon)}" width="28" height="28" alt="">` : ''}
        <span class="panel-stick-name">${name}</span>
        <button type="button" class="panel-tool panel-close" aria-label="Close ${name}">Close</button>
      </div></div>`);
  }
}

function closePanel(tab = curTab) {
  if (!DETAIL[tab] || !openId[tab]) return;
  if (tab === 'heroes' && rail.on()) return rail.roster(true);
  const card = document.querySelector(`#${DETAIL[tab]} .card.selected`);
  if (!card) return;
  card.click();                        // the card's own toggle does the closing
  // Closing from deep inside a sheet would strand the reader below the grid, so
  // the row they came from is brought back under the header.
  if (card.getBoundingClientRect().top < headerH() + 8) card.scrollIntoView({ block: 'start' });
  card.focus({ preventScroll: true });
}

const cardOf = (tab, id) =>
  document.querySelector(`#${DETAIL[tab]} .card[data-id="${CSS.escape(id)}"]`);

// A link to something the current filter hides clears the filter first.
function clearFilters(tab) {
  document.querySelectorAll(`#tab-${tab} .search-bar input, #tab-${tab} .search-bar select`).forEach(el => {
    if (!el.value) return;
    el.value = '';
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}

// Opens one entry from anywhere: an address, a search result.
async function openEntry(tab, id, abilityName) {
  if (!DETAIL[tab]) return;
  if (curTab !== tab) document.querySelector(`.nav-btn[data-tab="${tab}"]`).click();
  if (tab === 'campaign-items' && !(await showCampaignItems())) return;
  let card = cardOf(tab, id);
  if (!card) { clearFilters(tab); card = cardOf(tab, id); }
  if (!card) return announce(tab);
  if (openId[tab] !== id) card.click();
  else if (!(tab === 'heroes' && rail.on())) card.scrollIntoView({ behavior: landing ? 'auto' : 'smooth', block: 'start' });
  if (!abilityName) return;
  // A search hit on one spell lights that spell up on arrival.
  setTimeout(() => {
    const hit = [...document.querySelectorAll(`#${DETAIL[tab]} .ability-card`)]
      .find(c => (c.querySelector('.ability-name') || {}).textContent === abilityName);
    if (!hit) return;
    hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
    hit.classList.remove('spell-flash');
    void hit.offsetWidth;
    hit.classList.add('spell-flash');
  }, 60);
}

function copyLink(btn) {
  const url = location.href;
  const done = () => showToast('Link copied');
  // The clipboard API wants a secure page; anywhere else takes the old road.
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { showToast('Copy failed'); }
    ta.remove();
    btn.focus({ preventScroll: true });
  };
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(url).then(done, fallback);
  else fallback();
}

// ─── HEROES ────────────────────────────────────────────────────────────────────
function heroCard(h) {
  return `
    <div class="card hero-card attr-${h.primary_stat || 'unknown'} ${h.abilities.length === 0 ? 'card-incomplete' : ''}" role="button" tabindex="0" data-id="${h.id}" onclick="showHeroDetail('${h.id}', this)">
      ${h.icon != null ? `<div class="hero-portrait" style="background-image:url('${h.icon}')"></div>` : ''}
      <div class="hero-card-body">
        <div class="card-name">${h.name}</div>
        <div class="hero-meta">
          <span class="hero-attr">${ATTR_NAMES[h.primary_stat] || 'Unknown'}</span>
          ${difficultyBar(h)}
        </div>
      </div>
    </div>
  `;
}

function renderHeroes(filter = '', statFilter = '', roleFilter = '') {
  if (rail.on()) return rail.render(filter, roleFilter);
  rail.teardown();
  delete openId.heroes;
  const grid = document.getElementById('hero-list');
  const filtered = heroes.filter(h => {
    const matchName = h.name.toLowerCase().includes(filter.toLowerCase());
    const matchStat = !statFilter || h.primary_stat === statFilter;
    const matchRole = !roleFilter || (h.roles || []).includes(roleFilter);
    return matchName && matchStat && matchRole;
  });

  if (filtered.length === 0) {
    grid.innerHTML = noMatches('heroes', filter);
    return announce('heroes');
  }
  grid.innerHTML = filtered.map(heroCard).join('');
  announce('heroes');
}

// The filter above the grid has always said "Strength"; the card said "STR".
// One name for the thing, and it is the one the game uses in the hero's own
// stat block.
const ATTR_NAMES = { STR: 'Strength', AGI: 'Agility', INT: 'Intelligence' };

// The roles are the pick screen's own categories, read out of the hero selector
// in war3map.j -- the same eight buttons you filter by when choosing a hero in
// game, in the order the selector declares them. They all share one chip
// colour: the attribute beside them is already colour-coded, and eight more
// hues would have turned the header into a paint chart.
// The map states difficulty in the hero's own tooltip as a row of bullets:
// filled ones in a colour that climbs green -> yellow -> orange -> red, the
// remainder in grey. It is drawn, not named -- the tooltip never says "Hard" --
// so this draws it too rather than inventing a vocabulary for it.
//
// The scale is four bullets for twenty-three heroes and five for Blood Mage,
// who gets a longer bar in a purple the others never use. That is the map's
// own doing, so the total is read from difficulty_max instead of assumed.
function difficultyBar(hero) {
  if (hero.difficulty == null) return '';
  const max = hero.difficulty_max || 4;
  // Drawn as shapes rather than as the bullet character the tooltip uses: a •
  // is a punctuation mark sized to sit inside a line of text, and at the size
  // this needs it came out thin and grey-looking whatever colour it was given.
  const pips = Array.from({ length: max }, (_, i) =>
    `<span class="diff-pip${i < hero.difficulty ? ' filled' : ''}"></span>`).join('');
  return `<span class="hero-difficulty diff-${hero.difficulty}"
    title="Difficulty ${hero.difficulty} of ${max}"
    aria-label="Difficulty ${hero.difficulty} of ${max}">${pips}</span>`;
}

function roleTags(hero) {
  if (!hero.roles || hero.roles.length === 0) return '';
  return `<div class="card-tags-row role-row">${hero.roles
    .map(r => `<span class="card-tag tag-role">${r}</span>`).join('')}</div>`;
}

function statDelta(curr, prev, key) {
  if (!prev || curr[key] == null || prev[key] == null) return '';
  const d = (parseFloat(curr[key]) - parseFloat(prev[key]));
  if (d === 0) return '';
  // Two decimals, because that is the precision the growth is written with:
  // Blademaster gains 1.75 agility a level, and at one decimal the step read
  // +1.8 on one row and +1.7 on the next. Hit points and mana step by whole
  // numbers and keep the short form.
  return `<span class="stat-delta">+${Number.isInteger(d) ? d : d.toFixed(2)}</span>`;
}

// The four numbers a hero carries at every level. They sit in the same row as
// the ones the slider moves, the way a spell's constants sit in its table --
// what a reader wants is all of a hero's figures in one place, not a second
// strip above them. Collision size is the one that is not obviously a stat:
// it is how wide the unit is for pathing, and this map narrows most heroes to
// 30 while four of them keep the base-game 32.
function heroConstants(hero) {
  const boxes = [
    ['Movement Speed', hero.move_speed],
    ['Collision Size', hero.collision_size],
    ['Cast Point', hero.cast_point],
    // The seconds between two attacks before any attack speed bonus: the
    // editor's "Combat - Attack 1 - Cooldown Time", "Cooldown" on the wikis.
    // Not "base attack time" -- that is Dota 2's word, not Warcraft III's.
    ['Attack Cooldown', hero.attack_speed],
  ];
  return boxes.filter(([, v]) => v != null).map(([label, v]) => `
      <div class="level-stat-item">
        <span class="level-stat-label">${label}</span>
        <span class="level-stat-value">${v}</span>
      </div>`).join('');
}

function renderHeroLevelStats(hero, level) {
  const data = hero.stats_by_level;
  if (!data || data.length === 0) return;
  // A second click on the open hero closes its panel, and showHeroDetail still
  // calls in here afterwards -- with no panel there is nothing to fill.
  const display = document.getElementById('hero-level-display');
  if (!display) return;
  const s = data.find(d => d.level === level) || data[data.length - 1];
  const prev = data.find(d => d.level === level - 1);
  display.textContent = s.level;
  document.getElementById('hero-level-stats').innerHTML = `
    <div class="level-stats-row">
      <div class="level-stat-item">
        <span class="level-stat-label">Hit Points</span>
        <span class="level-stat-value">${s.hp ?? '?'} ${statDelta(s, prev, 'hp')}</span>
      </div>
      <div class="level-stat-item">
        <span class="level-stat-label">Mana</span>
        <span class="level-stat-value">${s.mana ?? '?'} ${statDelta(s, prev, 'mana')}</span>
      </div>
      <div class="level-stat-item">
        <span class="level-stat-label">Damage</span>
        <span class="level-stat-value">${s.damage_min ?? '?'}–${s.damage_max ?? '?'}</span>
      </div>
      <div class="level-stat-item">
        <span class="level-stat-label" style="color:var(--str)">Strength</span>
        <span class="level-stat-value" style="color:var(--str)">${s.str != null ? parseFloat(s.str).toFixed(2) : '?'} ${statDelta(s, prev, 'str')}</span>
      </div>
      <div class="level-stat-item">
        <span class="level-stat-label" style="color:var(--agi)">Agility</span>
        <span class="level-stat-value" style="color:var(--agi)">${s.agi != null ? parseFloat(s.agi).toFixed(2) : '?'} ${statDelta(s, prev, 'agi')}</span>
      </div>
      <div class="level-stat-item">
        <span class="level-stat-label" style="color:var(--int)">Intelligence</span>
        <span class="level-stat-value" style="color:var(--int)">${s.int != null ? parseFloat(s.int).toFixed(2) : '?'} ${statDelta(s, prev, 'int')}</span>
      </div>
      ${s.armor != null ? `<div class="level-stat-item"><span class="level-stat-label">Armor</span><span class="level-stat-value">${s.armor} ${statDelta(s, prev, 'armor')}</span></div>` : ''}
      ${heroConstants(hero)}
    </div>
  `;
}

function updateHeroLevelSlider(level) {
  const hero = heroes.find(h => h.id === detailHeroId);
  // The level travels back to the roster table, which shows every hero at it.
  if (rail.on()) rail.level = parseInt(level);
  if (hero) renderHeroLevelStats(hero, parseInt(level));
}

// ─── SPELL TABLES: HEADINGS ON ONE LINE ────────────────────────────────────────
// A summon's ladder used to head six columns "Skeleton Hit Points", "Skeleton
// Damage", "Skeleton Armor"..., and the repeated name was most of what pushed
// those headings onto two and three lines. Columns that open with the same
// words, three or more in a row, are headed by those words once, over the
// stats under them. In a table that has such a run a pair counts too, so the
// Pocket Factory's two Factory columns match its five Goblin ones -- but only
// there: "Stun Duration vs Heroes" beside "... vs Units" on an ordinary spell
// reads fine as it is.
function levelsHead(labels) {
  // The longest run of labels from i that open with the same words.
  const runAt = i => {
    const words = labels[i].split(' ');
    let best = null;
    for (let p = words.length - 1; p >= 1; p--) {
      const pre = words.slice(0, p).join(' ') + ' ';
      let j = i;
      while (j < labels.length && labels[j].startsWith(pre)) j++;
      if (!best || j - i > best.len) best = { pre: pre.trim(), len: j - i };
    }
    return best;
  };
  const summon = labels.some((_, i) => (runAt(i) || { len: 0 }).len >= 3);
  const span = summon ? ' rowspan="2"' : '';
  const top = [], sub = [];
  for (let i = 0; i < labels.length; ) {
    const r = summon ? runAt(i) : null;
    if (r && r.len >= 2) {
      top.push(`<th scope="colgroup" colspan="${r.len}" class="lv-group">${r.pre}</th>`);
      labels.slice(i, i + r.len).forEach(l => sub.push(`<th scope="col">${l.slice(r.pre.length + 1)}</th>`));
      i += r.len;
    } else {
      top.push(`<th scope="col"${span}>${labels[i]}</th>`);
      i++;
    }
  }
  return `<tr><th scope="col" class="lv-rank"${span}>Level</th>${top.join('')}</tr>`
    + (summon ? `<tr>${sub.join('')}</tr>` : '');
}

// Every stat column asks for an equal share of the table (--lv-col, set where
// the table is drawn), and the browser gives a column more only when its
// heading needs more to stay on one line. Where the row runs out of room even
// so -- a summon with fourteen stats in a narrow sheet -- the table first
// closes up its spacing (.lv-tight) and only then lets headings wrap
// (.lv-wrap), the way they all used to. A table that would still not fit with
// its headings wrapped -- every table on a phone, where they keep a 560px
// minimum -- scrolls sideways inside its card anyway, so it keeps them on one
// line. Run whenever a sheet is drawn and whenever the window changes width.
function fitLevels() {
  const tables = [...document.querySelectorAll('#hero-list .levels-table-wrap > .levels-table')];
  if (!tables.length) return;
  tables.forEach(t => t.classList.remove('lv-tight', 'lv-wrap'));
  const over = list => list.filter(t => t.offsetWidth > t.parentElement.clientWidth + 1);
  const tight = over(tables);
  tight.forEach(t => t.classList.add('lv-tight'));
  const wrap = over(tight);
  wrap.forEach(t => t.classList.add('lv-wrap'));
  over(wrap).forEach(t => t.classList.remove('lv-wrap'));
}

function showHeroDetail(id, el) {
  detailHeroId = id;
  const hero = heroes.find(h => h.id === id);

  const levels = hero.stats_by_level;
  const maxLevel = levels.length > 0 ? levels[levels.length - 1].level : 1;
  const statsHtml = levels.length > 0 ? `
    <div class="stats-slider-section">
      <div class="slider-row">
        <span class="slider-label">Level <strong id="hero-level-display">1</strong></span>
        <input type="range" class="level-slider" min="1" max="${maxLevel}" value="1"
          oninput="updateHeroLevelSlider(this.value)">
        <span class="slider-max">Max: ${maxLevel}</span>
      </div>
      <div id="hero-level-stats" class="level-stats-display"></div>
    </div>
  ` : '<p style="color:var(--text-dim); margin-bottom:16px;">Level stats not yet documented.</p>';

  const abilitiesHtml = hero.abilities.length > 0 ? hero.abilities.map((ab, idx) => {
    // Columns come from every level, not from level 1: the map often leaves
    // level 1 on the base game's value, so a spell whose cooldown only appears
    // from level 2 up used to lose the whole column. A level that has nothing
    // to say in a column shows a dash.
    const keys = [...new Set(ab.levels.flatMap(lv => Object.keys(lv)))]
      .filter(k => k !== 'rank');
    // A summon's damage is one stat the game stores as two fields. Two columns
    // headed "Damage Min" and "Damage Max" make the reader join them back up on
    // every row, and an averaged column instead throws away the spread the game
    // actually rolls -- so the pair prints as the range it is, "20–28", under
    // the single heading the `_min` field already carries.
    const rangeMax = {};
    for (const k of keys) {
      if (k.endsWith('_min') && keys.includes(k.slice(0, -4) + '_max')) {
        rangeMax[k] = k.slice(0, -4) + '_max';
      }
    }
    const paired = new Set(Object.values(rangeMax));
    // A building factor is how its column was worked out -- Blizzard's 15
    // damage to buildings is its 30 times 50% -- so it rides in brackets after
    // that figure rather than standing as a column of its own.
    const FACTOR = '_factor_pct';
    // Damage dealt over time prints as the tooltip's total, and what it comes to
    // each second rides in the same brackets: Acid Bomb's 190 (12.7/s).
    const PER_SEC = '_per_sec';
    const isFactor = k => [FACTOR, PER_SEC].some(suffix =>
      k.endsWith(suffix) && keys.includes(k.slice(0, -suffix.length)));
    const colKeys = keys.filter(k => !paired.has(k) && !isFactor(k));
    // The heading belongs to the stat, not to the field: `dmg_min` is the
    // Damage column, and its `_min` only says which half of the pair it stores.
    const columnLabel = k => statLabel(k in rangeMax ? k.slice(0, -4) : k);
    // A number written once on the spell is the value every rank pays: Impale
    // costs 90 mana at rank 1 the same as at rank 6, and the data only bothers
    // to repeat it on the ranks where the map does. So a blank cell falls back
    // to the spell's own figure.
    //
    // But only where that figure is provably the constant -- every rank that
    // names the field has to agree with it. Some spells carry a stale scalar
    // from the base game that the ladder then contradicts: Blizzard says
    // cooldown 5 while its ranks count 6.5/7/7.5/8/8.5, and filling rank 1
    // with 5 would publish a number the map never had. Where the spell and its
    // ranks disagree, the blank stays a dash -- an admitted gap beats a
    // confident invention.
    const spellDefault = k => k in ab &&
      ab.levels.every(lv => !(k in lv) || lv[k] === ab[k]);
    // Everything the spell says about itself outside the ladder -- cooldown,
    // range, mana. These hold for every rank, so they join the ladder as
    // columns of their own and repeat down it rather than sitting in a
    // separate strip above the table: a reader looking up what rank 3 costs
    // finds it on the rank 3 row, not in two places at once. Printing 800 six
    // times is the price. The list is what is left after the fields that have
    // their own place in the card, and it keeps the order the data file
    // writes, which is the order the map's own tooltip uses.
    //
    // An explicit null is not the same as an absent key. Absent means the stat
    // does not apply -- an aura has no cooldown, and a Cooldown column of
    // dashes on Devotion Aura is a lie dressed as diligence. Null means the
    // stat is real but nobody has the number yet: the map stores only the
    // fields it overrides, so a dozen spells leave their cooldown to base-game
    // files the .w3x does not carry. Those keep their column and show dashes,
    // because a card that simply omits Chain Lightning's cooldown reads as "it
    // has none" when the truth is "this is a gap".
    const metaKeys = Object.keys(ab).filter(k =>
      !ABILITY_STRUCTURAL.has(k) && !keys.includes(k));
    // What a column actually holds at a given rank, once the fall-back to the
    // spell's own figure has been applied. Everything below reads the ladder
    // through this so the bars and the printed numbers can never disagree.
    const cellValue = (k, lv) => k in lv ? lv[k]
      : spellDefault(k) ? ab[k] : undefined;
    // A bar is drawn wherever the column moves, and nowhere else: a key missing
    // from `bars` says the same thing on every rank -- Stampede's cooldown of
    // 180, a summon's duration of 70 -- and a row of six identical full-width
    // rules would be the loudest thing in the table while saying nothing.
    //
    // Each bar is scaled against zero, so its length is the value and two bars
    // in a column can be compared by eye.
    //
    // These used to be measured from the column's own minimum instead, to stop
    // a near-flat ladder like 75/75/80/80/85/85 drawing six rules of nearly the
    // same length. It did that, but it cost the bars their meaning: the shortest
    // rank always drew a 12% stub and the longest always filled the cell, no
    // matter what separated them. Avatar has two ranks, 400 and 800 bonus hit
    // points, and drew them at 12% and 100% -- a doubling shown as eight times
    // the length. A reader cannot tell that from a column that really does climb
    // eightfold, which makes the bar worse than no bar.
    //
    // A flat ladder now draws six nearly-equal bars, and that is the honest
    // picture of a stat that barely moves. The shape is still visible; it is
    // just no longer exaggerated into something the numbers do not say.
    //
    // A column that dips below zero has no zero to stand on, so it keeps the
    // old range-relative treatment rather than drawing a negative width.
    const bars = {};
    for (const k of colKeys) {
      const nums = ab.levels.map(lv => cellValue(k, lv))
        .filter(v => typeof v === 'number');
      if (nums.length < 2) continue;
      const max = Math.max(...nums), min = Math.min(...nums);
      if (max <= min) continue;
      bars[k] = min >= 0 ? { base: 0, top: max } : { base: min, top: max };
    }
    // Health and mana carry the game's own colours; every other ladder is gold.
    // A heal is health -- Tranquility's and Holy Light's ladders were drawing in
    // gold next to Hit Points columns drawing in green, which is the same
    // quantity in two colours. `reduction` and `falloff` are excluded: those
    // ladders are about suppressing a heal, not delivering one.
    const HEALTH = /(^|_)hp($|_)|hit_points|(^|_)heal(_|$)|(^|_)life_regen($|_)/;
    // A damage ladder takes the map's own magic-damage colour when the spell
    // says that is what it deals. The spell's prose is the only place the type
    // is recorded -- there is no damage-type field -- and it is the same
    // sentence the reader has just read, so the two cannot disagree. Physical
    // and universal damage stay gold: only magic gets a colour of its own.
    const magic = /\bmagic\b[^.]*\bdamage\b/i.test(ab.description || '');
    const isDamage = k => /(^|_)(damage|dmg)($|_)/.test(k);
    const barClass = k => /(^|_)mana($|_)/.test(k) ? ' lv-mana'
      : HEALTH.test(k) && !/reduction|falloff/.test(k) ? ' lv-hp'
      : /(^|_)bounty($|_)/.test(k) ? ' lv-gold'
      : magic && isDamage(k) ? ' lv-magic' : '';
    const cell = (k, lv) => {
      const v = cellValue(k, lv);
      // The top of a range is only ever printed beside its bottom, so a rank
      // that has one and not the other falls back to the single figure.
      const hi = k in rangeMax ? cellValue(rangeMax[k], lv) : undefined;
      const factor = v === undefined ? undefined : cellValue(k + FACTOR, lv);
      const perSec = v === undefined ? undefined : cellValue(k + PER_SEC, lv);
      const text = (v === undefined ? '—'
        : hi === undefined ? statValue(k, v)
        : `${statValue(k, v)}–${statValue(rangeMax[k], hi)}`)
        + (factor === undefined ? '' : ` <span class="lv-factor">(${factor}%)</span>`)
        + (perSec === undefined ? '' : ` <span class="lv-factor">(${perSec}/s)</span>`);
      if (!(k in bars) || typeof v !== 'number') return `<td>${text}</td>`;
      // A stub floor, so a genuine zero still reads as a filled-in cell rather
      // than as one nobody got to.
      const { base, top } = bars[k];
      const fill = Math.max(0.06, (v - base) / (top - base));
      return `<td class="lv-cell${barClass(k)}" style="--fill:${
        fill.toFixed(3)}">${text}</td>`;
    };
    const metaText = k => ab[k] === null ? '—' : statValue(k, ab[k]);
    // Thirteen columns and up stop being readable (Pocket Factory has fourteen).
    // There the values that never change leave the table for a line above it, so
    // the columns that remain are the ones worth comparing.
    const cellText = (k, lv) => cell(k, lv).replace(/^<td[^>]*>|<\/td>$/g, '');
    const crowded = colKeys.length + metaKeys.length >= 13 && ab.levels.length > 1;
    // Where a value sets in late and then holds (the Quilbeast learns Frenzy at
    // level 2), it is listed under the level it starts at.
    const fixed = new Map();   // index of the first level -> [[key, text]]
    const hold = (i, k, v) => { if (!fixed.has(i)) fixed.set(i, []); fixed.get(i).push([k, v]); };
    if (crowded) {
      colKeys.forEach(k => {
        const t = ab.levels.map(lv => cellText(k, lv));
        const i = Math.max(0, t.findIndex(v => v !== '—'));
        if (i < t.length - 1 && t.slice(i).every(v => v === t[i])) hold(i, k, t[i]);
      });
      metaKeys.forEach(k => hold(0, k, metaText(k)));
    }
    const pulledKeys = [...fixed.values()].flat().map(([k]) => k);
    const pulled = pulledKeys.length >= 3;
    const cols = pulled ? colKeys.filter(k => !pulledKeys.includes(k)) : colKeys;
    const metas = pulled ? [] : metaKeys;
    const sameHtml = !pulled ? '' : [...fixed.keys()].sort((a, b) => a - b).map(i => `
      <div class="lv-same"><span class="lv-same-h">${
        i ? `Same from level ${ab.levels[i].rank}` : 'Same at every level'}</span>${
        fixed.get(i).map(([k, v]) =>
          `<span class="lv-same-i"><span>${columnLabel(k)}</span> <b>${v}</b></span>`).join('')}</div>`).join('');
    const levelRows = ab.levels.map(lv =>
      `<tr><td>Level ${lv.rank}</td>${
        cols.map(k => cell(k, lv)).join('')}${
        metas.map(k => `<td>${metaText(k)}</td>`).join('')}</tr>`);
    // One PNG per spell now, pulled from the game's own icons by
    // tools/icons.py --abilities. A spell whose art could not be resolved
    // keeps "icon": null and draws as a black tile: an obvious gap beats
    // quietly borrowing the neighbouring spell's picture.
    const iconHtml = `<div class="ability-icon"${
      ab.icon ? ` style="background-image:url('${ab.icon}')"` : ''}></div>`;
    // A second axis the rank ladder cannot hold: Robo-Goblin's bonus depends on
    // the spell's rank *and* on how far Engineering Upgrade has been taken, so
    // the numbers form a grid rather than a column. Reading it off prose --
    // "1 strength and 1 armor (2/3/4/5/6/7)" is how the map writes it -- means
    // counting brackets to find what a level 2 Robo-Goblin gives at upgrade 4.
    const sc = ab.scaling;
    const scalingHtml = !sc ? '' : `
      <div class="scaling-box">
        <div class="scaling-caption">${ab.name} — ${sc.caption}</div>
        <table class="scaling-table">
          <thead>
            <tr><th class="sc-corner"></th>
                <th class="sc-group" colspan="${sc.steps.length}">${sc.title}</th></tr>
            <tr><th class="sc-corner">${ab.name}</th>${sc.steps.map(s =>
              `<th class="sc-step">${sc.step_label} ${s}</th>`).join('')}</tr>
          </thead>
          <tbody>${sc.rows.map((r, i) =>
            `<tr class="sc-rank-${i + 1}">
               <td class="sc-rowlabel"><span class="sc-chip">Level ${r.rank}</span></td>${
              r.values.map(v => `<td><span class="sc-chip">${v}</span></td>`).join('')}
             </tr>`).join('')}</tbody>
        </table>
      </div>`;
    return `
      <div class="ability-card">
        <div class="ability-header">
          ${iconHtml}
          <span class="ability-name">${ab.name}</span>
          <span class="ability-type">${ab.type}</span>
        </div>
        <div class="ability-desc">${ab.description}</div>
        ${ab.notes ? `<div style="margin-bottom:8px;">
          <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:2px;">NOTES</div>
          <div style="color:var(--text-dim); font-size:13px; line-height:1.5;">${ab.notes}</div>
        </div>` : ''}
        ${ab.required_level ? `<div class="ability-req">Requires Ability Level ${ab.required_level}${ab.hero_level_required ? ` / Hero Level ${ab.hero_level_required}` : ''}</div>` : ''}
        ${colKeys.length + metaKeys.length > 0 ? `
          ${sameHtml}
          <div class="levels-table-wrap">
          <table class="levels-table" style="--lv-col:${(100 / (cols.length + metas.length)).toFixed(3)}%">
            <thead>${levelsHead([...cols, ...metas].map(columnLabel))}</thead>
            <tbody>${levelRows.join('')}</tbody>
          </table>
          </div>
        ` : ''}
        ${scalingHtml}
      </div>
    `;
  }).join('') : '<p style="color:var(--text-dim)">Abilities not yet documented.</p>';

  const heroHtml = `
    <div class="detail-header">
      ${hero.icon != null ? `<div class="item-detail-icon" ${itemIconStyle(hero.icon, hero.icon_index, hero.icon_cols || 4, hero.icon_rows || 3, 64)}></div>` : ''}
      <div>
        <div class="detail-title">${hero.name}</div>
        <div class="detail-subtitle">
          ${hero.lore_name ? hero.lore_name + ' · ' : ''}
          ${hero.race ? hero.race + ' · ' : ''}
          Primary Attribute: <span style="color:var(--${hero.primary_stat?.toLowerCase() || 'text-dim'})">${ATTR_NAMES[hero.primary_stat] || 'Unknown'}</span>
        </div>
        ${hero.difficulty != null
          ? `<div class="detail-difficulty">Difficulty ${difficultyBar(hero)}</div>` : ''}
        ${roleTags(hero)}
      </div>
    </div>
    ${statsHtml}
    <div class="abilities-section">
      <h3>Abilities</h3>
      ${abilitiesHtml}
    </div>
    ${hero.notes ? `<div style="margin-top:12px; color:var(--text-dim); font-size:13px;">${hero.notes}</div>` : ''}
  `;
  showInlineDetail('hero-list', el, heroHtml, id);
  fitLevels();
  if (hero.stats_by_level.length === 0) return;
  // Beside the roster table the sheet opens at the level the table was at, so
  // a hero picked out of a comparison at level 10 is still shown at 10.
  const level = rail.on() ? Math.min(rail.level, maxLevel) : 1;
  const slider = document.querySelector('#hero-list .level-slider');
  if (slider) slider.value = level;
  renderHeroLevelStats(hero, level);
}

// Three controls now feed one render, so each reads the other two rather than
// each knowing its own argument position.
function rerenderHeroes() {
  renderHeroes(document.getElementById('hero-search').value,
               document.getElementById('hero-filter-stat').value,
               document.getElementById('hero-filter-role').value);
}
document.getElementById('hero-search').addEventListener('input', rerenderHeroes);
document.getElementById('hero-filter-stat').addEventListener('change', rerenderHeroes);
document.getElementById('hero-filter-role').addEventListener('change', rerenderHeroes);

// The order the pick screen lays its eight filter buttons out in, which is the
// order of the bitmask they are declared with in war3map.j (Carry 1, Tank 2,
// Support 4 ... Mage 128). Collecting the roles in the order the heroes happen
// to be listed would have put Support first, because Paladin is.
const ROLE_ORDER = ['Carry', 'Tank', 'Support', 'Stun',
                    'Jungler', 'Summoner', 'Pusher', 'Mage'];

// The options come from the data rather than from the markup, so a role the map
// adds later reaches the filter without anyone editing index.html. One the
// order above has never heard of still shows up -- at the end, rather than
// silently not at all.
function fillRoleFilter() {
  const present = [...new Set(heroes.flatMap(h => h.roles || []))];
  present.sort((a, b) => {
    const ia = ROLE_ORDER.indexOf(a), ib = ROLE_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  document.getElementById('hero-filter-role').insertAdjacentHTML('beforeend',
    present.map(r => `<option value="${r}">${r}</option>`).join(''));
}

// ─── HEROES: ROSTER BESIDE THE SHEET ───────────────────────────────────────────
// A hero sheet is several screens long, and opened inside the grid it pushed
// most of the roster off the page. Where there is room the roster is a column
// that stays put -- four portraits across at their native 64px, grouped by
// primary attribute -- and the sheet opens beside it. With no hero open, that
// space holds every hero on one table, at a level the reader picks. Touch
// screens and narrower windows keep the grid.
const ROSTER_ATTRS = ['STR', 'AGI', 'INT'];
// The roster is laid out the way the map's own hero selector is: a race to a
// block, four to a row, in this order (udg_HeroSelectorUnitCode in war3map.j).
// The table beside it stays in attribute blocks.
const ROSTER_RACES = [
  ['Human', ['paladin', 'archmage', 'mountain_king', 'blood_mage']],
  ['Orc', ['blademaster', 'far_seer', 'tauren_chieftain', 'shadow_hunter']],
  ['Undead', ['death_knight', 'lich', 'dreadlord', 'crypt_lord']],
  ['Night Elf', ['keeper_of_the_grove', 'priestess_of_the_moon', 'demon_hunter', 'warden']],
  ['Neutral', ['sea_witch', 'dark_ranger', 'brewmaster', 'firelord', 'pit_lord', 'beastmaster', 'tinker', 'alchemist', 'forsaken_paladin']],
];
// [css class, heading, heroes] for each block of the roster, in order.
function rosterGroups(list, byRace) {
  const groups = byRace
    ? ROSTER_RACES.map(([name, ids]) => ['race-' + name.toLowerCase().replace(' ', '-'), name, ids.map(id => list.find(h => h.id === id)).filter(Boolean)])
    : ROSTER_ATTRS.map(a => ['attr-' + a, ATTR_NAMES[a], list.filter(h => h.primary_stat === a)]);
  const placed = new Set(groups.flatMap(g => g[2]));
  const rest = list.filter(h => !placed.has(h));
  if (rest.length) groups.push(['attr-unknown', 'Other', rest]);
  return groups;
}
const fix2 = v => parseFloat(v).toFixed(2);
// The same names the hero's own stat row uses. Cast Point is the column a
// comparison misses least, so it is the one that gives way when the table runs
// short of width (.roster-optional in style.css); the sheet still lists it.
const ROSTER_COLS = [
  { key: 'hp',   label: 'Hit Points',   bar: 'lv-hp',   get: (h, s) => s.hp },
  { key: 'mana', label: 'Mana',         bar: 'lv-mana', get: (h, s) => s.mana },
  { key: 'dmg',  label: 'Damage',       bar: 'lv-dmg',
    get: (h, s) => s.damage_min == null ? null : (s.damage_min + s.damage_max) / 2,
    text: (h, s) => `${s.damage_min}–${s.damage_max}` },
  { key: 'str',  label: 'Strength',     attr: 'STR', bar: 'lv-str', get: (h, s) => s.str == null ? null : +s.str, text: (h, s, v) => fix2(v) },
  { key: 'agi',  label: 'Agility',      attr: 'AGI', bar: 'lv-agi', get: (h, s) => s.agi == null ? null : +s.agi, text: (h, s, v) => fix2(v) },
  { key: 'int',  label: 'Intelligence', attr: 'INT', bar: 'lv-int', get: (h, s) => s.int == null ? null : +s.int, text: (h, s, v) => fix2(v) },
  { key: 'ms',   label: 'Movement Speed',  get: h => h.move_speed },
  { key: 'cd',   label: 'Attack Cooldown', get: h => h.attack_speed },
  { key: 'cast', label: 'Cast Point',      get: h => h.cast_point, optional: true },
];

const rail = {
  // From 1200px the table beside the roster fits with every heading on one
  // line -- see .roster-wrap in style.css.
  mq: window.matchMedia('(min-width: 1200px) and (hover: hover)'),
  level: 1, sort: null, dir: -1, id: null, filter: '', role: '',

  on() { return this.mq.matches; },

  matches(h) {
    return h.name.toLowerCase().includes(this.filter.toLowerCase())
      && (!this.role || (h.roles || []).includes(this.role));
  },

  scaffold() {
    const list = document.getElementById('hero-list');
    if (list.querySelector('.hero-rail')) return;
    list.classList.remove('card-grid');
    list.classList.add('hero-layout');
    list.innerHTML = `<aside class="hero-rail" aria-label="Hero roster"><div class="rail-groups"></div></aside>
      <div class="hero-pane"></div>`;
    // The filters travel with the roster they filter. The attribute dropdown
    // has nothing left to do there: the table is already grouped by it.
    list.querySelector('.hero-rail').prepend(document.querySelector('#tab-heroes > .search-bar'));
    document.getElementById('hero-filter-stat').value = '';
  },

  teardown() {
    const list = document.getElementById('hero-list');
    if (!list.querySelector('.hero-rail')) return;
    document.getElementById('tab-heroes').prepend(list.querySelector('.hero-rail .search-bar'));
    list.classList.add('card-grid');
    list.classList.remove('hero-layout');
    list.innerHTML = '';
    this.id = null;
  },

  render(filter, role) {
    this.filter = filter;
    this.role = role;
    this.scaffold();
    this.tiles();
    if (this.id) return;
    if (document.querySelector('#hero-list .roster-wrap')) this.rows(); else this.roster(false);
  },

  tiles() {
    const box = document.querySelector('#hero-list .rail-groups');
    const groups = rosterGroups(heroes, true);
    // A filter dims what it rules out instead of removing it, so the roster
    // keeps its shape and every hero keeps its place.
    box.innerHTML = groups.map(([a, label, hs]) => `
      <div class="rail-group ${a}">
        <div class="rail-group-h"><span class="hero-attr">${label}</span><span class="rail-group-n">${hs.length}</span></div>
        <div class="rail-grid">${hs.map(h => `
          <div class="card hero-card rail-tile${this.matches(h) ? '' : ' is-dim'}${h.id === this.id ? ' selected' : ''}"
               role="button" tabindex="0" aria-label="${esc(h.name)}" aria-expanded="${h.id === this.id}"
               data-name="${esc(h.name)}" data-id="${h.id}"
               onclick="showHeroDetail('${h.id}', this)"><div class="hero-portrait"
               style="background-image:url('${h.icon}')"></div></div>`).join('')}
        </div>
      </div>`).join('');
  },

  // The pane with no hero open: every hero on one table.
  roster(refocus) {
    const was = this.id;
    this.id = null;
    delete openId.heroes;
    document.querySelectorAll('#hero-list .rail-tile.selected').forEach(t => {
      t.classList.remove('selected');
      t.setAttribute('aria-expanded', 'false');
    });
    const max = Math.max(1, ...heroes.map(h => h.stats_by_level.length
      ? h.stats_by_level[h.stats_by_level.length - 1].level : 1));
    this.level = Math.min(this.level, max);
    document.querySelector('#hero-list .hero-pane').innerHTML = `
      <div class="roster-head">
        <h2 class="roster-title">All heroes</h2>
        <label class="slider-row roster-level">
          <span class="slider-label">Level <strong id="roster-lv">${this.level}</strong></span>
          <input type="range" class="level-slider" id="roster-slider" min="1" max="${max}" value="${this.level}" aria-label="Hero level">
          <span class="slider-max">Max: ${max}</span>
        </label>
      </div>
      <div class="roster-wrap"></div>`;
    this.rows();
    announce('heroes');
    if (refocus && was) {
      const tile = document.querySelector(`#hero-list .rail-groups [data-id="${was}"]`);
      if (tile) tile.focus({ preventScroll: true });
      const top = document.getElementById('hero-list').getBoundingClientRect().top + window.scrollY - headerH() - 16;
      if (window.scrollY > top) window.scrollTo(0, top);
    }
  },

  rows() {
    const wrap = document.querySelector('#hero-list .roster-wrap');
    if (!wrap) return;
    const L = this.level;
    const at = h => h.stats_by_level.find(s => s.level === L)
      || h.stats_by_level[h.stats_by_level.length - 1] || {};
    let list = heroes.filter(h => this.matches(h));
    if (!list.length) { wrap.innerHTML = noMatches('heroes', this.filter); return; }
    const col = ROSTER_COLS.find(c => c.key === this.sort);
    if (col) {
      const val = h => { const v = col.get(h, at(h)); return v == null ? -Infinity : +v; };
      list = [...list].sort((a, b) => this.dir * (val(a) - val(b)) || a.name.localeCompare(b.name));
    } else {
      list = rosterGroups(list, false).flatMap(g => g[2]);
    }
    // Bars are scaled from zero against the whole roster, not the filtered
    // slice, so a bar keeps its length when the filter changes around it.
    const top = {};
    ROSTER_COLS.forEach(c => { if (c.bar) top[c.key] = Math.max(0, ...heroes.map(h => +c.get(h, at(h)) || 0)); });
    const opt = c => c.optional ? ' roster-optional' : '';
    const cell = (c, h, s) => {
      const v = c.get(h, s);
      const text = v == null ? '—' : c.text ? c.text(h, s, v) : v;
      // A hero's own primary attribute is the one figure in the row that says
      // what kind of hero this is.
      const cls = (c.attr && c.attr === h.primary_stat ? 'prim' : '') + opt(c);
      if (!c.bar || v == null || !top[c.key]) return `<td class="${cls.trim()}">${text}</td>`;
      return `<td class="lv-cell ${c.bar} ${cls.trim()}" style="--fill:${Math.max(0.06, v / top[c.key]).toFixed(3)}">${text}</td>`;
    };
    wrap.innerHTML = `
      <table class="levels-table roster-table">
        <thead><tr>
          <th scope="col">Hero</th>${ROSTER_COLS.map(c => `
          <th scope="col" class="${(c.attr ? 'roster-th-' + c.attr : '') + opt(c)}"${this.sort === c.key
            ? ` aria-sort="${this.dir < 0 ? 'descending' : 'ascending'}"` : ''}><button type="button" data-sort="${c.key}">${c.label}</button></th>`).join('')}
        </tr></thead>
        <tbody>${list.map(h => { const s = at(h); return `
          <tr class="attr-${h.primary_stat || 'unknown'}" data-id="${h.id}">
            <td><button type="button" class="who-btn">
              <img src="${esc(h.icon)}" width="32" height="32" alt="" loading="lazy"><span class="who-name">${esc(h.name)}</span>
            </button></td>${ROSTER_COLS.map(c => cell(c, h, s)).join('')}
          </tr>`; }).join('')}
        </tbody>
      </table>`;
  },

  open(id, html) {
    this.scaffold();
    this.id = id;
    openId.heroes = id;
    document.querySelectorAll('#hero-list .rail-tile').forEach(t => {
      const on = t.dataset.id === id;
      t.classList.toggle('selected', on);
      t.setAttribute('aria-expanded', String(on));
    });
    const pane = document.querySelector('#hero-list .hero-pane');
    pane.innerHTML = `
      <div class="pane-bar"><button type="button" class="pane-back">All heroes</button></div>
      <div class="detail-panel hero-sheet">${html}</div>`;
    dress(pane.querySelector('.hero-sheet'), 'heroes', id, null, true);
    // Picking the next hero from deep inside a sheet lands on the top of the
    // new one rather than at the same depth of a different page.
    const top = document.getElementById('hero-list').getBoundingClientRect().top + window.scrollY - headerH() - 16;
    if (window.scrollY > top) window.scrollTo(0, top);
    announce('heroes');
  },
};

// ─── ITEMS ─────────────────────────────────────────────────────────────────────
// Returns inline style string for a CSS sprite icon from item data.
// size = rendered px size.
function itemIconStyle(sheet, index, cols, rows, size) {
  // index === null means the file is a standalone icon, not a spritesheet
  if (index == null) {
    return `style="width:${size}px;height:${size}px;background-image:url('${sheet}');background-size:contain;background-position:center;background-repeat:no-repeat;"`;
  }
  const col = index % cols;
  const row = Math.floor(index / cols);
  const xPct = cols > 1 ? (col / (cols - 1)) * 100 : 0;
  const yPct = rows > 1 ? (row / (rows - 1)) * 100 : 0;
  return `style="width:${size}px;height:${size}px;background-image:url('${sheet}');background-size:${cols * 100}% ${rows * 100}%;background-position:${xPct.toFixed(2)}% ${yPct.toFixed(2)}%;background-repeat:no-repeat;"`;
}
function itemIcon(it, size) {
  if (it.icon == null) return '';
  return itemIconStyle(it.icon, it.icon_index, it.icon_cols || 4, it.icon_rows || 3, size);
}
// The whole icon element. A standalone icon file is a real <img>, so a right
// click offers "Copy image" / "Save image as"; only spritesheet slices stay a
// background, since the browser has no single image to hand out for those.
function itemIconHtml(it, cls, size) {
  if (it.icon == null) return '';
  if (it.icon_index == null) {
    const alt = String(it.name || '').replace(/"/g, '&quot;');
    return `<img class="${cls}" src="${it.icon}" width="${size}" height="${size}" alt="${alt}" loading="lazy">`;
  }
  return `<div class="${cls}" ${itemIcon(it, size)}></div>`;
}

// The category doubles as the shop an item is sold at; a few read better as the
// building's own name in a heading.
const SHOP_TITLES = {
  Consumable: 'Consumables',
  Orb: 'Orbs',
  Summon: 'Summons',
};

// Which shop an item is grouped and filtered under. Upgradable is two separate
// shops in game, so the data keeps them apart to hold their order -- but the
// number is bookkeeping and never reaches the page.
const shopLabel = cat => cat.replace(/^Upgradable \d+$/, 'Upgradable');

// What the tag on an item says. Usually the shop, except where the shop is the
// building and the tag wants the kind of item: the Black Market sells
// legendaries, and that is what a reader is looking for on the card.
const TAG_LABELS = { 'Black Market': 'Legendary', 'Orb': 'Orb Effect' };
const tagLabel = cat => TAG_LABELS[cat] || shopLabel(cat);

// "Unique" on this site only ever meant "carries an orb effect, and orb effects
// do not stack" -- the Orb stock and the tag said the same thing in two words,
// so they are one tag now. The claws, gauntlets and legendary blades are sold
// elsewhere and still need it; an orb has it from its shop tag already.
function orbEffectTag(it, style = '') {
  if (!it.unique || tagLabel(it.category) === 'Orb Effect') return '';
  return `<span class="card-tag tag-Orb"${style ? ` style="${style}"` : ''}>Orb Effect</span>`;
}

// The two lines a card can spare for what the item does. A description now
// opens with its label on its own line -- "Active Illusion", "Non-Combat
// Consumable" -- and the card is already showing that label as a tag, so
// spending the preview on it says the same word twice and pushes the actual
// effect out of view. The label is dropped and the effect gets both lines.
// Where the clamp falls is CSS's business: chopping the string at a fixed
// character count used to cut words in half.
// `note` is the second line a card may carry beside the sentence above: the
// preview keeps only the first line of a description by design, and on an item
// whose later line is the part you keep -- Health Stone spends its one charge on
// the heal and leaves the regeneration behind -- that rule hid the half that
// outlives the item and showed the half that does not. Written in the data as
// `preview_note` and only where a card actually needs it, so the default stays
// one sentence per tile.
function cardBlurb(desc, note = '') {
  if (!desc && !note) return '';
  const lines = desc.split('\n');
  // A label names the effect ("Active Illusion", "Frost Attack"). A line that
  // opens with a sign is a bonus, not a name -- "+5 Agility" over "+5 Strength"
  // used to lose the Agility to the label rule and the tile showed half the
  // item.
  const isLabel = lines.length > 1 && lines[0].length < 40
    && !lines[0].endsWith('.') && !/^\+/.test(lines[0]);
  const body = (isLabel ? lines.slice(1) : lines).map(l => l.trim()).filter(Boolean);
  // Only the first line of the body. A description's later lines are the
  // secondary facts -- what an upgrade changes, what else the item carries --
  // and on a tile clamped to two lines they crowded out the one sentence that
  // says what the item does. They are all still there when the item is opened.
  // A list of flat bonuses is the exception: every line of "+12 Damage" /
  // "+12% Attack Speed" is the item, so the list is kept whole.
  const bonusList = body.length > 1 && body.every(l => /^\+/.test(l));
  const text = (bonusList ? body.join('\n') : body[0] || '')
    // Some labels the map writes inline instead of on their own line -- Health
    // Stone opens "Consume: Instantly restores 500 health." The colon form is
    // the same word the tag beside it already carries, so it goes too.
    .replace(/^[A-Z][A-Za-z -]{0,24}:\s*/, '');
  const full = [text, note].filter(Boolean).join('\n');
  return full ? `<div class="card-sub">${full}</div>` : '';
}

// Which shop to look in is the shop bar's job now (see SHOP BAR below), so the
// only filter left on this tab is the name.
function renderItems(filter = '') {
  const grid = document.getElementById('item-list');
  // Creep drops (the +12 and +9 claws) sell in no shop, so the shop page
  // leaves them out; the damage calculator lists them.
  const filtered = items.filter(it =>
    !it.drop_only && it.name.toLowerCase().includes(filter.toLowerCase()));

  const card = it => `
    <div class="card" role="button" tabindex="0" data-id="${it.id}" onclick="showItemTooltip('${it.id}', this)">
      <div class="card-top-row">
        ${itemIconHtml(it, 'item-card-icon', 56)}
        <div class="card-top-text">
          ${priceHtml(it) ? `<div class="card-cost">${priceHtml(it)}${restockHtml(it)}</div>` : ''}
          <div class="card-name">${it.name}</div>
        </div>
      </div>
      <div class="card-tags-row" style="margin-bottom:8px;">
        ${shopTag(it)}
        ${extraTags(it)}
        ${hasAura(it) ? '<span class="card-tag tag-Aura">Aura</span>' : ''}
        ${orbEffectTag(it)}
      </div>
      ${cardBlurb(it.description, it.preview_note)}
    </div>`;

  // one block per shop, in the order a player walks past them; data/items.json
  // already holds each shop's items in its own grid order. Summons are the
  // exception: they are read last, so the section sinks to the bottom however
  // the data lists it.
  if (filtered.length === 0) {
    grid.innerHTML = noMatches('items', filter);
    return listRendered('items');
  }
  const shops = [...new Set(filtered.map(it => shopLabel(it.category)))]
    .sort((a, b) => (a === 'Summon') - (b === 'Summon'));
  grid.innerHTML = shops.map(shop => {
    const inShop = filtered.filter(it => shopLabel(it.category) === shop);
    return `
      <div class="merc-group">
        <h3 class="merc-group-title">${SHOP_TITLES[shop] || shop}<span class="merc-group-count">${inShop.length}</span></h3>
        <div class="card-grid">${inShop.map(card).join('')}</div>
      </div>`;
  }).join('');
  listRendered('items');
}

function showItemTooltip(id, el) {
  const item = items.find(it => it.id === id);

  // Aura numbers get their own block. Left in STATS every one of them had to
  // repeat the word "Aura" in its label to stay unambiguous; under a heading
  // that says it once, each box can just name the stat.
  const allStats = Object.entries(item.stats || {});
  const isAura = k => k === 'aura' || k.startsWith('aura_');
  const isActive = k => k.startsWith('active_');
  const auraStats = allStats.filter(([k]) => isAura(k));
  const active = allStats.filter(([k]) => isActive(k));
  // What is left splits again: the flat bonuses a hero carries around, and the
  // effect the item fires on hit. Mixing them meant an orb listed its slow
  // percentages next to its armor as though they were the same kind of thing.
  // `duration` sits in FLAT_STATS because on the eight items that carry it, six
  // are summons and the number is how long the summoned thing lives -- a fact
  // about the summon, next to what it summons. The other two are Poisoned Blade
  // and Scroll of Speed, where the number times an effect rather than a unit:
  // the blade's 8 seconds is how long the poison ticks and the slow holds, so
  // under STATS it sat apart from the three numbers it governs and read as if
  // only the slow were timed. What tells the two apart is whether the item
  // summons at all.
  // (Rod of Necromancy used to be a ninth, carrying `duration: "permanent"`.
  // That was the description's heading copied into the stats: "Permanent" says
  // the item is not spent when used, the way Ancestral Staff -- same heading,
  // no duration -- is not spent. It says nothing about how long the skeletons
  // stand, so the stat is gone and the heading keeps the fact.)
  const summonsSomething = allStats.some(([k]) => k === 'summons' || k === 'summon_unit');
  const isFlat = k => FLAT_STATS.has(k) && !(k === 'duration' && !summonsSomething);
  const flat = allStats.filter(([k]) =>
    !isAura(k) && !isActive(k) && isFlat(k));
  const effect = allStats.filter(([k]) =>
    !isAura(k) && !isActive(k) && !isFlat(k));
  // A heading over a single box costs more than it explains -- Killmaim's one
  // lifesteal number reads fine sitting with its damage, and the Staff of
  // Silence has three numbers in total, which is a list, not three lists. A
  // group only breaks out once it and what it leaves behind both hold up.
  const splitEffect = effect.length > 1 && flat.length > 1;
  // When the two do not split, the boxes keep the order the item is written in
  // rather than flat-bonuses-then-effect: the data lists a shield's armor
  // first because that is what the item is bought for, and pulling the flat
  // stats out first moved it into the middle.
  const head = splitEffect ? flat
    : allStats.filter(([k]) => !isAura(k) && !isActive(k));
  const splitActive = active.length > 1 && head.length > 1;

  const plainStats = splitActive ? head : head.concat(active);
  const effectStats = splitEffect ? effect : [];
  const activeStats = splitActive ? active : [];

  // Boxes run in the order the item lists them -- the data is written the way
  // the item reads in game, so an armor bonus stated first stays first. Two
  // kinds of stat are exempt, and both for the same reason: they are not
  // bonuses the item advertises, so letting the data file decide where they
  // land meant they landed somewhere different on every item. TAIL_STATS
  // (Attacks Air) is a property this site derives and the map never states;
  // CHARGE_STATS is the footnote about how many times you get to use what the
  // item does. Both sink to the end, charges behind the rest, and the sort is
  // stable so everything else keeps the order it was written in.
  const tailRank = k => CHARGE_STATS.has(k) ? 2 : TAIL_STATS.has(k) ? 1 : 0;
  const tailLast = entries => [...entries].sort(
    ([ka], [kb]) => tailRank(ka) - tailRank(kb));

  const statBlock = (title, entries, label) => entries.length === 0 ? '' : `
    <div style="margin-bottom:16px;">
      <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">${title}</div>
      <div class="stats-grid" style="margin-bottom:0;">
        ${tailLast(entries).map(([k, v]) => `
          <div class="stat-box">
            <div class="stat-label">${label(k)}</div>
            <div class="stat-value">${statValue(k, v)}</div>
          </div>
        `).join('')}
      </div>
    </div>`;

  // On a weapon that procs, the effect is the item: nobody buys the Corrupted
  // Blade for its 50 damage, they buy it to strip 16 armor, and the damage is
  // the footnote. Items whose flat bonuses are the point -- Deathguard's
  // evasion, Inferno Stone's summon -- keep those first.
  const effectFirst = item.effect_type === 'on_attack';
  const statsHtml = (effectFirst
                      ? statBlock('EFFECT', effectStats, statLabel)
                        + statBlock('STATS', plainStats, statLabel)
                      : statBlock('STATS', plainStats, statLabel)
                        + statBlock('EFFECT', effectStats, statLabel))
                  + statBlock('ACTIVE', activeStats, activeLabel)
                  + statBlock('AURA', auraStats, auraLabel);

  // An upgrade raises the stat the item is named for, and nothing else. Areas,
  // intervals, durations, ranges and cooldowns hold still along a ladder -- the
  // Cloak of Flames burns for 10/20/30/40 damage but always in an area of 260 --
  // so multiplying them by the tier invented numbers like "Interval 2".
  // Some ladders are not a multiple of tier 1 at all -- the Amulet of Spell
  // Shield counts *down* 45/35/25/15 -- so the data can spell a rung out in
  // stack_values, and that always wins over the multiplication.
  const stackValues = item.stack_values || {};
  // A rung spelled out as the same number four times is not a progression --
  // the Rusty Mining Pick's bash always hits for 25 however many you hold, and
  // printing "25 Bash Bonus Damage" on every tier just crowds out the two stats
  // that do move. Constants belong in STATS, which lists them once.
  const stacks = k => k in stackValues && new Set(stackValues[k]).size > 1;
  const numericStats = item.stats
    ? Object.entries(item.stats).filter(([k, v]) => stacks(k) ||
        (!(k in stackValues) &&
          typeof v === 'number' && !/_(aoe|interval|duration|range|cooldown)$/.test(k)))
    : [];
  const tierCell = ([k, v], n) => k in stackValues
    ? `${statValue(k, stackValues[k][n - 1])} ${stackLabel(k)}`
    : `+${statValue(k, v * n)} ${stackLabel(k)}`;

  // A rung spelled out in stack_values prints as a bare figure, because it is
  // not a bonus that adds up -- the Thunderlizard Diamond's cooldown counts
  // *down* 19/18/17/16. Left in data order it landed between "+100 Damage" and
  // "+40 Mana" and broke the run of plus signs in half, so the box read as
  // three unrelated lines. The plain figures sort below the bonuses instead:
  // inside each group the data order still decides, so this only moves a line
  // that was never part of the run.
  const bonusFirst = ([k]) => (k in stackValues ? 1 : 0);
  const tierStats = [...numericStats].sort((a, b) => bonusFirst(a) - bonusFirst(b));

  const stackHtml = item.upgrade_tiers && numericStats.length > 0
    ? `<div style="margin-bottom:16px;">
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">STACK PROGRESSION</div>
        <div class="stats-grid stack-grid" style="margin-bottom:0;">
          ${Array.from({length: item.upgrade_tiers}, (_, i) => i + 1).map(n => `
            <div class="stat-box${numericStats.length > 1 ? ' stack-box' : ''}">
              <div class="stat-label" style="color:var(--gold)">×${n}</div>
              <div class="stat-value">
                ${tierStats.map(e => tierCell(e, n)).join('<br>')}
              </div>
            </div>
          `).join('')}
        </div>
      </div>`
    : '';

  // The Black Market's shop tag already reads "Legendary", in the same orange
  // chip -- side by side with a badge saying it again, the header said the word
  // twice. The badge is for a legendary that is sold somewhere else, or whose
  // shop tag is hidden.
  const legendaryBadge = item.legendary &&
    !(!item.hide_shop_tag && tagLabel(item.category) === 'Legendary');

  // The price used to sit in its own column, pinned to the right edge of a
  // panel as wide as the page -- on the Potion of Invisibility it ended up an
  // inch of empty space away from anything it described, and the eye never got
  // there. It reads with the name instead, and the effect type stops being a
  // grey whisper in the corner and joins the tags, which is what it is.
  const itemHtml = `
    <div class="detail-header">
      ${itemIconHtml(item, 'item-detail-icon', 64)}
      <div style="flex:1;">
        <div class="detail-title">
          ${item.name}
          ${priceHtml(item) ? `<span class="detail-price">${priceHtml(item, '&nbsp; ')}${restockHtml(item)}</span>` : ''}
        </div>
        <div class="detail-subtitle card-tags-row" style="margin-top:6px;">
          ${shopTag(item)}
          ${extraTags(item)}
          ${hasAura(item) ? '<span class="card-tag tag-Aura">Aura</span>' : ''}
          ${orbEffectTag(item)}
          ${legendaryBadge ? '<span class="card-tag" style="background:rgba(200,80,20,0.15); color:var(--endgame); border:1px solid var(--endgame);">Legendary</span>' : ''}
          ${effectTypeTags(item)}
        </div>
      </div>
    </div>
    ${item.description ? `<p style="color:var(--text); line-height:1.6; margin-bottom:16px; white-space:pre-line;">${item.description}</p>` : ''}
    ${statsHtml}
    ${stackHtml}
    ${item.notes ? `<div>
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:2px;">NOTES</div>
        <div style="color:var(--text-dim); font-size:13px; line-height:1.5;">${item.notes}</div>
      </div>` : ''}
  `;

  showInlineDetail('item-list', el, itemHtml, id);
}

document.getElementById('item-search').addEventListener('input', e => renderItems(e.target.value));

// ─── SHOP BAR ──────────────────────────────────────────────────────────────────
// Nine shops down one long page, and the only way to the seventh used to be a
// dropdown that hid the other eight. The bar is the page's table of contents:
// it rides under the header, jumps to a shop and marks the one you are in.
// Campaign Items gets the same bar over its slots. One row at every width --
// a second row would be 40px more of sticky header for one or two names -- so
// when the names do not fit the row scrolls sideways, the end that hides more
// fades out, and with a mouse an arrow sits on that end.
function buildJump(listId) {
  const list = document.getElementById(listId);
  let bar = list.previousElementSibling;
  if (!bar || !bar.classList.contains('jump-bar')) {
    bar = document.createElement('nav');
    bar.className = 'jump-bar';
    bar.setAttribute('aria-label', 'Sections on this page');
    list.before(bar);
  }
  const groups = [...list.querySelectorAll('.merc-group')];
  bar.hidden = groups.length < 2;
  bar.innerHTML = bar.hidden ? '' : `<div class="jump-row">${groups.map((g, i) => {
    const t = g.querySelector('.merc-group-title');
    return `<button type="button" class="jump-btn" data-i="${i}">${esc(t.firstChild.textContent.trim())}<span class="jump-n">${esc(t.querySelector('.merc-group-count').textContent)}</span></button>`;
  }).join('')}</div>${jumpArrow(-1)}${jumpArrow(1)}`;
  // Keyboard users tab through the names and the row follows the focus, so
  // the arrows are for the mouse only.
  const row = bar.firstElementChild;
  if (row) row.addEventListener('scroll', () => moreState(bar), { passive: true });
  jumpVar();
  spy();
}

function jumpArrow(dir) {
  const d = dir < 0 ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5';
  return `<button type="button" class="jump-arrow ${dir < 0 ? 'is-left' : 'is-right'}" data-dir="${dir}" tabindex="-1" aria-hidden="true">` +
    `<svg viewBox="0 0 16 16" width="16" height="16"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
}

// Which ends of the row hide more names: drives the fade and the arrows.
function moreState(bar) {
  const row = bar.firstElementChild;
  if (!row) return;
  const max = row.scrollWidth - row.clientWidth;
  const l = row.scrollLeft > 2, r = row.scrollLeft < max - 2;
  const v = l && r ? 'both' : l ? 'left' : r ? 'right' : '';
  if ((bar.dataset.more || '') !== v) {
    if (v) bar.dataset.more = v; else delete bar.dataset.more;
  }
}

// How much of the window the bar covers, so that anything the page scrolls to
// by itself comes to rest below it (html { scroll-padding-top } in style.css).
function jumpVar() {
  const bar = document.querySelector(`#tab-${curTab} > .jump-bar`);
  document.documentElement.style.setProperty('--jump-h',
    bar && !bar.hidden ? bar.offsetHeight + 'px' : '0px');
}

// Marks the shop the reader is in, and keeps it clear of the faded ends.
function spy() {
  const bar = document.querySelector(`#tab-${curTab} > .jump-bar`);
  if (!bar || bar.hidden) return;
  const groups = [...bar.nextElementSibling.querySelectorAll('.merc-group')];
  const hh = headerH();
  bar.classList.toggle('is-stuck', bar.getBoundingClientRect().top <= hh + 1);
  const line = hh + bar.offsetHeight + 32;
  let idx = 0;
  groups.forEach((g, i) => { if (g.getBoundingClientRect().top <= line) idx = i; });
  // The last section may be too short to ever reach the line.
  if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) idx = groups.length - 1;
  const row = bar.firstElementChild;
  [...row.children].forEach((b, i) => {
    b.classList.toggle('is-here', i === idx);
    if (i === idx) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
  });
  const btn = row.children[idx];
  if (btn && row.scrollWidth > row.clientWidth) {
    const l = btn.offsetLeft - 64, r = btn.offsetLeft + btn.offsetWidth + 64;
    if (l < row.scrollLeft) row.scrollLeft = Math.max(0, l);
    else if (r > row.scrollLeft + row.clientWidth) row.scrollLeft = r - row.clientWidth;
  }
  moreState(bar);
}

// ─── CAMPAIGN ITEMS ────────────────────────────────────────────────────────────
// Same card and panel as the shop items, fed from data/campaign_items.json.
// The category is the equipment slot the campaign sorts an item under, and the
// sections run in the order a character sheet reads: weapons, then armour top
// to bottom, then the jewellery, then the things that are not equipment.
const CAMPAIGN_CATEGORY_ORDER = [
  'Primary Weapon', 'Secondary Weapon', 'Helm', 'Armor', 'Gloves', 'Boots',
  'Accessory', 'Trinket', 'Consumable', 'Quest Item', 'Miscellaneous',
];
const CAMPAIGN_TITLES = {
  'Primary Weapon': 'Primary Weapons', 'Secondary Weapon': 'Secondary Weapons',
  Helm: 'Helms', Accessory: 'Accessories', Trinket: 'Trinkets',
  Consumable: 'Consumables', 'Quest Item': 'Quest Items',
};

// The slot chip, then the rarity chip; the rarity carries the game's own colour
// so a card reads at a glance the way the item does in the campaign inventory.
function campaignTags(it, withSource = true) {
  const chips = [`<span class="card-tag tag-${it.category.replace(/ /g, '-')}">${it.category}</span>`];
  if (it.rarity) chips.push(`<span class="card-tag tag-${it.rarity}">${it.rarity}</span>`);
  if (withSource && it.source && it.source !== 'Droppable') {
    chips.push(`<span class="card-tag tag-source">${it.source}</span>`);
  }
  return chips.join('');
}

// The game paints its tooltips with |cAARRGGBB ... |r runs, and the campaign
// data keeps them so the page can show an item the colour the game does. The
// alpha byte is dropped: the game ignores it too. A |c inside an open run
// starts a new colour where the game would, and an unclosed run ends with the
// text. Text between the codes is escaped, since it goes into innerHTML.
function wc3Colored(text) {
  if (!text) return '';
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let out = '', open = false;
  const re = /\|c[0-9a-fA-F]{2}([0-9a-fA-F]{6})|\|r/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    out += esc(text.slice(last, m.index));
    if (open) { out += '</span>'; open = false; }
    if (m[1]) { out += `<span style="color:#${m[1]}">`; open = true; }
    last = re.lastIndex;
  }
  out += esc(text.slice(last));
  return open ? out + '</span>' : out;
}

// The card's two lines, from the coloured text. Same rule as cardBlurb -- the
// label line is the tag beside it and goes; a list of bonuses stays whole,
// anything else keeps its first line -- decided on the plain text, so the
// colour codes cannot tip the length checks.
function campaignBlurb(it) {
  const plainLines = (it.description || '').split('\n');
  const colLines = (it.description_colored || it.description || '').split('\n');
  if (plainLines.length !== colLines.length) return cardBlurb(it.description);
  const isLabel = plainLines.length > 1 && plainLines[0].length < 40
    && !plainLines[0].endsWith('.') && !/^\+/.test(plainLines[0]);
  const start = isLabel ? 1 : 0;
  const body = plainLines.slice(start);
  const bonusList = body.length > 1 && body.every(l => /^\+/.test(l));
  const keep = bonusList ? colLines.slice(start) : colLines.slice(start, start + 1);
  const text = keep.map(wc3Colored).join('\n');
  return text ? `<div class="card-sub">${text}</div>` : '';
}

// The effect filter lists only what patch 3.0 invented -- the caster stats
// first, then the attack ones. The stats Warcraft always had (strength, armor,
// hit points...) are left out: every other item carries them, so filtering by
// them says nothing. CAMPAIGN_EFFECT_CLASSIC keeps them out of "Other" too.
const CAMPAIGN_EFFECT_GROUPS = [
  ['Caster (new)', ['ability_amplification_pct', 'ability_speed_pct', 'ability_damage',
    'ability_vamp_pct', 'spell_critical_chance_pct', 'spell_critical_damage_pct',
    'mana_efficiency_pct', 'spell_dmg_reduction_pct', 'resolve_pct']],
  ['Attack (new)', ['critical_chance_pct', 'critical_damage_pct', 'life_steal_pct',
    'attack_speed_pct', 'bonus_dmg', 'evasion_pct']],
];
const CAMPAIGN_EFFECT_CLASSIC = ['armor', 'hp', 'hp_regen', 'mana', 'mana_regen_pct',
  'move_speed', 'str', 'agi', 'int', 'all_stats'];
// Whether an item does something on click rides in the same dropdown, under its
// own heading; these two values are not stat keys, hence the prefix.
const CAMPAIGN_KIND_VALUES = { 'kind:active': 'active', 'kind:passive': 'passive' };

function fillCampaignEffectFilter() {
  const sel = document.getElementById('citem-filter-effect');
  const counts = {};
  campaignItems.forEach(it => Object.keys(it.stats || {}).forEach(k => {
    counts[k] = (counts[k] || 0) + 1;
  }));
  const known = new Set(CAMPAIGN_EFFECT_GROUPS.flatMap(([, keys]) => keys)
    .concat(CAMPAIGN_EFFECT_CLASSIC));
  // A stat the data grows later still shows up, under its own heading.
  const groups = CAMPAIGN_EFFECT_GROUPS.concat(
    [['Other', Object.keys(counts).filter(k => !known.has(k))]]);
  const option = k => `<option value="${k}">${statLabel(k)} (${counts[k]})</option>`;
  const kinds = Object.entries(CAMPAIGN_KIND_VALUES).map(([value, type]) => {
    const n = campaignItems.filter(it => it.effect_type === type).length;
    return `<option value="${value}">${type === 'active' ? 'Active' : 'Passive'} (${n})</option>`;
  }).join('');
  sel.innerHTML = '<option value="">All Effects</option>'
    + groups.map(([label, keys]) => {
      const have = keys.filter(k => counts[k]);
      return have.length === 0 ? ''
        : `<optgroup label="${label}">${have.map(option).join('')}</optgroup>`;
    }).join('')
    + `<optgroup label="Item kind">${kinds}</optgroup>`;
}

function renderCampaignItems(filter = '', tagFilter = '', effectFilter = '') {
  campaignBuilt = true;
  const grid = document.getElementById('citem-list');
  const q = filter.toLowerCase();
  const kind = CAMPAIGN_KIND_VALUES[effectFilter];
  const stat = kind ? '' : effectFilter;
  const catFilter = tagFilter.startsWith('cat:') ? tagFilter.slice(4) : '';
  const rarityFilter = tagFilter.startsWith('rar:') ? tagFilter.slice(4) : '';
  const filtered = campaignItems.filter(it =>
    it.name.toLowerCase().includes(q)
    && (!catFilter || it.category === catFilter)
    && (!rarityFilter || it.rarity === rarityFilter)
    && (!stat || (it.stats && stat in it.stats))
    && (!kind || it.effect_type === kind));

  if (filtered.length === 0) {
    grid.innerHTML = noMatches('campaign items', filter);
    return listRendered('campaign-items');
  }

  const card = it => `
    <div class="card" role="button" tabindex="0" data-id="${it.id}" onclick="showCampaignItemDetail('${it.id}', this)">
      <div class="card-top-row">
        ${itemIconHtml(it, 'item-card-icon', 56)}
        <div class="card-top-text">
          ${priceHtml(it) ? `<div class="card-cost">${priceHtml(it)}</div>` : ''}
          <div class="card-name">${it.name}</div>
        </div>
      </div>
      <div class="card-tags-row" style="margin-bottom:8px;">
        ${campaignTags(it, false)}
      </div>
      ${campaignBlurb(it)}
    </div>`;

  const cats = CAMPAIGN_CATEGORY_ORDER.filter(c => filtered.some(it => it.category === c));
  grid.innerHTML = cats.map(cat => {
    const inCat = filtered.filter(it => it.category === cat);
    return `
      <div class="merc-group">
        <h3 class="merc-group-title">${CAMPAIGN_TITLES[cat] || cat}<span class="merc-group-count campaign-group-count">${inCat.length}</span></h3>
        <div class="card-grid">${inCat.map(card).join('')}</div>
      </div>`;
  }).join('');
  listRendered('campaign-items');
}

function showCampaignItemDetail(id, el) {
  const item = campaignItems.find(it => it.id === id);
  const stats = Object.entries(item.stats || {});
  const statsHtml = stats.length === 0 ? '' : `
    <div style="margin-bottom:16px;">
      <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">STATS</div>
      <div class="stats-grid" style="margin-bottom:0;">
        ${stats.map(([k, v]) => `
          <div class="stat-box">
            <div class="stat-label">${statLabel(k)}</div>
            <div class="stat-value">${statValue(k, v)}</div>
          </div>`).join('')}
      </div>
    </div>`;

  // The item level is the campaign's own gauge of how far in an item turns up;
  // the shop tab has no such number, so it sits with the price rather than as
  // a stat box pretending to be a bonus.
  const level = item.level ? `<span class="detail-price" style="color:var(--text-dim);">Level ${item.level}</span>` : '';

  const itemHtml = `
    <div class="detail-header">
      ${itemIconHtml(item, 'item-detail-icon', 64)}
      <div style="flex:1;">
        <div class="detail-title">
          ${item.name}
          ${priceHtml(item) ? `<span class="detail-price">${priceHtml(item, '&nbsp; ')}</span>` : ''}
          ${level}
        </div>
        <div class="detail-subtitle card-tags-row" style="margin-top:6px;">
          ${campaignTags(item)}
          ${effectTypeTags(item)}
        </div>
      </div>
    </div>
    ${item.description ? `<p style="color:var(--text); line-height:1.6; margin-bottom:16px; white-space:pre-line;">${wc3Colored(item.description_colored || item.description)}</p>` : ''}
    ${statsHtml}
    ${item.notes ? `<div>
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:2px;">NOTES</div>
        <div style="color:var(--text-dim); font-size:13px; line-height:1.5; font-style:italic;">${wc3Colored(item.notes_colored || item.notes)}</div>
      </div>` : ''}
  `;

  showInlineDetail('citem-list', el, itemHtml, id);
}

function rerenderCampaignItems() {
  renderCampaignItems(
    document.getElementById('citem-search').value,
    document.getElementById('citem-filter-tag').value,
    document.getElementById('citem-filter-effect').value);
}
document.getElementById('citem-search').addEventListener('input', rerenderCampaignItems);
document.getElementById('citem-filter-tag').addEventListener('change', rerenderCampaignItems);
document.getElementById('citem-filter-effect').addEventListener('change', rerenderCampaignItems);

// campaign_items.json is 352 KB -- half of all the data -- and its 365 cards
// were six in ten of the elements on the page, all built on every visit for a
// tab most visits never open. The file is fetched the first time something
// wants it (this tab, or the header search) and the cards are built the first
// time the tab is shown.
let campaignLoad = null;
let campaignBuilt = false;

function loadCampaignItems() {
  if (!campaignLoad) {
    campaignLoad = loadJson('campaign_items', 'items').then(list => {
      campaignItems = list;
      fillCampaignEffectFilter();
      find.addCampaign();
    });
    // A failed fetch is tried again the next time something asks.
    campaignLoad.catch(() => { campaignLoad = null; });
  }
  return campaignLoad;
}

// Resolves to true once the tab's cards are on the page.
function showCampaignItems() {
  const grid = document.getElementById('citem-list');
  if (!campaignItems.length) grid.innerHTML = '<p style="color:var(--text-dim); padding:16px;">Loading campaign items…</p>';
  return loadCampaignItems().then(() => {
    if (!campaignBuilt) rerenderCampaignItems();
    return true;
  }, e => {
    console.error(e);
    grid.innerHTML = emptyState('Campaign items did not load.', 'Check your connection and reload the page.');
    return false;
  });
}

// ─── BUILDS ────────────────────────────────────────────────────────────────────
function renderBuilds(filter = '') {
  const grid = document.getElementById('build-list');
  const filtered = builds.filter(b =>
    b.name.toLowerCase().includes(filter.toLowerCase()) ||
    (b.hero_id && b.hero_id.includes(filter.toLowerCase())) ||
    (b.tags && b.tags.some(t => t.toLowerCase().includes(filter.toLowerCase())))
  );

  // Three different empty screens, and they mean three different things: the
  // server did not answer, nobody has saved a build yet, or the search is too
  // narrow. Showing the same blank grid for all three left the reader unable to
  // tell a broken page from an empty one.
  if (filtered.length === 0) {
    grid.innerHTML = buildsError
      ? emptyState('Builds could not be loaded.',
          'They are stored on a server this page could not reach. Check the connection and reload.')
      : builds.length === 0
        ? emptyState('No builds saved yet.', 'Create Build makes the first one.')
        : noMatches('builds', filter);
    return;
  }

  grid.innerHTML = filtered.map(b => {
    const hero = heroes.find(h => h.id === b.hero_id);
    const totalItems = [...(b.items_firstbuy || []), ...(b.items_midgame || []), ...(b.items_endgame || [])].filter(e => e && (typeof e === 'string' ? e : e.id)).length;
    const tagStr = b.tags?.length > 0 ? b.tags.map(t => `<span class="build-tag-pill">${t}</span>`).join('') : '<span style="color:var(--text-dim)">no tags</span>';

    return `
      <div class="card build-card" role="button" tabindex="0" onclick="showBuildDetail('${b.id}', this)">
        <div class="build-card-header">
          <div class="build-card-info">
            <div class="card-name">${b.name}</div>
            <div class="card-sub">${hero ? hero.name : b.hero_id} · <span style="color:var(--text-dim)">${b.author || 'Anonymous'}</span></div>
            <div class="build-card-meta">${totalItems} Items · <span class="build-tag-row">${tagStr}</span></div>
          </div>
          <div class="build-expand-icon">▼</div>
        </div>
      </div>
    `;
  }).join('');
}

function showBuildDetail(id, el) {
  const b = builds.find(b => b.id === id);
  if (!b) return;
  const soHero = heroes.find(h => h.id === b.hero_id);

  const phases = [
    { key: 'items_firstbuy', label: 'First Buy', color: 'var(--positive)' },
    { key: 'items_midgame',  label: 'Midgame',   color: 'var(--gold)' },
    { key: 'items_endgame',  label: 'Endgame',   color: 'var(--endgame)' },
  ];

  let html = `<div class="build-detail-expanded" style="margin-top:0; padding-top:0; border-top:none;">`;

  phases.forEach(({ key, label, color }) => {
    const phaseItems = (b[key] || []).map(entry => {
      const id = typeof entry === 'string' ? entry : entry.id;
      const stacks = typeof entry === 'object' && entry.stacks > 1 ? ` ×${entry.stacks}` : '';
      return { name: items.find(i => i.id === id)?.name || id, stacks };
    });
    if (phaseItems.length === 0) return;
    html += `
      <div class="build-phase-row">
        <div class="build-phase-label" style="color:${color}">${label}</div>
        <div class="build-phase-items">${phaseItems.map(({ name, stacks }) =>
          `<span class="build-item-pill">${name}${stacks ? `<span style="color:var(--gold);font-weight:700;">${stacks}</span>` : ''}</span>`
        ).join('')}</div>
      </div>`;
  });

  const legendary = (b.items_legendary || []).filter(Boolean);
  if (legendary.length > 0) {
    const legNames = legendary.map(id => items.find(i => i.id === id)?.name || id);
    html += `
      <div class="build-phase-row">
        <div class="build-phase-label" style="color:var(--endgame)">⚔ Legendary</div>
        <div class="build-phase-items">${legNames.map(n => `<span class="build-item-pill" style="border-color:var(--endgame);color:var(--endgame);">${n}</span>`).join('')}</div>
      </div>`;
  }

  if (b.skill_order && b.skill_order.some(Boolean)) {
    const KEY_LABELS = { a0: 'Q', a1: 'W', a2: 'E', a3: 'R', stats: 'S' };
    const soCells = b.skill_order.map((k) => {
      if (!k) return '';
      const label = KEY_LABELS[k] || k.toUpperCase();
      if (k === 'stats') return `<span class="so-pill so-pill-stats" title="Stats">S</span>`;
      const ab = soHero?.abilities?.[parseInt(k[1])];
      const tooltip = ab ? ab.name : label;
      return `<span class="so-pill so-pill-ability" title="${tooltip}">${label}</span>`;
    }).join('');
    html += `
      <div class="build-phase-row">
        <div class="build-phase-label">Skill Order</div>
        <div class="build-phase-items build-so-row">${soCells}</div>
      </div>`;
  }

  if (b.notes) {
    html += `<div class="build-notes">${b.notes}</div>`;
  }

  html += `<div class="build-detail-meta" style="color:var(--text-dim);font-size:11px;margin-top:10px;">
    by ${b.author || 'Anonymous'} · ${new Date(b.created_at).toLocaleDateString('en-US', { year:'numeric', month:'short', day:'numeric' })}
  </div></div>`;

  showInlineDetail('build-list', el, html);
}

document.getElementById('build-search').addEventListener('input', e => {
  renderBuilds(e.target.value);
});


// ─── MERCS ─────────────────────────────────────────────────────────────────────
function renderMercs(filter = '') {
  const grid = document.getElementById('merc-list');
  const filtered = mercs.filter(m => m.name.toLowerCase().includes(filter.toLowerCase()));

  const card = m => `
    <div class="card ${m.abilities.length === 0 ? 'card-incomplete' : ''}" role="button" tabindex="0" data-id="${m.id}" onclick="showMercDetail('${m.id}', this)">
      <div class="card-top-row">
        ${m.icon != null ? `<div class="item-card-icon" ${itemIconStyle(m.icon, m.icon_index, m.icon_cols || 4, m.icon_rows || 3, 56)}></div>` : ''}
        <div class="card-top-text">
          ${priceHtml(m) ? `<div class="card-cost">${priceHtml(m)}</div>` : ''}
          <div class="card-name">${m.name}</div>
        </div>
      </div>
      <div style="font-size:12px; color:var(--text-dim); margin-top:6px;">
        ${m.abilities.length > 0 ? m.abilities.map(a => `<span>${a.name}</span>`).join(' · ') : 'Not documented yet'}
      </div>
    </div>`;

  if (filtered.length === 0) {
    grid.innerHTML = noMatches('mercenaries', filter);
    return listRendered('mercs');
  }
  // mercenaries are sold by two different buildings; keep them visibly apart
  const buildings = [...new Set(filtered.map(m => m.building || 'Unknown'))].sort();
  grid.innerHTML = buildings.map(b => `
    <div class="merc-group">
      <h3 class="merc-group-title">${b}<span class="merc-group-count">${filtered.filter(m => (m.building || 'Unknown') === b).length}</span></h3>
      <div class="card-grid">
        ${filtered.filter(m => (m.building || 'Unknown') === b).map(card).join('')}
      </div>
    </div>
  `).join('');
  listRendered('mercs');
}

function showMercDetail(id, el) {
  const merc = mercs.find(m => m.id === id);

  const abilitiesHtml = merc.abilities.length > 0
    ? merc.abilities.map(ab => `
        <div class="ability-card">
          <div class="ability-header">
            <span class="ability-name">${ab.name}</span>
            <span class="ability-type">${ab.type}</span>
          </div>
          <div class="ability-desc">${ab.description}</div>
        </div>
      `).join('')
    : '<p style="color:var(--text-dim)">Abilities not documented yet.</p>';

  const mercHtml = `
    <div class="detail-header">
      ${merc.icon != null ? `<div class="item-detail-icon" ${itemIconStyle(merc.icon, merc.icon_index, merc.icon_cols || 4, merc.icon_rows || 3, 64)}></div>` : ''}
      <div style="flex:1;">
        <div class="detail-title">${merc.name}</div>
        <div class="detail-subtitle">
          ${merc.building ? 'Building: ' + merc.building + ' · ' : ''}
          ${priceHtml(merc)}
        </div>
      </div>
    </div>
    ${merc.description ? `<p style="color:var(--text-soft); line-height:1.6; margin-bottom:16px;">${merc.description}</p>` : ''}
    ${merc.buffs.length > 0 ? `
      <div style="margin-bottom:16px;">
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">BUFFS</div>
        ${merc.buffs.map(b => `<span class="build-item-pill">${b}</span>`).join(' ')}
      </div>
    ` : ''}
    ${merc.bounty || merc.bounty_lumber ? `
      <div style="margin-bottom:16px;">
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">BOUNTY</div>
        <span class="build-item-pill">${[merc.bounty ? `🪙 ${merc.bounty}` : '', merc.bounty_lumber ? `🪵 ${merc.bounty_lumber}` : ''].filter(Boolean).join(' ')}</span>
      </div>
    ` : ''}
    <div class="abilities-section">
      <h3>Abilities</h3>
      ${abilitiesHtml}
    </div>
    ${merc.notes ? `<div style="margin-top:12px; color:var(--text-dim); font-size:13px;">${merc.notes}</div>` : ''}
  `;
  showInlineDetail('merc-list', el, mercHtml, id);
}

document.getElementById('merc-search').addEventListener('input', e => {
  renderMercs(e.target.value);
});

// ─── TOWERS & BASES ────────────────────────────────────────────────────────────
// The two teams mirror each other tower for tower, so they are shown side by
// side rather than in one alphabetical list: the question a reader brings here
// is almost always "what am I walking into", and that is answered by the lane
// position, not by the unit's name.
function structureStats(s) {
  const stats = [
    ['Hit Points', s.health],
    ['HP Regeneration', s.health_regen],
    ['Armor', s.armor],
    ['Armor Type', s.armor_type],
    ['Damage', s.damage],
    ['Attack Type', s.attack_type],
    ['Attack Cooldown', s.attack_cooldown],
    // Only worth a row when the swing is not one second: since 1.3.9 every
    // tower and both bases sit at 1.00, so the figure would just repeat the
    // damage above it. Kept for the day a patch splits the cooldowns again.
    ['Damage per Second', s.damage != null && s.attack_cooldown
      && s.attack_cooldown !== 1
      ? +(s.damage / s.attack_cooldown).toFixed(1) : undefined],
    ['Attack Range', s.attack_range],
    ['Missile Speed', s.missile_speed],
  ];
  return `<div class="level-stats-row structure-stats">${stats
    .filter(([, v]) => v !== undefined)
    .map(([label, v]) => `
      <div class="level-stat-item">
        <span class="level-stat-label">${label}</span>
        <span class="level-stat-value">${v === null ? '—' : v}</span>
      </div>`).join('')}</div>`;
}

function renderStructures(filter = '', team = '') {
  const grid = document.getElementById('structure-list');
  const filtered = structures.filter(s =>
    s.name.toLowerCase().includes(filter.toLowerCase()) &&
    (!team || s.team === team));

  const card = s => `
    <div class="card" role="button" tabindex="0" data-id="${s.id}" onclick="showStructureDetail('${s.id}', this)">
      <div class="card-top-row">
        <div class="item-card-icon" ${itemIconStyle(s.icon, null, 1, 1, 56)}></div>
        <div class="card-top-text">
          <div class="card-name">${s.name}</div>
          <div class="card-cost">${s.tier}${s.count > 1 ? ` · ${s.count} per team` : ''}</div>
        </div>
      </div>
      <div style="font-size:12px; color:var(--text-dim); margin-top:6px;">
        ${[
          s.health != null ? `${s.health} health` : null,
          s.damage != null ? `${s.damage} damage` : null,
          s.armor != null ? `${s.armor} armor` : null,
        ].filter(Boolean).join(' · ')}
      </div>
    </div>`;

  if (filtered.length === 0) {
    grid.innerHTML = noMatches('towers', filter);
    return listRendered('structures');
  }
  const teams = [...new Set(filtered.map(s => s.team))];
  grid.innerHTML = teams.map(t => `
    <div class="merc-group">
      <h3 class="merc-group-title">${t}<span class="merc-group-count structure-group-count">${
        filtered.filter(s => s.team === t).length}</span></h3>
      <div class="card-grid">
        ${filtered.filter(s => s.team === t).map(card).join('')}
      </div>
    </div>
  `).join('');
  listRendered('structures');
}

function showStructureDetail(id, el) {
  const s = structures.find(x => x.id === id);

  const abilitiesHtml = s.abilities.length > 0
    ? s.abilities.map(ab => `
        <div class="ability-card">
          <div class="ability-header">
            <span class="ability-name">${ab.name}</span>
            <span class="ability-type">${ab.type}</span>
          </div>
          <div class="ability-desc">${ab.description}</div>
        </div>
      `).join('')
    : '<p style="color:var(--text-dim)">No abilities.</p>';

  const bounty = [];
  if (s.bounty) bounty.push(`🪙 ${s.bounty}`);
  if (s.bounty_lumber) bounty.push(`🪵 ${s.bounty_lumber}`);

  const html = `
    <div class="detail-header">
      <div class="item-detail-icon" ${itemIconStyle(s.icon, null, 1, 1, 64)}></div>
      <div style="flex:1;">
        <div class="detail-title">${s.name}</div>
        <div class="detail-subtitle">
          ${s.team} · ${s.kind} · ${s.count} per team
        </div>
      </div>
    </div>
    <p style="color:var(--text-soft); line-height:1.6; margin-bottom:16px;">${s.description}</p>
    <div class="stats-slider-section level-stats-display">${structureStats(s)}</div>
    ${bounty.length > 0 ? `
      <div style="margin-bottom:16px;">
        <div style="color:var(--gold); font-size:12px; font-weight:600; margin-bottom:8px;">BOUNTY</div>
        <span class="build-item-pill">${bounty.join(' ')}</span>
      </div>
    ` : ''}
    <div class="abilities-section">
      <h3>Abilities</h3>
      ${abilitiesHtml}
    </div>
    ${s.notes ? `<div style="margin-top:12px; color:var(--text-dim); font-size:13px;">${s.notes}</div>` : ''}
  `;
  showInlineDetail('structure-list', el, html, id);
}

document.getElementById('structure-search').addEventListener('input', e => {
  renderStructures(e.target.value, document.getElementById('structure-filter-team').value);
});
document.getElementById('structure-filter-team').addEventListener('change', e => {
  renderStructures(document.getElementById('structure-search').value, e.target.value);
});

// ─── BUILD CREATOR ─────────────────────────────────────────────────────────────
const PREDEFINED_TAGS = [
  'Carry', 'Semi-Carry', 'Support', 'Ganker', 'Pusher', 'Nuker', 'Tank',
  'Orb-Heavy', 'Crit', 'Lifesteal', 'AoE', 'Beginner', 'Advanced', 'Early-Game', 'Late-Game'
];
const selectedTags = new Set();

const selectedPhaseItems = {
  firstbuy:  new Array(6).fill(null),
  midgame:   new Array(6).fill(null),
  endgame:   new Array(6).fill(null),
};
const selectedPhaseStacks = {
  firstbuy:  new Array(6).fill(1),
  midgame:   new Array(6).fill(1),
  endgame:   new Array(6).fill(1),
};
const legendaryReplacements = new Array(6).fill(null);

function fillSlot(slotEl, item, phase, slotIdx, stacks) {
  slotEl.classList.remove('empty');
  slotEl.classList.add('filled');
  slotEl.title = item.name;
  if (item.icon != null) {
    slotEl.style.backgroundImage = `url('${item.icon}')`;
    slotEl.style.backgroundRepeat = 'no-repeat';
    if (item.icon_index == null) {          // standalone icon, not a sheet
      slotEl.style.backgroundSize = 'contain';
      slotEl.style.backgroundPosition = 'center';
    } else {
      const cols = item.icon_cols || 4, rows = item.icon_rows || 3;
      const col = item.icon_index % cols, row = Math.floor(item.icon_index / cols);
      const xPct = cols > 1 ? (col / (cols - 1)) * 100 : 0;
      const yPct = rows > 1 ? (row / (rows - 1)) * 100 : 0;
      slotEl.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
      slotEl.style.backgroundPosition = `${xPct.toFixed(2)}% ${yPct.toFixed(2)}%`;
    }
    slotEl.classList.add('has-icon');
  }
  const stackBadge = item.upgrade_tiers
    ? `<div class="slot-stack-badge" onclick="cycleStack(event,'${phase}',${slotIdx})">×${stacks}</div>`
    : '';
  slotEl.innerHTML = `${stackBadge}<div class="remove-item">×</div>`;
}

function clearSlot(slotEl, isLegendary) {
  slotEl.classList.remove('filled', 'has-icon');
  slotEl.classList.add('empty');
  slotEl.title = '';
  slotEl.style.backgroundImage = '';
  slotEl.style.backgroundSize = '';
  slotEl.style.backgroundPosition = '';
  slotEl.style.backgroundRepeat = '';
  slotEl.innerHTML = isLegendary ? '—' : '+';
}

function cycleStack(event, phase, slotIdx) {
  event.stopPropagation();
  const id = selectedPhaseItems[phase][slotIdx];
  const item = items.find(i => i.id === id);
  if (!item || !item.upgrade_tiers) return;
  selectedPhaseStacks[phase][slotIdx] = (selectedPhaseStacks[phase][slotIdx] % item.upgrade_tiers) + 1;
  const slot = document.querySelector(`#bc-slots-${phase} .item-slot[data-slot="${slotIdx}"]`);
  const badge = slot.querySelector('.slot-stack-badge');
  if (badge) badge.textContent = `×${selectedPhaseStacks[phase][slotIdx]}`;
  updateCreatorPreview();
}

function populateBuildCreator() {
  const sel = document.getElementById('bc-hero');
  heroes.forEach(h => {
    const opt = document.createElement('option');
    opt.value = h.id;
    opt.textContent = h.name;
    sel.appendChild(opt);
  });

  // Render predefined tag buttons
  const container = document.getElementById('bc-tags-container');
  container.innerHTML = PREDEFINED_TAGS.map(t =>
    `<button type="button" class="tag-btn" data-tag="${t}">${t}</button>`
  ).join('');
  container.addEventListener('click', e => {
    const btn = e.target.closest('.tag-btn');
    if (!btn) return;
    const tag = btn.dataset.tag;
    if (selectedTags.has(tag)) {
      selectedTags.delete(tag);
      btn.classList.remove('active');
    } else {
      selectedTags.add(tag);
      btn.classList.add('active');
    }
  });
}

// ─── SKILL ORDER ───────────────────────────────────────────────────────────────
// Twenty, because that is where MaxHeroLevel in the map's war3mapMisc.txt
// stops since 1.3.9 -- the grid used to offer five levels the game never
// hands out. Builds saved with the old 25-cell array still render: the
// saved-build view maps over whatever length it was given.
const SKILL_LEVELS = 20;
const skillOrder = new Array(SKILL_LEVELS).fill(null); // null | 'a0'|'a1'|'a2'|'a3'|'stats'

function renderSkillOrderGrid(hero) {
  const section = document.getElementById('bc-skillorder-section');
  const grid = document.getElementById('bc-skillorder-grid');
  if (!hero || !hero.abilities || hero.abilities.length === 0) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  const abilities = hero.abilities.slice(0, 4);
  const rows = [
    ...abilities.map((ab, i) => ({ key: `a${i}`, label: ab.name, maxRank: ab.levels?.length || 6 })),
    { key: 'stats', label: 'Stats', maxRank: 6 }
  ];

  // Count current ranks per skill
  const ranks = { a0:0, a1:0, a2:0, a3:0, stats:0 };
  skillOrder.forEach(k => { if (k) ranks[k]++; });

  let html = `<div class="so-grid">`;
  // Header row: levels
  html += `<div class="so-row so-header"><div class="so-label"></div>`;
  for (let l = 1; l <= SKILL_LEVELS; l++) html += `<div class="so-cell so-head">${l}</div>`;
  html += `</div>`;

  // One row per ability + stats
  rows.forEach(row => {
    const rankNow = ranks[row.key];
    html += `<div class="so-row" data-skill="${row.key}">`;
    // The full name, cut by CSS if the column really runs out. Chopping the
    // string at ten characters in JavaScript turned Summon Bear, Summon
    // Quilbeast and Summon Hawk into "Summon Bea…", "Summon Qui…" and "Summon
    // Haw…" -- three rows you had to hover to tell apart, in the one place on
    // the site where you are choosing between them.
    html += `<div class="so-label" title="${row.label}"><span class="so-key-name">${row.label}</span></div>`;
    for (let l = 0; l < SKILL_LEVELS; l++) {
      const selected = skillOrder[l] === row.key;
      const rankAtThisLevel = selected ? countRankUpTo(row.key, l) : '';
      const display = selected
        ? (row.key === 'stats' ? `+${rankAtThisLevel}` : rankAtThisLevel)
        : '';
      html += `<div class="so-cell${selected ? ' so-selected' : ''}" data-level="${l}" data-skill="${row.key}" onclick="toggleSkillPoint(${l},'${row.key}')">${display}</div>`;
    }
    html += `</div>`;
  });
  html += `</div>`;
  grid.innerHTML = html;
}

function countRankUpTo(skillKey, upToLevel) {
  let rank = 0;
  for (let i = 0; i <= upToLevel; i++) {
    if (skillOrder[i] === skillKey) rank++;
  }
  return rank;
}

function toggleSkillPoint(level, skillKey) {
  const heroId = document.getElementById('bc-hero').value;
  const hero = heroes.find(h => h.id === heroId);
  if (!hero) return;

  if (skillOrder[level] === skillKey) {
    skillOrder[level] = null;
  } else {
    const maxRank = skillKey === 'stats' ? 6 : (hero.abilities[parseInt(skillKey[1])]?.levels?.length || 6);
    const currentRank = skillOrder.filter(k => k === skillKey).length;
    if (currentRank >= maxRank) { showToast(`Max. ${maxRank} ranks for this skill`); return; }
    skillOrder[level] = skillKey;
  }
  renderSkillOrderGrid(hero);
  updateCreatorPreview();
}

document.getElementById('bc-hero').addEventListener('change', e => {
  const hero = heroes.find(h => h.id === e.target.value);
  skillOrder.fill(null);
  renderSkillOrderGrid(hero);
  updateCreatorPreview();
});

function openPicker(phase, slotIdx, mode) {
  activePhase = phase;
  activeSlot = slotIdx;
  pickerMode = mode;
  const picker = document.getElementById('bc-item-picker');
  picker.classList.remove('hidden');
  document.getElementById('bc-item-search').value = '';
  renderPickerItems('');
  document.getElementById('bc-item-search').focus();
}

['firstbuy', 'midgame', 'endgame'].forEach(phase => {
  document.getElementById(`bc-slots-${phase}`).addEventListener('click', e => {
    const slot = e.target.closest('.item-slot');
    if (!slot) return;
    const idx = parseInt(slot.dataset.slot);
    if (slot.classList.contains('filled')) {
      if (e.target.closest('.remove-item')) {
        selectedPhaseItems[phase][idx] = null;
        selectedPhaseStacks[phase][idx] = 1;
        clearSlot(slot, false);
        updateCreatorPreview();
      }
      return;
    }
    openPicker(phase, idx, 'item');
  });
});

document.getElementById('bc-slots-legendary').addEventListener('click', e => {
  const slot = e.target.closest('.item-slot');
  if (!slot) return;
  const idx = parseInt(slot.dataset.slot);
  if (slot.classList.contains('filled')) {
    if (e.target.closest('.remove-item')) {
      legendaryReplacements[idx] = null;
      clearSlot(slot, true);
      updateCreatorPreview();
    }
    return;
  }
  openPicker('legendary', idx, 'legendary');
});

document.getElementById('bc-item-search').addEventListener('input', e => {
  renderPickerItems(e.target.value);
});

function renderPickerItems(filter) {
  const list = document.getElementById('bc-item-picker-list');
  const pool = pickerMode === 'legendary'
    ? items.filter(it => it.category === 'Black Market')
    : items;
  const filtered = pool.filter(it => it.name.toLowerCase().includes(filter.toLowerCase()));
  list.innerHTML = filtered.map(it => `
    <div class="picker-item" onclick="selectItem('${it.id}')">
      <span class="picker-item-name">${it.name}</span>
      <span class="picker-item-cat tag-${it.category.replace(/ /g, '-')}" style="padding:2px 6px; border-radius:4px;">${it.category}</span>
    </div>
  `).join('');
}

function selectItem(id) {
  if (activeSlot === null) return;
  const item = items.find(i => i.id === id);

  if (pickerMode === 'legendary') {
    legendaryReplacements[activeSlot] = id;
    const slot = document.querySelector(`#bc-slots-legendary .item-slot[data-slot="${activeSlot}"]`);
    slot.classList.remove('empty');
    slot.classList.add('filled');
    slot.innerHTML = `${item.name}<div class="remove-item">×</div>`;
  } else {
    const phase = activePhase, slotIdx = activeSlot;
    selectedPhaseItems[phase][slotIdx] = id;
    selectedPhaseStacks[phase][slotIdx] = 1;
    const slot = document.querySelector(`#bc-slots-${phase} .item-slot[data-slot="${slotIdx}"]`);
    fillSlot(slot, item, phase, slotIdx, 1);
  }

  document.getElementById('bc-item-picker').classList.add('hidden');
  activeSlot = null;
  activePhase = null;
  updateCreatorPreview();
}

function phasePreviewHTML(phase, label) {
  const entries = selectedPhaseItems[phase]
    .map((id, i) => id ? { name: items.find(it => it.id === id)?.name || id, stacks: selectedPhaseStacks[phase][i] } : null)
    .filter(Boolean);
  if (entries.length === 0) return '';
  return `
    <div style="margin-bottom:10px;">
      <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--text-dim); margin-bottom:4px;">${label}</div>
      <div class="preview-items">${entries.map(({ name, stacks }) =>
        `<span class="preview-item">${name}${stacks > 1 ? ` <span style="color:var(--gold)">×${stacks}</span>` : ''}</span>`
      ).join('')}</div>
    </div>`;
}

function updateCreatorPreview() {
  const heroId = document.getElementById('bc-hero').value;
  const name = document.getElementById('bc-name').value;
  const preview = document.getElementById('bc-preview');
  const content = document.getElementById('bc-preview-content');

  const anyItem = Object.values(selectedPhaseItems).some(arr => arr.some(Boolean));
  if (!heroId && !anyItem) { preview.classList.add('hidden'); return; }

  preview.classList.remove('hidden');
  const hero = heroes.find(h => h.id === heroId);

  const legendaryFilled = legendaryReplacements.filter(Boolean);
  const legendaryHTML = legendaryFilled.length > 0 ? `
    <div style="margin-bottom:10px;">
      <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--endgame); margin-bottom:4px;">⚔ Legendary Ersatz</div>
      <div class="preview-items">${legendaryReplacements.map((id, i) => id
        ? `<span class="preview-item" style="border-color:var(--endgame); color:var(--endgame);" title="Ersetzt Slot ${i+1}">${items.find(it => it.id === id)?.name || id}</span>`
        : '').join('')}</div>
    </div>` : '';

  content.innerHTML = `
    <div style="color:var(--gold-light); margin-bottom:12px; font-size:15px;">${name || '(No Name)'} — ${hero ? hero.name : '?'}</div>
    ${phasePreviewHTML('firstbuy', 'First Buy')}
    ${phasePreviewHTML('midgame', 'Midgame')}
    ${phasePreviewHTML('endgame', 'Endgame')}
    ${legendaryHTML}
  `;
}

document.getElementById('bc-name').addEventListener('input', updateCreatorPreview);

document.getElementById('bc-save').addEventListener('click', async () => {
  const name = document.getElementById('bc-name').value.trim();
  const heroId = document.getElementById('bc-hero').value;
  const author = document.getElementById('bc-author').value.trim() || 'Anonymous';
  const notes = document.getElementById('bc-notes').value.trim();
  const tags = [...selectedTags];

  if (!name) { showToast('Please enter a build name'); return; }
  if (!heroId) { showToast('Please select a hero'); return; }

  const btn = document.getElementById('bc-save');
  btn.disabled = true;
  btn.textContent = 'Saving…';

  const build = {
    name,
    hero_id: heroId,
    author,
    items_firstbuy: selectedPhaseItems.firstbuy
      .map((id, i) => id ? { id, stacks: selectedPhaseStacks.firstbuy[i] } : null).filter(Boolean),
    items_midgame: selectedPhaseItems.midgame
      .map((id, i) => id ? { id, stacks: selectedPhaseStacks.midgame[i] } : null).filter(Boolean),
    items_endgame: selectedPhaseItems.endgame
      .map((id, i) => id ? { id, stacks: selectedPhaseStacks.endgame[i] } : null).filter(Boolean),
    items_legendary: legendaryReplacements.filter(Boolean),
    skill_order: [...skillOrder],
    notes,
    tags,
  };

  let error = null;
  try { ({ error } = await (await supabaseClient()).from('community_builds').insert([build])); }
  catch (e) { error = e; }
  btn.disabled = false;
  btn.textContent = 'Save Build';

  if (error) { console.error(error); showToast('Error saving build!'); return; }

  await loadBuildsFromSupabase();

  // Reset form
  document.getElementById('bc-name').value = '';
  document.getElementById('bc-hero').value = '';
  document.getElementById('bc-notes').value = '';
  selectedTags.clear();
  document.querySelectorAll('#bc-tags-container .tag-btn').forEach(b => b.classList.remove('active'));
  Object.keys(selectedPhaseItems).forEach(p => selectedPhaseItems[p].fill(null));
  Object.keys(selectedPhaseStacks).forEach(p => selectedPhaseStacks[p].fill(1));
  legendaryReplacements.fill(null);
  skillOrder.fill(null);
  document.getElementById('bc-skillorder-section').classList.add('hidden');
  document.querySelectorAll('#tab-build-creator .item-slot').forEach(s => {
    clearSlot(s, s.classList.contains('legendary-slot'));
  });
  document.getElementById('bc-preview').classList.add('hidden');
  document.getElementById('bc-item-picker').classList.add('hidden');

  showToast('Build saved!');
  document.querySelector('.nav-btn[data-tab="builds"]').click();
});


// ─── INLINE DETAIL PANEL ───────────────────────────────────────────────────────
function showInlineDetail(gridId, cardEl, htmlContent, id) {
  // On a wide screen a hero's sheet opens beside the roster, not inside it.
  if (gridId === 'hero-list' && rail.on()) return rail.open(id, htmlContent);
  const tab = tabOfGrid(gridId);
  const grid = document.getElementById(gridId);
  const existing = grid.querySelector('.inline-detail');
  const alreadySelected = cardEl.classList.contains('selected');

  if (existing) existing.remove();
  grid.querySelectorAll('.card.selected').forEach(c => {
    c.classList.remove('selected');
    c.setAttribute('aria-expanded', 'false');
  });

  if (alreadySelected) {
    if (tab) { delete openId[tab]; announce(tab); }
    return;
  }

  cardEl.classList.add('selected');

  // Find the last card in the same visual row
  const cardTop = cardEl.getBoundingClientRect().top;
  const allCards = [...grid.querySelectorAll('.card')];
  let lastInRow = cardEl;
  allCards.forEach(c => {
    if (Math.abs(c.getBoundingClientRect().top - cardTop) < 5) {
      if (allCards.indexOf(c) > allCards.indexOf(lastInRow)) lastInRow = c;
    }
  });

  const panel = document.createElement('div');
  panel.className = 'detail-panel inline-detail';
  panel.innerHTML = htmlContent;
  lastInRow.after(panel);
  if (tab) {
    openId[tab] = id;
    dress(panel, tab, id, cardEl, false);
    announce(tab);
  }
  // Scroll to the card, not to the panel. A hero's panel is several screens
  // tall, so asking to bring *it* into view put its top edge against the header
  // and shoved the grid off the top -- you landed on the hero you picked with
  // no way back to the others but scrolling up. Aiming at the card parks the
  // row you clicked from just under the header with the panel opening directly
  // beneath it, so the next hero is one click away instead of one scroll.
  // html{scroll-padding-top} is what keeps the row clear of the sticky header.
  cardEl.scrollIntoView({ behavior: landing ? 'auto' : 'smooth', block: 'start' });
}

// ─── HELPERS ───────────────────────────────────────────────────────────────────

// Stat keys are stored the way the map names them (agi, bonus_dmg, aura_dmg_pct).
// Nothing reaches the page abbreviated: every short form is spelled out, and a
// trailing _pct leaves the label entirely -- the percent sign rides on the
// number instead, so a stat reads "+20% Attack Speed".
// The fields of an ability that are the card itself -- its name, its picture,
// its ladder -- rather than a number the card has to state. Everything else on
// a spell is a stat, and gets printed whether or not anyone remembered to add
// a line for it here.
const ABILITY_STRUCTURAL = new Set([
  'name', 'type', 'description', 'icon', 'levels', 'notes',
  'required_level', 'hero_level_required',
  // its own table under the ladder, not a column in it
  'scaling',
  // where the art sits in its sheet, and where the entry came from: bookkeeping
  // for the importer, not something a player reads off the spell
  'sprite_index', 'from_base_game',
]);

const STAT_WORDS = {
  str: 'Strength', agi: 'Agility', int: 'Intelligence',
  dmg: 'Damage', dot: 'DoT', aoe: 'Area of Effect',
  // The one abbreviation the site keeps. "Immolation Damage 10" reads as a
  // per-hit number; the value is damage *per second*, and DPS is what the
  // player already calls it -- spelling it out would only make the box wrap.
  dps: 'DPS',
  hp: 'Hit Points', xp: 'XP', pct: '%', mult: 'Multiplier',
  regen: 'Regeneration', invis: 'Invisibility', sec: 'Second',
  move: 'Movement', crit: 'Critical',
  // the map says "attack rate", the site says attack speed -- one name for it
  rate: 'Speed',
};

// Only for names the word-by-word rule cannot reach: "life_steal" is one word in
// English, and these two read better trimmed than spelled out in full.
const STAT_LABELS = {
  life_steal_pct: 'Lifesteal',
  lifesteal_pct: 'Lifesteal',
  // An item has one range, one area and one cooldown, and they belong to the
  // active -- saying "Active" in front of them adds a word and no meaning.
  // "Active Damage" keeps its prefix: the item also carries damage of its own.
  active_cooldown: 'Cooldown',
  active_range: 'Range',
  // Duration belongs with them for the same reason, and had been missing: on
  // Voodoo Doll, whose stats are all its active and so never split into their
  // own block, the label came through the word-by-word rule as "Active
  // Duration" -- while Unholy Shield, which does split, showed the same stat as
  // "Duration". One entry settles both.
  active_duration: 'Duration',
  active_aoe: 'Area of Effect',
  // Mana is the one that does not follow them. Range, area and cooldown belong
  // to the active and to nothing else, so under its heading they need no
  // qualifier -- but mana is also a flat bonus several items grant, and Unholy
  // Shield grants both: 300 to the pool under STATS, 50 charged per cast under
  // ACTIVE. Two boxes reading "Mana" said the item gives mana twice. The cost
  // keeps the word that tells them apart wherever it appears.
  active_mana: 'Mana Cost',
  summon_unit: 'Unit',
  // The table is inside Force of Nature's own block and every other column in it
  // is the treant's -- repeating the word in the header only made the column
  // wider than the numbers under it.
  treant_hp: 'Hit Points',
  aura_move_pct: 'Aura Movement Speed',
  // Under the AURA heading the sibling item's aura_dmg_pct is simply "Damage",
  // because Command Aura buffs everyone and there is nobody to name. Trueshot
  // Aura buffs only ranged units, so the label has to say whose damage this is
  // -- and the word-by-word rule was rendering it "Damage Ranged", which is not
  // English. "Ranged Unit Damage" is the unambiguous version, naming the unit
  // the way "Damage to Summons" above names who the damage lands on, but at
  // eighteen characters it wrapped the box onto a second line and a stat box
  // has no room for one. Two words is what fits, so the label leans on the
  // context the box already sits in: the heading over it says AURA and the
  // description a few lines up says "increases attack damage of ranged units",
  // which is what stops "Ranged Damage" being read as a damage type.
  aura_dmg_ranged_pct: 'Ranged Damage',
  // the box above already says what is being restored, so the one below it
  // only has to say how long that takes
  hp_restore_duration: 'Duration',
  mana_restore_duration: 'Duration',
  reveal_duration: 'Duration',
  dark_minion_duration: 'Summon Duration',
  bonus_dmg: 'Damage',
  bonus_damage: 'Damage',
  // The flat pool spells "Hit Points" out; the regeneration line is long
  // enough already, so it keeps the short form.
  hp_regen: 'HP Regeneration',
  // "Damage Summoned" reads like a stat about summoning something; what these
  // actually say is who the damage lands on.
  active_dmg_summoned: 'Damage to Summons',
  dmg_summoned: 'Damage to Summons',
  bonus_dmg_summoned: 'Damage to Summons',
  // What the map calls a spell damage reduction, players call resistance.
  spell_dmg_reduction_pct: 'Spell Resistance',
  // The description already says the attack becomes ranged; the stat box only
  // has to surface the consequence a reader would otherwise miss.
  ranged: 'Attacks Air',
  armor_reduction_duration: 'Effect Duration',
  heal_reduction_duration: 'Effect Duration',
  // The effect is named on the line above ("+10% Cleave", "10 Immolation
  // DPS", "30% Splash Damage"), so repeating it in front of the area only makes
  // the line wrap -- which is exactly what "Splash Area of Effect" did on Orb
  // of Fire and Firehand Gauntlets.
  immolation_aoe: 'Area of Effect',
  cleave_aoe: 'Area of Effect',
  splash_aoe: 'Area of Effect',
  // Stampede's other area is where the lizards run; this one is each blast.
  lizard_splash_area: 'Splash Area of Effect',
  // The map's own tooltip heads this effect "Splash Damage", and the bare
  // "Splash" left the number saying 30% of nothing in particular. It is also
  // what makes the box below it work: "Area of Effect" only reads as the splash
  // radius because the box before it has named the splash.
  splash_pct: 'Splash Damage',
  cyclone_duration: 'Duration',
  illusion_duration: 'Duration',
  // Everything in this block is the illusion, so the label does not have to say
  // so again -- and the spelled-out version wrapped onto a second line, which is
  // the one thing a stat box has no room for.
  illusion_dmg_taken_pct: 'Damage Taken',
  invis_duration: 'Duration',
  // A trailing "units" or "heroes" on a spell says who the number lands on,
  // not what is being counted -- "Duration Units" reads like a count of units.
  // The lightning and slow orbs roll three separate chances -- the World
  // Editor calls them "Chance To Hit Heroes / Summons / Units" -- and only the
  // hero one reaches the prose, so each box has to name who it is against.
  chance_heroes_pct: 'Chance vs Heroes',
  chance_units_pct: 'Chance vs Units',
  chance_summons_pct: 'Chance vs Summons',
  duration_units: 'Duration vs Units',
  duration_heroes: 'Duration vs Heroes',
  stun_units: 'Stun Duration vs Units',
  stun_heroes: 'Stun Duration vs Heroes',
  // "Gold Bounty" is what the World Editor calls the field, and this map pays in
  // lumber too -- the currency belongs in the name.
  bounty: 'Gold Bounty',
  // "X Damage" in this game names a damage type -- Chaos Damage, Magic Damage --
  // so "Units Damage" reads like a kind of damage and "Building Damage" like
  // damage a building deals. "Damage to X" can only mean who is on the receiving
  // end, and it takes the plural in both. Only spells that really split the two
  // carry these; where one number covers everything the key is plain `damage`.
  dmg_units: 'Damage to Units',
  // Blizzard's building number is stored in the map as a factor of the unit
  // damage. A factor is not a number a reader can use -- "0.45" says nothing
  // until you multiply it by the column beside it -- so the data carries the
  // product instead.
  dmg_buildings: 'Damage to Buildings',
  magic_dmg_amp_pct: 'Magic Damage Amplification',
  // A falloff means nothing without saying what it falls off per, and the
  // conditional bonus means nothing without naming the condition.
  damage_falloff_pct: 'Jump Reduction',
  heal_falloff_pct: 'Healing Falloff per Bounce',
  // Metamorphosis splash is three rings; each column names its share.
  splash_full_area: 'Splash 100%',
  splash_half_area: 'Splash 50%',
  splash_quarter_area: 'Splash 25%',
};

function statLabel(key) {
  if (STAT_LABELS[key]) return STAT_LABELS[key];
  return key.replace(/_pct$/, '').split('_')
    // `in`, not `||`: a word mapped to '' is one the label drops on purpose,
    // and falling back would spell it out again as "Dps".
    .map(w => w in STAT_WORDS ? STAT_WORDS[w] : w.charAt(0).toUpperCase() + w.slice(1))
    .filter(Boolean)
    .join(' ');
}

// A price shows only the currencies it is actually paid in. Gold Coins cost a
// lumber and no gold, and "0 gold" is noise the same way "0 lumber" would be.
// Each currency glyph gets its own element. It carries no styling of its own
// here, but it is the only handle a stylesheet has on the icon: a price is one
// text node, so without it a theme can reach the first glyph with
// ::first-letter and the second one not at all -- which is how the lumber icon
// ended up sitting a pixel and a half below the coin on Searing Blade.
function priceHtml(it, sep = ' ') {
  const parts = [];
  if (it.cost) parts.push(`<span class="price-icon">🪙</span> ${it.cost}`);
  if (it.cost_lumber) parts.push(`<span class="price-icon">🪵</span> ${it.cost_lumber}`);
  return parts.join(sep);
}

// How long the shop takes to restock the item, beside the price because both
// answer "can I buy it now". An item no shop sells has no interval and no chip;
// 0 is a real value, an instant restock, so the test is for absence.
function restockHtml(it) {
  const s = it.stock_replenish_interval;
  if (s == null) return '';
  return `<span class="card-restock" data-tip="Stock Replenish Interval"><span class="price-icon">⏱</span> ${s}s</span>`;
}

// The shop tag, unless the item says its own tags describe it better -- the
// boots are all in the Special stock, but what a reader wants off the card is
// that they give movement speed. The section heading still shows the shop.
function shopTag(it) {
  if (it.hide_shop_tag) return '';
  return `<span class="card-tag tag-${it.category.replace(/ /g, '-')}">${tagLabel(it.category)}</span>`;
}

// How the item works -- active, passive, on attack -- said as a tag rather than
// as the raw effect_type string. A part the header already shows is dropped:
// the Staff of Silence lists "Active" in its own tags, and an item with aura
// stats has the Aura tag from its numbers.
const TYPE_LABELS = {
  active: 'Active', passive: 'Passive', on_attack: 'On Attack',
  aura: 'Aura', unit: 'Unit',
};
function effectTypeTags(it) {
  const shown = new Set([...(it.tags || []), ...(hasAura(it) ? ['Aura'] : [])]);
  return (it.effect_type || '').split('+')
    .map(part => TYPE_LABELS[part.trim()])
    .filter(label => label && !shown.has(label))
    .map(label => `<span class="card-tag tag-${label.replace(/ /g, '-')}">${label}</span>`)
    .join('');
}

// An item sold in one shop can still behave like another kind: the Scepter of
// Avarice sits with the Special stock but is consumed on use. `tags` in the
// data adds those extra labels next to the shop tag.
function extraTags(it, style = '') {
  return (it.tags || [])
    .map(t => `<span class="card-tag tag-${t.replace(/ /g, '-')}"${style ? ` style="${style}"` : ''}>${t}</span>`)
    .join('');
}

// Read off the stats rather than a hand-set flag: an item carries an aura
// exactly when it has an aura_* stat, so the tag cannot drift from the numbers.
function hasAura(it) {
  return Object.keys(it.stats || {})
    .some(k => k === 'aura' || k.startsWith('aura_'));
}

// The flat bonuses a hero simply carries. Everything else a stat can describe
// -- a slow, a splash, a proc chance -- is the item doing something, and lands
// in its own block instead.
const FLAT_STATS = new Set([
  'str', 'agi', 'int', 'armor', 'hp', 'mana', 'hp_regen', 'mana_regen_pct',
  // bonus_dmg_summoned is deliberately absent: it only lands on the item's
  // proc, so it belongs with the effect rather than with the flat bonuses.
  'bonus_dmg', 'attack_speed_pct', 'move_speed',
  'evasion_pct', 'spell_dmg_reduction_pct', 'ranged', 'charges', 'uses',
  'inventory_slots', 'flying', 'divine_shield', 'gold_gain', 'lumber_gain',
  'xp_gain', 'level_gain', 'aoe', 'duration', 'summons', 'summon_unit',
]);

// How many times the item can be used is not a bonus it grants; it is the
// footnote under whatever it grants. These sort behind every other stat
// instead of taking a place in the reading order below.
const CHARGE_STATS = new Set(['charges', 'uses']);

// "Attacks Air" is not a line the map's tooltip carries -- the site reads it off
// the `ranged` flag and surfaces it because a melee hero picking up an orb would
// otherwise not learn that the orb is what lets him hit air. Being an addition
// rather than one of the item's stated bonuses, it has no natural place among
// them, and the data file duly put it first on eight items, second on one and
// third on three. It goes last on all of them instead, so the bonuses the map
// does state stay in an unbroken run and read in the order the map states them.
const TAIL_STATS = new Set(['ranged']);

// There is no reading order table any more: the order an item lists its stats
// in *is* the reading order, so changing what a box sits next to is an edit to
// data/items.json, not to this file.

// Same idea as the aura block: the heading says "active", the label need not.
// The stripped key is the fallback, not the first move: a couple of stats mean
// something different under ACTIVE than the same word means as a flat bonus --
// `mana` is the pool the item adds, `active_mana` is what casting it costs --
// so an entry written against the full key wins, exactly as in auraLabel.
function activeLabel(key) {
  return STAT_LABELS[key] || statLabel(key.replace(/^active_/, ''));
}

// A stack tier is a one-line phrase in a box barely wider than it, so it takes
// the shortest label that is still unambiguous -- and only here. STATS has room
// and keeps the full wording; these overrides do not leak into it.
const STACK_LABELS = {
  // Nothing else in the database is a reduction, so the qualifier only costs
  // width. Under STATS it stays "Spell Resistance".
  spell_dmg_reduction_pct: 'Reduction',
};

function stackLabel(key) {
  // "+125 Active Damage" reads as a kind of damage rather than as the damage an
  // active does. Same trim the ACTIVE block already makes.
  return STACK_LABELS[key] || activeLabel(key);
}

// Inside the AURA block the heading already says "aura", so the label drops it.
function auraLabel(key) {
  if (key === 'aura') return 'Effect';
  const explicit = STAT_LABELS[key];
  return explicit ? explicit.replace(/^Aura /, '')
                  : statLabel(key.replace(/^aura_/, ''));
}

function statValue(key, v) {
  if (v === true) return '✓';
  if (v == null) return '—';
  // Values are stored the way the data files write them ("magic", "on_corpse");
  // what the page shows is prose, so it reads as words and starts in caps.
  if (typeof v === 'string') {
    return v.replace(/_/g, ' ').replace(/(?<![\w'’])[a-z]/g, c => c.toUpperCase());
  }
  return key.endsWith('_pct') ? `${v}%` : v;
}

function showToast(msg) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 2500);
}

// ─── SEARCH EVERYTHING ─────────────────────────────────────────────────────────
// One field for the whole database, in the header where it follows you to
// every tab. The fields inside the tabs stay: they filter a grid in place, and
// this one takes you somewhere -- a hero, one spell of a hero, an item, a
// mercenary, a tower, a campaign item. It reads descriptions and notes as well as names,
// so "bash" finds the items that bash as well as the spell.
const FIND_ORDER = ['Heroes', 'Abilities', 'Items', 'Mercenaries', 'Towers & Bases', 'Campaign Items'];
// Enough for every item that shares an effect: eight of them touch lifesteal.
const FIND_PER_GROUP = 12;

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function rx(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// Searchable text: tags out, and each line of a tooltip closed with a full
// stop, so a label line ("Passive Bash") does not run into the sentence under it.
function plain(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
    .map(l => /[.!?:;,]$/.test(l) ? l : l + '.').join(' ');
}
function markText(text, q) {
  const toks = q.trim().split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length).map(rx);
  if (!toks.length) return esc(text);
  return String(text).split(new RegExp('(' + toks.join('|') + ')', 'ig'))
    .map((p, i) => i % 2 ? `<mark>${esc(p)}</mark>` : esc(p)).join('');
}
// The stretch of a description around the match, cut between words.
function snippet(text, q) {
  const low = text.toLowerCase();
  let i = -1, len = 0;
  for (const t of q.trim().toLowerCase().split(/\s+/)) { i = low.indexOf(t); if (i >= 0) { len = t.length; break; } }
  if (i < 0) return '';
  let a = Math.max(0, i - 28), b = Math.min(text.length, i + 52);
  if (a > 0) { const sp = text.indexOf(' ', a - 1); if (sp >= 0 && sp < i) a = sp + 1; }
  if (b < text.length) { const sp = text.lastIndexOf(' ', b); if (sp > i + len) b = sp; }
  return (a ? '…' : '') + markText(text.slice(a, b).trim(), q) + (b < text.length ? '…' : '');
}
// The same picture the entry's own card shows, at 32px.
function findIcon(x) {
  if (x.icon == null) return '<span class="find-icon"></span>';
  if (x.icon_index == null) return `<img class="find-icon" src="${esc(x.icon)}" width="32" height="32" alt="" loading="lazy">`;
  return `<span class="find-icon" ${itemIcon(x, 32)}></span>`;
}

const find = {
  index: [], results: [], active: -1, built: false, campaignIndexed: false,

  push(o) {
    this.index.push(Object.assign(o, { lname: o.name.toLowerCase(), ltext: (o.text || '').toLowerCase() }));
  },

  build() {
    this.index = [];
    heroes.forEach(h => {
      this.push({ group: 'Heroes', tab: 'heroes', id: h.id, name: h.name, icon: findIcon(h),
                  ctx: ATTR_NAMES[h.primary_stat] || '', text: (h.roles || []).join(', ') });
      h.abilities.forEach(a => this.push({ group: 'Abilities', tab: 'heroes', id: h.id, ability: a.name,
                  name: a.name, icon: findIcon(a), ctx: h.name, text: [plain(a.description), plain(a.notes),
                  // Vampiric Aura names its lifesteal only in the level table.
                  (a.levels || []).some(l => l.lifesteal_pct) ? 'Lifesteal' : ''].filter(Boolean).join(' ') }));
    });
    items.forEach(it => {
      if (it.drop_only) return;
      const shop = shopLabel(it.category);
      this.push({ group: 'Items', tab: 'items', id: it.id, name: it.name, icon: findIcon(it),
                  ctx: SHOP_TITLES[shop] || shop, text: [plain(it.description), plain(it.notes), (it.tags || []).join(', ')].filter(Boolean).join(' ') });
    });
    const withSpells = x => [plain(x.description)]
      .concat((x.abilities || []).map(a => a.name + ': ' + plain(a.description))).join(' ');
    mercs.forEach(m => this.push({ group: 'Mercenaries', tab: 'mercs', id: m.id, name: m.name, icon: findIcon(m),
                  ctx: m.building || '', text: withSpells(m) }));
    structures.forEach(s => this.push({ group: 'Towers & Bases', tab: 'structures', id: s.id, name: s.name,
                  icon: findIcon(s), ctx: s.team || '', text: withSpells(s) }));
    this.built = true;
    this.campaignIndexed = false;
    this.addCampaign();
  },

  // Campaign items join the index when their file arrives -- see
  // loadCampaignItems(). Opening the search is one of the things that asks.
  addCampaign() {
    if (CAMPAIGN_HIDDEN) return;
    if (!this.built || this.campaignIndexed || !campaignItems.length) return;
    this.campaignIndexed = true;
    campaignItems.forEach(c => this.push({ group: 'Campaign Items', tab: 'campaign-items', id: c.id, name: c.name,
                  icon: findIcon(c), ctx: [c.rarity, c.category].filter(Boolean).join(' '), text: plain(c.description) }));
    if (!this.pop.hidden && this.input.value) this.render(this.input.value);
  },

  mount() {
    this.root = document.querySelector('.find');
    this.input = document.getElementById('find-input');
    this.pop = this.root.querySelector('.find-pop');
    this.list = document.getElementById('find-list');

    this.input.addEventListener('input', () => this.render(this.input.value));
    this.input.addEventListener('focus', () => {
      this.root.classList.add('is-open');
      this.wantCampaign();
      if (this.input.value) this.render(this.input.value);
    });
    this.input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.move(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Enter') { e.preventDefault(); this.go(Math.max(0, this.active)); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(true); }
    });
    this.root.querySelector('.find-toggle').addEventListener('click', () => this.open());
    this.list.addEventListener('click', e => { const o = e.target.closest('.find-opt'); if (o) this.go(+o.dataset.n); });
    this.list.addEventListener('mousemove', e => {
      const o = e.target.closest('.find-opt');
      if (o && +o.dataset.n !== this.active) this.move(+o.dataset.n, true);
    });
    document.addEventListener('pointerdown', e => {
      if (!(e.target.closest && e.target.closest('.find'))) this.close(false);
    });
    // "/" from anywhere that is not a text field, or Ctrl+K, puts you in it.
    document.addEventListener('keydown', e => {
      const t = e.target;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable;
      const slash = e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey;
      const ctrlK = (e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey);
      if (slash || ctrlK) { e.preventDefault(); this.open(); }
    });
  },

  wantCampaign() { if (!CAMPAIGN_HIDDEN) loadCampaignItems().catch(() => {}); },

  open() { this.root.classList.add('is-open'); this.input.focus({ preventScroll: true }); this.input.select(); },

  close(clear) {
    this.pop.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    this.root.classList.remove('is-open');
    if (clear) { this.input.value = ''; this.input.blur(); }
  },

  search(q) {
    q = q.trim().toLowerCase();
    if (q.length < 2) return [];
    const toks = q.split(/\s+/);
    const word = new RegExp('(^|[^a-z0-9])' + rx(q));
    const out = [];
    for (const e of this.index) {
      let score = 0;
      if (e.lname === q) score = 120;
      else if (e.lname.startsWith(q)) score = 100;
      else if (word.test(e.lname)) score = 85;
      else if (e.lname.includes(q)) score = 70;
      else if (toks.length > 1 && toks.every(t => e.lname.includes(t))) score = 60;
      else if (toks.every(t => e.lname.includes(t) || e.ltext.includes(t))) score = word.test(e.ltext) ? 30 : 20;
      if (score) out.push({ e, score });
    }
    return out;
  },

  render(q) {
    this.results = [];
    this.active = -1;
    if (q.trim().length < 2) {
      this.pop.hidden = true;
      this.input.setAttribute('aria-expanded', 'false');
      return;
    }
    this.pop.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    const hits = this.search(q);
    if (!hits.length) {
      this.list.innerHTML = `<div class="find-empty"><strong>Nothing matches “${esc(q.trim())}”.</strong>
        <span>Search reads names, spell text and item text. Try fewer letters.</span></div>`;
      return;
    }
    const by = new Map();
    hits.forEach(h => { if (!by.has(h.e.group)) by.set(h.e.group, []); by.get(h.e.group).push(h); });
    const groups = [...by.entries()].map(([g, arr]) => {
      arr.sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name));
      return { g, arr, best: arr[0].score };
    }).sort((a, b) => b.best - a.best || FIND_ORDER.indexOf(a.g) - FIND_ORDER.indexOf(b.g));
    this.list.innerHTML = groups.map(({ g, arr }) => `
      <div class="find-group" role="group" aria-label="${esc(g)}">
        <div class="find-h">${esc(g)}${arr.length > FIND_PER_GROUP
          ? `<span class="find-more">${arr.length - FIND_PER_GROUP} more, keep typing</span>` : ''}</div>
        ${arr.slice(0, FIND_PER_GROUP).map(h => {
          const n = this.results.push(h.e) - 1;
          const e = h.e;
          return `<div class="find-opt" role="option" id="find-opt-${n}" data-n="${n}" aria-selected="false">
            ${e.icon}
            <span class="find-text">
              <span class="find-name">${markText(e.name, q)}</span>
              <span class="find-sub"><span class="find-ctx">${esc(e.ctx)}</span>${h.score <= 30
                ? `<span class="find-snip">${snippet(e.text, q)}</span>` : ''}</span>
            </span>
          </div>`; }).join('')}
      </div>`).join('');
    this.move(0, true);
  },

  move(step, absolute) {
    const n = this.results.length;
    if (!n) return;
    this.active = absolute ? step : (this.active + step + n) % n;
    this.list.querySelectorAll('.find-opt').forEach(o => {
      const on = +o.dataset.n === this.active;
      o.setAttribute('aria-selected', String(on));
      if (on && !absolute) o.scrollIntoView({ block: 'nearest' });
    });
    this.input.setAttribute('aria-activedescendant', 'find-opt-' + this.active);
  },

  go(n) {
    const r = this.results[n];
    if (!r) return;
    this.close(true);
    openEntry(r.tab, r.id, r.ability);
  },
};

// ─── DAMAGE CALCULATOR ─────────────────────────────────────────────────────────
// A prototype. In: a hero, a level, six inventory slots, tomes, and the buffs,
// auras and debuffs that move a hero's attack. Out: the attack the way the
// game's own hero panel prints it -- white damage, the green bonus, cooldown --
// and what that attack adds up to over time, raw and against a target. Every
// number is read off the data files, so a value fixed there is fixed here too.

// Gameplay constants the data files do not carry.
const DC_AGI_IAS_PCT = 2;                 // attack speed per point of agility
const DC_IAS_MIN = -0.80, DC_IAS_MAX = 4.00;
const DC_ARMOR_K = 0.06;
// Hero attack against each kind of target, and bash damage (magic) likewise.
const DC_HERO_VS = { hero: 1, unit: 1, building: 0.5 };
const DC_BASH_VS = { hero: 0.70, unit: 1, building: 0 };
const DC_TARGET_WORDS = { hero: 'heroes', unit: 'units', building: 'buildings' };
const DC_META_BAT = 1.6;
const DC_MELEE_MAX = 128, DC_MELEE_RANGE = 100;
const DC_FF_ARMOR = 4;
const DC_LEVEL_MAX = 20;
const DC_FIGHT_DEF = 10;

// Attack range is not in heroes.json; anything not listed is a 100-range melee.
const DC_RANGE = {
  archmage: 600, blood_mage: 600, dark_ranger: 600, far_seer: 600,
  keeper_of_the_grove: 600, lich: 600, priestess_of_the_moon: 600,
  sea_witch: 600, shadow_hunter: 600,
  firelord: 550,
  beastmaster: 128, crypt_lord: 128, tauren_chieftain: 128, tinker: 128,
};

// Carried, not worn: their numbers belong to what they summon or do when used.
const DC_CARRIED = new Set(['Consumable', 'Summon', 'Library']);

// The hero's own abilities that change its attack, by name, and which fields
// of the rank table hold the numbers. `active` ones start switched off.
const DC_OWN = {
  'Critical Strike':     { kind: 'crit', chance: 'chance_pct', mult: 'multiplier_pct' },
  'Drunken Brawler':     { kind: 'crit', chance: 'crit_chance_pct', mult: 'crit_dmg_pct' },
  'Bash':                { kind: 'bash', chance: 'chance_pct', dmg: 'bonus_damage' },
  'Engineering Upgrade': { kind: 'flat', dmg: 'bonus_damage' },
  'Avatar':              { kind: 'flat', dmg: 'bonus_damage', active: true },
  'Searing Arrows':      { kind: 'arrow', dmg: 'bonus_dmg' },
  'Frost Arrows':        { kind: 'arrow', dmg: 'bonus_dmg' },
  'Black Arrow':         { kind: 'arrow', dmg: 'bonus_damage' },
  'Incinerate':          { kind: 'incinerate', dmg: 'bonus_dmg' },
  'Wind Walk':           { kind: 'windwalk', dmg: 'bonus_dmg', active: true },
  'Chemical Rage':       { kind: 'rage', pct: 'attack_bonus_pct', active: true },
  'Metamorphosis':       { kind: 'meta', active: true },
  'Immolation':          { kind: 'dot', dps: 'dps', active: true },
  'Cleaving Attack':     { kind: 'cleave', pct: 'splash_pct', area: 'area' },
  'Trueshot Aura':       { kind: 'aura', group: 'trueshot', field: 'bonus_dmg_pct' },
  'Endurance Aura':      { kind: 'aura', group: 'endurance', field: 'attack_speed_pct' },
  'Vampiric Aura':       { kind: 'aura', group: 'vampiric', field: 'lifesteal_pct' },
  'Sacred Aura':         { kind: 'aura', group: 'sacred', field: 'healing_received_pct' },
};

// Auras of one kind do not stack; the strongest source counts.
const DC_AURA_GROUPS = {
  command:   { key: 'aura_dmg_pct',         what: 'damage',          words: v => `+${v}% damage` },
  trueshot:  { key: 'aura_dmg_ranged_pct',  what: 'ranged damage',   words: v => `+${v}% ranged damage` },
  vampiric:  { key: 'aura_lifesteal_pct',   what: 'melee lifesteal', words: v => `${v}% melee lifesteal` },
  endurance: { key: 'aura_attack_rate_pct', what: 'attack speed',    words: v => `+${v}% attack speed` },
  // No item carries this one, hence no key. Since 1.4.3 it multiplies the
  // lifesteal of Mask of Death and Killmaim (35% at +30% healing is 45.5%).
  sacred:    { key: null,                   what: 'item lifesteal',  words: v => `+${v}% lifesteal` },
};
const DC_AURA_ITEMS = ['command_shield', 'trueshot_shield', 'vampiric_shield',
  'battle_standard', 'warsong_battle_drums', 'flute_of_accuracy'];
const DC_AURA_HEROES = [
  { key: 'trueshot',  hero: 'priestess_of_the_moon', ability: 'Trueshot Aura',  field: 'bonus_dmg_pct' },
  { key: 'endurance', hero: 'tauren_chieftain',      ability: 'Endurance Aura', field: 'attack_speed_pct' },
  { key: 'vampiric',  hero: 'dreadlord',             ability: 'Vampiric Aura',  field: 'lifesteal_pct' },
  { key: 'sacred',    hero: 'forsaken_paladin',      ability: 'Sacred Aura',    field: 'healing_received_pct' },
];

// Buffs a friendly caster puts on the hero. Buffs sharing a `group` would be
// one buff in game, the strongest counting. The two Unholy Frenzies are
// separate buffs and add up (Unholy Shield's tooltip says so).
const DC_BUFFS = [
  { key: 'bloodlust',  name: 'Bloodlust',     src: 'Shaman',            merc: 'shaman', ias: 40 },
  { key: 'ufNecro',    name: 'Unholy Frenzy', src: 'Necromancer',       merc: 'necromancer', ias: 75 },
  { key: 'ufShield',   name: 'Unholy Frenzy', src: 'Unholy Shield',     item: 'unholy_shield', stat: 'active_attack_rate_pct' },
  { key: 'roar',       name: 'Roar',          src: 'Druid of the Claw', merc: 'druid_of_the_claw', dmgPct: 33 },
  { key: 'innerFire',  name: 'Inner Fire',    src: 'Priest',            merc: 'priest', dmgPct: 10 },
];
// Debuffs an enemy puts on the hero.
const DC_DEBUFFS = [
  { key: 'slow',       name: 'Slow',        src: 'Sorceress, Mud Golem',               merc: 'sorceress', ias: -25 },
  { key: 'frost',      name: 'Frost',       src: 'Frost Nova, Frost Armor, frost orbs', item: 'orb_of_frost', ias: -25 },
  { key: 'cripple',    name: 'Cripple',     src: 'Necromancer',                        merc: 'necromancer', ias: -50, dmgPct: -50 },
  { key: 'slowPoison', name: 'Slow Poison', src: 'Dryad',                              merc: 'dryad', ias: -50 },
  { key: 'curse',      name: 'Curse',       src: 'Banshee',                            merc: 'banshee', miss: 33 },
];
const DC_DEBUFF_RANKS = [
  { key: 'thunderClap',   hero: 'mountain_king',    ability: 'Thunder Clap',   ias: 'attack_slow_pct' },
  { key: 'frostArrows',   hero: 'sea_witch',        ability: 'Frost Arrows',   ias: 'slow_pct' },
  { key: 'righteousFury', hero: 'forsaken_paladin', ability: 'Righteous Fury', ias: 'attack_slow_pct' },
  { key: 'drunkenHaze',   hero: 'brewmaster',       ability: 'Drunken Haze',   miss: 'miss_chance_pct' },
  { key: 'howl',          hero: 'pit_lord',         ability: 'Howl of Terror', dmgPct: 'damage_reduction_pct' },
  { key: 'soulBurn',      hero: 'firelord',         ability: 'Soul Burn',      dmgPct: 'dmg_reduction_pct' },
];
const DC_RANK_WORDS = {
  ias:    ['attack speed', v => `−${v}%`],
  miss:   ['miss chance',  v => `${v}%`],
  dmgPct: ['damage',       v => `−${v}%`],
};
// Armor taken off the target by a friendly hero.
const DC_TARGET_RANKS = [
  { key: 'acidBomb', hero: 'alchemist', ability: 'Acid Bomb',      armor: 'armor_reduction' },
  { key: 'howl',     hero: 'pit_lord',  ability: 'Howl of Terror', armor: 'armor_reduction' },
];
const DC_TOMES = [
  { key: 'str', id: 'tome_of_strength' },
  { key: 'agi', id: 'tome_of_agility' },
  { key: 'int', id: 'tome_of_intelligence' },
  { key: 'knowledge', id: 'tome_of_knowledge' },
];
// Attribute Bonus (Aamk), which every hero has in the map: 6 ranks of +1 to +6
// all attributes, rank n from hero level n. Like items, it shows as green.
const DC_AAMK_MAX = 6;
const dcAamkMax = () => Math.min(DC_AAMK_MAX, dc.level);
// An item is an attack item when it carries any of these. Immolation is not
// one: it burns around the hero, adds nothing to the attack and stays out of
// the DPS, so Cloak of Flames, Deathguard and Inferno Stone would only fill
// the list with items that read +0.0 DPS.
const DC_ATTACK_STATS = ['str', 'agi', 'int', 'dmg', 'bonus_dmg', 'attack_speed_pct',
  'crit_chance_pct', 'bash_chance_pct', 'cleave_pct', 'splash_pct', 'life_steal_pct',
  'poison_dps', 'armor_reduction', 'bonus_dmg_summoned',
  'aura_dmg_pct', 'aura_dmg_ranged_pct', 'aura_lifesteal_pct', 'aura_attack_rate_pct',
  'active_attack_rate_pct'];

// What the numbers take for granted, shown under the results.
const DC_ASSUMPTIONS = [
  'Critical Strike multiplies the hit itself, not arrow, Incinerate or Wind Walk damage.',
  'Bash damage is magic: 70% against heroes, none against buildings, armor ignored.',
  'An orb’s flat damage counts as green damage.',
  'Percent damage buffs and auras scale the white damage plus item attributes.',
  'Two auras of the same kind do not stack; the strongest counts.',
  'Ancestral Staff’s aura is left out: the data gives it no number.',
  'Metamorphosis splash is listed, not added to DPS.',
  'Robo-Goblin is not modelled.',
  'Crit and bash from different items roll independently; the biggest crit that lands is used.',
  'Armor reduction from an orb (Corruption) counts from the first hit.',
  'Cleansing Fire does not clear the debuffs you tick: untick what it would remove.',
  'Slow Poison (Dryad) slows attack speed by 50%.',
  'A melee hero holding an orb-effect item attacks as ranged (Trueshot counts, Vampiric Aura does not).',
  'Ability ranks default to the highest the level allows.',
  'Summon and consumable items add nothing: their numbers belong to what they summon or do when used.',
];

const dc = {
  heroId: null,
  level: 1,
  slots: Array(6).fill(null),            // { id, tier, lastTier }; tier 0 = switched off
  tomes: { str: 0, agi: 0, int: 0, knowledge: 0 },
  attrBonus: 0,                          // Attribute Bonus rank
  own: {},                              // ability index -> { on, rank }; rank 0 = auto
  auras: { trueshot: 0, endurance: 0, vampiric: 0, sacred: 0, items: {} },
  buffs: { bloodlust: false, ufNecro: false, ufShield: false, roar: false, innerFire: false,
           cleansing: 0, cleansingDebuffs: 0 },
  debuffs: { slow: false, frost: false, cripple: false, slowPoison: false, curse: false,
             thunderClap: 0, frostArrows: 0, righteousFury: 0, drunkenHaze: 0, howl: 0, soulBurn: 0 },
  target: { armor: 0, type: 'hero', faerieFire: false, acidBomb: 0, howl: 0, evasion: 0 },
  fight: DC_FIGHT_DEF,
  pickSlot: null,
  last: null,
  bound: false,
};

// ── helpers ──
const dcHero = id => heroes.find(h => h.id === id);
const dcItem = id => items.find(i => i.id === id);
const dcMerc = id => mercs.find(m => m.id === id);
const dcHeroAbility = (heroId, name) => {
  const h = dcHero(heroId);
  return h ? h.abilities.find(a => a.name === name) : null;
};
const dcHeroName = id => (dcHero(id) || {}).name || id;
const dcEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dcClamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function dcFix(v, d) {
  const x = Number(v.toFixed(d));
  return (x === 0 ? 0 : x).toLocaleString('en-US',
    { minimumFractionDigits: d, maximumFractionDigits: d });
}
const dcInt = v => Math.round(v).toLocaleString('en-US');
function dcNum(v) {
  const x = Math.round(v * 100) / 100;
  return (x === 0 ? 0 : x).toLocaleString('en-US', { maximumFractionDigits: 2 });
}
function dcSigned(v, unit = '') {
  const x = Math.round(v * 100) / 100;
  return (x < 0 ? '−' : '+') + dcNum(Math.abs(x)) + unit;
}
function dcList(names) {
  return names.length < 2 ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
function dcSrcIcon(b) {
  const src = b.merc ? dcMerc(b.merc) : b.item ? dcItem(b.item) : null;
  return src ? itemIconHtml(src, 'dc-mini-icon', 26) : '<span class="dc-mini-icon"></span>';
}

// A field off an ability's rank table; abilities that state a value once keep
// it on the ability itself.
function dcAbilityVal(ab, key, rank) {
  if (!ab || !key || !(rank > 0)) return 0;
  const lv = ab.levels && ab.levels.length
    ? ab.levels[Math.min(rank, ab.levels.length) - 1] : null;
  const v = lv && key in lv ? lv[key] : ab[key];
  return typeof v === 'number' ? v : 0;
}
const dcMaxRank = ab => (ab && ab.levels && ab.levels.length) || 1;
// The highest rank the level allows: a normal ability every other level, the
// ultimate at 6, 12 and 18.
function dcAutoRank(idx, ab, level) {
  const max = dcMaxRank(ab);
  if (idx === 3) return Math.min(max, level >= 18 ? 3 : level >= 12 ? 2 : level >= 6 ? 1 : 0);
  return Math.min(max, Math.ceil(level / 2));
}
function dcOwnRank(h, idx) {
  const auto = dcAutoRank(idx, h.abilities[idx], dc.level);
  const st = dc.own[idx];
  return st && st.rank ? Math.min(st.rank, auto) : auto;
}
function dcSetHero(id) {
  const h = dcHero(id) || heroes[0];
  dc.heroId = h.id;
  dc.own = {};
  h.abilities.forEach((ab, idx) => {
    const def = DC_OWN[ab.name];
    if (def) dc.own[idx] = { on: !def.active, rank: 0 };
  });
}

// An item's stat at a tier, by the rule the item panel's stack table uses:
// a rung spelled out in stack_values wins; areas, intervals, durations, ranges
// and cooldowns hold still; everything else multiplies by the tier.
function dcTierStat(it, key, tier) {
  const sv = it.stack_values && it.stack_values[key];
  if (sv && sv[tier - 1] != null) return sv[tier - 1];
  const v = it.stats && it.stats[key];
  if (typeof v !== 'number') return 0;
  if (!it.upgrade_tiers || /_(aoe|interval|duration|range|cooldown)$/.test(key)) return v;
  return v * tier;
}

// Chance of each dice total: index k is a total of n + k.
function dcDiceDist(n, s) {
  let dist = [1];
  if (n <= 0 || s <= 0) return dist;
  for (let i = 0; i < n; i++) {
    const next = new Array(dist.length + s - 1).fill(0);
    dist.forEach((p, k) => { for (let f = 0; f < s; f++) next[k + f] += p / s; });
    dist = next;
  }
  return dist;
}
const dcArmorMult = a => a >= 0
  ? 1 - (DC_ARMOR_K * a) / (1 + DC_ARMOR_K * a)
  : 2 - Math.pow(1 - DC_ARMOR_K, -a);
function dcSetPath(path, v) {
  const ks = path.split('.');
  let o = dc;
  ks.slice(0, -1).forEach(k => { o = o[k] = o[k] || {}; });
  o[ks[ks.length - 1]] = v;
}
const dcGetPath = path => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), dc);
const dcIsAttackItem = it => !DC_CARRIED.has(it.category) && !!it.stats &&
  DC_ATTACK_STATS.some(k => k in it.stats);
function dcReadNumber(t) {
  const v = parseFloat(t.value);
  return dcClamp(Number.isFinite(v) ? v : +t.dataset.def, +t.min, +t.max);
}

// ── the sums ──
function dcCompute() {
  const h = dcHero(dc.heroId);
  const L = dcClamp(dc.level, 1, Math.min(DC_LEVEL_MAX, h.stats_by_level.length));
  const row = h.stats_by_level[L - 1];
  const prim = h.primary_stat.toLowerCase();
  const ATTRS = ['str', 'agi', 'int'];

  // Tomes raise the white number, the way the game counts them.
  const tome = { str: 0, agi: 0, int: 0 };
  DC_TOMES.forEach(t => {
    const it = dcItem(t.id), n = dc.tomes[t.key] || 0;
    if (it && n) ATTRS.forEach(a => { tome[a] += n * ((it.stats || {})[a] || 0); });
  });
  const white = {};
  ATTRS.forEach(a => { white[a] = Math.floor(row[a] + 1e-6) + tome[a]; });

  // The hero's own abilities, at the rank in use.
  const own = h.abilities.map((ab, idx) => {
    const def = DC_OWN[ab.name];
    if (!def) return null;
    const st = dc.own[idx] || { on: !def.active, rank: 0 };
    const rank = dcOwnRank(h, idx);
    return { def, ab, idx, rank, on: !!st.on && rank > 0 };
  }).filter(Boolean);
  const ownOf = kind => own.find(o => o.on && o.def.kind === kind) || null;
  const ownVal = (o, key) => (o ? dcAbilityVal(o.ab, key, o.rank) : 0);
  const ownName = o => `${o.ab.name} (rank ${o.rank})`;
  const meta = ownOf('meta');

  // Inventory. Only one orb effect works at a time: an arrow or Incinerate
  // that is switched on takes the slot, otherwise the first one in the bag.
  // A slot switched off (tier 0) stays in the bag but counts for nothing.
  const eq = dc.slots.map((s, slot) => {
    const it = s && dcItem(s.id);
    return it && s.tier !== 0 ? { it, tier: s.tier || 1, slot } : null;
  }).filter(Boolean);
  const worn = eq.filter(e => !DC_CARRIED.has(e.it.category));
  const ts = (e, key) => dcTierStat(e.it, key, e.tier);
  const itemName = e => e.it.name + ((e.it.upgrade_tiers || 1) > 1 ? ` ×${e.tier}` : '');
  const orbAbility = own.find(o => o.on && (o.def.kind === 'arrow' || o.def.kind === 'incinerate')) || null;
  const uniques = worn.filter(e => e.it.unique);
  const unique = orbAbility ? null : uniques[0] || null;
  const ignored = uniques.filter(e => e !== unique);
  const us = key => (unique ? ts(unique, key) : 0);

  const aamk = dcClamp(dc.attrBonus, 0, Math.min(DC_AAMK_MAX, L));
  const green = { str: aamk, agi: aamk, int: aamk };
  const dmgParts = [], crits = [], bashes = [], cleaves = [], iasParts = [], lsParts = [];
  let immo = null;
  worn.forEach(e => {
    const n = itemName(e);
    ATTRS.forEach(a => { green[a] += ts(e, a); });
    const bd = ts(e, 'bonus_dmg') + ts(e, 'dmg');
    if (bd) dmgParts.push({ name: n, v: bd });
    const cc = ts(e, 'crit_chance_pct');
    if (cc) crits.push({ name: n, p: cc / 100, m: ts(e, 'crit_multiplier') || 2 });
    const bc = ts(e, 'bash_chance_pct');
    if (bc) bashes.push({ name: n, p: bc / 100, dmg: ts(e, 'bash_bonus_dmg') });
    const cl = ts(e, 'cleave_pct');
    if (cl) cleaves.push({ name: n, pct: cl, area: ts(e, 'cleave_aoe') });
    const ls = ts(e, 'life_steal_pct');
    if (ls) lsParts.push({ name: n, v: ls });
    const im = ts(e, 'immolation_dps');
    if (im && (!immo || im > immo.v)) immo = { name: n, v: im };
    const as = ts(e, 'attack_speed_pct');
    if (as) iasParts.push({ name: n, v: as });
  });

  // Auras: worn items, an ally's items, an ally hero, and the hero's own.
  const auraSrc = { command: [], trueshot: [], vampiric: [], endurance: [], sacred: [] };
  Object.entries(DC_AURA_GROUPS).forEach(([g, grp]) => {
    worn.forEach(e => {
      const v = ts(e, grp.key);
      if (v) auraSrc[g].push({ name: itemName(e), v });
    });
    DC_AURA_ITEMS.forEach(id => {
      const it = dc.auras.items[id] && dcItem(id);
      const v = it && (it.stats || {})[grp.key];
      if (v) auraSrc[g].push({ name: `${it.name} (ally)`, v });
    });
  });
  DC_AURA_HEROES.forEach(a => {
    const r = dc.auras[a.key];
    const v = r ? dcAbilityVal(dcHeroAbility(a.hero, a.ability), a.field, r) : 0;
    if (v) auraSrc[a.key].push({ name: `${a.ability} ${r} (${dcHeroName(a.hero)})`, v });
  });
  own.filter(o => o.on && o.def.kind === 'aura').forEach(o => {
    const v = ownVal(o, o.def.field);
    if (v) auraSrc[o.def.group].push({ name: `${ownName(o)}, own`, v });
  });
  const best = g => auraSrc[g].reduce((b, s) => (!b || s.v > b.v ? s : b), null);

  // Melee or ranged decides Trueshot, Vampiric Aura and cleaving.
  const range = meta ? (ownVal(meta, 'attack_range') || 600) : (DC_RANGE[h.id] || DC_MELEE_RANGE);
  const nativeMelee = range <= DC_MELEE_MAX;
  const rangedByItem = nativeMelee && !!(unique && unique.it.stats.ranged);
  const ranged = !nativeMelee || rangedByItem;
  const melee = !ranged;

  // Percent damage.
  const pctParts = [];
  const cmd = best('command');
  if (cmd) pctParts.push({ name: cmd.name, v: cmd.v });
  const tsA = best('trueshot');
  if (tsA && ranged) pctParts.push({ name: tsA.name, v: tsA.v });
  DC_BUFFS.forEach(b => {
    if (dc.buffs[b.key] && b.dmgPct) pctParts.push({ name: `${b.name} (${b.src})`, v: b.dmgPct });
  });
  if (dc.buffs.cleansing) {
    const ab = dcHeroAbility('forsaken_paladin', 'Cleansing Fire');
    const r = dc.buffs.cleansing;
    const k = dcClamp(dc.buffs.cleansingDebuffs || 0, 0, 10);
    const v = dcAbilityVal(ab, 'bonus_damage_pct', r) + k * dcAbilityVal(ab, 'bonus_damage_per_debuff_pct', r);
    if (v) pctParts.push({ name: `Cleansing Fire ${r}${k ? `, ${k} debuff${k > 1 ? 's' : ''} removed` : ''}`, v });
  }
  DC_DEBUFFS.forEach(d => {
    if (dc.debuffs[d.key] && d.dmgPct) pctParts.push({ name: `${d.name} (${d.src})`, v: d.dmgPct });
  });
  const rankParts = field => DC_DEBUFF_RANKS.filter(d => d[field] && dc.debuffs[d.key]).map(d => {
    const r = dc.debuffs[d.key];
    return { name: `${d.ability} ${r} (${dcHeroName(d.hero)})`,
             v: dcAbilityVal(dcHeroAbility(d.hero, d.ability), d[field], r) };
  }).filter(p => p.v);
  rankParts('dmgPct').forEach(p => pctParts.push({ name: p.name, v: -p.v }));
  const pct = pctParts.reduce((s, p) => s + p.v, 0);

  own.filter(o => o.on && o.def.kind === 'flat').forEach(o => {
    const v = ownVal(o, o.def.dmg);
    if (v) dmgParts.push({ name: ownName(o), v });
  });
  const flat = dmgParts.reduce((s, p) => s + p.v, 0);

  // Damage: white from the primary attribute and the dice, green on top.
  const dice = h.damage_dice || 0, sides = h.damage_sides || 0;
  const wb = (h.damage_base || 0) + white[prim];
  const whiteMin = wb + dice, whiteMax = wb + dice * sides;
  const avgWhite = (whiteMin + whiteMax) / 2;
  const itemPrim = green[prim];
  const pctBase = avgWhite + itemPrim;
  const pctDmg = Math.trunc(pct / 100 * pctBase);
  const G = itemPrim + flat + pctDmg;
  const E = dcDiceDist(dice, sides).reduce((s, p, k) => s + p * Math.max(0, wb + dice + k + G), 0);

  // Critical strike: the biggest one that lands counts.
  own.filter(o => o.on && o.def.kind === 'crit').forEach(o => {
    const p = ownVal(o, o.def.chance), m = ownVal(o, o.def.mult);
    if (p && m) crits.push({ name: ownName(o), p: p / 100, m: m / 100 });
  });
  crits.sort((a, b) => b.m - a.m);
  let critMult = 0, noCrit = 1;
  crits.forEach(c => { critMult += noCrit * c.p * c.m; noCrit *= 1 - c.p; });
  critMult += noCrit;

  own.filter(o => o.on && o.def.kind === 'bash').forEach(o => {
    const p = ownVal(o, o.def.chance);
    if (p) bashes.push({ name: ownName(o), p: p / 100, dmg: ownVal(o, o.def.dmg) });
  });
  const bashC = bashes.length ? 1 - bashes.reduce((s, b) => s * (1 - b.p), 1) : 0;
  const bashD = bashes.reduce((m, b) => Math.max(m, b.dmg), 0);

  const arrowO = ownOf('arrow'), arrow = ownVal(arrowO, arrowO && arrowO.def.dmg);
  const incO = ownOf('incinerate'), inc = ownVal(incO, incO && incO.def.dmg);
  const wwO = ownOf('windwalk'), ww = ownVal(wwO, wwO && wwO.def.dmg);

  // Attack speed.
  const agiTotal = white.agi + green.agi;
  iasParts.unshift({ name: `Agility (${agiTotal})`, v: DC_AGI_IAS_PCT * agiTotal });
  const end = best('endurance');
  if (end) iasParts.push({ name: end.name, v: end.v });
  const buffGroups = {};
  DC_BUFFS.forEach(b => {
    if (!dc.buffs[b.key]) return;
    const it = b.item && dcItem(b.item);
    const v = b.item ? (it ? (it.stats || {})[b.stat] || 0 : 0) : b.ias || 0;
    const g = b.group || b.key;
    if (v && (!buffGroups[g] || v > buffGroups[g].v)) buffGroups[g] = { name: `${b.name} (${b.src})`, v };
  });
  Object.values(buffGroups).forEach(p => iasParts.push(p));
  DC_DEBUFFS.forEach(d => {
    if (dc.debuffs[d.key] && d.ias) iasParts.push({ name: `${d.name} (${d.src})`, v: d.ias });
  });
  rankParts('ias').forEach(p => iasParts.push({ name: p.name, v: -p.v }));
  const iasRaw = iasParts.reduce((s, p) => s + p.v, 0) / 100;
  const iasEff = dcClamp(iasRaw, DC_IAS_MIN, DC_IAS_MAX);
  const capped = Math.abs(iasEff - iasRaw) > 1e-9;
  // Chemical Rage morphs the Alchemist into a form with a shorter attack
  // cooldown: 2.5 becomes 2.0 / 1.667 / 1.429 / 1.25 / 1.111 / 1.02 by rank,
  // exactly 2.5 ÷ (1 + the tooltip's attack bonus). The ability's own bonus
  // field is "Info Panel Only", so the bonus divides the base attack time
  // instead of adding to attack speed.
  const rageO = ownOf('rage'), ragePct = ownVal(rageO, rageO && rageO.def.pct);
  const batBase = meta ? DC_META_BAT : h.attack_speed;
  const bat = batBase / (1 + ragePct / 100);
  const cooldown = bat / (1 + iasEff);
  const aps = 1 / cooldown;

  // The target.
  const armorParts = [];
  if (dc.target.faerieFire) armorParts.push({ name: 'Faerie Fire (Druid of the Talon)', v: -DC_FF_ARMOR });
  DC_TARGET_RANKS.forEach(t => {
    const r = dc.target[t.key];
    const v = r ? dcAbilityVal(dcHeroAbility(t.hero, t.ability), t.armor, r) : 0;
    if (v) armorParts.push({ name: `${t.ability} ${r} (${dcHeroName(t.hero)})`, v: -v });
  });
  const orbArmor = us('armor_reduction');
  if (orbArmor) armorParts.push({ name: unique.it.name, v: -orbArmor });
  const baseArmor = dc.target.armor;
  const effArmor = baseArmor + armorParts.reduce((s, p) => s + p.v, 0);
  const armorMult = dcArmorMult(effArmor);
  const typeMult = meta ? 1 : DC_HERO_VS[dc.target.type];
  const physMult = armorMult * typeMult;
  const bashVs = DC_BASH_VS[dc.target.type];

  const missParts = [];
  DC_DEBUFFS.forEach(d => {
    if (dc.debuffs[d.key] && d.miss) missParts.push({ name: `${d.name} (${d.src})`, v: d.miss });
  });
  rankParts('miss').forEach(p => missParts.push(p));
  const hitChance = missParts.reduce((s, p) => s * (1 - p.v / 100), 1);
  const evasion = dcClamp(dc.target.evasion, 0, 100) / 100;
  const hitT = hitChance * (1 - evasion);

  // Over a fight of T seconds: the first attack lands at once.
  const T = dcClamp(dc.fight, 1, 60);
  const n = Math.floor(T * aps) + 1;
  const incAvg = inc * (n + 1) / 2;
  const physHit = critMult * E + arrow + incAvg;
  const avgHitRaw = hitChance * (physHit + bashC * bashD);
  const dpsRaw = avgHitRaw * aps + (ww ? hitChance * ww / T : 0);
  const avgHitT = hitT * (physMult * physHit + bashC * bashD * bashVs);
  const dpsT = avgHitT * aps + (ww ? hitT * physMult * ww / T : 0);
  const burst = n * avgHitT + hitT * physMult * ww;
  const physDpsT = hitT * physMult * (physHit * aps + ww / T);

  const itemLs = lsParts.reduce((b, p) => (!b || p.v > b.v ? p : b), null);
  const vamp = best('vampiric');
  const vampOn = !!vamp && melee;
  const sacred = itemLs ? best('sacred') : null;
  const itemLsPct = itemLs ? itemLs.v * (1 + (sacred ? sacred.v : 0) / 100) : 0;
  const lsPct = itemLsPct + (vampOn ? vamp.v : 0);
  const lsHps = dc.target.type === 'building' ? 0 : lsPct / 100 * physDpsT;

  // Damage over time, kept out of the DPS.
  const dots = [];
  const poison = us('poison_dps');
  if (poison) dots.push({ name: unique.it.name, v: poison,
    note: `poison, ${us('poison_duration') || us('duration')} s` });
  if (immo) dots.push({ name: immo.name, v: immo.v, note: 'immolation around the hero' });
  const dotO = ownOf('dot');
  const dotV = ownVal(dotO, dotO && dotO.def.dps);
  if (dotV) dots.push({ name: ownName(dotO), v: dotV, note: 'around the hero' });

  const notes = [];
  const meleeOnly = 'cleaving works on melee attacks only, so it does nothing here';
  cleaves.forEach(c => notes.push(ranged
    ? `${c.name}: ${meleeOnly}.`
    : `${c.name}: ${c.pct}% of each hit splashes within ${c.area}.`));
  const clO = ownOf('cleave');
  if (clO) notes.push(ranged
    ? `${ownName(clO)}: ${meleeOnly}.`
    : `${ownName(clO)}: ${dcNum(ownVal(clO, clO.def.pct))}% of each hit splashes within ${dcNum(ownVal(clO, clO.def.area))}.`);
  const splash = us('splash_pct');
  if (splash) notes.push(`${unique.it.name}: ${splash}% splash within ${us('splash_aoe')}.`);
  if (meta) notes.push(`${ownName(meta)}: full damage within ${ownVal(meta, 'splash_full_area')}, half within ${ownVal(meta, 'splash_half_area')}, a quarter within ${ownVal(meta, 'splash_quarter_area')}.`);
  const summoned = us('bonus_dmg_summoned');
  if (summoned) notes.push(`${unique.it.name}: +${summoned} damage to summoned units, not counted above.`);
  if (rangedByItem) notes.push(`${unique.it.name} makes the attack ranged: Trueshot Aura counts, Vampiric Aura and cleaving do not.`);
  if (tsA && !ranged) notes.push(`${tsA.name} is ignored: Trueshot Aura only helps ranged attacks.`);
  if (vamp && !melee && !rangedByItem) notes.push(`${vamp.name} is ignored: Vampiric Aura only helps melee attacks.`);

  return {
    hero: h, L, prim, white, green, tome, own, meta, range, ranged, melee, rangedByItem,
    orbAbility, uniques, unique, ignored, dmgParts, pctParts, pct, pctBase, pctDmg, flat,
    whiteMin, whiteMax, avgWhite, itemPrim, aamk, G, E, crits, critMult, bashes, bashC, bashD,
    arrowO, arrow, incO, inc, incAvg, wwO, ww, iasParts, iasRaw, iasEff, capped,
    rageO, ragePct, batBase, bat, cooldown, aps, armorParts, baseArmor, effArmor, armorMult,
    typeMult, physMult, bashVs, missParts, hitChance, evasion, hitT, T, n, physHit,
    avgHitRaw, dpsRaw, avgHitT, dpsT, burst, physDpsT, itemLs, sacred, lsParts, vamp, vampOn,
    lsPct, lsHps, dots, notes, ownName,
  };
}

function dcOwnSummary(def, ab, r) {
  const v = k => dcNum(dcAbilityVal(ab, k, r));
  switch (def.kind) {
    case 'crit': return `${v(def.chance)}% chance, ×${dcNum(dcAbilityVal(ab, def.mult, r) / 100)} damage`;
    case 'bash': return `${v(def.chance)}% chance, +${v(def.dmg)} damage`;
    case 'flat': return `+${v(def.dmg)} damage`;
    case 'arrow': return `+${v(def.dmg)} damage per hit`;
    case 'incinerate': return `+${v(def.dmg)} per hit, stacking`;
    case 'windwalk': return `+${v(def.dmg)} on the hit out of invisibility`;
    case 'rage': return `+${v(def.pct)}% attack rate`;
    case 'meta': return `range ${dcAbilityVal(ab, 'attack_range', r) || 600}, base attack time ${DC_META_BAT}, chaos damage`;
    case 'dot': return `${v(def.dps)} damage per second around the hero`;
    case 'cleave': return `${v(def.pct)}% splash within ${v(def.area)}`;
    case 'aura': return DC_AURA_GROUPS[def.group].words(v(def.field));
  }
  return '';
}

// ── the page ──
function renderDamageCalc() {
  const root = document.getElementById('dc-root');
  if (!root || !heroes.length) return;
  if (!dc.heroId) dcSetHero(dcHero('blademaster') ? 'blademaster' : heroes[0].id);

  const heroOpts = Object.entries(ATTR_NAMES).map(([k, label]) => {
    const hs = heroes.filter(h => h.primary_stat === k).sort((a, b) => a.name.localeCompare(b.name));
    return hs.length ? `<optgroup label="${label}">${
      hs.map(h => `<option value="${h.id}">${dcEsc(h.name)}</option>`).join('')}</optgroup>` : '';
  }).join('');

  const rankRow = (path, heroId, abName, what, text) => {
    const ab = dcHeroAbility(heroId, abName);
    if (!ab) return '';
    const cur = dcGetPath(path) || 0;
    const opts = ['<option value="0">Off</option>'];
    for (let r = 1; r <= dcMaxRank(ab); r++) {
      opts.push(`<option value="${r}"${cur === r ? ' selected' : ''}>Rank ${r} · ${text(r, ab)}</option>`);
    }
    const hn = dcEsc(dcHeroName(heroId));
    return `<div class="dc-rank-row">
      <span class="ability-icon dc-mini-icon"${ab.icon ? ` style="background-image:url('${ab.icon}')"` : ''}></span>
      <span class="dc-row-text"><span class="dc-row-name">${dcEsc(abName)}</span><span class="dc-src">${hn} · ${what}</span></span>
      <select class="dc-select dc-rank" data-dc="${path}" aria-label="${dcEsc(abName)} (${hn}) rank">${opts.join('')}</select>
    </div>`;
  };
  const check = (path, name, src, val, icon) => `<label class="dc-check">
      <input type="checkbox" data-dc="${path}"${dcGetPath(path) ? ' checked' : ''}>
      ${icon || ''}
      <span class="dc-row-text"><span class="dc-row-name">${name}</span><span class="dc-src">${src}</span></span>
      ${val ? `<span class="dc-val">${val}</span>` : ''}
    </label>`;
  const numField = (path, label, min, max, def, unit, step = 1) => `<label class="dc-field">
      <span>${label}</span>
      <span><input type="number" class="dc-num" data-dc="${path}" data-def="${def}" min="${min}" max="${max}" step="${step}" value="${dcGetPath(path)}">${unit ? `<span class="dc-unit">${unit}</span>` : ''}</span>
    </label>`;
  const effectWords = b => [
    b.ias ? `${b.ias > 0 ? '+' : '−'}${Math.abs(b.ias)}% attack speed` : '',
    b.dmgPct ? `${b.dmgPct > 0 ? '+' : '−'}${Math.abs(b.dmgPct)}% damage` : '',
    b.miss ? `${b.miss}% miss chance` : '',
  ].filter(Boolean).join(', ');

  const auraItemChecks = DC_AURA_ITEMS.map(id => {
    const it = dcItem(id);
    if (!it) return '';
    const words = Object.values(DC_AURA_GROUPS)
      .filter(g => (it.stats || {})[g.key]).map(g => g.words(it.stats[g.key])).join(', ');
    return check(`auras.items.${id}`, dcEsc(it.name), 'Ally’s item', words, itemIconHtml(it, 'dc-mini-icon', 26));
  }).join('');
  const auraHeroRows = DC_AURA_HEROES.map(a => rankRow(`auras.${a.key}`, a.hero, a.ability,
    DC_AURA_GROUPS[a.key].what, (r, ab) => DC_AURA_GROUPS[a.key].words(dcNum(dcAbilityVal(ab, a.field, r))))).join('');

  const buffChecks = DC_BUFFS.map(b => {
    const it = b.item && dcItem(b.item);
    const words = b.item ? `+${it ? (it.stats || {})[b.stat] || 0 : 0}% attack speed` : effectWords(b);
    return check(`buffs.${b.key}`, b.name, b.src, words, dcSrcIcon(b));
  }).join('');
  const cleansingRow = rankRow('buffs.cleansing', 'forsaken_paladin', 'Cleansing Fire', 'damage',
    (r, ab) => `+${dcNum(dcAbilityVal(ab, 'bonus_damage_pct', r))}% +${dcNum(dcAbilityVal(ab, 'bonus_damage_per_debuff_pct', r))}% per debuff`);

  const debuffChecks = DC_DEBUFFS.map(d => check(`debuffs.${d.key}`, d.name, d.src, effectWords(d), dcSrcIcon(d))).join('');
  const debuffRows = DC_DEBUFF_RANKS.map(d => {
    const kind = ['ias', 'miss', 'dmgPct'].find(k => d[k]);
    const [what, fmt] = DC_RANK_WORDS[kind];
    return rankRow(`debuffs.${d.key}`, d.hero, d.ability, what,
      (r, ab) => `${fmt(dcNum(dcAbilityVal(ab, d[kind], r)))} ${what}`);
  }).join('');

  const talon = dcMerc('druid_of_the_talon');
  const targetRows = DC_TARGET_RANKS.map(t => rankRow(`target.${t.key}`, t.hero, t.ability, 'armor',
    (r, ab) => `−${dcNum(dcAbilityVal(ab, t.armor, r))} armor`)).join('');
  const seg = ['hero', 'unit', 'building'].map(v => `<label><input type="radio" name="dc-ttype" data-dc="target.type" value="${v}"${dc.target.type === v ? ' checked' : ''}><span>${v[0].toUpperCase() + v.slice(1)}</span></label>`).join('');

  root.innerHTML = `
    <div class="dc-intro">
      <h2 class="dc-title">Damage Calculator <span class="dc-proto">Prototype</span></h2>
      <p class="dc-hint">Pick a hero, a level and up to six items, then tick whatever is on the hero and the target. The panel shows the attack the way the game’s hero panel does, and what it adds up to over a fight.</p>
    </div>
    <div class="dc-layout">
      <div class="dc-inputs">
        <section class="dc-card">
          <h3 class="dc-h">Hero</h3>
          <div class="dc-hero-row">
            <div id="dc-portrait" class="hero-portrait dc-portrait"></div>
            <select id="dc-hero" class="dc-select dc-hero-select" aria-label="Hero">${heroOpts}</select>
          </div>
          <div class="slider-row dc-level-row">
            <span class="slider-label">Level <strong id="dc-level-val">${dc.level}</strong></span>
            <input type="range" id="dc-level" class="level-slider" min="1" max="${DC_LEVEL_MAX}" value="${dc.level}" aria-label="Hero level">
            <span class="slider-max">Max: ${DC_LEVEL_MAX}</span>
          </div>
        </section>

        <section class="dc-card">
          <h3 class="dc-h">Inventory</h3>
          <p class="dc-hint">Click an empty slot to pick an item. Click an item to switch it off and on again without taking it out; right-click it to change it. The gold badge cycles an upgradable item through its tiers; × empties the slot.</p>
          <div id="dc-slots" class="item-slots dc-slots"></div>
          <div id="dc-picker" class="item-picker dc-picker hidden">
            <div class="dc-picker-bar">
              <input type="text" id="dc-pick-search" placeholder="Search items..." aria-label="Search items" autocomplete="off">
              <label class="dc-check dc-check-inline"><input type="checkbox" id="dc-pick-attack" checked> Attack items only</label>
            </div>
            <div id="dc-pick-list" class="item-picker-list"></div>
          </div>
          <h4 class="dc-sub-h">Tomes &amp; Attribute Bonus</h4>
          <div id="dc-tomes" class="dc-tomes"></div>
        </section>

        <section class="dc-card">
          <h3 class="dc-h">Hero abilities <span class="dc-dim">ranks follow the level unless set lower</span></h3>
          <div id="dc-own"></div>
        </section>

        <div class="dc-grid2">
          <section class="dc-card">
            <h3 class="dc-h">Auras <span class="dc-dim">worn items count on their own</span></h3>
            ${auraItemChecks}
            ${auraHeroRows}
          </section>
          <section class="dc-card">
            <h3 class="dc-h">Buffs</h3>
            ${buffChecks}
            ${cleansingRow}
            ${numField('buffs.cleansingDebuffs', 'Debuffs Cleansing Fire removed', 0, 10, 0, '')}
          </section>
          <section class="dc-card">
            <h3 class="dc-h">Debuffs on your hero</h3>
            ${debuffChecks}
            ${debuffRows}
          </section>
          <section class="dc-card">
            <h3 class="dc-h">Target</h3>
            ${numField('target.armor', 'Armor', -50, 200, 0, '', 'any')}
            <div class="dc-field"><span>Type</span><div class="dc-seg" role="radiogroup" aria-label="Target type">${seg}</div></div>
            ${check('target.faerieFire', 'Faerie Fire', 'Druid of the Talon', `−${DC_FF_ARMOR} armor`, talon ? itemIconHtml(talon, 'dc-mini-icon', 26) : '')}
            ${targetRows}
            ${numField('target.evasion', 'Evasion', 0, 100, 0, '%')}
            ${numField('fight', 'Fight length', 1, 60, DC_FIGHT_DEF, 's')}
          </section>
        </div>
      </div>
      <aside id="dc-results" class="dc-results" aria-live="polite"></aside>
    </div>`;

  dcRenderHeroHead();
  dcRenderSlots();
  dcRenderTomes();
  dcRenderOwn();
  dcUpdate();
  dcBind(root);
}

function dcRenderHeroHead() {
  const h = dcHero(dc.heroId);
  const p = document.getElementById('dc-portrait');
  if (p) p.style.backgroundImage = h.icon ? `url('${h.icon}')` : '';
  const sel = document.getElementById('dc-hero');
  if (sel) sel.value = h.id;
}

function dcRenderOwn() {
  const box = document.getElementById('dc-own');
  if (!box) return;
  const h = dcHero(dc.heroId);
  const rows = [], elsewhere = [], other = [];
  h.abilities.forEach((ab, idx) => {
    const def = DC_OWN[ab.name];
    if (!def) {
      if (h.id === 'forsaken_paladin' && ab.name === 'Cleansing Fire') elsewhere.push('Cleansing Fire under Buffs');
      else if (DC_TARGET_RANKS.some(t => t.hero === h.id && t.ability === ab.name)) elsewhere.push(`${ab.name} under Target`);
      else other.push(ab.name);
      return;
    }
    const st = dc.own[idx] || (dc.own[idx] = { on: !def.active, rank: 0 });
    const auto = dcAutoRank(idx, ab, dc.level);
    const learned = auto > 0;
    const r = dcOwnRank(h, idx);
    const on = st.on && learned;
    const name = dcEsc(ab.name);
    const src = learned
      ? dcOwnSummary(def, ab, r) + (def.active ? ' · active, switch on while it runs' : '')
      : `Learned at level ${idx === 3 ? 6 : 1}`;
    const opts = learned
      ? [`<option value="0">Auto (${auto})</option>`].concat(
          Array.from({ length: auto }, (_, i) => i + 1).map(i =>
            `<option value="${i}"${st.rank === i ? ' selected' : ''}>Rank ${i}</option>`)).join('')
      : '<option>Not learned</option>';
    rows.push(`<div class="dc-own-row${on ? '' : ' off'}">
      <label class="dc-own-main">
        <input type="checkbox" data-dc-own="${idx}"${on ? ' checked' : ''}${learned ? '' : ' disabled'}>
        <span class="ability-icon dc-ab-icon"${ab.icon ? ` style="background-image:url('${ab.icon}')"` : ''}></span>
        <span class="dc-row-text">
          <span class="dc-row-name">${name}${idx === 3 ? ' <span class="dc-ult">Ultimate</span>' : ''}</span>
          <span class="dc-src">${src}</span>
        </span>
      </label>
      <select class="dc-select dc-rank" data-dc-own-rank="${idx}" aria-label="${name} rank"${learned ? '' : ' disabled'}>${opts}</select>
    </div>`);
  });
  const hints = [];
  if (!rows.length) hints.push('This hero has no ability that changes its own attack.');
  if (elsewhere.length) hints.push(`Set elsewhere: ${elsewhere.join('; ')}.`);
  if (other.length) hints.push(`Not part of the attack: ${dcEsc(other.join(', '))}.`);
  box.innerHTML = rows.join('') + hints.map(t => `<p class="dc-hint dc-own-hint">${t}</p>`).join('');
}

// A slot is drawn as a background: the icon fills the 64px tile.
function dcSlotBg(it) {
  if (it.icon == null) return '';
  if (it.icon_index == null) {
    return `background-image:url('${it.icon}');background-size:contain;background-position:center;background-repeat:no-repeat;`;
  }
  return itemIcon(it, 0).replace(/^style="/, '').replace(/"$/, '').replace('width:0px;height:0px;', '');
}

function dcRenderSlots() {
  const box = document.getElementById('dc-slots');
  if (!box) return;
  box.innerHTML = dc.slots.map((s, i) => {
    const it = s && dcItem(s.id);
    const picking = dc.pickSlot === i ? ' dc-slot-picking' : '';
    const dps = `<div class="dc-slot-dps" data-dc-dps="${i}"></div><div class="dc-slot-eff" data-dc-eff="${i}"></div>`;
    if (!it) {
      return `<div class="dc-slot-wrap"><div class="item-slot empty dc-slot${picking}" data-dc-slot="${i}" role="button" tabindex="0" aria-label="Slot ${i + 1}, empty: choose an item">+</div>${dps}</div>`;
    }
    const tiers = it.upgrade_tiers || 1;
    const off = s.tier === 0;
    const name = dcSlotTitle(s, it);
    const bg = dcSlotBg(it);
    const badge = tiers > 1
      ? `<span class="slot-stack-badge" data-dc-tier="${i}" title="Change the tier (×1–×${tiers})">×${off ? (s.lastTier || 1) : s.tier}</span>` : '';
    return `<div class="dc-slot-wrap"><div class="item-slot filled${bg ? ' has-icon' : ''} dc-slot${off ? ' dc-slot-off' : ''}${picking}" data-dc-slot="${i}" role="button" tabindex="0" aria-pressed="${!off}" title="${name}" aria-label="Slot ${i + 1}: ${name}. Space to switch on or off, Enter to change, Delete to empty"${bg ? ` style="${bg}"` : ''}>${bg ? '' : dcEsc(it.name)}${badge}<span class="remove-item" data-dc-remove="${i}" title="Empty the slot" aria-hidden="true">×</span></div>${dps}</div>`;
  }).join('');
  if (dc.last) { dcMarkIgnored(dc.last); dcRenderSlotDps(dc.last); }
}

// What each item adds to the DPS against the target: the whole calculation
// run again without it, so everything it touches counts -- a % damage bonus
// such as Roar or Command Aura on the attribute it gives, attack speed, crits,
// which orb effect works. A switched-off item shows, dimmed, what it would add
// at the tier it had.
function dcSlotDps(r) {
  return dc.slots.map(s => {
    if (!s || !dcItem(s.id)) return null;
    const saved = s.tier, off = saved === 0;
    s.tier = off ? (s.lastTier || 1) : 0;
    let other;
    try { other = dcCompute().dpsT; } finally { s.tier = saved; }
    return { off, v: off ? other - r.dpsT : r.dpsT - other };
  });
}

function dcRenderSlotDps(r) {
  const vals = dcSlotDps(r);
  document.querySelectorAll('#dc-slots [data-dc-dps]').forEach(el => {
    const d = vals[+el.dataset.dcDps];
    if (!d) { el.textContent = ''; el.className = 'dc-slot-dps'; el.removeAttribute('title'); return; }
    const v = Math.abs(d.v) < 0.05 ? 0 : d.v;
    const txt = `${v < 0 ? '−' : '+'}${dcFix(Math.abs(v), 1)}`;
    el.textContent = d.off ? `(${txt})` : `${txt} DPS`;
    el.className = 'dc-slot-dps' + (d.off ? ' off' : v < 0 ? ' neg' : v === 0 ? ' zero' : '');
    const slot = +el.dataset.dcDps;
    const ign = r.ignored.map(e => e.it.name);
    el.title = d.off ? 'Switched off: DPS it would add if switched back on'
      // The working orb can cost DPS: without it the next orb in the bag
      // takes the slot, and when that one's effect is worth more, the total
      // goes up.
      : r.unique && r.unique.slot === slot && ign.length && v < 0
        ? `Below zero: as the first orb effect in the bag this is the one that works, and it keeps ${dcList(ign)} from working, which would add more. Put that one first or drop this one.`
      : r.ignored.some(e => e.slot === slot)
        ? `Only its flat stats count: ${r.unique ? r.unique.it.name : 'another orb effect'} is the orb effect that works.`
      : 'DPS against the target this item adds (the total without it subtracted)';
  });
  dcRenderSlotEff(vals);
}

// What the slot's DPS costs: DPS per 100 gold spent on it. An upgradable item
// is bought again for every tier, so ×N costs N times its price. Lumber is
// counted at the rate Gold Coins sell it for (1 lumber = 300 gold), the only
// exchange rate the game itself sets.
function dcLumberGold() {
  const gc = dcItem('gold_coins');
  return (gc && gc.stats && gc.stats.gold_gain) || 300;
}

function dcSlotCost(s, it) {
  const tier = s.tier === 0 ? (s.lastTier || 1) : (s.tier || 1);
  const n = (it.upgrade_tiers || 1) > 1 ? tier : 1;
  return n * ((it.cost || 0) + (it.cost_lumber || 0) * dcLumberGold());
}

function dcRenderSlotEff(vals) {
  document.querySelectorAll('#dc-slots [data-dc-eff]').forEach(el => {
    const i = +el.dataset.dcEff;
    const s = dc.slots[i], it = s && dcItem(s.id), d = vals[i];
    const cost = it ? dcSlotCost(s, it) : 0;
    if (!d || !cost) { el.textContent = ''; el.className = 'dc-slot-eff'; el.removeAttribute('title'); return; }
    const v = Math.abs(d.v) < 0.05 ? 0 : d.v;
    const eff = v / cost * 100;
    const txt = v === 0 ? '—' : `${v < 0 ? '−' : ''}${dcFix(Math.abs(eff), 2)}`;
    el.textContent = d.off && v !== 0 ? `(${txt})` : txt;
    el.className = 'dc-slot-eff' + (d.off || v === 0 ? ' off' : v < 0 ? ' neg' : '');
    const lum = it.cost_lumber ? ` (lumber at ${dcLumberGold()} gold each)` : '';
    el.title = `DPS per 100 gold: ${dcFix(v, 1)} DPS for ${cost} gold${lum}`;
  });
}

// The tooltip of a filled slot: the item, its tier, and how to use the slot.
function dcSlotTitle(s, it, extra = '') {
  const tiers = it.upgrade_tiers || 1;
  const off = s.tier === 0;
  return dcEsc(it.name) + (tiers > 1 ? ` ×${off ? (s.lastTier || 1) : s.tier}` : '') + (off ? ' — switched off' : '') + extra
    + `\nClick: switch ${off ? 'on' : 'off'} · Right-click: change item`;
}

// An orb-effect item whose effect is not the one working is marked in its slot.
function dcMarkIgnored(r) {
  const ign = new Set(r.ignored.map(e => e.slot));
  document.querySelectorAll('#dc-slots [data-dc-slot]').forEach(el => {
    const i = +el.dataset.dcSlot;
    const s = dc.slots[i], it = s && dcItem(s.id);
    const on = !!it && ign.has(i);
    el.classList.toggle('dc-slot-ignored', on);
    if (it) el.title = dcSlotTitle(s, it, on ? ' — orb effect inactive, flat stats only' : '');
  });
}

// Switching a slot off keeps the item in the bag and remembers its tier, so
// switching it back on returns it as it was.
function dcToggleSlot(i) {
  const s = dc.slots[i];
  if (!s) return;
  if (s.tier === 0) s.tier = s.lastTier || 1;
  else { s.lastTier = s.tier; s.tier = 0; }
}

function dcRenderPickList() {
  const list = document.getElementById('dc-pick-list');
  if (!list) return;
  const q = document.getElementById('dc-pick-search').value.trim().toLowerCase();
  const attackOnly = document.getElementById('dc-pick-attack').checked;
  const found = items.filter(it => it.category !== 'Library'
    && (!attackOnly || dcIsAttackItem(it))
    && (!q || it.name.toLowerCase().includes(q)));
  list.innerHTML = found.length ? found.map(it => {
    const tiers = it.upgrade_tiers || 1;
    return `<div class="picker-item dc-pick-item" data-dc-pick="${it.id}" role="button" tabindex="0">
      <span class="dc-pick-name">${itemIconHtml(it, 'dc-pick-icon', 24)}<span>${dcEsc(it.name)}</span></span>
      <span class="dc-pick-tags">${orbEffectTag(it)}${tiers > 1 ? `<span class="dc-dim">×1–${tiers}</span>` : ''}${shopTag(it)}</span>
    </div>`;
  }).join('') : '<p class="dc-hint">No item matches.</p>';
}

function dcOpenPicker(i) {
  dc.pickSlot = i;
  document.getElementById('dc-picker').classList.remove('hidden');
  dcRenderSlots();
  dcRenderPickList();
  const s = document.getElementById('dc-pick-search');
  s.focus();
  s.select();
}

function dcClosePicker(refocus) {
  const i = dc.pickSlot;
  dc.pickSlot = null;
  const p = document.getElementById('dc-picker');
  if (p) p.classList.add('hidden');
  dcRenderSlots();
  if (refocus && i != null) {
    const el = document.querySelector(`#dc-slots [data-dc-slot="${i}"]`);
    if (el) el.focus();
  }
}

function dcRenderTomes() {
  const box = document.getElementById('dc-tomes');
  if (!box) return;
  box.innerHTML = DC_TOMES.map(t => {
    const it = dcItem(t.id);
    if (!it) return '';
    const n = dc.tomes[t.key] || 0;
    const st = it.stats || {};
    const src = t.key === 'knowledge'
      ? `+${st.str || 0} all attributes each`
      : `+${st[t.key] || 0} ${ATTR_NAMES[t.key.toUpperCase()]} each`;
    const name = dcEsc(it.name.replace(/^Tome of /, '').replace(/\s*\+\d+$/, ''));
    return `<div class="dc-tome${n ? ' on' : ''}" data-dc-tome-box="${t.key}">
      ${itemIconHtml(it, 'dc-tome-icon', 32)}
      <span class="dc-row-text"><span class="dc-row-name">${name}</span><span class="dc-src">${src}</span></span>
      <span class="dc-stepper">
        <button type="button" data-dc-tome="${t.key}:-1" aria-label="One ${name} tome fewer">−</button>
        <span class="dc-tome-n" aria-live="polite">${n}</span>
        <button type="button" data-dc-tome="${t.key}:1" aria-label="One ${name} tome more">+</button>
      </span>
    </div>`;
  }).join('') + `<div class="dc-tome${dc.attrBonus ? ' on' : ''}" data-dc-tome-box="aamk">
      <img class="dc-tome-icon" src="icons/spell-statup.png" width="32" height="32" alt="Attribute Bonus" loading="lazy">
      <span class="dc-row-text"><span class="dc-row-name">Attribute Bonus</span><span class="dc-src">+1 all attributes per rank</span></span>
      <span class="dc-stepper">
        <button type="button" data-dc-tome="aamk:-1" aria-label="One Attribute Bonus rank fewer">−</button>
        <span class="dc-tome-n" aria-live="polite">${dc.attrBonus}</span>
        <button type="button" data-dc-tome="aamk:1" aria-label="One Attribute Bonus rank more">+</button>
      </span>
    </div>`;
}

function dcUpdateTome(k) {
  const box = document.querySelector(`#dc-tomes [data-dc-tome-box="${k}"]`);
  if (!box) return;
  const n = k === 'aamk' ? dc.attrBonus : dc.tomes[k];
  box.classList.toggle('on', n > 0);
  box.querySelector('.dc-tome-n').textContent = n;
}

function dcUpdate() {
  const out = document.getElementById('dc-results');
  if (!out) return;
  const r = dcCompute();
  dc.last = r;
  dcMarkIgnored(r);
  dcRenderSlotDps(r);
  const keepScroll = out.scrollTop;
  const assumeOpen = !!out.querySelector('.dc-assume[open]');
  const h = r.hero;
  const esc = dcEsc;

  const kv = (k, v, cls = '') => `<div class="dc-kv${cls ? ` ${cls}` : ''}"><span class="dc-kv-k">${k}</span><span class="dc-kv-v">${v}</span></div>`;
  const sub = (k, v) => kv(k, v, 'dc-kv-sub');
  const total = (k, v) => kv(k, v, 'dc-kv-total');
  const tile = (k, v, s = '', main = false) => `<div class="dc-tile${main ? ' main' : ''}"><div class="dc-tile-v">${v}</div><div class="dc-tile-k">${k}</div>${s ? `<div class="dc-tile-sub">${s}</div>` : ''}</div>`;
  const block = (title, note, body) => `<section class="dc-block"><h4 class="dc-block-h">${title}${note ? ` <span class="dc-dim">${note}</span>` : ''}</h4>${body}</section>`;
  const pctOf = v => `${dcNum(v * 100)}%`;
  const typeWord = DC_TARGET_WORDS[dc.target.type];

  // Head.
  const kind = r.meta ? 'Ranged, demon form'
    : r.rangedByItem ? `Melee, counts as ranged (${esc(r.unique.it.name)})`
    : r.ranged ? 'Ranged' : 'Melee';
  const head = `<div class="dc-head">
      <div class="hero-portrait dc-portrait"${h.icon ? ` style="background-image:url('${h.icon}')"` : ''}></div>
      <div>
        <div class="dc-head-name">${esc(h.name)}</div>
        <div class="dc-head-meta">Level ${r.L} <span class="card-tag tag-${h.primary_stat}">${ATTR_NAMES[h.primary_stat]}</span> ${kind} · range ${r.range}</div>
      </div>
    </div>`;

  // The game's own panel.
  const gTxt = r.G ? ` <span class="dc-green${r.G < 0 ? ' neg' : ''}">${r.G < 0 ? '-' : '+'}${Math.abs(r.G)}</span>` : '';
  const iasPct = Math.round(r.iasEff * 100);
  const attrs = ['str', 'agi', 'int'].map(a => {
    const g = r.green[a];
    return `<span class="dc-attr${a === r.prim ? ' prim' : ''}" style="--attr:var(--${a})">${a.toUpperCase()} <b>${r.white[a]}</b>${g ? ` <span class="dc-green${g < 0 ? ' neg' : ''}">${g < 0 ? '-' : '+'}${Math.abs(g)}</span>` : ''}</span>`;
  }).join('');
  const wc3 = `<div class="dc-wc3">
      <div class="dc-wc3-row"><span class="dc-wc3-k">Damage:</span><span><span class="dc-white">${r.whiteMin} - ${r.whiteMax}</span>${gTxt}</span></div>
      <div class="dc-wc3-row"><span class="dc-wc3-k">Cooldown:</span><span class="dc-white">${dcFix(r.cooldown, 2)}</span></div>
      <div class="dc-wc3-row"><span class="dc-wc3-k">Attack speed:</span><span><span class="dc-green${iasPct < 0 ? ' neg' : ''}">${dcSigned(iasPct, '%')}</span>${r.capped ? ` <span class="dc-dim">capped, ${dcSigned(Math.round(r.iasRaw * 100), '%')} before the cap</span>` : ''}</span></div>
      <div class="dc-attrs">${attrs}</div>
    </div>`;

  // Orb effects that are not working.
  let warn = '';
  const verb = list => (list.length > 1 ? 'add only their' : 'adds only its');
  if (r.orbAbility && r.uniques.length) {
    const names = r.uniques.map(e => esc(e.it.name));
    warn = `${esc(r.orbAbility.ab.name)} takes the orb-effect slot, so ${dcList(names)} ${verb(names)} flat stats.`;
  } else if (r.ignored.length) {
    const names = r.ignored.map(e => esc(e.it.name));
    warn = `Only one orb effect works at a time. ${esc(r.unique.it.name)} (first in the inventory) is the active one; ${dcList(names)} ${verb(names)} flat stats.`;
  }

  // Raw output.
  const missRows = r.missParts.map(p => sub(esc(p.name), `${dcNum(p.v)}% miss`)).join('');
  let raw = `<div class="dc-tiles">
      ${tile('DPS', dcFix(r.dpsRaw, 1), 'damage / s', true)}
      ${tile('DPM', dcInt(r.dpsRaw * 60), 'damage / min')}
      ${tile('HPS', dcFix(r.aps, 2), 'hits / s')}
      ${tile('HPM', dcFix(r.aps * 60, 1), 'hits / min')}
    </div>`;
  raw += kv('Average hit', dcFix(r.avgHitRaw, 1));
  if (r.crits.length) {
    raw += kv('Critical strike', `×${dcFix(r.critMult, 2)} on average`)
      + r.crits.map(c => sub(esc(c.name), `${dcNum(c.p * 100)}% · ×${dcNum(c.m)}`)).join('');
  }
  if (r.bashes.length) {
    raw += kv('Bash', `${pctOf(r.bashC)} · +${dcNum(r.bashD)}`)
      + r.bashes.map(b => sub(esc(b.name), `${dcNum(b.p * 100)}% · +${dcNum(b.dmg)}`)).join('');
  }
  if (r.arrow) raw += kv(esc(r.arrowO.ab.name), `+${dcNum(r.arrow)} per hit`);
  if (r.inc) raw += kv('Incinerate', `+${dcNum(r.inc)} per stack · avg +${dcFix(r.incAvg, 1)} over ${r.n} hits`);
  if (r.ww) raw += kv('Wind Walk', `+${dcNum(r.ww)} once · ${dcFix(r.ww / r.T, 1)}/s over ${r.T} s`);
  if (r.missParts.length) raw += kv('Hit chance', pctOf(r.hitChance)) + missRows;

  // Against the target.
  let vs = `<div class="dc-tiles">
      ${tile('DPS', dcFix(r.dpsT, 1), 'damage / s', true)}
      ${tile('DPM', dcInt(r.dpsT * 60), 'damage / min')}
      ${tile('Avg hit', dcFix(r.avgHitT, 1))}
      ${tile(`${r.T} s`, dcInt(r.burst), `${r.n} attacks`)}
    </div>`;
  vs += kv('Damage dealt', pctOf(r.physMult))
    + sub(`Armor ${dcNum(r.effArmor)}`, pctOf(r.armorMult))
    + sub(r.meta ? `Chaos vs ${typeWord}` : `Hero attack vs ${typeWord}`, pctOf(r.typeMult));
  if (r.armorParts.length) {
    vs += kv('Armor', `${dcNum(r.baseArmor)} → ${dcNum(r.effArmor)}`)
      + r.armorParts.map(p => sub(esc(p.name), dcSigned(p.v))).join('');
  }
  if (r.evasion || r.missParts.length) {
    vs += kv('Hits that land', pctOf(r.hitT))
      + (r.evasion ? sub('Evasion', pctOf(r.evasion)) : '') + missRows;
  }
  if (r.bashC) vs += kv('Bash damage', `${pctOf(r.bashVs)} against ${typeWord}`);
  if (r.lsPct > 0) {
    vs += kv('Life steal', dc.target.type === 'building'
      ? `${dcNum(r.lsPct)}% · none from buildings`
      : `${dcNum(r.lsPct)}% · ${dcFix(r.lsHps, 1)} HP/s`)
      + (r.itemLs ? sub(esc(r.itemLs.name), `${dcNum(r.itemLs.v)}%`) : '')
      + (r.sacred ? sub(esc(r.sacred.name), `×${dcNum(1 + r.sacred.v / 100)}`) : '')
      + (r.vampOn ? sub(esc(r.vamp.name), `${dcNum(r.vamp.v)}%`) : '');
  }

  // Damage over time.
  let dot = '';
  if (r.dots.length) {
    dot = r.dots.map(d => kv(`${esc(d.name)} <span class="dc-dim">${d.note}</span>`, `${dcNum(d.v)} / s`)).join('')
      + (r.dots.length > 1 ? total('Total', `${dcNum(r.dots.reduce((s, d) => s + d.v, 0))} / s`) : '');
  }

  // Where the green number comes from.
  const gRows = [];
  if (r.itemPrim - r.aamk) gRows.push(kv(`${ATTR_NAMES[h.primary_stat]} from items`, dcSigned(r.itemPrim - r.aamk)));
  if (r.aamk) gRows.push(kv(`Attribute Bonus (rank ${r.aamk})`, dcSigned(r.aamk)));
  r.dmgParts.forEach(p => gRows.push(kv(esc(p.name), dcSigned(p.v))));
  if (r.pctParts.length) {
    gRows.push(kv(`Percent bonuses ${dcSigned(r.pct, '%')} of base ${dcNum(r.pctBase)}`, dcSigned(r.pctDmg)));
    r.pctParts.forEach(p => gRows.push(sub(esc(p.name), dcSigned(p.v, '%'))));
  }
  const greenBody = gRows.length
    ? gRows.join('') + total('Total', dcSigned(r.G))
    : '<p class="dc-hint">Nothing adds to the attack yet.</p>';

  // Where the cooldown comes from.
  let speed = r.iasParts.map(p => kv(esc(p.name), dcSigned(p.v, '%'))).join('')
    + total('Total', `${dcSigned(Math.round(r.iasRaw * 100), '%')}${r.capped ? ` → ${dcSigned(iasPct, '%')} (cap)` : ''}`);
  speed += kv('Base attack time', `${dcFix(r.bat, 2)} s`)
    + (r.meta ? sub(esc(r.ownName(r.meta)), `${DC_META_BAT} s instead of ${h.attack_speed}`) : '')
    + (r.ragePct ? sub(esc(r.ownName(r.rageO)), `÷ ${dcFix(1 + r.ragePct / 100, 2)}`) : '');
  speed += kv('Cooldown', `${dcFix(r.bat, 2)} ÷ ${dcFix(1 + r.iasEff, 2)} = ${dcFix(r.cooldown, 2)} s`);

  out.innerHTML = head + wc3
    + (warn ? `<div class="dc-warn">${warn}</div>` : '')
    + block('Raw output', 'no armor, no evasion', raw)
    + block('Against the target', 'type, armor, evasion', vs)
    + (dot ? block('Damage over time', 'not in the DPS above', dot) : '')
    + block('Green damage', '', greenBody)
    + block('Attack speed', '', speed)
    + (r.notes.length ? block('Notes', '', `<ul class="dc-notes">${r.notes.map(t => `<li>${esc(t)}</li>`).join('')}</ul>`) : '')
    + `<details class="dc-assume"${assumeOpen ? ' open' : ''}><summary>How this is worked out</summary><ul>${
        DC_ASSUMPTIONS.map(t => `<li>${t}</li>`).join('')}</ul></details>`;
  out.scrollTop = keepScroll;
}

function dcBind(root) {
  if (dc.bound) return;
  dc.bound = true;

  root.addEventListener('input', e => {
    const t = e.target;
    if (t.id === 'dc-level') {
      dc.level = dcClamp(+t.value, 1, DC_LEVEL_MAX);
      document.getElementById('dc-level-val').textContent = dc.level;
      dc.attrBonus = Math.min(dc.attrBonus, dcAamkMax());
      dcUpdateTome('aamk');
      dcRenderOwn();
      dcUpdate();
    } else if (t.id === 'dc-pick-search') {
      dcRenderPickList();
    } else if (t.matches('input.dc-num[data-dc]')) {
      dcSetPath(t.dataset.dc, dcReadNumber(t));
      dcUpdate();
    }
  });

  root.addEventListener('change', e => {
    const t = e.target;
    if (t.id === 'dc-hero') {
      dcSetHero(t.value);
      dcRenderHeroHead();
      dcRenderOwn();
      dcUpdate();
      return;
    }
    if (t.id === 'dc-pick-attack') { dcRenderPickList(); return; }
    if (t.id === 'dc-level' || t.id === 'dc-pick-search') return;
    if (t.dataset.dcOwn != null) {
      const idx = +t.dataset.dcOwn;
      (dc.own[idx] = dc.own[idx] || { on: false, rank: 0 }).on = t.checked;
      dcRenderOwn();
      dcUpdate();
      const el = root.querySelector(`[data-dc-own="${idx}"]`);
      if (el) el.focus();
      return;
    }
    if (t.dataset.dcOwnRank != null) {
      const idx = +t.dataset.dcOwnRank;
      (dc.own[idx] = dc.own[idx] || { on: true, rank: 0 }).rank = +t.value || 0;
      dcRenderOwn();
      dcUpdate();
      const el = root.querySelector(`[data-dc-own-rank="${idx}"]`);
      if (el) el.focus();
      return;
    }
    if (t.dataset.dc) {
      let v;
      if (t.type === 'checkbox') v = t.checked;
      else if (t.type === 'radio') { if (!t.checked) return; v = t.value; }
      else if (t.type === 'number') { v = dcReadNumber(t); t.value = v; }
      else v = +t.value || 0;
      dcSetPath(t.dataset.dc, v);
      dcUpdate();
    }
  });

  root.addEventListener('click', e => {
    const t = e.target;
    const rm = t.closest('[data-dc-remove]');
    if (rm) {
      e.stopPropagation();
      const i = +rm.dataset.dcRemove;
      dc.slots[i] = null;
      if (dc.pickSlot === i) dcClosePicker(false);
      dcRenderSlots();
      dcUpdate();
      const el = root.querySelector(`[data-dc-slot="${i}"]`);
      if (el) el.focus();
      return;
    }
    const tier = t.closest('[data-dc-tier]');
    if (tier) {
      e.stopPropagation();
      const i = +tier.dataset.dcTier, s = dc.slots[i], it = s && dcItem(s.id);
      if (!it) return;
      // ×1 … ×max, then back to ×1. On a switched-off item the badge changes
      // the tier it comes back at and the item stays off.
      const max = it.upgrade_tiers || 1;
      if (s.tier === 0) s.lastTier = (s.lastTier || 1) % max + 1;
      else s.tier = s.tier % max + 1;
      dcRenderSlots();
      dcUpdate();
      return;
    }
    const pick = t.closest('[data-dc-pick]');
    if (pick) {
      const i = dc.pickSlot;
      if (i == null) return;
      dc.slots[i] = { id: pick.dataset.dcPick, tier: 1 };
      dcClosePicker(false);
      dcUpdate();
      const el = root.querySelector(`[data-dc-slot="${i}"]`);
      if (el) el.focus();
      return;
    }
    const slot = t.closest('[data-dc-slot]');
    if (slot) {
      const i = +slot.dataset.dcSlot;
      if (dc.pickSlot === i) dcClosePicker(true);
      else if (dc.slots[i]) {
        // A filled slot switches on and off; right-click or Enter changes it.
        if (dc.pickSlot != null) dcClosePicker(false);
        dcToggleSlot(i);
        dcRenderSlots();
        dcUpdate();
        const el = root.querySelector(`[data-dc-slot="${i}"]`);
        if (el) el.focus();
      } else dcOpenPicker(i);
      return;
    }
    const tb = t.closest('[data-dc-tome]');
    if (tb) {
      const [k, d] = tb.dataset.dcTome.split(':');
      if (k === 'aamk') dc.attrBonus = dcClamp(dc.attrBonus + +d, 0, dcAamkMax());
      else dc.tomes[k] = dcClamp((dc.tomes[k] || 0) + +d, 0, 99);
      dcUpdateTome(k);
      dcUpdate();
    }
  });

  root.addEventListener('keydown', e => {
    const t = e.target;
    if (e.key === 'Escape' && dc.pickSlot != null) {
      e.preventDefault();
      dcClosePicker(true);
      return;
    }
    if (t.id === 'dc-pick-search' && e.key === 'Enter') {
      e.preventDefault();
      const first = root.querySelector('#dc-pick-list [data-dc-pick]');
      if (first) first.click();
      return;
    }
    if (e.key === 'Enter' && t.matches('[data-dc-slot].filled')) {
      e.preventDefault();
      const i = +t.dataset.dcSlot;
      if (dc.pickSlot === i) dcClosePicker(true);
      else dcOpenPicker(i);
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && t.matches('[data-dc-slot], [data-dc-pick]')) {
      e.preventDefault();
      t.click();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && t.matches('[data-dc-slot].filled')) {
      e.preventDefault();
      const x = t.querySelector('[data-dc-remove]');
      if (x) x.click();
    }
  });

  // Right-click on a filled slot opens the picker to change the item.
  root.addEventListener('contextmenu', e => {
    const slot = e.target.closest('[data-dc-slot].filled');
    if (!slot) return;
    e.preventDefault();
    const i = +slot.dataset.dcSlot;
    if (dc.pickSlot === i) dcClosePicker(true);
    else dcOpenPicker(i);
  });

  // A click anywhere else closes the picker.
  document.addEventListener('click', e => {
    if (dc.pickSlot == null) return;
    const t = e.target;
    if (!t.isConnected) return;
    if (t.closest('.dc-picker') || t.closest('[data-dc-slot]')) return;
    dcClosePicker(false);
  });
}

// ─── INIT ──────────────────────────────────────────────────────────────────────
// Scroll work is batched to one pass per frame: the shop bar's marker, and the
// pinned name strip of a hero sheet opened in the grid.
let scrollQueued = false;
function onScroll() {
  spy();
  const p = document.querySelector('#hero-list .inline-detail');
  if (p) {
    const h = p.querySelector('.detail-header');
    p.classList.toggle('is-stuck', !!h && h.getBoundingClientRect().bottom < headerH() + 6);
  }
}
window.addEventListener('scroll', () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => { scrollQueued = false; onScroll(); });
}, { passive: true });
window.addEventListener('resize', () => { jumpVar(); onScroll(); fitLevels(); });
// A sheet drawn before the web fonts arrive was measured in the fallback font.
if (document.fonts) document.fonts.ready.then(fitLevels);

// Crossing the roster layout's width rebuilds the hero tab in the other shape
// and keeps whichever hero was open.
rail.mq.addEventListener('change', () => {
  const keep = openId.heroes;
  rerenderHeroes();
  if (keep && curTab === 'heroes') openEntry('heroes', keep);
});

document.addEventListener('click', e => {
  const t = e.target;
  if (!t.closest) return;
  const row = t.closest('.roster-table tbody tr');
  if (row) return showHeroDetail(row.dataset.id, document.querySelector(`#hero-list .rail-tile[data-id="${row.dataset.id}"]`));
  const sort = t.closest('.roster-table th button');
  if (sort) {
    const k = sort.dataset.sort;
    // highest first, then lowest first, then back to the roster's own order
    if (rail.sort !== k) { rail.sort = k; rail.dir = -1; }
    else if (rail.dir < 0) rail.dir = 1;
    else rail.sort = null;
    rail.rows();
    const again = document.querySelector(`.roster-table th button[data-sort="${k}"]`);
    if (again) again.focus({ preventScroll: true });
    return;
  }
  if (t.closest('.pane-back')) return rail.roster(true);
  if (t.closest('.panel-close')) return closePanel();
  const copy = t.closest('.panel-copy');
  if (copy) return copyLink(copy);
  const arrow = t.closest('.jump-arrow');
  if (arrow) {
    const r = arrow.parentElement.firstElementChild;
    r.scrollBy({ left: +arrow.dataset.dir * Math.max(160, r.clientWidth * 0.6), behavior: 'smooth' });
    return;
  }
  const jump = t.closest('.jump-btn');
  if (jump) {
    const g = jump.closest('.jump-bar').nextElementSibling.querySelectorAll('.merc-group')[+jump.dataset.i];
    if (g) g.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

document.addEventListener('input', e => {
  if (e.target.id !== 'roster-slider') return;
  rail.level = +e.target.value;
  document.getElementById('roster-lv').textContent = rail.level;
  rail.rows();
});

// Escape closes the panel open in the current tab.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (!DETAIL[curTab] || !openId[curTab]) return;
  e.preventDefault();
  closePanel();
});

find.mount();
showTab(parseRoute(location.hash).tab);
loadData();
