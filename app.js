/* Scanbox – Belege per Kamera erfassen, zuschneiden, Text erkennen,
   kategorisieren, Personen/Firmen zuordnen und wiederfinden.
   Alle Daten liegen lokal auf dem Gerät (IndexedDB). Sync siehe sync.js. */

const DB_NAME = 'beleg-tracker';
const DB_VERSION = 1;

const DEFAULT_CATEGORIES = [
  { id: 'tanken', name: 'Tanken & Auto', color: '#e8a33d' },
  { id: 'lebensmittel', name: 'Lebensmittel', color: '#9fc48a' },
  { id: 'bewirtung', name: 'Restaurant & Bewirtung', color: '#e0674a' },
  { id: 'buero', name: 'Büro & Material', color: '#86aedb' },
  { id: 'reise', name: 'Reisen & Hotel', color: '#b48ce0' },
  { id: 'haus', name: 'Haus & Handwerker', color: '#c9a36b' },
  { id: 'gesundheit', name: 'Gesundheit', color: '#6fd0c0' },
  { id: 'versicherung', name: 'Versicherung & Verträge', color: '#d4af37' },
  { id: 'sonstiges', name: 'Sonstiges', color: '#8f8a6e' },
];
const DEFAULT_PEOPLE = [
  { id: 'jens', name: 'Jens', color: '#d4af37' },
  { id: 'martina', name: 'Martina', color: '#e58fb0' },
  { id: 'franz', name: 'Franz', color: '#7fb6e8' },
  { id: 'toni', name: 'Toni', color: '#9fd18a' },
];

const $ = (id) => document.getElementById(id);
const eur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

let db;
let receipts = [];     // lebende Belege
let tombstones = [];   // gelöschte Belege (für den Sync)
let categories = [];
let categoriesUpdatedAt = 0;
let people = [];
let peopleUpdatedAt = 0;
let editing = null;
let listCatFilter = 'all';
let personFilter = 'all'; // gilt für Dashboard und Liste

/* ---------- IndexedDB ---------- */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('receipts')) d.createObjectStore('receipts', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    fn(t.objectStore(store));
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
const getAll = (store) => new Promise((resolve, reject) => {
  const r = db.transaction(store).objectStore(store).getAll();
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const put = (store, val) => tx(store, 'readwrite', (s) => s.put(val));
const del = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));

async function loadAll() {
  const all = await getAll('receipts');
  receipts = all.filter((r) => !r.deleted);
  tombstones = all.filter((r) => r.deleted);
  const meta = await getAll('meta');
  const cats = meta.find((m) => m.key === 'categories');
  categories = cats ? cats.value : DEFAULT_CATEGORIES.slice();
  categoriesUpdatedAt = cats?.updatedAt || 0;
  if (!cats) await put('meta', { key: 'categories', value: categories, updatedAt: 0 });
  const ppl = meta.find((m) => m.key === 'people');
  people = ppl ? ppl.value : DEFAULT_PEOPLE.slice();
  peopleUpdatedAt = ppl?.updatedAt || 0;
  if (!ppl) await put('meta', { key: 'people', value: people, updatedAt: 0 });
}
async function saveCategories() {
  categoriesUpdatedAt = Date.now();
  await put('meta', { key: 'categories', value: categories, updatedAt: categoriesUpdatedAt });
  Sync.schedule();
}
async function savePeople() {
  peopleUpdatedAt = Date.now();
  await put('meta', { key: 'people', value: people, updatedAt: peopleUpdatedAt });
  Sync.schedule();
}

/* ---------- Helpers ---------- */

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => localISO(new Date());
const catById = (id) => categories.find((c) => c.id === id) || { id, name: 'Ohne Kategorie', color: '#666' };
const personById = (id) => people.find((p) => p.id === id) || { id, name: 'Ohne Zuordnung', color: '#666' };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const fmtDate = (iso) => (iso ? dateFmt.format(new Date(iso + 'T12:00:00')) : '–');

function parseAmount(str) {
  if (!str) return 0;
  let s = String(str).replace(/[^\d,.-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : Math.round(n * 100) / 100;
}
const amountToInput = (n) => (n ? n.toFixed(2).replace('.', ',') : '');

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2400);
}

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

/* „Dokument-Filter“: Graustufen, Papier auf Weiß normalisieren, Schrift leicht kräftiger.
   Bewusst sanft – harte Schwellwerte zerstören feine Schrift. */
function applyDocFilter(canvas) {
  const ctx = canvas.getContext('2d');
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const p = data.data;
  const gray = new Uint8ClampedArray(p.length / 4);
  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < p.length; i += 4, j++) {
    gray[j] = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    hist[gray[j]]++;
  }
  let acc = 0, paper = 255; // Median der hellen Hälfte ~ Papierfarbe
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= gray.length * 0.5) { paper = v; break; } }
  const k = 255 / Math.max(1, paper);
  for (let i = 0, j = 0; i < p.length; i += 4, j++) {
    const v = 255 * Math.pow(Math.min(255, gray[j] * k) / 255, 1.6);
    p[i] = p[i + 1] = p[i + 2] = v;
  }
  ctx.putImageData(data, 0, 0);
}

