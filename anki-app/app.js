'use strict';

// ======================= storage (IndexedDB) =======================
const DB = (() => {
  let db;
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return {
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('flashcards', 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore('decks', { keyPath: 'id' });
          d.createObjectStore('notetypes', { keyPath: 'id' });
          d.createObjectStore('notes', { keyPath: 'id' });
          d.createObjectStore('cards', { keyPath: 'id' });
          d.createObjectStore('media', { keyPath: 'name' });
          d.createObjectStore('revlog', { keyPath: 'id', autoIncrement: true }).createIndex('t', 't');
          d.createObjectStore('kv');
        };
        r.onsuccess = () => { db = r.result; res(); };
        r.onerror = () => rej(r.error);
      });
    },
    getAll: store => req(db.transaction(store).objectStore(store).getAll()),
    get: (store, key) => req(db.transaction(store).objectStore(store).get(key)),
    range: (store, index, range) => req(db.transaction(store).objectStore(store).index(index).getAll(range)),
    // fn(stores) may issue puts/deletes; resolves when committed
    write(names, fn) {
      return new Promise((res, rej) => {
        const t = db.transaction(names, 'readwrite');
        const stores = Object.fromEntries([].concat(names).map(n => [n, t.objectStore(n)]));
        let result;
        t.oncomplete = () => res(result);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('Транзакция прервана'));
        result = fn(stores);
      });
    },
    kvGet: key => req(db.transaction('kv').objectStore('kv').get(key)),
    kvSet: (key, val) => DB.write('kv', s => { s.kv.put(val, key); }),
  };
})();

// ======================= state =======================
const DEFAULTS = {
  newPerDay: 20, revPerDay: 200, learnSteps: [1, 10], relearnSteps: [10],
  gradIvl: 1, easyIvl: 4, autoplay: true, hideIvl: false,
};
const S = {
  decks: new Map(), notetypes: new Map(), cards: new Map(), byNote: new Map(),
  notes: new Map(), media: new Map(), todayLog: [], settings: { ...DEFAULTS }, study: null,
};

// ======================= time helpers (day rolls over at 4:00) =======================
const MIN = 60000, DAY = 86400000, ROLLOVER = 4;
function dayStartOf(t) { const d = new Date(t - ROLLOVER * 3600000); d.setHours(ROLLOVER, 0, 0, 0); return d.getTime(); }
function addDays(t, n) { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); }
function todayKey(t = Date.now()) { const d = new Date(t - ROLLOVER * 3600000); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }

function fmtIvl(ms) {
  const m = ms / MIN;
  if (m < 1) return '<1 мин';
  if (m < 60) return Math.round(m) + ' мин';
  const h = m / 60;
  if (h < 24) return Math.round(h) + ' ч';
  const d = h / 24;
  if (d < 30) return Math.round(d) + ' д';
  const fmt1 = x => (Math.round(x * 10) / 10).toString().replace('.', ',');
  if (d < 365) return fmt1(d / 30) + ' мес';
  return fmt1(d / 365) + ' г';
}

// ======================= scheduler (SM-2, близко к Anki) =======================
// card: { id, nid, did, ord, pos, type:0 new|1 learn|2 review|3 relearn, due(ms), ivl(days), ease(‰), reps, lapses, step, introduced, bury, susp }
function seededFuzz(card, ivl) {
  if (ivl < 3) return ivl;
  const x = Math.sin(card.id % 100000 + card.reps * 7.13) * 10000;
  const r = x - Math.floor(x); // 0..1
  const span = ivl < 7 ? 1 : Math.max(2, Math.round(ivl * 0.05));
  return Math.max(1, Math.round(ivl - span + r * 2 * span));
}

function schedule(c, ease, now = Date.now()) {
  const st = S.settings;
  c = { ...c };
  const today = dayStartOf(now);
  const toReview = ivl => {
    ivl = Math.min(36500, Math.max(1, Math.round(ivl)));
    c.type = 2; c.ivl = ivl; c.step = 0; c.due = addDays(today, ivl);
  };
  const steps = (c.type === 3 ? st.relearnSteps : st.learnSteps);
  const stepsOr = steps.length ? steps : [1];
  c.reps = (c.reps || 0) + 1;

  if (c.type === 0) {
    c.type = 1; c.step = 0; c.ease = c.ease || 2500; c.ivl = 0; c.introduced = todayKey(now);
  }
  if (c.type === 1 || c.type === 3) {
    const relearn = c.type === 3;
    const cur = stepsOr[c.step] ?? stepsOr[0];
    if (ease === 1) { c.step = 0; c.due = now + stepsOr[0] * MIN; }
    else if (ease === 2) {
      const next = stepsOr[c.step + 1];
      const delay = c.step === 0 && next ? (cur + next) / 2 : Math.min(cur * 1.5, cur + 1440);
      c.due = now + delay * MIN;
    } else if (ease === 3) {
      if (c.step + 1 < steps.length) { c.step++; c.due = now + steps[c.step] * MIN; }
      else toReview(relearn ? c.ivl : st.gradIvl);
    } else {
      toReview(relearn ? c.ivl + 1 : st.easyIvl);
    }
    return c;
  }
  // review
  const overdue = Math.max(0, Math.round((today - c.due) / DAY));
  const ef = c.ease / 1000;
  if (ease === 1) {
    c.lapses = (c.lapses || 0) + 1;
    c.ease = Math.max(1300, c.ease - 200);
    c.ivl = 1; // после ошибки интервал начинается заново
    if (st.relearnSteps.length) { c.type = 3; c.step = 0; c.due = now + st.relearnSteps[0] * MIN; }
    else toReview(c.ivl);
    return c;
  }
  const hard = Math.max(c.ivl + 1, c.ivl * 1.2);
  const good = Math.max(hard + 1, (c.ivl + overdue / 2) * ef);
  const easy = Math.max(good + 1, (c.ivl + overdue) * ef * 1.3);
  if (ease === 2) { c.ease = Math.max(1300, c.ease - 150); toReview(seededFuzz(c, hard)); }
  else if (ease === 3) toReview(seededFuzz(c, good));
  else { c.ease += 150; toReview(seededFuzz(c, easy)); }
  return c;
}

