/* Automatisches Zuschneiden: Beleg im Foto finden, Ecken anpassbar machen,
   perspektivisch entzerren. Alles lokal im Browser, ohne Bibliothek. */

const Crop = (() => {
  const WORK_MAX = 2400; // Arbeitsgröße (iOS-Canvas-Grenzen + Tempo)

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Bild konnte nicht gelesen werden'));
      img.src = src;
    });
  }

  /* Datei/DataURL -> Canvas in Arbeitsgröße */
  async function toWorkCanvas(fileOrUrl) {
    const url = typeof fileOrUrl === 'string' ? fileOrUrl : URL.createObjectURL(fileOrUrl);
    try {
      const img = await loadImage(url);
      const scale = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c;
    } finally {
      if (typeof fileOrUrl !== 'string') URL.revokeObjectURL(url);
    }
  }

  /* ---------- Erkennung ---------- */

  function otsu(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, thr = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  /* Liefert 4 Ecken [TL, TR, BR, BL] in Koordinaten des Canvas, oder null */
  function detect(canvas) {
    const S = 320;
    const scale = Math.min(1, S / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.filter = 'blur(2px)';
    ctx.drawImage(canvas, 0, 0, w, h);
    const p = ctx.getImageData(0, 0, w, h).data;

    const gray = new Uint8Array(w * h);
    const hist = new Array(256).fill(0);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
      const g = (0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]) | 0;
      gray[j] = g; hist[g]++;
    }
    const thr = otsu(hist, w * h);

    // Rand ist hell -> Papier liegt auf hellem Grund oder füllt das Bild: nicht raten
    let border = 0, borderN = 0;
    for (let x = 0; x < w; x++) { border += gray[x] > thr; border += gray[(h - 1) * w + x] > thr; borderN += 2; }
    for (let y = 0; y < h; y++) { border += gray[y * w] > thr; border += gray[y * w + w - 1] > thr; borderN += 2; }
    if (border / borderN > 0.6) return null;

    // Größte zusammenhängende helle Fläche
    const label = new Int32Array(w * h);
    const stack = new Int32Array(w * h);
    let bestLabel = 0, bestSize = 0, next = 1;
    for (let s = 0; s < gray.length; s++) {
      if (label[s] || gray[s] <= thr) continue;
      let sp = 0, size = 0;
      stack[sp++] = s; label[s] = next;
      while (sp) {
        const k = stack[--sp]; size++;
        const x = k % w, y = (k / w) | 0;
        if (x > 0 && !label[k - 1] && gray[k - 1] > thr) { label[k - 1] = next; stack[sp++] = k - 1; }
        if (x < w - 1 && !label[k + 1] && gray[k + 1] > thr) { label[k + 1] = next; stack[sp++] = k + 1; }
        if (y > 0 && !label[k - w] && gray[k - w] > thr) { label[k - w] = next; stack[sp++] = k - w; }
        if (y < h - 1 && !label[k + w] && gray[k + w] > thr) { label[k + w] = next; stack[sp++] = k + w; }
      }
      if (size > bestSize) { bestSize = size; bestLabel = next; }
      next++;
    }
    if (bestSize < w * h * 0.08) return null;

    // Ecken = Extrempunkte entlang der Diagonalen
    let tl, tr, br, bl;
    let minS = Infinity, maxS = -Infinity, minD = Infinity, maxD = -Infinity;
    for (let k = 0; k < label.length; k++) {
      if (label[k] !== bestLabel) continue;
      const x = k % w, y = (k / w) | 0;
      const s = x + y, d = x - y;
      if (s < minS) { minS = s; tl = [x, y]; }
      if (s > maxS) { maxS = s; br = [x, y]; }
      if (d > maxD) { maxD = d; tr = [x, y]; }
      if (d < minD) { minD = d; bl = [x, y]; }
    }
    const quad = [tl, tr, br, bl].map(([x, y]) => [x / scale, y / scale]);
    if (polyArea(quad) < canvas.width * canvas.height * 0.08) return null;
    return quad;
  }

  function polyArea(q) {
    let a = 0;
    for (let i = 0; i < q.length; i++) {
      const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length];
      a += x1 * y2 - x2 * y1;
    }
    return Math.abs(a) / 2;
  }

  const fullQuad = (c) => [[0, 0], [c.width, 0], [c.width, c.height], [0, c.height]];

  /* ---------- Entzerren ---------- */

  // Löst A·x = b (Gauss mit Pivotsuche)
  function solve(A, b) {
    const n = b.length;
    for (let i = 0; i < n; i++) {
      let max = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[max][i])) max = r;
      [A[i], A[max]] = [A[max], A[i]]; [b[i], b[max]] = [b[max], b[i]];
      for (let r = i + 1; r < n; r++) {
        const f = A[r][i] / A[i][i];
        for (let k = i; k < n; k++) A[r][k] -= f * A[i][k];
        b[r] -= f * b[i];
      }
    }
    const x = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let s = b[i];
      for (let k = i + 1; k < n; k++) s -= A[i][k] * x[k];
      x[i] = s / A[i][i];
    }
    return x;
  }

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function warp(src, quad, maxSide = 1800) {
    const [tl, tr, br, bl] = quad;
    let W = Math.max(dist(tl, tr), dist(bl, br));
    let H = Math.max(dist(tl, bl), dist(tr, br));
    const s = Math.min(1, maxSide / Math.max(W, H));
    W = Math.max(1, Math.round(W * s)); H = Math.max(1, Math.round(H * s));

    // Zielrechteck -> Quellviereck
    const dst = [[0, 0], [W, 0], [W, H], [0, H]];
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [u, v] = dst[i], [x, y] = quad[i];
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
    }
    const m = solve(A, b);

    const sw = src.width, sh = src.height;
    const sp = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const octx = out.getContext('2d');
    const od = octx.createImageData(W, H);
    const op = od.data;
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++) {
        const den = m[6] * u + m[7] * v + 1;
        let x = (m[0] * u + m[1] * v + m[2]) / den;
        let y = (m[3] * u + m[4] * v + m[5]) / den;
        x = Math.min(sw - 1.001, Math.max(0, x));
        y = Math.min(sh - 1.001, Math.max(0, y));
        const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        const o = (v * W + u) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const top = sp[i00 + ch] + (sp[i10 + ch] - sp[i00 + ch]) * fx;
          const bot = sp[i01 + ch] + (sp[i11 + ch] - sp[i01 + ch]) * fx;
          op[o + ch] = top + (bot - top) * fy;
        }
        op[o + 3] = 255;
      }
    }
    octx.putImageData(od, 0, 0);
    return out;
  }

  /* ---------- Oberfläche: Ecken verschieben ---------- */

  function editor(canvas, initialQuad) {
    return new Promise((resolve) => {
      const root = document.getElementById('cropper');
      const stage = document.getElementById('cropStage');
      const auto = initialQuad || fullQuad(canvas);
      let quad = auto.map((p) => p.slice());

      const W = canvas.width, H = canvas.height;
      stage.innerHTML = `
        <img src="${canvas.toDataURL('image/jpeg', 0.85)}" alt="">
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          <path class="crop-shade" fill-rule="evenodd"></path>
          <polygon class="crop-poly"></polygon>
          ${[0, 1, 2, 3].map((i) => `<circle class="crop-handle" data-i="${i}"></circle>`).join('')}
        </svg>`;
      const svg = stage.querySelector('svg');
      const shade = svg.querySelector('.crop-shade');
      const poly = svg.querySelector('.crop-poly');
      const handles = [...svg.querySelectorAll('.crop-handle')];
      document.getElementById('cropHint').textContent = initialQuad
        ? 'Beleg erkannt – Ecken bei Bedarf verschieben.'
        : 'Kein Rand erkannt – Ecken auf die Belegecken ziehen.';

      function layout() {
        const availW = window.innerWidth - 24;
        const availH = window.innerHeight - 150;
        const s = Math.min(availW / W, availH / H);
        stage.style.width = `${W * s}px`;
        stage.style.height = `${H * s}px`;
        const r = 16 / s; // ca. 16 px Bildschirmradius
        handles.forEach((hd) => { hd.setAttribute('r', r); hd.style.strokeWidth = 3 / s; });
        poly.style.strokeWidth = 2.5 / s;
        draw();
      }
      function draw() {
        const pts = quad.map((p) => p.join(',')).join(' ');
        poly.setAttribute('points', pts);
        shade.setAttribute('d', `M0,0H${W}V${H}H0Z M${quad.map((p) => p.join(',')).join(' L')} Z`);
        handles.forEach((hd, i) => { hd.setAttribute('cx', quad[i][0]); hd.setAttribute('cy', quad[i][1]); });
      }

      let drag = -1;
      const toSvg = (e) => {
        const pt = svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        const r = pt.matrixTransform(svg.getScreenCTM().inverse());
        return [Math.min(W, Math.max(0, r.x)), Math.min(H, Math.max(0, r.y))];
      };
      const onDown = (e) => {
        // nächstgelegene Ecke greifen (großzügige Trefferfläche)
        const p = toSvg(e);
        let best = -1, bestD = Infinity;
        quad.forEach((q, i) => { const d = dist(p, q); if (d < bestD) { bestD = d; best = i; } });
        const s = parseFloat(stage.style.width) / W;
        if (bestD * s > 60) return;
        drag = best;
        svg.setPointerCapture(e.pointerId);
        e.preventDefault();
      };
      const onMove = (e) => {
        if (drag < 0) return;
        quad[drag] = toSvg(e);
        draw();
        e.preventDefault();
      };
      const onUp = () => { drag = -1; };
      svg.addEventListener('pointerdown', onDown);
      svg.addEventListener('pointermove', onMove);
      svg.addEventListener('pointerup', onUp);
      svg.addEventListener('pointercancel', onUp);
      window.addEventListener('resize', layout);

      const btnOk = document.getElementById('cropOk');
      const btnFull = document.getElementById('cropFull');
      const btnAuto = document.getElementById('cropAuto');
      const btnCancel = document.getElementById('cropCancel');
      btnAuto.disabled = !initialQuad;
      function finish(result) {
        window.removeEventListener('resize', layout);
        btnOk.onclick = btnFull.onclick = btnAuto.onclick = btnCancel.onclick = null;
        root.classList.add('hidden');
        stage.innerHTML = '';
        resolve(result);
      }
      btnOk.onclick = () => finish(quad);
      btnFull.onclick = () => { quad = fullQuad(canvas); draw(); };
      btnAuto.onclick = () => { quad = auto.map((p) => p.slice()); draw(); };
      btnCancel.onclick = () => finish(null);

      root.classList.remove('hidden');
      layout();
    });
  }

  return { toWorkCanvas, detect, warp, editor, fullQuad };
})();