/* Foto -> Zuschneiden (Ecken prüfen) -> Entzerren -> Filter -> JPEG */
async function capture(source) {
  const canvas = await Crop.toWorkCanvas(source);
  const quad = await Crop.editor(canvas, Crop.detect(canvas));
  if (!quad) return null;
  const out = Crop.warp(canvas, quad);
  const raw = out.toDataURL('image/jpeg', 0.85); // für die Texterkennung (ungefiltert)
  if ($('docFilter').checked) applyDocFilter(out);
  return { page: out.toDataURL('image/jpeg', 0.82), raw };
}

/* ---------- Zeitraum & Filter ---------- */

function buildPeriodOptions() {
  const sel = $('periodSelect');
  const now = new Date();
  const years = new Set(receipts.map((r) => (r.date || '').slice(0, 4)).filter(Boolean));
  const prev = sel.value || 'month';
  let html = `<option value="month">Dieser Monat</option>
              <option value="lastmonth">Letzter Monat</option>
              <option value="year">Dieses Jahr (${now.getFullYear()})</option>`;
  [...years].sort().reverse().forEach((y) => {
    if (y !== String(now.getFullYear())) html += `<option value="y-${y}">Jahr ${y}</option>`;
  });
  html += `<option value="all">Gesamter Zeitraum</option>`;
  sel.innerHTML = html;
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : 'month';
}

function inPeriod(r, period) {
  const d = r.date || '';
  const now = new Date();
  const ym = (dt) => localISO(dt).slice(0, 7);
  if (period === 'all') return true;
  if (period === 'month') return d.slice(0, 7) === ym(now);
  if (period === 'lastmonth') return d.slice(0, 7) === ym(new Date(now.getFullYear(), now.getMonth() - 1, 15));
  if (period === 'year') return d.slice(0, 4) === String(now.getFullYear());
  if (period.startsWith('y-')) return d.slice(0, 4) === period.slice(2);
  return true;
}

const matchesPerson = (r) => personFilter === 'all' ||
  (personFilter === '__none' ? !people.some((p) => p.id === r.owner) : r.owner === personFilter);

function renderPersonChips() {
  const opts = [{ id: 'all', name: 'Alle', color: 'var(--accent)' }, ...people];
  if (receipts.some((r) => !people.some((p) => p.id === r.owner))) opts.push({ id: '__none', name: 'Ohne Zuordnung', color: '#888' });
  if (!opts.some((o) => o.id === personFilter)) personFilter = 'all';
  const html = opts.map((p) => `<button class="pchip ${p.id === personFilter ? 'active' : ''}" data-p="${p.id}" style="--pc:${p.color}">${escapeHtml(p.name)}</button>`).join('');
  document.querySelectorAll('.person-chips').forEach((box) => {
    box.innerHTML = html;
    box.querySelectorAll('.pchip').forEach((b) => b.addEventListener('click', () => {
      personFilter = b.dataset.p;
      renderAll();
    }));
  });
}