// ======================= queues & counts =======================
const LEARN_AHEAD = 20 * MIN;

function deckTree(rootId) {
  const root = S.decks.get(rootId);
  const ids = new Set([rootId]);
  if (root) for (const d of S.decks.values()) if (d.name.startsWith(root.name + '::')) ids.add(d.id);
  return ids;
}

function gather(dids, now = Date.now()) {
  const tk = todayKey(now);
  const endDay = addDays(dayStartOf(now), 1);
  let learnNow = [], learnSoon = [], learnLater = 0, revs = [], news = [], newToday = 0;
  for (const c of S.cards.values()) {
    if (!dids.has(c.did)) continue;
    if (c.introduced === tk) newToday++;
    if (c.susp || c.bury === tk) continue;
    if (c.type === 1 || c.type === 3) {
      if (c.due <= now) learnNow.push(c);
      else if (c.due <= now + LEARN_AHEAD) learnSoon.push(c);
      else if (c.due < endDay) learnLater++;
    } else if (c.type === 2) { if (c.due <= now) revs.push(c); }
    else if (c.type === 0) news.push(c);
  }
  const revToday = S.todayLog.filter(e => e.kind === 1 && dids.has(e.did)).length;
  const newLeft = Math.max(0, S.settings.newPerDay - newToday);
  const revLeft = Math.max(0, S.settings.revPerDay - revToday);
  return {
    learnNow, learnSoon, revs, news, newLeft, revLeft,
    counts: {
      n: Math.min(newLeft, news.length),
      l: learnNow.length + learnSoon.length + learnLater,
      r: Math.min(revLeft, revs.length),
    },
  };
}

function pickNext(dids, excludeId) {
  const g = gather(dids);
  const byDue = (a, b) => a.due - b.due;
  const notEx = c => c.id !== excludeId;
  g.learnNow.sort(byDue);
  const ln = g.learnNow.find(notEx) || g.learnNow[0];
  if (ln) return { card: ln, g };
  const revAvail = Math.min(g.revLeft, g.revs.length);
  const newAvail = Math.min(g.newLeft, g.news.length);
  if (revAvail || newAvail) {
    const takeNew = newAvail && (!revAvail || Math.random() < newAvail / (newAvail + revAvail));
    if (takeNew) {
      g.news.sort((a, b) => a.pos - b.pos || a.nid - b.nid || a.ord - b.ord);
      return { card: g.news.find(notEx) || g.news[0], g };
    }
    g.revs.sort(byDue);
    return { card: g.revs.find(notEx) || g.revs[0], g };
  }
  g.learnSoon.sort(byDue);
  const ls = g.learnSoon.find(notEx) || g.learnSoon[0];
  return { card: ls || null, g };
}

// ======================= data loading =======================
async function loadAll() {
  const [decks, nts, cards, settings] = await Promise.all([
    DB.getAll('decks'), DB.getAll('notetypes'), DB.getAll('cards'), DB.kvGet('settings'),
  ]);
  S.decks = new Map(decks.map(d => [d.id, d]));
  S.notetypes = new Map(nts.map(n => [n.id, n]));
  S.cards = new Map(cards.map(c => [c.id, c]));
  S.byNote = new Map();
  for (const c of cards) {
    if (!S.byNote.has(c.nid)) S.byNote.set(c.nid, []);
    S.byNote.get(c.nid).push(c.id);
  }
  S.settings = { ...DEFAULTS, ...(settings || {}) };
  S.todayLog = await DB.range('revlog', 't', IDBKeyRange.lowerBound(dayStartOf(Date.now())));
}

async function getNote(id) {
  if (S.notes.has(id)) return S.notes.get(id);
  const n = await DB.get('notes', id);
  if (n) S.notes.set(id, n);
  return n;
}

