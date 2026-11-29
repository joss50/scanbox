/* Dateien einlesen: PDF (Text direkt aus dem PDF, Seiten als Vorschaubild),
   Bilder/Screenshots und Office-Dateien (nur als Anhang). Alles auf dem Gerät –
   nur das PDF-Programm (pdf.js) wird einmalig geladen. */

const Importer = (() => {
  const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
  const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  const MAX_BYTES = 15 * 1024 * 1024;
  const MAX_PREVIEW_PAGES = 5;
  const MAX_TEXT_PAGES = 30;

  let pdfReady = null;
  function loadPdfJs() {
    if (!pdfReady) {
      pdfReady = new Promise((resolve, reject) => {
        if (window.pdfjsLib) return resolve(window.pdfjsLib);
        const s = document.createElement('script');
        s.src = PDFJS;
        s.onload = () => {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
          resolve(window.pdfjsLib);
        };
        s.onerror = () => reject(new Error('PDF-Leser konnte nicht geladen werden (offline?)'));
        document.head.appendChild(s);
      }).catch((e) => { pdfReady = null; throw e; });
    }
    return pdfReady;
  }

  const ext = (name) => (String(name).match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const OFFICE = { doc: 'DOC', docx: 'DOCX', xls: 'XLS', xlsx: 'XLSX', odt: 'ODT', ods: 'ODS', csv: 'CSV', rtf: 'RTF', txt: 'TXT', pages: 'PAGES', numbers: 'NUMBERS' };

  function typeOf(file) {
    const e = ext(file.name);
    if (file.type === 'application/pdf' || e === 'pdf') return 'pdf';
    if (/^image\//.test(file.type) || ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif'].includes(e)) return 'image';
    return 'office';
  }
  const badge = (f) => (f.type === 'application/pdf' ? 'PDF' : OFFICE[ext(f.name)] || ext(f.name).toUpperCase().slice(0, 5) || 'DATEI');

  const readDataUrl = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('Datei konnte nicht gelesen werden'));
    r.readAsDataURL(blob);
  });

  function titleFromName(name) {
    return String(name).replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // Textstücke einer PDF-Seite zu Zeilen zusammensetzen (nach y-Position)
  function pageText(content) {
    const rows = [];
    for (const it of content.items) {
      if (!it.str) continue;
      const y = Math.round(it.transform[5]);
      let row = rows.find((r) => Math.abs(r.y - y) <= 3);
      if (!row) rows.push(row = { y, parts: [] });
      row.parts.push({ x: it.transform[4], s: it.str });
    }
    rows.sort((a, b) => b.y - a.y);
    return rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.s).join(' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean).join('\n');
  }

  async function readPdf(file) {
    const lib = await loadPdfJs();
    const buf = await file.arrayBuffer();
    const pdf = await lib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
    const pages = [];
    let raw = null;
    for (let i = 1; i <= Math.min(pdf.numPages, MAX_PREVIEW_PAGES); i++) {
      const page = await pdf.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = Math.min(2.5, 1500 / Math.max(vp1.width, vp1.height));
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      pages.push(c.toDataURL('image/jpeg', 0.82));
      if (i === 1) raw = c.toDataURL('image/jpeg', 0.9);
    }
    const texts = [];
    for (let i = 1; i <= Math.min(pdf.numPages, MAX_TEXT_PAGES); i++) {
      texts.push(pageText(await (await pdf.getPage(i)).getTextContent()));
    }
    const text = texts.filter(Boolean).join('\n\n');
    return { pages, raw, text, numPages: pdf.numPages, hasText: text.replace(/\s/g, '').length >= 20 };
  }

  async function readImage(file) {
    const canvas = await Crop.toWorkCanvas(file);
    const max = 1800, k = Math.min(1, max / Math.max(canvas.width, canvas.height));
    const c = document.createElement('canvas');
    c.width = Math.round(canvas.width * k); c.height = Math.round(canvas.height * k);
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    return { pages: [c.toDataURL('image/jpeg', 0.85)], raw: canvas.toDataURL('image/jpeg', 0.9) };
  }

  /* Liefert alles, was der Beleg-Dialog braucht */
  async function read(file) {
    if (file.size > MAX_BYTES) throw new Error(`„${file.name}“ ist größer als 15 MB.`);
    const t = typeOf(file);
    const title = titleFromName(file.name);
    if (t === 'image') {
      const r = await readImage(file);
      return { type: t, title, pages: r.pages, raw: r.raw, files: [], text: '', needsOcr: true };
    }
    const meta = { name: file.name, type: file.type || (t === 'pdf' ? 'application/pdf' : 'application/octet-stream'), size: file.size };
    const data = await readDataUrl(file);
    const files = [{ ...meta, data: data.replace(/^data:[^;,]*/, `data:${meta.type}`) }];
    if (t === 'pdf') {
      const r = await readPdf(file);
      return { type: t, title, pages: r.pages, raw: r.raw, files, text: r.text, needsOcr: !r.hasText, numPages: r.numPages };
    }
    return { type: t, title, pages: [], raw: null, files, text: '', needsOcr: false };
  }

  function dataUrlToBlob(url) {
    const [head, b64] = url.split(',');
    const type = (head.match(/^data:([^;]+)/) || [])[1] || 'application/octet-stream';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  /* Original öffnen: am Mac in neuem Fenster, sonst über das Teilen-Menü */
  async function open(f) {
    const blob = dataUrlToBlob(f.data);
    const file = new File([blob], f.name, { type: blob.type });
    const touch = navigator.maxTouchPoints > 1;
    if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(blob);
    const w = window.open(url, '_blank');
    if (!w) {
      const a = document.createElement('a');
      a.href = url; a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  return { read, open, badge, fmtSize, typeOf };
})();