/* ---------- Dashboard ---------- */

function statCard({ id, name, color, count, sum, total, max, kind }) {
  return `<button class="cat-card" data-kind="${kind}" data-id="${id}" ${count ? '' : 'style="opacity:.45"'}>
      <span class="cat-dot" style="background:${color}"></span>
      <span class="cat-name">${escapeHtml(name)}</span>
      <span class="cat-sum">${eur.format(sum)}</span>
      <span class="cat-meta">${plural(count, 'Beleg', 'Belege')}</span>
      <span class="cat-share">${total ? Math.round((sum / total) * 100) : 0} %</span>
      <span class="cat-bar"><span style="width:${(sum / max) * 100}%;background:${color}"></span></span>
    </button>`;
}

function renderDashboard() {
  const period = $('periodSelect').value;
  const inP = receipts.filter((r) => inPeriod(r, period));
  const rs = inP.filter(matchesPerson);
  const total = rs.reduce((s, r) => s + (r.amount || 0), 0);
  const who = personFilter === 'all' ? '' : ` · ${personFilter === '__none' ? 'Ohne Zuordnung' : personById(personFilter).name}`;
  $('totalLabel').textContent = `Summe im Zeitraum${who}`;
  $('totalSum').textContent = eur.format(total);
  $('totalCount').textContent = plural(rs.length, 'Beleg', 'Belege');

  if (!receipts.length) {
    $('peopleSection').classList.add('hidden');
    $('catHeading').classList.add('hidden');
    $('catCards').innerHTML = `<div class="empty">Noch keine Belege.<br>Tippe unten rechts auf <strong>＋</strong>, um den ersten Beleg mit der Kamera zu scannen.</div>`;
    return;
  }
  $('catHeading').classList.remove('hidden');

  // Übersicht nach Person (nur bei „Alle“)
  if (personFilter === 'all') {
    const pTotal = inP.reduce((s, r) => s + (r.amount || 0), 0);
    let pStats = people.map((p) => {
      const items = inP.filter((r) => r.owner === p.id);
      return { ...p, kind: 'person', count: items.length, sum: items.reduce((s, r) => s + (r.amount || 0), 0) };
    });
    const none = inP.filter((r) => !people.some((p) => p.id === r.owner));
    if (none.length) pStats.push({ id: '__none', name: 'Ohne Zuordnung', color: '#888', kind: 'person', count: none.length, sum: none.reduce((s, r) => s + r.amount, 0) });
    const pMax = Math.max(...pStats.map((s) => s.sum), 0.01);
    $('peopleCards').innerHTML = pStats.map((s) => statCard({ ...s, total: pTotal, max: pMax })).join('');
    $('peopleSection').classList.remove('hidden');
  } else {
    $('peopleSection').classList.add('hidden');
  }

  const stats = categories.map((c) => {
    const items = rs.filter((r) => r.category === c.id);
    return { ...c, kind: 'cat', count: items.length, sum: items.reduce((s, r) => s + (r.amount || 0), 0) };
  });
  const orphan = rs.filter((r) => !categories.some((c) => c.id === r.category));
  if (orphan.length) stats.push({ id: '__orphan', name: 'Ohne Kategorie', color: '#666', kind: 'cat', count: orphan.length, sum: orphan.reduce((s, r) => s + r.amount, 0) });
  stats.sort((a, b) => b.sum - a.sum || b.count - a.count);
  const max = Math.max(...stats.map((s) => s.sum), 0.01);
  $('catCards').innerHTML = stats.map((s) => statCard({ ...s, total, max })).join('');

  document.querySelectorAll('#view-dashboard .cat-card').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.kind === 'person') { personFilter = b.dataset.id; renderAll(); window.scrollTo(0, 0); return; }
    listCatFilter = b.dataset.id;
    switchView('list');
  }));
}

