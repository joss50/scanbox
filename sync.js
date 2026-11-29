/* Sync zwischen Geräten über ein PRIVATES GitHub-Repository – Ende-zu-Ende verschlüsselt.
   Jedes iPhone behält alle Belege lokal. GitHub dient nur als Umschlagplatz und sieht
   ausschließlich verschlüsselte Daten (AES-256-GCM, Schlüssel per PBKDF2 aus dem Passwort).

   Im Repo:
     belege.json          – Hülle mit Salt + verschlüsseltem Index (Belegdaten ohne Bilder, Kategorien)
     bilder/<hash>.enc    – je Bildseite bzw. Originaldatei (PDF, Word …) eine verschlüsselte Datei (Name = Hash)
*/

const Sync = (() => {
  const CONFIG_KEY = 'belegSyncConfig';
  const META_KEY = 'belegSyncMeta';
  const API_KEY = 'belegSyncApi'; // Test-Hook
  const INDEX = 'belege.json';
  const ITER = 310000;

  let config = readJSON(CONFIG_KEY);  // { repo, token }
  let meta = readJSON(META_KEY) || {}; // { lastSync }
  let key = null;                      // CryptoKey (nicht exportierbar, in IndexedDB)
  let salt = null;
  const rt = { busy: false, queued: false, error: '', progress: '', timer: null };

  function readJSON(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
  function writeJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
  const api = () => { try { return localStorage.getItem(API_KEY) || 'https://api.github.com'; } catch { return 'https://api.github.com'; } };
  const err = (message, extra = {}) => Object.assign(new Error(message), extra);

  /* ---------- Bytes / Base64 ---------- */

  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  const b64ToBytes = (b64) => Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  const enc = new TextEncoder(), dec = new TextDecoder();

  function dataUrlToBytes(url) { return b64ToBytes(url.slice(url.indexOf(',') + 1)); }
  const bytesToDataUrl = (bytes, type = 'image/jpeg') => `data:${type || 'application/octet-stream'};base64,` + bytesToB64(bytes);

  /* ---------- Krypto ---------- */

  async function deriveKey(password, saltBytes) {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: ITER },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function encrypt(bytes, k = key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, bytes));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return out;
  }
  async function decrypt(bytes, k = key) {
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, k, bytes.subarray(12)));
    } catch {
      throw err('Entschlüsseln fehlgeschlagen – stimmt das Sync-Passwort?', { badKey: true });
    }
  }

  async function pageHash(dataUrl) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', dataUrlToBytes(dataUrl)));
    return [...h.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /* ---------- GitHub ---------- */

  async function gh(cfg, path, opts = {}) {
    let res;
    try {
      res = await fetch(`${api()}/repos/${cfg.repo}${path}`, {
        method: opts.method || 'GET',
        cache: 'no-store',
        headers: Object.assign({ Authorization: `Bearer ${cfg.token}`, Accept: opts.accept || 'application/vnd.github+json' },
          opts.body ? { 'Content-Type': 'application/json' } : {}),
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw err('Keine Verbindung zu GitHub.', { offline: true });
    }
    return res;
  }
  function httpError(res) {
    if (res.status === 401) return err('Das Token wurde abgelehnt (ungültig oder abgelaufen).');
    if (res.status === 403) return err('GitHub verweigert den Zugriff (Token-Rechte oder Limit).');
    if (res.status === 404) return err('Repository nicht gefunden oder das Token hat keinen Zugriff darauf.');
    return err(`GitHub-Fehler ${res.status}.`);
  }

  async function checkRepo(cfg) {
    const res = await gh(cfg, '');
    if (!res.ok) throw httpError(res);
    const info = await res.json();
    if (!info.private) throw err('Dieses Repository ist öffentlich. Bitte nur ein privates Repository verwenden.');
    return info;
  }

  async function fetchIndex(cfg) {
    const res = await gh(cfg, `/contents/${INDEX}?_=${Date.now()}`);
    if (res.status === 404) return null;
    if (!res.ok) throw httpError(res);
    const j = await res.json();
    let b64 = j.content;
    if (!b64 && j.size) { // > 1 MB: über die Blob-API holen
      const br = await gh(cfg, `/git/blobs/${j.sha}`);
      if (!br.ok) throw httpError(br);
      b64 = (await br.json()).content;
    }
    return { sha: j.sha, wrapper: JSON.parse(dec.decode(b64ToBytes(b64))) };
  }

  async function putFile(cfg, path, bytes, sha, message) {
    const body = { message, content: bytesToB64(bytes) };
    if (sha) body.sha = sha;
    const res = await gh(cfg, `/contents/${path}`, { method: 'PUT', body });
    if (res.status === 409 || (res.status === 422 && path === INDEX)) throw err('Konflikt', { conflict: true });
    if (res.status === 422) return; // Bild existiert bereits
    if (!res.ok) throw httpError(res);
  }

  async function listImages(cfg) {
    const r = await gh(cfg, '');
    if (!r.ok) throw httpError(r);
    const branch = (await r.json()).default_branch || 'main';
    const res = await gh(cfg, `/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (res.status === 404 || res.status === 409) return new Map(); // leeres Repo
    if (!res.ok) throw httpError(res);
    const map = new Map();
    for (const t of (await res.json()).tree || []) {
      const m = /^bilder\/([0-9a-f]+)\.enc$/.exec(t.path);
      if (m) map.set(m[1], t.sha);
    }
    return map;
  }

  async function downloadImage(cfg, id, type) {
    const res = await gh(cfg, `/contents/bilder/${id}.enc`, { accept: 'application/vnd.github.raw' });
    if (!res.ok) throw httpError(res);
    return bytesToDataUrl(await decrypt(new Uint8Array(await res.arrayBuffer())), type);
  }

  async function deleteImage(cfg, id, sha) {
    const res = await gh(cfg, `/contents/bilder/${id}.enc`, { method: 'DELETE', body: { message: 'Bild entfernt', sha } });
    if (!res.ok && res.status !== 404 && res.status !== 409 && res.status !== 422) throw httpError(res);
  }

  /* ---------- Schlüssel lokal speichern ---------- */

  async function loadKey() {
    const m = (await getAll('meta')).find((x) => x.key === 'syncKey');
    if (m) { key = m.value.key; salt = m.value.salt; }
  }
  const storeKey = () => put('meta', { key: 'syncKey', value: { key, salt } });
  const forgetKey = () => del('meta', 'syncKey');

  /* ---------- Abgleich ---------- */

  // Bilder und Dateiinhalte gehen getrennt hoch; im Index stehen nur Metadaten + Hash
  const stripPages = ({ pages, files, ...rest }) => (files ? { ...rest, files: files.map(({ data, ...f }) => f) } : rest);
  // alle Blobs eines Belegs: [id, dataUrl]
  const blobsOf = (r) => [
    ...(r.pageIds || []).map((id, i) => [id, r.pages[i]]),
    ...(r.files || []).filter((f) => f.id && f.data).map((f) => [f.id, f.data]),
  ];
  function canonicalIndex(ix) {
    const rs = ix.receipts.map((r) => JSON.stringify(Object.keys(r).sort().reduce((a, k) => (a[k] = r[k], a), {}))).sort();
    return JSON.stringify([rs, ix.categories, ix.categoriesUpdatedAt, ix.people || null, ix.peopleUpdatedAt || 0]);
  }

  async function ensurePageIds() {
    for (const r of receipts) {
      const filesOk = (r.files || []).every((f) => f.id || !f.data);
      if (r.pageIds && r.pageIds.length === r.pages.length && filesOk) continue;
      r.pageIds = await Promise.all(r.pages.map(pageHash));
      for (const f of r.files || []) if (!f.id && f.data) f.id = await pageHash(f.data);
      await put('receipts', r);
    }
  }

  function newer(a, b) {
    if (!b) return true;
    const d = (a.updatedAt || 0) - (b.updatedAt || 0);
    return d > 0 || (d === 0 && JSON.stringify(stripPages(a)) > JSON.stringify(stripPages(b)));
  }

  function userIsBusy() {
    return !$('editSheet').classList.contains('hidden') || !$('cropper').classList.contains('hidden');
  }

  function setProgress(t) { rt.progress = t; render(); }

  async function syncOnce() {
    await ensurePageIds();
    const remote = await fetchIndex(config);
    let rIx = { receipts: [], categories: null, categoriesUpdatedAt: 0, people: null, peopleUpdatedAt: 0 };
    if (remote) {
      if (remote.wrapper.salt !== salt) throw err('Die Sync-Daten wurden mit einem anderen Passwort neu angelegt. Bitte Sync trennen und neu verbinden.');
      rIx = JSON.parse(dec.decode(await decrypt(b64ToBytes(remote.wrapper.data))));
    }

    // 1) Zusammenführen: pro Beleg gewinnt die neueste Änderung
    const local = new Map([...receipts, ...tombstones].map((r) => [r.id, r]));
    const merged = new Map();
    for (const r of local.values()) merged.set(r.id, stripPages(r));
    for (const r of rIx.receipts) if (newer(r, merged.get(r.id))) merged.set(r.id, r);

    // 2) Gewinner aus der Ferne lokal übernehmen (Bilder ggf. laden)
    const pageById = new Map();
    receipts.forEach((r) => blobsOf(r).forEach(([id, data]) => pageById.set(id, data)));
    const incoming = [...merged.values()].filter((m) => {
      const l = local.get(m.id);
      return !l || JSON.stringify(stripPages(l)) !== JSON.stringify(m);
    });
    let changed = false;
    let n = 0;
    for (const m of incoming) {
      if (userIsBusy()) throw err('später', { postpone: true });
      if (m.deleted) {
        await put('receipts', m);
      } else {
        const pages = [];
        for (const id of m.pageIds || []) {
          if (!pageById.has(id)) {
            setProgress(`Lade Bilder ${++n} …`);
            pageById.set(id, await downloadImage(config, id));
          }
          pages.push(pageById.get(id));
        }
        const rec = { ...m, pages };
        if (m.files) {
          rec.files = [];
          for (const f of m.files) {
            if (f.id && !pageById.has(f.id)) {
              setProgress(`Lade Dateien ${++n} …`);
              pageById.set(f.id, await downloadImage(config, f.id, f.type));
            }
            rec.files.push({ ...f, data: pageById.get(f.id) });
          }
        }
        await put('receipts', rec);
      }
      changed = true;
    }
    if (rIx.categories && (rIx.categoriesUpdatedAt || 0) > categoriesUpdatedAt) {
      categories = rIx.categories;
      categoriesUpdatedAt = rIx.categoriesUpdatedAt;
      await put('meta', { key: 'categories', value: categories, updatedAt: categoriesUpdatedAt });
      changed = true;
    }
    if (rIx.people && (rIx.peopleUpdatedAt || 0) > peopleUpdatedAt) {
      people = rIx.people;
      peopleUpdatedAt = rIx.peopleUpdatedAt;
      await put('meta', { key: 'people', value: people, updatedAt: peopleUpdatedAt });
      changed = true;
    }
    if (changed) { await loadAll(); renderAll(); }

    // 3) Fehlende Bilder hochladen, Bilder gelöschter Belege entfernen
    const outIx = {
      receipts: [...merged.values()],
      categories,
      categoriesUpdatedAt,
      people,
      peopleUpdatedAt,
    };
    if (remote && canonicalIndex(outIx) === canonicalIndex(rIx)) return; // nichts zu tun

    const tree = await listImages(config);
    const live = new Set();
    receipts.forEach((r) => blobsOf(r).forEach(([id]) => live.add(id)));
    const toUpload = [];
    receipts.forEach((r) => blobsOf(r).forEach(([id, data]) => { if (!tree.has(id)) { toUpload.push([id, data]); tree.set(id, null); } }));
    let u = 0;
    for (const [id, page] of toUpload) {
      setProgress(`Sichere Dateien ${++u}/${toUpload.length} …`);
      await putFile(config, `bilder/${id}.enc`, await encrypt(dataUrlToBytes(page)), null, 'Bild');
    }

    // 4) Index schreiben (erst nach den Bildern, damit andere Geräte nie ins Leere greifen)
    setProgress('Speichere Index …');
    const wrapper = {
      format: 'beleg-tracker-sync', v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt,
      data: bytesToB64(await encrypt(enc.encode(JSON.stringify(outIx)))),
    };
    await putFile(config, INDEX, enc.encode(JSON.stringify(wrapper)), remote && remote.sha, 'Sync');

    const gone = tombstones.flatMap((t) => t.pageIds || []).filter((id) => !live.has(id) && tree.get(id));
    for (const id of new Set(gone)) await deleteImage(config, id, tree.get(id)).catch(() => {});
  }

  async function syncNow() {
    if (!config || !key) return;
    if (rt.busy) { rt.queued = true; return; }
    if (userIsBusy()) { schedule(4000); return; }
    rt.busy = true; rt.error = ''; rt.progress = '';
    render();
    try {
      for (let attempt = 0; ; attempt++) {
        try { await syncOnce(); break; } catch (e) {
          if (e.conflict && attempt < 3) continue;
          throw e;
        }
      }
      meta.lastSync = Date.now();
      writeJSON(META_KEY, meta);
    } catch (e) {
      if (e.postpone) rt.queued = true;
      else rt.error = e.message || 'Sync fehlgeschlagen.';
    } finally {
      rt.busy = false; rt.progress = '';
      render();
      if (rt.queued) { rt.queued = false; schedule(4000); }
    }
  }

  function schedule(ms = 1500) {
    if (!config || !key) return;
    clearTimeout(rt.timer);
    rt.timer = setTimeout(syncNow, ms);
  }

  /* ---------- Verbinden / Trennen ---------- */

  function parseCode(raw) {
    const t = raw.trim(), i = t.indexOf(':');
    if (i < 1) return null;
    const repo = t.slice(0, i).trim(), token = t.slice(i + 1).trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || token.length < 20 || /\s/.test(token)) return null;
    return { repo, token };
  }

  async function connect() {
    const cfg = parseCode($('syncCode').value);
    const pw = $('syncPassword').value;
    if (!cfg) return msg('Das passt nicht: erwartet wird benutzername/repo:Token (ohne Leerzeichen).', true);
    if (pw.length < 8) return msg('Das Sync-Passwort muss mindestens 8 Zeichen haben.', true);
    $('syncConnect').disabled = true;
    msg('Prüfe Zugang …');
    try {
      await checkRepo(cfg);
      const remote = await fetchIndex(cfg);
      let s, k;
      if (remote) {
        if (remote.wrapper.format !== 'beleg-tracker-sync') throw err('In diesem Repository liegen keine Beleg-Sync-Daten.');
        msg('Prüfe Passwort …');
        s = remote.wrapper.salt;
        k = await deriveKey(pw, b64ToBytes(s));
        await decrypt(b64ToBytes(remote.wrapper.data), k).catch(() => {
          throw err('Das Passwort passt nicht zu den vorhandenen Sync-Daten.');
        });
      } else {
        s = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
        k = await deriveKey(pw, b64ToBytes(s));
      }
      config = cfg; key = k; salt = s;
      writeJSON(CONFIG_KEY, cfg);
      await storeKey();
      $('syncCode').value = ''; $('syncPassword').value = '';
      msg('');
      render();
      await syncNow();
      msg(rt.error || 'Verbunden – die Belege sind abgeglichen.', Boolean(rt.error));
    } catch (e) {
      msg(e.message || 'Verbinden fehlgeschlagen.', true);
    } finally {
      $('syncConnect').disabled = false;
    }
  }

  async function disconnect() {
    if (!confirm('Sync auf diesem iPhone trennen? Die Belege auf diesem Gerät bleiben erhalten.')) return;
    config = null; key = null; salt = null; meta = {}; rt.error = '';
    try { localStorage.removeItem(CONFIG_KEY); localStorage.removeItem(META_KEY); } catch {}
    await forgetKey();
    msg('Getrennt. Die Belege auf diesem Gerät bleiben erhalten.');
    render();
  }

  async function copyCode() {
    if (!config) return;
    const code = `${config.repo}:${config.token}`;
    try {
      await navigator.clipboard.writeText(code);
      msg('Zugangscode kopiert. Auf dem anderen iPhone einfügen – das Passwort dort selbst eintippen.');
    } catch {
      msg('Kopieren geht hier nicht automatisch.', true);
    }
  }

  /* ---------- Anzeige ---------- */

  function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 45) return 'gerade eben';
    const m = Math.round(s / 60);
    if (m < 90) return `vor ${m} Min`;
    const h = Math.round(m / 60);
    if (h < 36) return `vor ${h} Std`;
    return `vor ${Math.round(h / 24)} Tagen`;
  }

  function msg(text, isError = false) {
    const el = $('syncMessage');
    el.textContent = text;
    el.classList.toggle('hidden', !text);
    el.classList.toggle('is-error', isError);
  }

  function render() {
    const on = Boolean(config && key);
    let state = 'off', text = 'Sync aus', line = 'Noch nicht eingerichtet.';
    if (on) {
      if (rt.busy) { state = 'busy'; text = rt.progress || 'Gleiche ab …'; }
      else if (rt.error) { state = 'error'; text = 'Sync-Problem'; }
      else { state = 'ok'; text = meta.lastSync ? `Sync · ${ago(meta.lastSync)}` : 'Sync verbunden'; }
      line = `Verbunden mit ${config.repo} (verschlüsselt). ` +
        (rt.error || (meta.lastSync ? `Zuletzt abgeglichen: ${ago(meta.lastSync)}.` : 'Noch nicht abgeglichen.'));
    }
    const pill = $('syncPill');
    pill.dataset.state = state;
    pill.textContent = text;
    $('syncStatus').textContent = line;
    $('syncStatus').classList.toggle('is-error', on && Boolean(rt.error));
    $('syncSetup').classList.toggle('hidden', on);
    $('syncConnected').classList.toggle('hidden', !on);
  }

  async function init() {
    await loadKey();
    if (config && !key) config = null; // halb eingerichtet -> neu verbinden lassen
    $('syncConnect').addEventListener('click', connect);
    $('syncNow').addEventListener('click', async () => { msg(''); await syncNow(); if (rt.error) msg(rt.error, true); });
    $('syncCopy').addEventListener('click', copyCode);
    $('syncDisconnect').addEventListener('click', disconnect);
    $('syncPill').addEventListener('click', () => openSettings(true));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(300); });
    setInterval(render, 30000);
    render();
    schedule(500);
  }

  return { init, schedule, syncNow, pageHash, render };
})();