async function mediaUrl(name) {
  if (S.media.has(name)) return S.media.get(name);
  let rec = await DB.get('media', name);
  if (!rec) { try { const dec = decodeURIComponent(name); if (dec !== name) rec = await DB.get('media', dec); } catch (e) { /* ignore */ } }
  const url = rec ? URL.createObjectURL(rec.blob) : null;
  S.media.set(name, url);
  return url;
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};
const mimeOf = name => MIME[(name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

// ======================= import =======================
async function importFile(file) {
  const progress = txt => { $('#progressText').textContent = txt; };
  showOverlay(true, 'Импорт…');
  try {
    const pkg = await Importer.parseFile(file, progress);
    progress(`Сохраняю ${pkg.cards.length} карточек…`);
    const usedDecks = new Set(pkg.cards.map(c => c.did));
    const deckById = new Map(pkg.decks.map(d => [d.id, d]));
    // keep parent decks of used decks
    const keepNames = new Set();
    for (const id of usedDecks) {
      const d = deckById.get(id);
      if (!d) continue;
      const parts = d.name.split('::');
      for (let i = 1; i <= parts.length; i++) keepNames.add(parts.slice(0, i).join('::'));
    }
    const decks = pkg.decks.filter(d => keepNames.has(d.name));
    // decks referenced by cards but missing in the deck table
    for (const id of usedDecks) if (!deckById.has(id)) decks.push({ id, name: file.name.replace(/\.[^.]+$/, '') });
    // existing decks with the same name keep their id (avoid duplicates across imports)
    const existingByName = new Map([...S.decks.values()].map(d => [d.name, d.id]));
    const remap = new Map();
    for (const d of decks) {
      const ex = existingByName.get(d.name);
      if (ex !== undefined && ex !== d.id) { remap.set(d.id, ex); d.id = ex; }
    }
    let added = 0, updated = 0;
    await DB.write(['decks', 'notetypes', 'notes', 'cards'], s => {
      for (const d of decks) s.decks.put({ id: d.id, name: d.name });
      for (const nt of pkg.notetypes) s.notetypes.put(nt);
      for (const n of pkg.notes) s.notes.put(n);
      for (const c of pkg.cards) {
        const did = remap.get(c.did) ?? c.did;
        const old = S.cards.get(c.id);
        if (old) { updated++; s.cards.put({ ...old, nid: c.nid, did, ord: c.ord, pos: c.pos }); }
        else { added++; s.cards.put({ id: c.id, nid: c.nid, did, ord: c.ord, pos: c.pos, type: 0, due: 0, ivl: 0, ease: 2500, reps: 0, lapses: 0, step: 0 }); }
      }
    });
    const list = pkg.media.list;
    const BATCH = 40;
    for (let i = 0; i < list.length; i += BATCH) {
      progress(`Медиафайлы: ${Math.min(i + BATCH, list.length)} из ${list.length}…`);
      const items = pkg.media.read(list.slice(i, i + BATCH));
      await DB.write('media', s => {
        for (const it of items) s.media.put({ name: it.name, blob: new Blob([it.data], { type: mimeOf(it.name) }) });
      });
    }
    S.notes.clear();
    for (const u of S.media.values()) if (u) URL.revokeObjectURL(u);
    S.media.clear();
    await loadAll();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    toast(`Готово: ${added} новых карточек` + (updated ? `, ${updated} обновлено` : '') + (list.length ? `, ${list.length} медиафайлов` : ''));
  } catch (e) {
    console.error(e);
    alert('Ошибка импорта: ' + (e.message || e));
  } finally {
    showOverlay(false);
    renderHome();
  }
}

// ======================= UI helpers =======================
const $ = sel => document.querySelector(sel);
function show(screen) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === screen));
  window.scrollTo(0, 0);
}
function showOverlay(on, text) {
  $('#progress').classList.toggle('on', on);
  if (text) $('#progressText').textContent = text;
}
let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text; t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2800);
}
function sheet(title, actions) {
  return new Promise(resolve => {
    const el = $('#sheet');
    el.querySelector('.sheet-title').textContent = title || '';
    const box = el.querySelector('.sheet-actions');
    box.innerHTML = '';
    actions.forEach(a => {
      const b = document.createElement('button');
      b.textContent = a.label;
      if (a.danger) b.classList.add('danger');
      b.onclick = () => { close(); resolve(a.value); };
      box.appendChild(b);
    });
    const close = () => el.classList.remove('on');
    el.querySelector('.sheet-cancel').onclick = () => { close(); resolve(null); };
    el.querySelector('.sheet-backdrop').onclick = () => { close(); resolve(null); };
    el.classList.add('on');
  });
}