/* ---------- Liste ---------- */

function renderCatFilter() {
  const sel = $('catFilter');
  sel.innerHTML = `<option value="all">Alle Kategorien</option>` +
    categories.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('') +
    (receipts.some((r) => !categories.some((c) => c.id === r.category)) ? `<option value="__orphan">Ohne Kategorie</option>` : '');
  sel.value = [...sel.options].some((o) => o.value === listCatFilter) ? listCatFilter : 'all';
}

function renderList() {
  renderCatFilter();
  const q = $('searchInput').value.trim().toLowerCase();
  const qAmount = parseAmount(q);
  let rs = receipts.filter(matchesPerson);
  if (listCatFilter === '__orphan') rs = rs.filter((r) => !categories.some((c) => c.id === r.category));
  else if (listCatFilter !== 'all') rs = rs.filter((r) => r.category === listCatFilter);
  if (q) {
    rs = rs.filter((r) => {
      const hay = [r.vendor, r.note, catById(r.category).name, personById(r.owner).name, r.date, fmtDate(r.date), r.ocrText].join(' ').toLowerCase();
      return hay.includes(q) || (qAmount && /\d/.test(q) && Math.abs(r.amount - qAmount) < 0.005) || amountToInput(r.amount).includes(q);
    });
  }
  rs.sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.createdAt - a.createdAt);

  const sum = rs.reduce((s, r) => s + (r.amount || 0), 0);
  $('listInfo').textContent = `${plural(rs.length, 'Beleg', 'Belege')} · ${eur.format(sum)}`;

  const ul = $('receiptList');
  if (!rs.length) {
    ul.innerHTML = `<li class="empty">${receipts.length ? 'Keine Treffer.' : 'Noch keine Belege erfasst.'}</li>`;
    return;
  }
  ul.innerHTML = rs.map((r) => {
    const c = catById(r.category);
    const p = personById(r.owner);
    return `<li class="receipt" data-id="${r.id}">
      <img class="thumb" src="${r.pages[0] || ''}" alt="">
      <div class="r-main">
        <div class="r-vendor">${escapeHtml(r.vendor || 'Ohne Titel')}</div>
        <div class="r-sub">${fmtDate(r.date)}
          <span class="chip" style="color:${c.color};border-color:${c.color}55">${escapeHtml(c.name)}</span>
          <span class="chip" style="color:${p.color};border-color:${p.color}55">${escapeHtml(p.name)}</span>
          ${r.pages.length > 1 ? `<span class="r-pages">${r.pages.length} Seiten</span>` : ''}
        </div>
      </div>
      <div class="r-amount">${eur.format(r.amount || 0)}</div>
    </li>`;
  }).join('');
  ul.querySelectorAll('.receipt').forEach((li) => li.addEventListener('click', () => openEdit(receipts.find((r) => r.id === li.dataset.id))));
}

function renderAll() {
  buildPeriodOptions();
  renderPersonChips();
  renderDashboard();
  renderList();
}

function switchView(view) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $('view-dashboard').classList.toggle('hidden', view !== 'dashboard');
  $('view-list').classList.toggle('hidden', view !== 'list');
  renderAll();
  window.scrollTo(0, 0);
}

/* ---------- Erfassen / Bearbeiten ---------- */

function fillSelects(receipt) {
  $('fCategory').innerHTML = categories.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  $('fCategory').value = receipt?.category || lsGet('lastCategory') || categories[0]?.id;
  if (!$('fCategory').value) $('fCategory').value = categories[0]?.id;
  $('fOwner').innerHTML = people.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
  const defOwner = personFilter !== 'all' && personFilter !== '__none' ? personFilter : lsGet('lastOwner');
  $('fOwner').value = receipt?.owner || defOwner || people[0]?.id;
  if (!$('fOwner').value) $('fOwner').value = people[0]?.id;
}

