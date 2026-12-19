// MAIN-world hook at document_start on docs.google.com/document/*: observes text painted
// onto Google Docs' canvas tiles (.kix-canvas-tile-content) so content.js can index,
// hit-test, and highlight sentences/words without spoofing any extension allowlist or
// requiring screen-reader mode.
(() => {
  if (window.__ttsGdocsHooked) return;
  window.__ttsGdocsHooked = true;

  const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const runsById = new Map(); // id -> { canvas, cw, ch, runs: [...] }
  let nextId = 1;
  let dirty = false;
  let timer = 0;

  function isDocsCanvas(c) {
    if (!c || c.nodeName !== "CANVAS") return false;
    if (c.classList && c.classList.contains("kix-canvas-tile-content")) return true;
    return !!(c.closest && c.closest(".kix-rotatingtilemanager, .kix-page-paginated, .kix-appview-editor"));
  }

  function idOf(c) {
    let id = c.dataset && c.dataset.ttsCanvasId;
    if (!id) {
      id = String(nextId++);
      if (c.dataset) c.dataset.ttsCanvasId = id;
    }
    return id;
  }

  function emit() {
    timer = 0;
    dirty = false;
    const now = Date.now();
    const out = {};
    for (const [id, entry] of runsById) {
      if (!entry.canvas.isConnected) {
        if (now - entry.at > 5000) runsById.delete(id);
        continue;
      }
      if (!entry.runs.length) continue;
      out[id] = { cw: entry.cw, ch: entry.ch, runs: entry.runs };
    }
    try {
      document.dispatchEvent(new CustomEvent("tts-gdocs-runs", { detail: JSON.stringify(out) }));
    } catch {}
  }

  function schedule() {
    if (dirty) return;
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(emit, 80);
  }

  // content.js requests a snapshot on startup and after extension auto-reload
  document.addEventListener("tts-gdocs-sync", () => { clearTimeout(timer); emit(); });

  const proto = CanvasRenderingContext2D.prototype;
  const origClear = proto.clearRect;
  const origFill = proto.fillText;
  const origStroke = proto.strokeText;

  proto.clearRect = function (x, y, w, h) {
    try {
      const c = this.canvas;
      if (isDocsCanvas(c)) {
        const id = c.dataset && c.dataset.ttsCanvasId;
        const entry = id && runsById.get(id);
        if (entry && entry.runs.length) {
          const m = this.getTransform();
          const x1 = m.a * x + m.c * y + m.e;
          const y1 = m.b * x + m.d * y + m.f;
          const x2 = m.a * (x + w) + m.c * (y + h) + m.e;
          const y2 = m.b * (x + w) + m.d * (y + h) + m.f;
          const cl = Math.min(x1, x2), cr = Math.max(x1, x2);
          const ct = Math.min(y1, y2), cb = Math.max(y1, y2);
          if (cl <= 2 && ct <= 2 && cr >= c.width - 2 && cb >= c.height - 2) {
            entry.runs = [];
          } else {
            entry.runs = entry.runs.filter((r) => {
              const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
              return cx < cl || cx > cr || cy < ct || cy > cb;
            });
          }
          entry.cw = c.width;
          entry.ch = c.height;
          schedule();
        }
      }
    } catch {}
    return origClear.apply(this, arguments);
  };

  function recordText(ctx, text, x, y) {
    try {
      const c = ctx.canvas;
      if (!isDocsCanvas(c)) return;
      const clean = String(text ?? "").replace(BIDI, "");
      if (!clean) return;
      const id = idOf(c);
      let entry = runsById.get(id);
      if (!entry || entry.cw !== c.width || entry.ch !== c.height) {
        entry = { canvas: c, cw: c.width, ch: c.height, runs: [], at: Date.now() };
        runsById.set(id, entry);
      }
      entry.at = Date.now();
      const m = ctx.getTransform();
      const sx = Math.hypot(m.a, m.b) || 1;
      const sy = Math.hypot(m.c, m.d) || 1;
      const met = ctx.measureText(String(text));
      const w = met.width * sx;
      if (w <= 0 && !clean.trim()) return;
      const fm = /([\d.]+)px/.exec(ctx.font || "");
      const fs = (fm ? parseFloat(fm[1]) : 14) * sy;
      let tx = m.a * x + m.c * y + m.e;
      const ty = m.b * x + m.d * y + m.f;
      const align = ctx.textAlign;
      if (align === "center") tx -= w / 2;
      else if (align === "right" || align === "end") tx -= w;
      const asc = (met.fontBoundingBoxAscent || met.actualBoundingBoxAscent || (fs / sy) * 0.82) * sy;
      const desc = (met.fontBoundingBoxDescent || met.actualBoundingBoxDescent || (fs / sy) * 0.22) * sy;
      const h = Math.max(asc + desc, fs * 1.1);
      const top = ty - asc;
      // Avoid exact duplicate overdraws on the same coordinates
      const prev = entry.runs[entry.runs.length - 1];
      if (prev && prev.t === clean && Math.abs(prev.x - tx) < 1 && Math.abs(prev.b - ty) < 1) return;
      entry.runs.push({ t: clean, x: tx, y: top, w, h, b: ty, fs, f: ctx.font || "" });
      schedule();
    } catch {}
  }

  proto.fillText = function (text, x, y) {
    recordText(this, text, x, y);
    return origFill.apply(this, arguments);
  };
  proto.strokeText = function (text, x, y) {
    recordText(this, text, x, y);
    return origStroke.apply(this, arguments);
  };

  // Setting canvas.width / canvas.height clears a canvas without calling clearRect
  for (const prop of ["width", "height"]) {
    try {
      const desc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, prop);
      if (!desc || !desc.set || !desc.configurable) continue;
      Object.defineProperty(HTMLCanvasElement.prototype, prop, {
        ...desc,
        set(v) {
          const id = this.dataset && this.dataset.ttsCanvasId;
          if (id && runsById.has(id)) { runsById.get(id).runs = []; schedule(); }
          return desc.set.call(this, v);
        },
      });
    } catch {}
  }
})();
