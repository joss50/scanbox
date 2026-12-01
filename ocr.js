/* Texterkennung auf dem Gerät (Tesseract.js, deutsch).
   Nur das Programm und die Sprachdaten werden einmalig geladen und danach
   im Browser zwischengespeichert – die Belegbilder verlassen das Gerät nicht. */

const OCR = (() => {
  const LIB = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  let workerPromise = null;
  let progressCb = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (window.Tesseract) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Texterkennung konnte nicht geladen werden (offline?)'));
      document.head.appendChild(s);
    });
  }

  function getWorker() {
    if (!workerPromise) {
      workerPromise = (async () => {
        await loadScript(LIB);
        return Tesseract.createWorker('deu', 1, {
          logger: (m) => { if (progressCb && m.status) progressCb(m); },
        });
      })().catch((e) => { workerPromise = null; throw e; });
    }
    return workerPromise;
  }

  // Aufträge nacheinander abarbeiten (ein Worker)
  let queue = Promise.resolve();
  function recognize(dataUrl, onProgress) {
    const job = queue.then(async () => {
      progressCb = onProgress;
      const worker = await getWorker();
      const { data } = await worker.recognize(dataUrl);
      progressCb = null;
      return data.text || '';
    });
    queue = job.catch(() => {});
    return job;
  }

  /* ---------- Auswertung ---------- */

  const AMOUNT_RE = /(?<![\d,.])(\d{1,3}(?:[.\s]\d{3})+,\d{2}|\d{1,6}[,.]\s?\d{2})(?![\d])/g;
  const toNumber = (s) => {
    s = s.replace(/\s/g, '');
    if (/,\d{2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    return parseFloat(s);
  };
  const amountsIn = (line) => [...line.matchAll(AMOUNT_RE)].map((m) => toNumber(m[1])).filter((n) => n > 0 && n < 100000);

  const TOTAL_KEYS = [
    /\b(zu\s*zahlen|zahlbetrag|endbetrag|gesamtbetrag|rechnungsbetrag)\b/i,
    /\b(summe|gesamt|total|betrag\s*eur|eur\s*gesamt)\b/i,
    /\b(ec[- ]?karte|girocard|kartenzahlung|visa|mastercard|maestro|bar)\b/i,
  ];
  const IGNORE = /(mwst|ust|netto|steuer|rückgeld|ruckgeld|zurück|gegeben|rabatt|pfand|bonus|punkte)/i;

  function findTotal(lines) {
    for (const key of TOTAL_KEYS) {
      for (let i = 0; i < lines.length; i++) {
        if (!key.test(lines[i]) || IGNORE.test(lines[i])) continue;
        let a = amountsIn(lines[i]);
        if (!a.length && lines[i + 1] && !IGNORE.test(lines[i + 1])) a = amountsIn(lines[i + 1]);
        if (a.length) return a[a.length - 1];
      }
    }
    // Fallback: größter Betrag (ohne Steuer-/Rückgeldzeilen)
    const all = lines.filter((l) => !IGNORE.test(l)).flatMap(amountsIn).filter((n) => n < 10000);
    return all.length ? Math.max(...all) : null;
  }

  function findDate(text) {
    const now = new Date();
    const cands = [];
    for (const m of text.matchAll(/\b(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4}|\d{2})\b/g)) {
      let [, d, mo, y] = m;
      y = y.length === 2 ? 2000 + +y : +y;
      cands.push([y, +mo, +d]);
    }
    for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) cands.push([+m[1], +m[2], +m[3]]);
    for (const [y, mo, d] of cands) {
      if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
      const dt = new Date(y, mo - 1, d);
      if (dt.getMonth() !== mo - 1) continue;
      if (dt > new Date(now.getTime() + 86400000)) continue;
      if (now.getFullYear() - y > 10) continue;
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  }

  const BRANDS = [
    ['Aral', 'tanken'], ['Shell', 'tanken'], ['Esso', 'tanken'], ['JET', 'tanken'], ['TotalEnergies', 'tanken'],
    ['Avia', 'tanken'], ['OMV', 'tanken'], ['Agip', 'tanken'], ['Westfalen', 'tanken'],
    ['Edeka', 'lebensmittel'], ['Rewe', 'lebensmittel'], ['Aldi', 'lebensmittel'], ['Lidl', 'lebensmittel'], ['Penny', 'lebensmittel'],
    ['Netto Marken', 'lebensmittel'], ['Kaufland', 'lebensmittel'], ['Norma', 'lebensmittel'], ['Globus', 'lebensmittel'], ['Tegut', 'lebensmittel'],
    ['dm-drogerie', 'sonstiges'], ['Rossmann', 'sonstiges'],
    ['McDonald', 'bewirtung'], ['Burger King', 'bewirtung'], ['Starbucks', 'bewirtung'], ['Restaurant', 'bewirtung'],
    ['Ristorante', 'bewirtung'], ['Pizzeria', 'bewirtung'], ['Gasthaus', 'bewirtung'], ['Bistro', 'bewirtung'], ['Café', 'bewirtung'], ['Cafe', 'bewirtung'],
    ['Hotel', 'reise'], ['Deutsche Bahn', 'reise'], ['DB Fernverkehr', 'reise'], ['Lufthansa', 'reise'], ['Eurowings', 'reise'], ['Sixt', 'reise'], ['Europcar', 'reise'],
    ['Apotheke', 'gesundheit'], ['Praxis', 'gesundheit'], ['Optik', 'gesundheit'], ['Fielmann', 'gesundheit'],
    ['OBI', 'haus'], ['Bauhaus', 'haus'], ['Hornbach', 'haus'], ['Toom', 'haus'], ['Hagebau', 'haus'], ['IKEA', 'haus'],
    ['Staples', 'buero'], ['McPaper', 'buero'], ['Media Markt', 'buero'], ['MediaMarkt', 'buero'], ['Saturn', 'buero'], ['Amazon', 'buero'],
    ['Versicherung', 'versicherung'], ['Allianz', 'versicherung'], ['HUK', 'versicherung'], ['ERGO', 'versicherung'],
    ['Telekom', 'versicherung'], ['Vodafone', 'versicherung'], ['O2', 'versicherung'], ['1&1', 'versicherung'],
    ['Stadtwerke', 'haus'], ['E.ON', 'haus'], ['EnBW', 'haus'], ['Vattenfall', 'haus'],
  ];
  const CAT_WORDS = [
    [/(diesel|super\s?e?10|super\s?95|benzin|zapfs|liter|tankstelle|waschstra|autowäsche|parkhaus|parken)/i, 'tanken'],
    [/(übernacht|zimmer|hotel|bahnticket|fahrkarte|flug|boarding|mietwagen|taxi)/i, 'reise'],
    [/(bewirtung|trinkgeld|speisen|getränke|tisch\s?\d|bedienung|kellner)/i, 'bewirtung'],
    [/(rezept|apothek|arzneimittel|zuzahlung|arzt|zahnarzt)/i, 'gesundheit'],
    [/(papier|toner|drucker|büro|ordner|kugelschreiber)/i, 'buero'],
    [/(handwerker|montage|arbeitsstunde|material|baumarkt)/i, 'haus'],
    [/(police|beitrag|versicherungsschein)/i, 'versicherung'],
    [/(lebensmittel|obst|gemüse|milch|brot|backwaren|leergut)/i, 'lebensmittel'],
  ];
  const NOT_VENDOR = /(www\.|http|\btel\b\.?|\bfax\b|str\.|straße|strasse|platz\s|\b\d{5}\b|kasse|bon[- ]?nr|beleg|quittung|rechnung|ust-?id|steuer|filiale|willkommen|danke|datum|uhrzeit|^\W+$)/i;

  const titleCase = (t) => (t === t.toUpperCase() ? t.toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase()) : t);

  function findVendor(lines) {
    const GENERIC = /^(restaurant|ristorante|pizzeria|gasthaus|bistro|café|cafe|hotel|apotheke|praxis|optik|versicherung)$/i;
    const head = lines.slice(0, 12);
    for (const [name] of BRANDS) {
      const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, name.length <= 3 ? '' : 'i');
      const line = head.find((l) => re.test(l));
      if (!line) continue;
      if (!GENERIC.test(name)) return name;
      const full = line.replace(/[^\wäöüÄÖÜß&'.\- ]/g, '').trim();
      return full.length > name.length && full.length <= 40 ? titleCase(full) : name;
    }
    for (const l of lines.slice(0, 8)) {
      const letters = (l.match(/[a-zäöüß]/gi) || []).length;
      if (letters < 3 || letters < l.length * 0.5 || NOT_VENDOR.test(l)) continue;
      const clean = l.replace(/[^\wäöüÄÖÜß&'.\- ]/g, '').trim();
      if (clean.length < 3) continue;
      return titleCase(clean);
    }
    return null;
  }

  function guessCategory(text, vendor) {
    if (vendor) {
      const v = vendor.toLowerCase();
      const b = BRANDS.find(([n]) => n.toLowerCase() === v) || BRANDS.find(([n]) => v.split(/\s+/).includes(n.toLowerCase()));
      if (b) return b[1];
    }
    for (const [re, cat] of CAT_WORDS) if (re.test(text)) return cat;
    return null;
  }

  function analyze(text) {
    const lines = text.split(/\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const vendor = findVendor(lines);
    return {
      amount: findTotal(lines),
      date: findDate(text),
      vendor,
      category: guessCategory(text, vendor),
    };
  }

  return { recognize, analyze, guessCategory, brands: () => BRANDS.map((b) => b[0]), warmUp: () => getWorker().catch(() => {}) };
})();