function renderEditPages() {
  $('editPages').innerHTML = editing.pages.map((src, i) => `
    <div class="page"><img src="${src}" data-i="${i}" alt="Seite ${i + 1}">
      <button class="rm" data-i="${i}" aria-label="Seite entfernen">✕</button>
      <button class="recrop" data-i="${i}" aria-label="Neu zuschneiden">✂︎</button></div>`).join('') ||
    `<div class="empty">Kein Bild – tippe auf „+ Seite“.</div>`;
  $('editPages').querySelectorAll('img').forEach((img) => img.addEventListener('click', () => openViewer(editing.pages, +img.dataset.i)));
  $('editPages').querySelectorAll('.rm').forEach((b) => b.addEventListener('click', () => {
    editing.pages.splice(+b.dataset.i, 1);
    renderEditPages();
  }));
  $('editPages').querySelectorAll('.recrop').forEach((b) => b.addEventListener('click', async () => {
    const ed = editing;
    const i = +b.dataset.i;
    const res = await capture(ed.pages[i]).catch((e) => { toast(e.message); return null; });
    if (res && editing === ed) {
      if (ed.ocr.has(ed.pages[i])) ed.ocr.set(res.page, ed.ocr.get(ed.pages[i]));
      ed.pages[i] = res.page;
      renderEditPages();
    }
  }));
  $('ocrText').textContent = currentOcrText() || '–';
}

function currentOcrText() {
  if (!editing) return '';
  return [editing.baseOcr, ...editing.pages.map((p) => editing.ocr.get(p))].filter(Boolean).join('\n\n');
}

function setOcrStatus(text, isError) {
  const el = $('ocrStatus');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
  el.classList.toggle('is-error', Boolean(isError));
}