// ======================= home =======================
function renderHome() {
  const list = $('#deckList');
  list.innerHTML = '';
  const decks = [...S.decks.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const cardDecks = new Set([...S.cards.values()].map(c => c.did));
  let shown = 0;
  for (const d of decks) {
    const tree = deckTree(d.id);
    if (![...tree].some(id => cardDecks.has(id))) continue;
    const depth = d.name.split('::').length - 1;
    const { counts } = gather(tree);
    const li = document.createElement('li');
    li.className = 'deck';
    li.style.setProperty('--depth', depth);
    li.innerHTML = `<button class="deck-main"><span class="deck-name"></span>
      <span class="deck-counts"><span class="c-new">${counts.n}</span><span class="c-learn">${counts.l}</span><span class="c-rev">${counts.r}</span></span></button>
      <button class="deck-more" aria-label="Действия">⋯</button>`;
    li.querySelector('.deck-name').textContent = d.name.split('::').pop();
    li.querySelector('.deck-main').onclick = () => startStudy(d.id);
    li.querySelector('.deck-more').onclick = () => deckMenu(d);
    list.appendChild(li);
    shown++;
  }
  $('#empty').style.display = shown ? 'none' : 'block';
  $('#legend').style.display = shown ? 'flex' : 'none';
  const n = S.todayLog.length;
  const secs = S.todayLog.reduce((a, e) => a + (e.taken || 0), 0) / 1000;
  $('#todayStats').textContent = n ? `Сегодня: ${n} ${plural(n, 'ответ', 'ответа', 'ответов')} за ${Math.max(1, Math.round(secs / 60))} мин` : '';
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

async function deckMenu(d) {
  const tree = deckTree(d.id);
  const cards = [...S.cards.values()].filter(c => tree.has(c.did));
  const total = cards.length, newC = cards.filter(c => c.type === 0).length;
  const act = await sheet(`${d.name}\n${total} карт., из них новых: ${newC}`, [
    { label: 'Учить', value: 'study' },
    { label: 'Учить всё заново (игнорировать расписание)', value: 'cram' },
    { label: 'Переименовать', value: 'rename' },
    { label: 'Сбросить прогресс', value: 'reset', danger: true },
    { label: 'Удалить колоду', value: 'delete', danger: true },
  ]);
  if (act === 'study') startStudy(d.id);
  if (act === 'cram') startStudy(d.id, true);
  if (act === 'rename') {
    const name = prompt('Новое название (вложенность через ::)', d.name);
    if (!name || name === d.name) return;
    await DB.write('decks', s => {
      for (const x of S.decks.values()) {
        if (x.id === d.id) s.decks.put({ ...x, name });
        else if (x.name.startsWith(d.name + '::')) s.decks.put({ ...x, name: name + x.name.slice(d.name.length) });
      }
    });
    await loadAll(); renderHome();
  }
  if (act === 'reset') {
    if (!confirm(`Сбросить прогресс по колоде «${d.name}»? Все карточки станут новыми.`)) return;
    await DB.write('cards', s => {
      for (const c of cards) s.cards.put({ id: c.id, nid: c.nid, did: c.did, ord: c.ord, pos: c.pos, type: 0, due: 0, ivl: 0, ease: 2500, reps: 0, lapses: 0, step: 0 });
    });
    await loadAll(); renderHome(); toast('Прогресс сброшен');
  }
  if (act === 'delete') {
    if (!confirm(`Удалить колоду «${d.name}» и ${total} карточек? Это нельзя отменить.`)) return;
    showOverlay(true, 'Удаляю…');
    const nids = new Set(cards.map(c => c.nid));
    const cids = new Set(cards.map(c => c.id));
    for (const c of S.cards.values()) if (!cids.has(c.id)) nids.delete(c.nid);
    await DB.write(['cards', 'notes', 'decks'], s => {
      for (const id of cids) s.cards.delete(id);
      for (const id of nids) s.notes.delete(id);
      for (const id of tree) s.decks.delete(id);
    });
    await cleanupMedia();
    await loadAll(); showOverlay(false); renderHome(); toast('Колода удалена');
  }
}

async function cleanupMedia() {
  // remove media files not referenced by any remaining note
  const [notes, media] = await Promise.all([DB.getAll('notes'), DB.getAll('media')]);
  if (!media.length) return;
  const text = notes.map(n => n.flds.join(' ')).join('\n') + [...S.notetypes.values()].map(nt => nt.css + nt.tmpls.map(t => t.q + t.a).join('')).join('');
  const unused = media.filter(m => !text.includes(m.name)).map(m => m.name);
  if (unused.length) await DB.write('media', s => { for (const n of unused) s.media.delete(n); });
}

// ======================= study =======================
const host = () => $('#cardHost');
let shadow;
const CARD_BASE_CSS = `
  :host { display:block; }
  .card { font-family: -apple-system, system-ui, "Helvetica Neue", Arial, sans-serif; font-size: 22px; text-align: center;
          color: var(--card-fg, #000); background: transparent; padding: 24px 18px 40px; min-height: 100%; box-sizing: border-box;
          overflow-wrap: anywhere; line-height: 1.4; }
  img { max-width: 100%; height: auto; }
  hr#answer, hr { border: none; border-top: 1px solid var(--sep, #ccc); margin: 18px 0; }
  .cloze { font-weight: bold; color: #0a84ff; }
  .replay-btn { display:inline-flex; align-items:center; justify-content:center; width:44px; height:44px; border-radius:22px;
          background: rgba(10,132,255,.12); color:#0a84ff; text-decoration:none; font-size:18px; margin:4px; vertical-align:middle; }
  .typeans-wrap { margin-top: 16px; }
  input.typeans { font-size: 20px; width: 90%; max-width: 420px; padding: 10px 12px; border-radius: 10px; border: 1px solid #8e8e93;
          background: var(--input-bg, #fff); color: inherit; box-sizing: border-box; text-align:center; }
  #typeans { font-family: ui-monospace, Menlo, monospace; margin-top: 12px; }
  .typeGood { background: rgba(52,199,89,.3); padding: 2px 4px; border-radius: 4px; }
  .typeBad { background: rgba(255,59,48,.3); padding: 2px 4px; border-radius: 4px; }
  .typeMissed { background: rgba(142,142,147,.3); padding: 2px 4px; border-radius: 4px; }
  .typearrow { opacity:.6 }
  a.hint { color: #0a84ff; }
  table { margin: 0 auto; border-collapse: collapse; }
`;
const CARD_DARK_CSS = `
  .card { color: #f2f2f7 !important; background-color: transparent !important; }
  :host { --input-bg: #1c1c1e; --sep: #48484a; }
  .cloze { color: #64d2ff; }
`;

function isDark() { return window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches; }

async function startStudy(deckId, cram = false) {
  const dids = deckTree(deckId);
  S.study = { deckId, dids, card: null, answerShown: false, undo: [], cram, cramQueue: null, shownAt: 0, html: null };
  if (cram) {
    const list = [...S.cards.values()].filter(c => dids.has(c.did) && !c.susp);
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    S.study.cramQueue = list.map(c => c.id);
  }
  $('#studyTitle').textContent = (S.decks.get(deckId)?.name || '').split('::').pop();
  show('study');
  await nextCard();
}

function updateCounts(g, current) {
  const el = $('#counts');
  if (S.study.cram) { el.innerHTML = `<span class="c-new">${S.study.cramQueue.length + (current ? 1 : 0)}</span>`; return; }
  const c = g.counts;
  const t = current ? (current.type === 0 ? 'n' : current.type === 2 ? 'r' : 'l') : '';
  el.innerHTML = `<span class="c-new ${t === 'n' ? 'cur' : ''}">${c.n}</span><span class="c-learn ${t === 'l' ? 'cur' : ''}">${c.l}</span><span class="c-rev ${t === 'r' ? 'cur' : ''}">${c.r}</span>`;
}

let waitTimer = null;
async function nextCard(excludeId) {
  clearTimeout(waitTimer);
  const st = S.study;
  let card, g;
  if (st.cram) {
    const id = st.cramQueue.shift();
    card = id !== undefined ? S.cards.get(id) : null;
  } else {
    ({ card, g } = pickNext(st.dids, excludeId));
  }
  st.card = card;
  st.answerShown = false;
  if (!st.cram) updateCounts(g, card);
  else updateCounts(null, card);
  $('#btnUndo').disabled = !st.undo.length;
  if (!card) return showDone(g);
  $('#done').classList.remove('on');
  host().style.display = '';
  const note = await getNote(card.nid);
  const nt = note && S.notetypes.get(note.mid);
  if (!note) { // orphan card
    await DB.write('cards', s => s.cards.delete(card.id));
    S.cards.delete(card.id);
    return nextCard();
  }
  const deckName = S.decks.get(card.did)?.name || '';
  st.ctx = { note, nt, deckName };
  st.html = Render.card(note, nt, card, deckName, '');
  await paint(st.html.q, nt);
  st.qSounds = Render.soundRefs(st.html.q);
  if (S.settings.autoplay) playSounds(st.qSounds);
  $('#btnShow').style.display = '';
  $('#ratings').classList.remove('on');
  st.shownAt = Date.now();
  const inp = shadow.querySelector('input.typeans');
  if (inp) {
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); showAnswer(); } });
  }
}

