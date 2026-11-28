/* Visitenkarten: erkannten Text in Kontaktfelder zerlegen und als vCard ausgeben.
   Alles läuft auf dem Gerät. */

const Card = (() => {
  const COMPANY = /\b(gmbh|mbh|ag|kg|ohg|gbr|ug|e\.\s?k\.?|e\.\s?v\.?|se|ltd|inc|llc|corp|s\.?a\.?|b\.?v\.?|holding|gruppe|group|& co|und partner|partner(schaft)?|consulting|solutions|systems|services|technik|technologies|software|werke?|bank|versicherung|kanzlei|praxis|studio|agentur|verlag|hotel|autohaus|immobilien)\b/i;
  const POSITION = /\b(geschäftsführ\w*|inhaber\w*|gründer\w*|founder|owner|vorstand\w*|ceo|cto|cfo|coo|cmo|managing|director|direktor\w*|manager\w*|leiter\w*|leitung|head of|head|lead|teamlead|chef\w*|prokurist\w*|berater\w*|consultant|beratung|vertrieb\w*|sales|account|key account|verkauf\w*|einkauf\w*|marketing|ingenieur\w*|engineer|developer|entwickler\w*|architekt\w*|assistent\w*|assistant|referent\w*|sachbearbeit\w*|projekt\w*|project|spezialist\w*|specialist|officer|associate|partner\w*|steuerberater\w*|rechtsanwalt\w*|rechtsanwältin|anwalt|notar\w*|arzt|ärztin|meister\w*|dipl\.?[- ]?\w*|b\.?\s?sc\.?|m\.?\s?sc\.?|mba|kundenberat\w*|kundenbetreu\w*|service|support|innendienst|außendienst|gebietsleit\w*|niederlassungsleit\w*|bereichsleit\w*|abteilungsleit\w*)\b/i;
  const TITLE = /^(dr\.?|prof\.?|dipl\.?-?\w*\.?|ing\.?|mag\.?|herr|frau|mr\.?|mrs\.?|ms\.?)$/i;
  const STREET = /(str\.|straße|strasse|weg|platz|allee|gasse|ring|damm|ufer|chaussee|steig|markt|park|hof|berg|feld|garten|pfad|promenade|kai)\b.*\d|\b\d{1,4}\s?[a-z]?$/i;
  const ZIPCITY = /\b(?:D-|DE-|A-|CH-)?(\d{4,5})\s+([A-ZÄÖÜ][\wäöüß.\- ]{1,40})/;
  const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i;
  const WEB = /\b((?:https?:\/\/)?(?:www\.)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?:\/\S*)?|(?:https?:\/\/)[\w-]+(?:\.[\w-]+)+(?:\/\S*)?|[\w-]{2,}\.(?:de|com|net|org|eu|at|ch|info|biz|io|shop)\b(?:\/\S*)?)/i;
  const PHONE = /(\+?\(?\d[\d\s\/().\-–]{5,}\d)/;

  const clean = (s) => s.replace(/[|_~«»•·*]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Schreibweise der Karte behalten, nur aufräumen; Ziffernfolge separat zum Prüfen
  function normPhone(s) {
    const n = s.replace(/[–]/g, '-').replace(/\s*\(0\)\s*/g, ' ').replace(/\s+/g, ' ').replace(/^00/, '+').trim();
    return n.replace(/\D/g, '').length >= 6 ? n : null;
  }
  const isMobile = (num, label) =>
    /mobil|mobile|handy|cell|\bmob\b|\bm\b/i.test(label) || /^(\+491[5-7]|01[5-7])/.test(num.replace(/[^\d+]/g, ''));

  function parse(text) {
    const lines = text.split(/\n/).map(clean).filter((l) => l.length > 1);
    const out = { name: '', company: '', position: '', phone: '', mobile: '', email: '', web: '', street: '', zip: '', city: '' };
    const used = new Set();

    // E-Mail (OCR macht oft " @ " oder "(at)" daraus)
    lines.forEach((l, i) => {
      const t = l.replace(/\s*(@|\(at\)|\[at\])\s*/gi, '@').replace(/\s*\.\s*(?=[a-z]{2,}\b)/gi, '.');
      const m = t.match(EMAIL);
      if (m && !out.email) { out.email = m[0].toLowerCase(); used.add(i); }
    });

    // Web
    lines.forEach((l, i) => {
      if (out.web) return;
      const t = l.replace(EMAIL, ' ');
      const m = t.match(WEB);
      if (m) { out.web = m[1].replace(/^https?:\/\//i, '').replace(/[.,;]$/, '').toLowerCase(); if (!/@/.test(l)) used.add(i); }
    });

    // Telefon / Mobil (Fax überspringen)
    lines.forEach((l, i) => {
      if (/@/.test(l)) return;
      const parts = l.split(/(?=\b(?:tel|fon|phone|telefon|mobil|mobile|handy|fax|mob|cell|t|m|f)\b\.?\s*[:.]?\s*\+?\d)/i);
      parts.forEach((part) => {
        const m = part.match(PHONE);
        if (!m) return;
        const digits = m[1].replace(/\D/g, '');
        if (digits.length < 6 || digits.length > 16) return;
        if (/^\d{4,5}$/.test(m[1].trim())) return;
        const label = part.slice(0, m.index);
        if (/fax|\bf\b/i.test(label)) { used.add(i); return; }
        if (ZIPCITY.test(part) && digits.length <= 9 && !/tel|fon|mobil|handy|\+/i.test(part)) return;
        const num = normPhone(m[1]);
        if (!num) return;
        if (isMobile(num, label)) { if (!out.mobile) out.mobile = num; }
        else if (!out.phone) out.phone = num;
        used.add(i);
      });
    });

    // Adresse: Zeile mit PLZ + Ort, Straße davor oder in derselben Zeile
    for (let i = 0; i < lines.length; i++) {
      if (used.has(i)) continue;
      const m = lines[i].match(ZIPCITY);
      if (!m) continue;
      out.zip = m[1];
      out.city = m[2].replace(/[,.;]+$/, '').trim();
      used.add(i);
      const before = lines[i].slice(0, m.index).replace(/[,·|\-–]\s*$/, '').trim();
      if (before && /\d/.test(before)) out.street = before;
      else if (i > 0 && !used.has(i - 1) && STREET.test(lines[i - 1])) { out.street = lines[i - 1]; used.add(i - 1); }
      break;
    }
    if (!out.street) {
      const i = lines.findIndex((l, k) => !used.has(k) && /(str\.|straße|strasse|weg|platz|allee|gasse|ring|damm)\s*\d/i.test(l));
      if (i >= 0) { out.street = lines[i]; used.add(i); }
    }

    const rest = lines.map((l, i) => ({ l, i })).filter(({ i }) => !used.has(i));
    const letters = (s) => (s.match(/[a-zäöüß]/gi) || []).length;

    // Firma
    const comp = rest.find(({ l }) => COMPANY.test(l) && letters(l) >= 3);
    if (comp) { out.company = comp.l.replace(/[,;]+$/, ''); used.add(comp.i); }

    // Position
    const pos = rest.find(({ l, i }) => !used.has(i) && POSITION.test(l) && letters(l) >= 3 && l.length <= 60);
    if (pos) { out.position = pos.l; used.add(pos.i); }

    // Name: 2–4 Wörter, Großbuchstaben am Anfang, keine Ziffern; Treffer in der E-Mail zählen extra
    const local = (out.email.split('@')[0] || '').toLowerCase();
    let best = null;
    rest.forEach(({ l, i }) => {
      if (used.has(i) || /\d|@|www/i.test(l) || l.length > 40) return;
      const words = l.split(' ').filter(Boolean);
      const core = words.filter((w) => !TITLE.test(w));
      if (core.length < 2 || core.length > 3) return;
      if (!core.every((w) => /^[A-ZÄÖÜ][a-zäöüß'’\-]+\.?$|^[A-ZÄÖÜ][A-ZÄÖÜ'’\-]+$/.test(w))) return;
      let score = 1;
      const lw = core.map((w) => w.toLowerCase().replace(/[^a-zäöüß]/g, ''));
      const asc = (w) => w.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
      if (local && lw.some((w) => w.length > 2 && (local.includes(w) || local.includes(asc(w))))) score += 4;
      if (pos && Math.abs(pos.i - i) === 1) score += 2;
      if (words.length !== core.length) score += 2; // Dr., Prof. …
      if (!best || score > best.score) best = { l, i, score };
    });
    if (best) {
      out.name = best.l === best.l.toUpperCase() ? best.l.toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase()) : best.l;
      used.add(best.i);
    }

    // Firma notfalls aus der Domain ableiten
    if (!out.company) {
      const dom = (out.email.split('@')[1] || out.web.replace(/^www\./, '')).split('/')[0];
      const base = dom.split('.').slice(-2, -1)[0];
      const generic = /^(gmail|googlemail|web|gmx|t-online|yahoo|outlook|hotmail|icloud|me|mac|freenet|aol|posteo|mail)$/i;
      if (base && !generic.test(base)) out.company = base.charAt(0).toUpperCase() + base.slice(1);
    }
    return out;
  }

  /* ---------- vCard 3.0 ---------- */

  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');

  function fold(line) {
    // Zeilen über 75 Bytes umbrechen (RFC 2426)
    const enc = new TextEncoder();
    if (enc.encode(line).length <= 75) return line;
    const parts = [];
    let cur = '';
    for (const ch of line) {
      if (enc.encode(cur + ch).length > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; }
      cur += ch;
    }
    parts.push(cur);
    return parts.join('\r\n ');
  }

  function splitName(full) {
    const words = String(full || '').trim().split(/\s+/).filter(Boolean);
    const prefix = [];
    while (words.length > 1 && TITLE.test(words[0])) prefix.push(words.shift());
    const last = words.length > 1 ? words.pop() : '';
    return { prefix: prefix.join(' '), first: words.join(' '), last };
  }

  function toVCard(c) {
    const n = splitName(c.name);
    const note = [c.note, c.metAt ? `Kennengelernt am ${c.metAt.split('-').reverse().join('.')}` : ''].filter(Boolean).join('\n');
    const lines = ['BEGIN:VCARD', 'VERSION:3.0',
      `N:${esc(n.last)};${esc(n.first)};;${esc(n.prefix)};`,
      `FN:${esc(c.name || c.company || 'Kontakt')}`];
    if (c.company) lines.push(`ORG:${esc(c.company)}`);
    if (c.position) lines.push(`TITLE:${esc(c.position)}`);
    if (c.phone) lines.push(`TEL;TYPE=WORK,VOICE:${c.phone}`);
    if (c.mobile) lines.push(`TEL;TYPE=CELL,VOICE:${c.mobile}`);
    if (c.email) lines.push(`EMAIL;TYPE=INTERNET,WORK:${c.email}`);
    if (c.web) lines.push(`URL:${/^https?:/i.test(c.web) ? c.web : 'https://' + c.web}`);
    if (c.street || c.city || c.zip) lines.push(`ADR;TYPE=WORK:;;${esc(c.street)};${esc(c.city)};;${esc(c.zip)};`);
    if (note) lines.push(`NOTE:${esc(note)}`);
    lines.push('END:VCARD');
    return lines.map(fold).join('\r\n') + '\r\n';
  }

  return { parse, toVCard };
})();