function openEdit(receipt, firstPage) {
  const isNew = !receipt;
  editing = {
    isNew,
    id: receipt?.id,
    pages: receipt ? receipt.pages.slice() : (firstPage ? [firstPage] : []),
    ocr: new Map(),
    baseOcr: receipt?.ocrText || '',
    touched: new Set(),
    pending: 0,
  };
  $('editTitle').textContent = isNew ? 'Neuer Beleg' : 'Beleg';
  fillSelects(receipt);
  $('fAmount').value = amountToInput(receipt?.amount);
  $('fDate').value = receipt?.date || today();
  $('fVendor').value = receipt?.vendor || '';
  $('fNote').value = receipt?.note || '';
  $('editDelete').classList.toggle('hidden', isNew);
  $('ocrAgain').classList.toggle('hidden', isNew);
  setOcrStatus('');
  renderEditPages();
  $('editSheet').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeEdit() {
  editing = null;
  $('editSheet').classList.add('hidden');
  document.body.style.overflow = '';
  Sync.schedule();
}

/* Erkannte Werte nur in Felder schreiben, die der Nutzer nicht angefasst hat */
function applyOcrResult(ed, info) {
  if (editing !== ed) return;
  const filled = [];
  if (info.amount && !ed.touched.has('amount') && !parseAmount($('fAmount').value)) { $('fAmount').value = amountToInput(info.amount); filled.push('Betrag'); }
  if (info.date && !ed.touched.has('date') && (ed.isNew || !$('fDate').value)) { $('fDate').value = info.date; filled.push('Datum'); }
  if (info.vendor && !ed.touched.has('vendor') && !$('fVendor').value.trim()) { $('fVendor').value = info.vendor; filled.push('Händler'); }
  if (info.category && ed.isNew && !ed.touched.has('category') && categories.some((c) => c.id === info.category)) { $('fCategory').value = info.category; filled.push('Kategorie'); }
  return filled;
}

async function runOcr(ed, page, source = page) {
  ed.pending++;
  setOcrStatus('Texterkennung startet …');
  try {
    const text = await OCR.recognize(source, (m) => {
      if (editing !== ed) return;
      if (m.status === 'recognizing text') setOcrStatus(`Text wird erkannt … ${Math.round((m.progress || 0) * 100)} %`);
      else if (/load|initializ/i.test(m.status)) setOcrStatus('Texterkennung wird vorbereitet (nur beim ersten Mal etwas länger) …');
    });
    ed.ocr.set(page, text);
    const info = OCR.analyze(currentOcrTextOf(ed));
    if (editing === ed) {
      const filled = applyOcrResult(ed, info) || [];
      $('ocrText').textContent = currentOcrText() || '–';
      setOcrStatus(text.trim()
        ? (filled.length ? `Erkannt: ${filled.join(', ')} – bitte kurz prüfen.` : 'Text erkannt (für die Suche gespeichert).')
        : 'Kein Text erkannt.');
    } else if (ed.savedId) {
      // Beleg wurde schon gespeichert, bevor die Erkennung fertig war
      const r = receipts.find((x) => x.id === ed.savedId);
      if (r) {
        r.ocrText = currentOcrTextOf(ed);
        if (!r.amount && info.amount && !ed.touched.has('amount')) r.amount = info.amount;
        if (!r.vendor && info.vendor && !ed.touched.has('vendor')) r.vendor = info.vendor;
        r.updatedAt = Date.now();
        await put('receipts', r);
        renderAll();
        Sync.schedule();
      }
    }
  } catch (e) {
    if (editing === ed) setOcrStatus(e.message || 'Texterkennung fehlgeschlagen.', true);
  } finally {
    ed.pending--;
  }
}
function currentOcrTextOf(ed) {
  return [ed.baseOcr, ...ed.pages.map((p) => ed.ocr.get(p))].filter(Boolean).join('\n\n');
}

async function saveEdit() {
  const ed = editing;
  if (!ed.pages.length && !confirm('Beleg ohne Bild speichern?')) return;
  const existing = receipts.find((r) => r.id === ed.id);
  const r = {
    id: ed.id || uid(),
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
    owner: $('fOwner').value,
    category: $('fCategory').value,
    amount: parseAmount($('fAmount').value),
    date: $('fDate').value || today(),
    vendor: $('fVendor').value.trim(),
    note: $('fNote').value.trim(),
    ocrText: currentOcrTextOf(ed),
    pages: ed.pages.slice(),
    pageIds: await Promise.all(ed.pages.map(Sync.pageHash)),
  };
  await put('receipts', r);
  receipts = receipts.filter((x) => x.id !== r.id).concat(r);
  ed.savedId = r.id;
  lsSet('lastCategory', r.category);
  lsSet('lastOwner', r.owner);
  closeEdit();
  renderAll();
  toast(existing ? 'Beleg aktualisiert' : 'Beleg gespeichert');
}

async function deleteEdit() {
  if (!confirm('Diesen Beleg wirklich löschen? Er verschwindet auch auf den anderen iPhones.')) return;
  const r = receipts.find((x) => x.id === editing.id);
  const t = { id: editing.id, deleted: true, updatedAt: Date.now(), pageIds: r?.pageIds || [] };
  await put('receipts', t);
  receipts = receipts.filter((x) => x.id !== t.id);
  tombstones.push(t);
  closeEdit();
  renderAll();
  toast('Beleg gelöscht');
}

async function handlePhoto(input, asNew) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  try {
    const res = await capture(file);
    if (!res) return;
    if (asNew) openEdit(null, res.page);
    else if (editing) { editing.pages.push(res.page); renderEditPages(); }
    if (editing) runOcr(editing, res.page, res.raw);
  } catch (e) {
    toast(e.message);
  }
}

/* ---------- Bildansicht ---------- */

let viewerPages = [];
function openViewer(pages, start = 0) {
  viewerPages = pages;
  $('viewerBody').innerHTML = pages.map((p) => `<img src="${p}" alt="">`).join('');
  $('viewerInfo').textContent = plural(pages.length, 'Seite', 'Seiten');
  $('viewer').classList.remove('hidden');
  const imgs = $('viewerBody').querySelectorAll('img');
  if (imgs[start]) setTimeout(() => imgs[start].scrollIntoView(), 30);
}

