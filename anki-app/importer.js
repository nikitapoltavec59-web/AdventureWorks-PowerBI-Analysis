'use strict';
// Parsing of Anki packages (.apkg / .colpkg, old and new formats) and text files (CSV/TSV/TXT).
// Produces plain objects: { decks, notetypes, notes, cards, media: { list, read } }.

const Importer = (() => {
  const td = new TextDecoder();

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Не удалось загрузить ' + src));
      document.head.appendChild(s);
    });
  }

  let sqlPromise = null;
  function getSql() {
    if (!sqlPromise) {
      sqlPromise = (window.initSqlJs ? Promise.resolve() : loadScript('lib/sql-wasm.js'))
        .then(() => window.initSqlJs({ locateFile: f => 'lib/' + f }));
    }
    return sqlPromise;
  }
  async function getZstd() {
    if (!window.fzstd) await loadScript('lib/fzstd.js');
    return window.fzstd;
  }
  const isZstd = u8 => u8.length > 4 && u8[0] === 0x28 && u8[1] === 0xb5 && u8[2] === 0x2f && u8[3] === 0xfd;

  // ---- minimal protobuf reader ----
  function pb(u8) {
    const out = {};
    let i = 0;
    const varint = () => {
      let r = 0, mul = 1, b;
      do { b = u8[i++]; r += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80 && i < u8.length);
      return r;
    };
    while (i < u8.length) {
      const key = varint();
      const f = Math.floor(key / 8), wt = key % 8;
      let v;
      if (wt === 0) v = varint();
      else if (wt === 2) { const len = varint(); v = u8.subarray(i, i + len); i += len; }
      else if (wt === 1) { i += 8; continue; }
      else if (wt === 5) { i += 4; continue; }
      else break;
      (out[f] || (out[f] = [])).push(v);
    }
    return out;
  }
  const pbStr = (m, f) => (m[f] ? td.decode(m[f][0]) : '');
  const pbNum = (m, f) => (m[f] ? m[f][0] : 0);

  function rows(db, sql) {
    const res = db.exec(sql);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map(v => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
  }

  function listZip(u8) {
    const names = [];
    fflate.unzipSync(u8, { filter: f => { names.push(f.name); return false; } });
    return names;
  }
  function readZip(u8, wanted) {
    const set = new Set(wanted);
    return fflate.unzipSync(u8, { filter: f => set.has(f.name) });
  }

  async function parseApkg(buf, progress) {
    const u8 = new Uint8Array(buf);
    let names;
    try { names = listZip(u8); } catch (e) { throw new Error('Файл не похож на колоду Anki (.apkg)'); }
    const colName = ['collection.anki21b', 'collection.anki21', 'collection.anki2'].find(n => names.includes(n));
    if (!colName) throw new Error('В архиве нет коллекции Anki');

    progress('Читаю коллекцию…');
    const files = readZip(u8, [colName, 'media']);
    let colBytes = files[colName];
    if (isZstd(colBytes)) colBytes = (await getZstd()).decompress(colBytes);

    const SQL = await getSql();
    let db = new SQL.Database(colBytes);
    const tables = new Set(rows(db, "SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
    const modern = tables.has('notetypes');
    if (modern) {
      // Anki registers a custom "unicase" collation; sql.js can't, so strip it from the schema.
      db.run('PRAGMA writable_schema=ON');
      db.run("UPDATE sqlite_master SET sql=replace(sql,'COLLATE unicase','') WHERE sql LIKE '%unicase%'");
      db.run('PRAGMA writable_schema=OFF');
      const bytes = db.export();
      db.close();
      db = new SQL.Database(bytes);
    }

    const notetypes = [];
    const decks = [];
    if (modern) {
      const fields = rows(db, 'SELECT ntid, ord, name FROM fields');
      const tmpls = rows(db, 'SELECT ntid, ord, name, config FROM templates');
      for (const r of rows(db, 'SELECT id, name, config FROM notetypes')) {
        const cfg = pb(r.config);
        notetypes.push({
          id: r.id, name: r.name, kind: pbNum(cfg, 1), css: pbStr(cfg, 3),
          flds: fields.filter(f => f.ntid === r.id).sort((a, b) => a.ord - b.ord).map(f => f.name),
          tmpls: tmpls.filter(t => t.ntid === r.id).sort((a, b) => a.ord - b.ord).map(t => {
            const c = pb(t.config);
            return { name: t.name, q: pbStr(c, 1), a: pbStr(c, 2) };
          }),
        });
      }
      for (const r of rows(db, 'SELECT id, name FROM decks')) decks.push({ id: r.id, name: r.name.split('\x1f').join('::') });
    } else {
      const col = rows(db, 'SELECT models, decks FROM col')[0];
      for (const m of Object.values(JSON.parse(col.models))) {
        notetypes.push({
          id: Number(m.id), name: m.name, kind: m.type === 1 ? 1 : 0, css: m.css || '',
          flds: [...m.flds].sort((a, b) => a.ord - b.ord).map(f => f.name),
          tmpls: [...m.tmpls].sort((a, b) => a.ord - b.ord).map(t => ({ name: t.name, q: t.qfmt, a: t.afmt })),
        });
      }
      for (const d of Object.values(JSON.parse(col.decks))) decks.push({ id: Number(d.id), name: d.name });
    }

    const notes = rows(db, 'SELECT id, mid, flds, tags FROM notes').map(r => ({
      id: r.id, mid: r.mid, flds: String(r.flds).split('\x1f'), tags: String(r.tags || '').trim(),
    }));
    const cards = rows(db, 'SELECT id, nid, did, ord, type, due FROM cards').map(r => ({
      id: r.id, nid: r.nid, did: r.did, ord: r.ord, pos: r.type === 0 ? r.due : 1e9 + r.nid / 1e6,
    }));
    db.close();

    // ---- media ----
    let list = []; // [{zipName, name}]
    let mediaBytes = files.media;
    if (mediaBytes && mediaBytes.length) {
      if (isZstd(mediaBytes)) mediaBytes = (await getZstd()).decompress(mediaBytes);
      const txt = td.decode(mediaBytes);
      if (txt.trim().startsWith('{')) {
        list = Object.entries(JSON.parse(txt)).map(([k, v]) => ({ zipName: k, name: v }));
      } else {
        const m = pb(mediaBytes);
        (m[1] || []).forEach((entry, idx) => {
          const e = pb(entry);
          list.push({ zipName: String(e[255] ? e[255][0] : idx), name: pbStr(e, 1) });
        });
      }
    }
    const zstd = list.length ? await getZstd() : null;
    const media = {
      list,
      // Read a batch of media files; returns [{name, data}]
      read(batch) {
        const got = readZip(u8, batch.map(b => b.zipName));
        return batch.filter(b => got[b.zipName]).map(b => {
          let d = got[b.zipName];
          if (isZstd(d)) d = zstd.decompress(d);
          return { name: b.name, data: d };
        });
      },
    };

    return { decks, notetypes, notes, cards, media };
  }

  // ---- text import ----
  function hash53(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  }

  function parseDelimited(text, sep) {
    const out = [];
    let row = [], field = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
        } else field += ch;
      } else if (ch === '"' && field === '') inQ = true;
      else if (ch === sep) { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field); out.push(row); row = []; field = '';
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); out.push(row); }
    return out;
  }

  const TEXT_NOTETYPE_ID = 1000000000001;
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function parseText(text, fileName) {
    text = text.replace(/^\uFEFF/, '');
    const headers = {};
    const body = [];
    for (const line of text.split(/\r?\n/)) {
      const m = !body.length && line.match(/^#([a-z ]+):(.*)$/i);
      if (m) headers[m[1].trim().toLowerCase()] = m[2].trim();
      else body.push(line);
    }
    const bodyText = body.join('\n');
    const sepNames = { tab: '\t', semicolon: ';', comma: ',', space: ' ', pipe: '|', colon: ':' };
    let sep = headers.separator && (sepNames[headers.separator.toLowerCase()] || headers.separator);
    if (!sep) {
      const first = body.find(l => l.trim()) || '';
      sep = first.includes('\t') ? '\t' : first.includes(';') ? ';' : first.includes(',') ? ',' : '\t';
    }
    const html = headers.html ? headers.html.toLowerCase() !== 'false' : true;
    const skipCols = new Set();
    let tagsCol = -1;
    for (const k of ['deck column', 'notetype column', 'guid column']) if (headers[k]) skipCols.add(Number(headers[k]) - 1);
    if (headers['tags column']) { tagsCol = Number(headers['tags column']) - 1; skipCols.add(tagsCol); }

    const deckName = (headers.deck || fileName.replace(/\.[^.]+$/, '') || 'Колода').trim();
    const deckId = hash53('deck:' + deckName);
    const notes = [], cards = [];
    const seen = new Set();
    parseDelimited(bodyText, sep).forEach((r, idx) => {
      const cols = r.filter((_, i) => !skipCols.has(i)).map(c => c.trim());
      if (cols.length < 2 || (!cols[0] && !cols[1])) return;
      const fmt = s => (html ? s : esc(s).replace(/\n/g, '<br>'));
      const front = fmt(cols[0]);
      const back = cols.slice(1).filter(Boolean).map(fmt).join('<br>');
      let id = hash53(deckName + '\x1f' + cols[0]);
      while (seen.has(id)) id++;
      seen.add(id);
      notes.push({ id, mid: TEXT_NOTETYPE_ID, flds: [front, back], tags: tagsCol >= 0 ? (r[tagsCol] || '') : '' });
      cards.push({ id, nid: id, did: deckId, ord: 0, pos: idx });
    });
    if (!notes.length) throw new Error('Не нашёл ни одной карточки. Формат: «вопрос<TAB>ответ» или «вопрос;ответ» в каждой строке.');
    return {
      decks: [{ id: deckId, name: deckName }],
      notetypes: [{
        id: TEXT_NOTETYPE_ID, name: 'Простая', kind: 0, css: '',
        flds: ['Front', 'Back'], tmpls: [{ name: 'Карточка', q: '{{Front}}', a: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      }],
      notes, cards, media: { list: [], read: () => [] },
    };
  }

  async function parseFile(file, progress) {
    const lower = file.name.toLowerCase();
    if (/\.(txt|csv|tsv)$/.test(lower)) return parseText(await file.text(), file.name);
    progress('Открываю файл…');
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    if (head[0] === 0x50 && head[1] === 0x4b) return parseApkg(buf, progress);
    // Not a zip: try as text
    return parseText(new TextDecoder().decode(buf), file.name);
  }

  return { parseFile, parseText, parseDelimited };
})();