function showDone(g) {
  host().style.display = 'none';
  $('#btnShow').style.display = 'none';
  $('#ratings').classList.remove('on');
  const done = $('#done');
  done.classList.add('on');
  let extra = '';
  if (g) {
    const later = [...S.cards.values()].filter(c => S.study.dids.has(c.did) && (c.type === 1 || c.type === 3) && !c.susp && c.due < addDays(dayStartOf(Date.now()), 1));
    if (later.length) {
      const next = Math.min(...later.map(c => c.due));
      extra = `<p>Ещё ${later.length} ${plural(later.length, 'карточка', 'карточки', 'карточек')} в изучении — следующая через ${fmtIvl(next - Date.now())}.</p>`;
      waitTimer = setTimeout(() => { if ($('#study').classList.contains('active') && !S.study.card) nextCard(); }, Math.max(5000, next - LEARN_AHEAD - Date.now() + 1000));
    }
    const newLeftInDeck = g.news.length;
    if (!g.counts.n && newLeftInDeck && g.newLeft === 0) extra += `<p>Дневной лимит новых карточек исчерпан (ещё ${newLeftInDeck} ждут). Лимит можно изменить в настройках.</p>`;
  }
  done.querySelector('.done-extra').innerHTML = extra;
}

async function paint(html, nt) {
  if (!shadow) shadow = host().attachShadow({ mode: 'open' });
  const tpl = document.createElement('template');
  tpl.innerHTML = Render.replaceSounds(html);
  tpl.content.querySelectorAll('script').forEach(s => s.remove());
  // resolve local media
  const jobs = [];
  tpl.content.querySelectorAll('img[src], audio[src], video[src], source[src]').forEach(el => {
    const src = el.getAttribute('src');
    if (!src || /^(https?:|data:|blob:)/i.test(src)) return;
    jobs.push(mediaUrl(src).then(u => { if (u) el.setAttribute('src', u); }));
  });
  await Promise.all(jobs);
  const style = document.createElement('style');
  let css = CARD_BASE_CSS + '\n' + (nt ? nt.css : '');
  // fonts referenced by url("_font.ttf") in note CSS
  const fontRefs = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map(m => m[1]).filter(u => !/^(https?:|data:|blob:)/i.test(u));
  for (const f of fontRefs) { const u = await mediaUrl(f); if (u) css = css.split(f).join(u); }
  if (isDark()) css += CARD_DARK_CSS;
  style.textContent = css.replace(/(^|[\s,}])(html|body)(?=[\s,{.#:\[])/g, '$1.card');
  const wrap = document.createElement('div');
  wrap.className = 'card' + (isDark() ? ' nightMode night_mode' : '');
  wrap.appendChild(tpl.content);
  shadow.replaceChildren(style, wrap);
  // CSS rules like ".card { font-family: ... }" also apply to the wrapper
  host().scrollTop = 0;
  window.scrollTo(0, 0);
}

async function showAnswer() {
  const st = S.study;
  if (!st.card || st.answerShown) return;
  st.answerShown = true;
  const inp = shadow && shadow.querySelector('input.typeans');
  if (st.html.hasType) st.html = Render.card(st.ctx.note, st.ctx.nt, st.card, st.ctx.deckName, inp ? inp.value : '');
  await paint(st.html.a, st.ctx.nt);
  const hr = shadow.querySelector('hr#answer');
  if (hr && hr.getBoundingClientRect().top > window.innerHeight * 0.6) hr.scrollIntoView({ block: 'start' });
  if (S.settings.autoplay) {
    const q = [...st.qSounds];
    const aSounds = Render.soundRefs(st.html.a).filter(s => { const i = q.indexOf(s); if (i >= 0) { q.splice(i, 1); return false; } return true; });
    playSounds(aSounds);
  }
  $('#btnShow').style.display = 'none';
  const now = Date.now();
  [1, 2, 3, 4].forEach(e => {
    const b = $(`#ratings [data-ease="${e}"] .ivl`);
    if (st.cram) { b.textContent = ''; return; }
    const nc = schedule(st.card, e, now);
    b.textContent = S.settings.hideIvl ? '' : fmtIvl(nc.type === 2 ? nc.ivl * DAY : nc.due - now);
  });
  $('#ratings').classList.add('on');
}

async function answer(ease) {
  const st = S.study;
  if (!st.card || !st.answerShown) return;
  const old = st.card;
  const now = Date.now();
  if (st.cram) {
    if (ease === 1) st.cramQueue.splice(Math.min(st.cramQueue.length, 3 + Math.floor(Math.random() * 3)), 0, old.id);
    st.undo.push({ cram: true, id: old.id, ease });
    return nextCard();
  }
  const nc = schedule(old, ease, now);
  // bury siblings (new & review) until tomorrow
  const tk = todayKey(now);
  const sibs = (S.byNote.get(old.nid) || []).map(id => S.cards.get(id)).filter(c => c && c.id !== old.id && (c.type === 0 || c.type === 2) && c.bury !== tk);
  const changed = [nc, ...sibs.map(c => ({ ...c, bury: tk }))];
  const log = { cid: old.id, did: old.did, t: now, ease, kind: old.type === 0 ? 0 : old.type === 2 ? 1 : 2, ivl: nc.ivl, taken: Math.min(60000, now - st.shownAt) };
  const logId = await DB.write(['cards', 'revlog'], s => {
    for (const c of changed) s.cards.put(c);
    const r = s.revlog.add(log);
    let id; r.onsuccess = () => { id = r.result; };
    return { get id() { return id; } };
  });
  log.id = logId.id;
  for (const c of changed) S.cards.set(c.id, c);
  S.todayLog.push(log);
  st.undo.push({ before: [old, ...sibs], logId: log.id });
  if (st.undo.length > 30) st.undo.shift();
  nextCard(old.id);
}

async function undo() {
  const st = S.study;
  const u = st.undo.pop();
  if (!u) return;
  if (u.cram) {
    if (st.card) st.cramQueue.unshift(st.card.id);
    if (u.ease === 1) { const i = st.cramQueue.indexOf(u.id, 1); if (i > 0) st.cramQueue.splice(i, 1); }
    st.cramQueue.unshift(u.id);
    return nextCard();
  }
  await DB.write(['cards', 'revlog'], s => {
    for (const c of u.before) s.cards.put(c);
    s.revlog.delete(u.logId);
  });
  for (const c of u.before) S.cards.set(c.id, c);
  S.todayLog = S.todayLog.filter(e => e.id !== u.logId);
  // show the restored card again
  const restored = u.before[0];
  const keep = st.undo;
  st.card = restored;
  await showSpecific(restored);
  st.undo = keep;
  toast('Ответ отменён');
}

async function showSpecific(card) {
  // render a given card (used for undo)
  const st = S.study;
  const note = await getNote(card.nid);
  const nt = note && S.notetypes.get(note.mid);
  const deckName = S.decks.get(card.did)?.name || '';
  st.card = card; st.answerShown = false;
  st.ctx = { note, nt, deckName };
  st.html = Render.card(note, nt, card, deckName, '');
  $('#done').classList.remove('on');
  host().style.display = '';
  await paint(st.html.q, nt);
  st.qSounds = Render.soundRefs(st.html.q);
  $('#btnShow').style.display = '';
  $('#ratings').classList.remove('on');
  $('#btnUndo').disabled = !st.undo.length;
  st.shownAt = Date.now();
  updateCounts(gather(st.dids), card);
}

async function studyMenu() {
  const st = S.study;
  if (!st.card) return;
  const act = await sheet('Карточка', [
    { label: 'Отложить до завтра', value: 'bury' },
    { label: 'Приостановить (не показывать)', value: 'suspend', danger: true },
  ]);
  if (!act || st.cram) { if (act) toast('В режиме повторения всего это недоступно'); return; }
  const c = { ...st.card };
  if (act === 'bury') c.bury = todayKey();
  if (act === 'suspend') c.susp = true;
  await DB.write('cards', s => s.cards.put(c));
  S.cards.set(c.id, c);
  st.undo.push({ before: [st.card], logId: -1 });
  toast(act === 'bury' ? 'Отложено до завтра' : 'Карточка приостановлена');
  nextCard();
}

// ======================= audio =======================
let audioEl = null;
let playToken = 0;
async function playSounds(names) {
  const token = ++playToken;
  if (audioEl) { audioEl.pause(); }
  for (const n of names) {
    if (token !== playToken) return;
    const url = await mediaUrl(n);
    if (!url) continue;
    audioEl = audioEl || new Audio();
    audioEl.src = url;
    try {
      await audioEl.play();
      await new Promise(res => { audioEl.onended = res; audioEl.onerror = res; audioEl.onpause = res; });
    } catch (e) { return; }
  }
}

// ======================= settings =======================
function renderSettings() {
  const st = S.settings;
  $('#setNew').value = st.newPerDay;
  $('#setRev').value = st.revPerDay;
  $('#setSteps').value = st.learnSteps.join(' ');
  $('#setRelearn').value = st.relearnSteps.join(' ');
  $('#setGrad').value = st.gradIvl;
  $('#setEasy').value = st.easyIvl;
  $('#setAutoplay').checked = st.autoplay;
  $('#setHideIvl').checked = st.hideIvl;
  const total = S.cards.size;
  $('#storageInfo').textContent = `Карточек в приложении: ${total}`;
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(e => {
      $('#storageInfo').textContent = `Карточек в приложении: ${total}. Занято: ${(e.usage / 1048576).toFixed(1)} МБ`;
    });
  }
}
async function saveSettings() {
  const num = (v, d, min = 0) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= min ? n : d; };
  const steps = (v, d) => { const a = String(v).split(/[\s,;]+/).filter(Boolean).map(Number).filter(n => n > 0); return a.length ? a : d; };
  const st = S.settings;
  S.settings = {
    ...st,
    newPerDay: num($('#setNew').value, st.newPerDay),
    revPerDay: num($('#setRev').value, st.revPerDay),
    learnSteps: steps($('#setSteps').value, st.learnSteps),
    relearnSteps: String($('#setRelearn').value).trim() === '' ? [] : steps($('#setRelearn').value, st.relearnSteps),
    gradIvl: num($('#setGrad').value, st.gradIvl, 1),
    easyIvl: num($('#setEasy').value, st.easyIvl, 1),
    autoplay: $('#setAutoplay').checked,
    hideIvl: $('#setHideIvl').checked,
  };
  await DB.kvSet('settings', S.settings);
}

async function exportProgress() {
  const cards = {};
  for (const c of S.cards.values()) if (c.type !== 0 || c.susp) cards[c.id] = [c.type, c.due, c.ivl, c.ease, c.reps, c.lapses, c.step, c.introduced || '', c.susp ? 1 : 0];
  const data = JSON.stringify({ app: 'flashcards', version: 1, exported: new Date().toISOString(), settings: S.settings, cards });
  const blob = new Blob([data], { type: 'application/json' });
  const name = `progress-${new Date().toISOString().slice(0, 10)}.json`;
  const native = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.share;
  if (native) { // inside the iOS app: hand the file to the native share sheet
    native.postMessage({ name, data: btoa(unescape(encodeURIComponent(data))) });
    return;
  }
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
async function importProgress(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'flashcards') throw new Error('Это не файл прогресса');
    let n = 0;
    await DB.write('cards', s => {
      for (const [id, v] of Object.entries(data.cards)) {
        const c = S.cards.get(Number(id));
        if (!c) continue;
        const [type, due, ivl, ease, reps, lapses, step, introduced, susp] = v;
        s.cards.put({ ...c, type, due, ivl, ease, reps, lapses, step, introduced: introduced || undefined, susp: !!susp });
        n++;
      }
    });
    if (data.settings) { S.settings = { ...DEFAULTS, ...data.settings }; await DB.kvSet('settings', S.settings); }
    await loadAll(); renderSettings();
    toast(`Восстановлен прогресс ${n} карточек`);
  } catch (e) { alert('Не удалось восстановить: ' + e.message); }
}