async function shareViewer() {
  try {
    const files = await Promise.all(viewerPages.map(async (p, i) => {
      const blob = await (await fetch(p)).blob();
      return new File([blob], `beleg-seite-${i + 1}.jpg`, { type: 'image/jpeg' });
    }));
    if (navigator.canShare && navigator.canShare({ files })) {
      await navigator.share({ files, title: 'Beleg' });
    } else {
      const a = document.createElement('a');
      a.href = viewerPages[0]; a.download = 'beleg.jpg'; a.click();
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast('Teilen nicht möglich');
  }
}

/* ---------- Einstellungen ---------- */

function renderEditableList(ulId, items, { onSave, countFor, label }) {
  $(ulId).innerHTML = items.map((c) => `
    <li data-id="${c.id}">
      <input type="color" value="${c.color}" class="ed-color">
      <input type="text" value="${escapeHtml(c.name)}" class="ed-name">
      <button class="del-cat" aria-label="Löschen">🗑</button>
    </li>`).join('');
  $(ulId).querySelectorAll('li').forEach((li) => {
    const c = items.find((x) => x.id === li.dataset.id);
    li.querySelector('.ed-color').addEventListener('change', (e) => { c.color = e.target.value; onSave(); renderAll(); });
    li.querySelector('.ed-name').addEventListener('change', (e) => { c.name = e.target.value.trim() || c.name; onSave(); renderAll(); });
    li.querySelector('.del-cat').addEventListener('click', () => {
      const n = countFor(c.id);
      if (!confirm(n ? `„${c.name}“ hat ${n} Belege. Trotzdem löschen? Die Belege bleiben erhalten und erscheinen unter „${label}“.` : `„${c.name}“ löschen?`)) return;
      items.splice(items.indexOf(c), 1);
      onSave(); renderSettings(); renderAll();
    });
  });
}

function renderSettings() {
  renderEditableList('catEditList', categories, {
    onSave: saveCategories, label: 'Ohne Kategorie',
    countFor: (id) => receipts.filter((r) => r.category === id).length,
  });
  renderEditableList('personEditList', people, {
    onSave: savePeople, label: 'Ohne Zuordnung',
    countFor: (id) => receipts.filter((r) => r.owner === id).length,
  });
  const pages = receipts.reduce((s, r) => s + r.pages.length, 0);
  const info = `${plural(receipts.length, 'Beleg', 'Belege')} mit ${plural(pages, 'Bild', 'Bildern')} lokal auf diesem Gerät.`;
  $('storageInfo').textContent = info;
  if (navigator.storage?.estimate) {
    navigator.storage.estimate().then((e) => {
      $('storageInfo').textContent = `${info} Belegt: ca. ${(e.usage / 1048576).toFixed(1)} MB.`;
    }).catch(() => {});
  }
}

function openSettings(scrollToSync) {
  renderSettings();
  Sync.render();
  $('settingsSheet').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  if (scrollToSync) setTimeout(() => $('syncSection').scrollIntoView({ behavior: 'smooth' }), 50);
}
function closeSettings() {
  $('settingsSheet').classList.add('hidden');
  document.body.style.overflow = '';
}

function download(name, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportCsv() {
  const rows = [['Datum', 'Person/Firma', 'Kategorie', 'Händler/Titel', 'Betrag', 'Notiz', 'Seiten']];
  receipts.slice().sort((a, b) => (a.date || '').localeCompare(b.date || '')).forEach((r) => {
    rows.push([fmtDate(r.date), personById(r.owner).name, catById(r.category).name, r.vendor, amountToInput(r.amount) || '0,00', r.note, r.pages.length]);
  });
  const csv = '﻿' + rows.map((row) => row.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
  download(`belege-${today()}.csv`, csv, 'text/csv;charset=utf-8');
}

function exportBackup() {
  const data = JSON.stringify({ app: 'beleg-tracker', version: 2, exportedAt: new Date().toISOString(), categories, people, receipts });
  download(`belege-backup-${today()}.json`, data, 'application/json');
}

async function importBackup(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'beleg-tracker' || !Array.isArray(data.receipts)) throw new Error();
    if (!confirm(`Backup mit ${data.receipts.length} Belegen laden? Vorhandene Belege mit gleicher ID werden überschrieben, alle anderen bleiben.`)) return;
    for (const r of data.receipts) await put('receipts', r);
    let catChanged = false, pplChanged = false;
    (data.categories || []).forEach((c) => { if (!categories.some((x) => x.id === c.id)) { categories.push(c); catChanged = true; } });
    (data.people || []).forEach((p) => { if (!people.some((x) => x.id === p.id)) { people.push(p); pplChanged = true; } });
    if (catChanged) await saveCategories();
    if (pplChanged) await savePeople();
    await loadAll();
    renderSettings(); renderAll();
    Sync.schedule();
    toast(`${data.receipts.length} Belege geladen`);
  } catch {
    toast('Datei ist kein gültiges Beleg-Backup');
  }
}

/* ---------- Start ---------- */

async function init() {
  db = await openDB();
  await loadAll();
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    if (t.dataset.view === 'list') listCatFilter = 'all';
    switchView(t.dataset.view);
  }));
  $('periodSelect').addEventListener('change', renderDashboard);
  $('searchInput').addEventListener('input', renderList);
  $('catFilter').addEventListener('change', (e) => { listCatFilter = e.target.value; renderList(); });

  $('cameraInput').addEventListener('change', (e) => handlePhoto(e.target, true));
  $('pageInput').addEventListener('change', (e) => handlePhoto(e.target, false));
  $('docFilter').checked = lsGet('docFilter') !== '0';
  $('docFilter').addEventListener('change', (e) => lsSet('docFilter', e.target.checked ? '1' : '0'));

  [['fAmount', 'amount'], ['fDate', 'date'], ['fVendor', 'vendor'], ['fCategory', 'category']].forEach(([id, k]) =>
    $(id).addEventListener('input', () => editing && editing.touched.add(k)));
  $('editCancel').addEventListener('click', closeEdit);
  $('editSave').addEventListener('click', saveEdit);
  $('editDelete').addEventListener('click', deleteEdit);
  $('ocrAgain').addEventListener('click', () => {
    if (!editing) return;
    editing.baseOcr = '';
    editing.pages.forEach((p) => runOcr(editing, p));
  });

  $('viewerClose').addEventListener('click', () => $('viewer').classList.add('hidden'));
  $('viewerShare').addEventListener('click', shareViewer);

  $('settingsBtn').addEventListener('click', () => openSettings(false));
  $('settingsClose').addEventListener('click', closeSettings);
  $('addCatBtn').addEventListener('click', () => {
    const name = $('newCatName').value.trim();
    if (!name) return;
    categories.push({ id: uid(), name, color: $('newCatColor').value });
    $('newCatName').value = '';
    saveCategories(); renderSettings(); renderAll();
  });
  $('addPersonBtn').addEventListener('click', () => {
    const name = $('newPersonName').value.trim();
    if (!name) return;
    people.push({ id: uid(), name, color: $('newPersonColor').value });
    $('newPersonName').value = '';
    savePeople(); renderSettings(); renderAll();
    toast(`„${name}“ hinzugefügt`);
  });
  $('exportCsv').addEventListener('click', exportCsv);
  $('exportBackup').addEventListener('click', exportBackup);
  $('importBackup').addEventListener('change', (e) => importBackup(e.target));

  renderAll();
  await Sync.init();
}

init().catch((e) => {
  document.body.innerHTML = `<p style="padding:20px;color:#f2c94c">Fehler beim Start: ${escapeHtml(e.message)}</p>`;
});
