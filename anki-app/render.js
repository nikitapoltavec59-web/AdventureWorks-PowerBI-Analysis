'use strict';
// Renders Anki card templates ({{Field}}, {{#Field}}…{{/Field}}, {{cloze:…}}, {{type:…}}, {{FrontSide}}, …).

const Render = (() => {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const stripHtml = s => {
    const d = document.createElement('div');
    d.innerHTML = String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<\/(div|p)>/gi, ' ');
    return (d.textContent || '').replace(/\s+/g, ' ').trim();
  };
  const isEmpty = s => !stripHtml(String(s).replace(/\[sound:[^\]]+\]/g, 'x')).length && !/<img|<audio|<video/i.test(s);

  const CLOZE_RE = /\{\{c(\d+)::([\s\S]*?)(?:::([^}]*?))?\}\}/g;

  function clozeNumbers(text) {
    const nums = new Set();
    for (const m of String(text).matchAll(CLOZE_RE)) nums.add(Number(m[1]));
    return nums;
  }

  function cloze(text, ord, answer) {
    return String(text).replace(CLOZE_RE, (_, n, body, hint) => {
      if (Number(n) !== ord) return body;
      if (answer) return `<span class="cloze">${body}</span>`;
      return `<span class="cloze">[${hint ? esc(hint) : '...'}]</span>`;
    });
  }
  function clozeOnly(text, ord) {
    const out = [];
    for (const m of String(text).matchAll(CLOZE_RE)) if (Number(m[1]) === ord) out.push(m[2]);
    return out.join(', ');
  }

  function furigana(s, mode) {
    return String(s).replace(/ ?([^ >\[]+?)\[(.+?)\]/g, (_, base, reading) => {
      if (reading.startsWith('sound:')) return _;
      if (mode === 'kanji') return base;
      if (mode === 'kana') return reading;
      return `<ruby><rb>${base}</rb><rt>${reading}</rt></ruby>`;
    });
  }

  let hintCounter = 0;
  function applyFilter(name, value, ctx, fieldName) {
    switch (name) {
      case 'text': return esc(stripHtml(value));
      case 'cloze': return ctx.clozeOrd ? cloze(value, ctx.clozeOrd, ctx.answer) : value;
      case 'cloze-only': return ctx.clozeOrd ? clozeOnly(value, ctx.clozeOrd) : value;
      case 'furigana': return furigana(value, 'furigana');
      case 'kana': return furigana(value, 'kana');
      case 'kanji': return furigana(value, 'kanji');
      case 'hint': {
        if (isEmpty(value)) return '';
        const id = 'hint' + (++hintCounter);
        return `<a class="hint" href="#" data-hint="${id}">${esc(fieldName)}</a><div id="${id}" class="hint-body" style="display:none">${value}</div>`;
      }
      default:
        if (name.startsWith('tts')) return '';
        return value;
    }
  }

  function typeCompare(expected, typed) {
    const exp = esc(expected);
    if (!typed) return `<div id="typeans"><span class="typeMissed">${exp}</span></div>`;
    if (typed.trim() === expected.trim()) return `<div id="typeans"><span class="typeGood">${exp}</span></div>`;
    return `<div id="typeans"><span class="typeBad">${esc(typed)}</span><br><span class="typearrow">↓</span><br><span class="typeGood">${exp}</span></div>`;
  }

  // ctx: { fields:{name:value}, clozeOrd, answer, frontSide, tags, deck, notetype, card, typeMode:'input'|'compare'|'none', typed }
  function render(tmpl, ctx) {
    let out = String(tmpl || '');
    // sections (repeat to handle nesting)
    const SEC = /\{\{([#^])\s*([^}]+?)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/g;
    for (let guard = 0; guard < 20 && SEC.test(out); guard++) {
      SEC.lastIndex = 0;
      out = out.replace(SEC, (_, kind, name, inner) => {
        let val = ctx.fields[name.trim()];
        const m = name.match(/^c(\d+)$/); // {{#c1}} style conditionals on cloze numbers
        let filled;
        if (m && val === undefined) filled = ctx.clozeOrd === Number(m[1]);
        else filled = val !== undefined && !isEmpty(val);
        return (kind === '#' ? filled : !filled) ? inner : '';
      });
    }
    out = out.replace(/\{\{([^{}]+?)\}\}/g, (whole, expr) => {
      expr = expr.trim();
      if (expr === 'FrontSide') return ctx.frontSide || '';
      const parts = expr.split(':');
      let field = parts.pop().trim();
      let filters = parts.map(p => p.trim());
      // a field name might contain ':'; prefer the longest suffix that matches a real field
      for (let i = 0; i < filters.length; i++) {
        const cand = [...filters.slice(i), field].join(':');
        if (cand in ctx.fields) { filters = filters.slice(0, i); field = cand; break; }
      }
      if (filters.includes('type')) {
        if (ctx.typeMode === 'none') return '';
        let expected = ctx.fields[field] ?? '';
        if (filters.includes('cloze') && ctx.clozeOrd) expected = clozeOnly(expected, ctx.clozeOrd);
        expected = stripHtml(expected);
        ctx.typeExpected = expected;
        if (ctx.typeMode === 'input') return '<div class="typeans-wrap"><input class="typeans" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="Введите ответ"></div>';
        return typeCompare(expected, ctx.typed || '');
      }
      let value;
      if (field in ctx.fields) value = ctx.fields[field];
      else if (field === 'Tags') value = esc(ctx.tags || '');
      else if (field === 'Deck') value = esc(ctx.deck || '');
      else if (field === 'Subdeck') value = esc((ctx.deck || '').split('::').pop());
      else if (field === 'Type') value = esc(ctx.notetype || '');
      else if (field === 'Card') value = esc(ctx.card || '');
      else if (field === 'CardFlag') value = '';
      else return '';
      for (let i = filters.length - 1; i >= 0; i--) value = applyFilter(filters[i], value, ctx, field);
      return value;
    });
    return out;
  }

  // Build question and answer HTML for a card.
  function card(note, nt, card, deckName, typed) {
    const fields = {};
    const fl = nt ? nt.flds : note.flds.map((_, i) => 'Field' + (i + 1));
    fl.forEach((n, i) => { fields[n] = note.flds[i] ?? ''; });
    let tmpl, clozeOrd = 0;
    if (!nt || !nt.tmpls.length) {
      tmpl = { name: 'Card', q: `{{${fl[0]}}}`, a: `{{FrontSide}}<hr id=answer>${fl.slice(1).map(f => `{{${f}}}`).join('<br>')}` };
    } else if (nt.kind === 1) {
      tmpl = nt.tmpls[0];
      clozeOrd = card.ord + 1;
    } else {
      tmpl = nt.tmpls[card.ord] || nt.tmpls[0];
    }
    const base = { fields, clozeOrd, tags: note.tags, deck: deckName, notetype: nt ? nt.name : '', card: tmpl.name };
    const qctx = { ...base, answer: false, typeMode: 'input' };
    const q = render(tmpl.q, qctx);
    const front = render(tmpl.q, { ...base, answer: false, typeMode: 'none' });
    const actx = { ...base, answer: true, typeMode: 'compare', typed, frontSide: front };
    const a = render(tmpl.a, actx);
    return { q, a, hasType: qctx.typeExpected !== undefined };
  }

  function soundRefs(html) {
    return [...String(html).matchAll(/\[sound:([^\]]+)\]/g)].map(m => m[1]);
  }
  function replaceSounds(html) {
    return String(html).replace(/\[sound:([^\]]+)\]/g, (_, f) => `<a class="replay-btn" href="#" data-snd="${esc(f)}" aria-label="Воспроизвести">▶</a>`);
  }

  return { card, render, cloze, clozeNumbers, stripHtml, esc, soundRefs, replaceSounds };
})();