// ======================= wiring =======================
function bind() {
  $('#fileInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importFile(f); });
  $('#btnSettings').onclick = () => { renderSettings(); show('settings'); };
  $('#btnSettingsBack').onclick = async () => { await saveSettings(); renderHome(); show('home'); };
  $('#settings').addEventListener('change', saveSettings);
  $('#btnExport').onclick = exportProgress;
  $('#progressInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importProgress(f); });
  $('#btnWipe').onclick = async () => {
    if (!confirm('Удалить ВСЕ колоды, карточки и прогресс?')) return;
    await DB.write(['decks', 'notetypes', 'notes', 'cards', 'media', 'revlog'], s => { for (const k in s) s[k].clear(); });
    await loadAll(); renderSettings(); toast('Все данные удалены');
  };
  $('#btnBack').onclick = () => { playToken++; if (audioEl) audioEl.pause(); clearTimeout(waitTimer); S.study = null; renderHome(); show('home'); };
  $('#btnDoneBack').onclick = () => $('#btnBack').onclick();
  $('#btnUndo').onclick = undo;
  $('#btnMore').onclick = studyMenu;
  $('#btnShow').onclick = showAnswer;
  $('#ratings').addEventListener('click', e => { const b = e.target.closest('[data-ease]'); if (b) answer(Number(b.dataset.ease)); });
  host().addEventListener('click', e => {
    const path = e.composedPath();
    const snd = path.find(el => el.dataset && el.dataset.snd);
    if (snd) { e.preventDefault(); playSounds([snd.dataset.snd]); return; }
    const hint = path.find(el => el.dataset && el.dataset.hint);
    if (hint) { e.preventDefault(); const b = shadow.getElementById(hint.dataset.hint); if (b) { b.style.display = 'block'; hint.style.display = 'none'; } return; }
    if (path.some(el => el.tagName && /^(INPUT|A|BUTTON|AUDIO|VIDEO|TEXTAREA|SELECT|DETAILS|SUMMARY)$/.test(el.tagName))) return;
    if (S.study && !S.study.answerShown) showAnswer();
  });
  document.addEventListener('keydown', e => {
    if (!S.study || !$('#study').classList.contains('active')) return;
    const inInput = e.composedPath().some(el => el.tagName === 'INPUT');
    if (inInput) return;
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!S.study.answerShown) showAnswer(); else answer(3); }
    else if (S.study.answerShown && '1234'.includes(e.key)) answer(Number(e.key));
    else if (e.key === 'z' || e.key === 'я') undo();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (S.study && S.study.card) paint(S.study.answerShown ? S.study.html.a : S.study.html.q, S.study.ctx.nt);
  });
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    S.todayLog = await DB.range('revlog', 't', IDBKeyRange.lowerBound(dayStartOf(Date.now())));
    if ($('#home').classList.contains('active')) renderHome();
  });
}

// Called by the iOS app when a deck is opened from Files, Telegram, Mail, etc. ("Открыть в Карточки").
window.importFromNative = async (url, name) => {
  try {
    if (S.study) $('#btnBack').onclick();
    show('home');
    const blob = await (await fetch(url)).blob();
    await importFile(new File([blob], name));
  } catch (e) { alert('Не удалось открыть файл: ' + (e.message || e)); }
};

async function main() {
  bind();
  try {
    await DB.open();
    await loadAll();
  } catch (e) {
    alert('Не удалось открыть хранилище: ' + e.message);
  }
  renderHome();
  const standalone = window.__NATIVE_APP__ || window.navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) $('#installHint').style.display = 'block';
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !window.__NATIVE_APP__) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  }
}
main();
