/* Sprachbefehl: gesprochenen Satz in Beleg-Felder zerlegen.
   Erkennung über die Spracherkennung des Browsers (Safari/Chrome),
   ersatzweise über das Diktat-Mikrofon der Tastatur. */

const Voice = (() => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
  const WEEKDAYS = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];

  /* ---------- Zahlwörter ("dreiundzwanzig" → 23) ---------- */
  const UNITS = { ein: 1, eins: 1, eine: 1, zwei: 2, zwo: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9 };
  const TEENS = { zehn: 10, elf: 11, zwölf: 12, dreizehn: 13, vierzehn: 14, fünfzehn: 15, sechzehn: 16, siebzehn: 17, achtzehn: 18, neunzehn: 19 };
  const TENS = { zwanzig: 20, dreißig: 30, dreissig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90 };

  function under100(w) {
    if (w === '') return 0;
    if (w in UNITS) return UNITS[w];
    if (w in TEENS) return TEENS[w];
    if (w in TENS) return TENS[w];
    const m = w.match(/^(.+?)und(.+)$/);
    return m && m[1] in UNITS && m[2] in TENS ? UNITS[m[1]] + TENS[m[2]] : null;
  }
  function under1000(w) {
    const i = w.indexOf('hundert');
    if (i < 0) return under100(w);
    const h = i === 0 ? 1 : UNITS[w.slice(0, i)];
    const r = under100(w.slice(i + 7));
    return h && r !== null ? h * 100 + r : null;
  }
  function wordToNumber(w) {
    const i = w.indexOf('tausend');
    if (i < 0) return under1000(w);
    const t = i === 0 ? 1 : under1000(w.slice(0, i));
    const r = under1000(w.slice(i + 7));
    return t && r !== null ? t * 1000 + r : null;
  }

  function normalize(text) {
    const toks = String(text).replace(/€/g, ' Euro ').split(/(\s+)/);
    for (let i = 0; i < toks.length; i++) {
      const w = toks[i].toLowerCase().replace(/[.,!?;:]+$/, '');
      if (!/^[a-zäöüß]+$/.test(w) || w === 'und') continue;
      if (/^(ein|eine|einen|einem|einer)$/.test(w) && !/^euro/i.test(toks[i + 2] || '')) continue;
      const n = wordToNumber(w);
      if (n) toks[i] = String(n) + toks[i].slice(w.length);
    }
    return toks.join('')
      .replace(/(\d)\s*komma\s*(\d)/gi, '$1,$2')
      .replace(/\s+/g, ' ').trim();
  }

  /* ---------- Hilfen ---------- */
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function take(state, re) {
    const m = state.text.match(re);
    if (m) state.text = (state.text.slice(0, m.index) + ' ' + state.text.slice(m.index + m[0].length)).replace(/\s+/g, ' ');
    return m;
  }

  function dateFrom(day, month, year, now) {
    let y = year ? +year : now.getFullYear();
    if (y < 100) y += 2000;
    const d = new Date(y, month - 1, day, 12);
    if (d.getMonth() !== month - 1) return null;
    if (!year && d > now) d.setFullYear(y - 1);
    return iso(d);
  }

  const CAT_HINTS = [
    [/\b(getankt|tanken|tankstelle|sprit|benzin|diesel|parken|parkhaus|parkticket|maut|werkstatt|reifen|autowäsche|waschanlage)\b/i, 'tanken'],
    [/\b(eingekauft|einkauf|supermarkt|lebensmittel|bäcker|bäckerei|metzger|wochenmarkt)\b/i, 'lebensmittel'],
    [/\b(essen|gegessen|mittagessen|abendessen|frühstück|restaurant|kaffee|café|bewirtung|lieferando|pizza)\b/i, 'bewirtung'],
    [/\b(zug|bahn|bahnticket|fahrkarte|taxi|flug|übernachtung|hotel|mietwagen)\b/i, 'reise'],
    [/\b(apotheke|arzt|zahnarzt|medikament\w*|rezept|brille)\b/i, 'gesundheit'],
    [/\b(büro|toner|druckerpapier|papier|briefmarken|porto|schreibwaren)\b/i, 'buero'],
    [/\b(baumarkt|handwerker|reparatur|garten|strom|gas|wasser|müll)\b/i, 'haus'],
  ];
  const FILLER = /\b(ich|wir|habe|hab|haben|hat|heute|für|bei|beim|am|im|in|der|die|das|den|dem|des|ein|eine|einen|einem|und|euro|cent|ct|ausgegeben|bezahlt|gezahlt|gekauft|eingekauft|getankt|gegessen|beleg|ausgabe|neuer?n?|kategorie|an|auf|vom|von|zu|zum|zur|mit|was|wurde|insgesamt|kostet|gekostet|kosten|betrag|datum|händler|bitte|so|also|ähm|äh|ok|okay)\b/gi;
  const STOP = /\s(?:am|für|gestern|vorgestern|heute|euro|und|mit|kategorie|steuer\w*|notiz|\d)(?:\s|$|[.,])/i;

  /* ---------- Satz zerlegen ---------- */
  function parse(raw, { people = [], categories = [], brands = [], guessCategory } = {}) {
    const now = new Date();
    const st = { text: ' ' + normalize(raw) + ' ' };
    const out = { amount: 0, date: '', owner: '', category: '', vendor: '', note: '', tax: false };
    const catIds = new Set(categories.map((c) => c.id));

    // Notiz: alles nach "Notiz"
    const n = take(st, /\b(?:notiz|bemerkung|anmerkung)\s*:?\s*(.+)$/i);
    if (n) out.note = cap(n[1].trim().replace(/[.\s]+$/, ''));

    // Steuer
    if (take(st, /\b(?:für\s+die\s+steuer(?:erklärung)?|steuerlich\s+absetzbar|steuerlich|absetzbar|steuer(?:beleg|erklärung)?)\b/i)) out.tax = true;

    // Betrag
    const AMOUNT = [
      [/(\d{1,5})[,.](\d{1,2})\s*euro\b/i, (m) => +m[1] + +m[2].padEnd(2, '0') / 100],
      [/(\d{1,5})\s*euro\s*(?:und\s*)?(\d{1,2})(?:\s*(?:cent|ct)\b)?(?!\s*[.\d])/i, (m) => +m[1] + +m[2] / 100],
      [/(\d{1,5}),(\d{1,2})(?!\d)/, (m) => +m[1] + +m[2].padEnd(2, '0') / 100],
      [/(\d{1,5})\s*euro\b/i, (m) => +m[1]],
      [/(\d{1,3})\s*(?:cent|ct)\b/i, (m) => +m[1] / 100],
    ];
    for (const [re, val] of AMOUNT) {
      const m = take(st, re);
      if (m) { out.amount = Math.round(val(m) * 100) / 100; break; }
    }

    // Datum
    let m;
    if ((m = take(st, /\b(vorgestern|gestern|heute)\b/i))) {
      const d = new Date(now); d.setDate(d.getDate() - { heute: 0, gestern: 1, vorgestern: 2 }[m[1].toLowerCase()]);
      out.date = iso(d);
    } else if ((m = take(st, new RegExp(`\\b(?:am\\s+)?(\\d{1,2})\\.?\\s*(${MONTHS.join('|')})(?:\\s+(\\d{4}))?\\b`, 'i')))) {
      out.date = dateFrom(+m[1], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[3], now) || '';
    } else if ((m = take(st, /\b(?:am\s+)?(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{2,4}))?/))) {
      out.date = dateFrom(+m[1], +m[2], m[3], now) || '';
    } else if ((m = take(st, new RegExp(`\\b(?:am\\s+)?(letzte[nm]?\\s+|vergangene[nm]?\\s+)?(${WEEKDAYS.join('|')})\\b`, 'i')))) {
      let diff = (now.getDay() - WEEKDAYS.indexOf(m[2].toLowerCase()) + 7) % 7;
      if (diff === 0 && m[1]) diff = 7;
      const d = new Date(now); d.setDate(d.getDate() - diff);
      out.date = iso(d);
    }

    // Person / Firma
    let best = null;
    for (const p of people) {
      if (!p.name) continue;
      const re = new RegExp(`(?:\\b(?:für|von)\\s+)?(?<![\\wäöüß])${esc(p.name)}(?:'?s)?(?![\\wäöüß])`, 'i');
      const hit = st.text.match(re);
      if (hit && (!best || hit.index < best.index)) best = { id: p.id, re, index: hit.index };
    }
    if (best) { out.owner = best.id; take(st, best.re); }

    // Kategorie ausdrücklich genannt ("Kategorie Reisen")
    const catWords = categories.flatMap((c) => c.name.split(/[\s&,/]+/).filter((w) => w.length >= 3).map((w) => [w.toLowerCase(), c.id]));
    if ((m = take(st, /\bkategorie\s+([a-zäöüß]+)/i))) {
      const w = m[1].toLowerCase();
      const hit = catWords.find(([cw]) => cw === w || cw.startsWith(w) || w.startsWith(cw));
      if (hit) out.category = hit[1];
    }

    // Händler: bekannte Marke, sonst "bei/beim/von … ", sonst der Rest
    const brand = brands.find((b) => new RegExp(`(?<![\\wäöüß])${esc(b)}(?![\\wäöüß])`, b.length <= 3 ? '' : 'i').test(st.text));
    if (brand && !/^(restaurant|ristorante|pizzeria|gasthaus|bistro|café|cafe|hotel|apotheke|praxis|optik|versicherung)$/i.test(brand)) {
      out.vendor = brand;
    } else if ((m = st.text.match(/\b(?:bei|beim|vom|von|im|in der|an der|auf dem)\s+([^,.;]+)/i))) {
      let v = m[1];
      const stop = v.search(STOP);
      if (stop >= 0) v = v.slice(0, stop);
      v = v.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
      if (v.length >= 2) out.vendor = v.split(' ').slice(0, 4).map(cap).join(' ');
    }
    if (!out.vendor) {
      const rest = st.text.replace(/[\d.,;:!?€-]+/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
      const kept = rest.split(' ').filter((w) => w.length >= 2);
      if (kept.length) out.vendor = kept.slice(0, 4).map(cap).join(' ').slice(0, 40);
    }

    // Kategorie erraten
    if (!out.category) {
      const all = normalize(raw);
      let c = guessCategory ? guessCategory(all, out.vendor) : null;
      if (!c) c = (CAT_HINTS.find(([re]) => re.test(all)) || [])[1];
      if (c) out.category = c;
    }
    if (out.category && !catIds.has(out.category)) out.category = '';
    return out;
  }

  /* ---------- Spracherkennung ---------- */
  function listen({ onInterim, onEnd, onError }) {
    const rec = new SR();
    rec.lang = 'de-DE';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let last = '';
    let failed = false;
    rec.onresult = (e) => {
      last = Array.from(e.results).map((r) => r[0].transcript).join(' ').replace(/\s+/g, ' ').trim();
      onInterim?.(last);
    };
    rec.onerror = (e) => { if (e.error !== 'aborted') { failed = true; onError?.(e.error); } };
    rec.onend = () => onEnd?.(last, failed);
    rec.start();
    return rec;
  }

  return { supported: Boolean(SR), parse, listen, normalize };
})();
