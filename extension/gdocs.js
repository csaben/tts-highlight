// Google Docs adapter (ISOLATED world, loaded before content.js).
// Receives canvas text runs captured by gdocs-hook.js (MAIN world), groups them into
// lines and paragraph blocks, reads selections from .docs-texteventtarget-iframe, and
// paints overlay highlights over the Docs canvas (clipped to the editor viewport).
(function (root) {
  const isGdocs = () =>
    /(^|\.)docs\.google\.com$/.test(location.hostname) && /^\/document\//.test(location.pathname);

  if (!isGdocs()) { root.ttsGdocs = null; return; }

  const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const LIST_RE = /^(?:[•●○■▪◦‣⁃–—-]|\d+[.)]|[a-zA-Z][.)])\s/;
  const measureCtx = (() => {
    try { return document.createElement("canvas").getContext("2d"); } catch { return null; }
  })();

  function createGdocs(life, onUpdate, buildDoc) {
    const sig = { signal: life.signal };
    let snapshot = {}; // canvasId -> { cw, ch, runs }
    let hlHost = null;
    const layers = {}; // name -> container div
    const activeBoxes = new Map(); // name -> [{ piece, a, b }] | null

    // ---- overlay highlight host (clipped to .kix-appview-editor) --------------------------
    function editorRect() {
      const ed = document.querySelector(".kix-appview-editor");
      if (ed) {
        const r = ed.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return r;
      }
      return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight, right: window.innerWidth, bottom: window.innerHeight };
    }

    function ensureOverlay() {
      if (hlHost && hlHost.isConnected) return hlHost;
      // sweep leftovers from previous extension copy
      for (const el of document.documentElement.children) {
        if (el.dataset && el.dataset.ttsGdocsHl !== undefined) el.remove();
      }
      hlHost = document.createElement("div");
      hlHost.dataset.ttsGdocsHl = "";
      hlHost.style.cssText = "position:fixed;pointer-events:none;z-index:2147483640;overflow:hidden;";
      const sh = hlHost.attachShadow({ mode: "open" });
      sh.innerHTML = `<style>
        .l{position:absolute;inset:0;pointer-events:none}
        .b{position:absolute;box-sizing:border-box;pointer-events:none}
        .indexed .b{border-bottom:2px dotted rgba(60,140,255,0.8)}
        .preview .b{background:rgba(60,140,255,0.28);border-radius:2px}
        .sentence .b{background:rgba(255,214,0,0.28);border-radius:2px;mix-blend-mode:multiply}
        .word .b{background:rgba(255,170,0,0.68);border-radius:2px;mix-blend-mode:multiply}
      </style>
      <div class="l indexed"></div>
      <div class="l preview"></div>
      <div class="l sentence"></div>
      <div class="l word"></div>`;
      layers["tts-indexed"] = sh.querySelector(".indexed");
      layers["tts-preview"] = sh.querySelector(".preview");
      layers["tts-sentence"] = sh.querySelector(".sentence");
      layers["tts-word"] = sh.querySelector(".word");
      document.documentElement.appendChild(hlHost);
      positionHost();
      return hlHost;
    }

    function positionHost() {
      if (!hlHost) return;
      const r = editorRect();
      hlHost.style.left = r.left + "px";
      hlHost.style.top = r.top + "px";
      hlHost.style.width = r.width + "px";
      hlHost.style.height = r.height + "px";
    }

    // Fractional x range [0..1] within a piece for character slice [lo..hi]
    function charFracs(piece, lo, hi) {
      const len = piece.text.length || 1;
      if (lo <= 0 && hi >= len) return [0, 1];
      if (measureCtx && piece.font) {
        try {
          measureCtx.font = piece.font;
          const total = measureCtx.measureText(piece.text).width;
          if (total > 0) {
            const x0 = lo > 0 ? measureCtx.measureText(piece.text.slice(0, lo)).width / total : 0;
            const x1 = hi < len ? measureCtx.measureText(piece.text.slice(0, hi)).width / total : 1;
            return [Math.max(0, Math.min(1, x0)), Math.max(0, Math.min(1, x1))];
          }
        } catch {}
      }
      return [lo / len, hi / len];
    }

    function pieceRects(pieces, start, end) {
      const out = [];
      if (!pieces || !pieces.length || end <= start) return out;
      // binary search first piece whose end > start
      let lo = 0, hi = pieces.length - 1, idx = pieces.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pieces[mid].end > start) { idx = mid; hi = mid - 1; } else lo = mid + 1;
      }
      for (let i = idx; i < pieces.length && pieces[i].start < end; i++) {
        const p = pieces[i];
        const a = Math.max(start, p.start) - p.start;
        const b = Math.min(end, p.end) - p.start;
        if (b <= a) continue;
        out.push({ piece: p, a, b });
      }
      return out;
    }

    function renderLayer(name) {
      const boxList = activeBoxes.get(name);
      const container = layers[name];
      if (!container) return;
      container.textContent = "";
      if (!boxList || !boxList.length) return;
      const hostR = editorRect();
      const canvasRects = new Map();
      const getCR = (c) => {
        let r = canvasRects.get(c);
        if (!r) { r = c.isConnected ? c.getBoundingClientRect() : null; canvasRects.set(c, r); }
        return r;
      };
      // Compute raw rects and merge adjacent rects on the same line so highlights stay seamless
      const raw = [];
      for (const item of boxList) {
        const p = item.piece;
        const cr = getCR(p.canvas);
        if (!cr || !cr.width || !cr.height) continue;
        const [f0, f1] = charFracs(p, item.a, item.b);
        const left = cr.left + (p.nx + p.nw * f0) * cr.width - hostR.left;
        const top = cr.top + p.ny * cr.height - hostR.top;
        const width = Math.max(2, p.nw * (f1 - f0) * cr.width);
        const height = Math.max(4, p.nh * cr.height);
        if (top + height < -40 || top > hostR.height + 40) continue;
        raw.push({ left, top, right: left + width, bottom: top + height, lineKey: p.lineKey });
      }
      const merged = [];
      for (const r of raw) {
        const prev = merged[merged.length - 1];
        if (prev && prev.lineKey === r.lineKey && r.left <= prev.right + 14) {
          prev.left = Math.min(prev.left, r.left);
          prev.top = Math.min(prev.top, r.top);
          prev.right = Math.max(prev.right, r.right);
          prev.bottom = Math.max(prev.bottom, r.bottom);
        } else {
          merged.push({ ...r });
        }
      }
      const frag = document.createDocumentFragment();
      for (const r of merged) {
        const d = document.createElement("div");
        d.className = "b";
        d.style.left = r.left + "px";
        d.style.top = r.top + "px";
        d.style.width = (r.right - r.left) + "px";
        d.style.height = (r.bottom - r.top) + "px";
        frag.appendChild(d);
      }
      container.appendChild(frag);
    }

    let layoutRaf = 0;
    function relayout() {
      layoutRaf = 0;
      if (!hlHost || !activeBoxes.size) return;
      positionHost();
      for (const name of activeBoxes.keys()) renderLayer(name);
    }
    function scheduleRelayout() {
      if (!layoutRaf && activeBoxes.size) layoutRaf = requestAnimationFrame(relayout);
    }
    window.addEventListener("scroll", scheduleRelayout, { capture: true, ...sig });
    window.addEventListener("resize", scheduleRelayout, sig);

    function setHighlight(name, doc, ranges) {
      if (!ranges || !ranges.length) return clearHighlight(name);
      ensureOverlay();
      const boxes = [];
      for (const [s, e] of ranges) boxes.push(...pieceRects(doc.pieces, s, e));
      activeBoxes.set(name, boxes);
      if (layers[name]) layers[name].dataset.text = ranges.map(([s, e]) => doc.full.slice(s, e)).join("\n");
      positionHost();
      renderLayer(name);
    }

    function clearHighlight(name) {
      activeBoxes.delete(name);
      if (layers[name]) { layers[name].textContent = ""; delete layers[name].dataset.text; }
    }

    function scrollRangeIntoView(doc, start, end) {
      const boxes = pieceRects(doc.pieces, start, end);
      if (!boxes.length) return;
      const p = boxes[0].piece;
      if (!p.canvas.isConnected) return;
      const cr = p.canvas.getBoundingClientRect();
      const top = cr.top + p.ny * cr.height;
      const bottom = top + p.nh * cr.height;
      const ed = document.querySelector(".kix-appview-editor");
      const er = editorRect();
      if (top < er.top + 60 || bottom > er.bottom - 90) {
        if (ed) ed.scrollBy({ top: top - (er.top + er.height * 0.35), behavior: "smooth" });
      }
    }

    // ---- collect runs from canvases (plus SVG fallback if Screen Reader / Annotated mode) --
    function collectRuns() {
      const canvases = [...document.querySelectorAll("canvas[data-tts-canvas-id]")]
        .filter((c) => c.isConnected && snapshot[c.dataset.ttsCanvasId]?.runs?.length);
      if (canvases.length) {
        canvases.sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          return Math.abs(ra.top - rb.top) > 10 ? ra.top - rb.top : ra.left - rb.left;
        });
        return canvases.map((canvas) => {
          const entry = snapshot[canvas.dataset.ttsCanvasId];
          return { canvas, cw: entry.cw || canvas.width || 1, ch: entry.ch || canvas.height || 1, runs: entry.runs };
        });
      }
      // Fallback: if Google Docs already rendered SVG annotation rects (e.g. Screen Reader mode)
      const svgs = [...document.querySelectorAll(".kix-canvas-tile-content svg")]
        .filter((s) => s.isConnected && s.querySelector("rect[aria-label]"));
      if (!svgs.length) return [];
      svgs.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      return svgs.map((svg) => {
        const sr = svg.getBoundingClientRect();
        const cw = sr.width || 1, ch = sr.height || 1;
        const runs = [...svg.querySelectorAll("rect[aria-label]")].map((r) => {
          const rr = r.getBoundingClientRect();
          const t = (r.getAttribute("aria-label") || "").replace(BIDI, "");
          const font = r.getAttribute("data-font-css") || "";
          const fm = /([\d.]+)px/.exec(font);
          const fs = fm ? parseFloat(fm[1]) : Math.max(10, rr.height * 0.8);
          return { t, x: rr.left - sr.left, y: rr.top - sr.top, w: rr.width, h: rr.height, b: rr.bottom - sr.top, fs, f: font };
        }).filter((r) => r.t && r.w > 0 && r.h > 0);
        return { canvas: svg, cw, ch, runs };
      }).filter((p) => p.runs.length);
    }

    function firstWordWidth(line) {
      const r = line.runs[0];
      if (!r) return 0;
      const m = /^\s*(\S+)/.exec(r.t);
      if (!m) return r.w;
      const frac = m[0].length / (r.t.length || 1);
      return r.w * frac;
    }

    function indexDoc() {
      const pages = collectRuns();
      if (!pages.length) return null;

      // 1. Group runs into visual lines per page
      const allLines = [];
      let lineSeq = 0;
      for (let pi = 0; pi < pages.length; pi++) {
        const { canvas, cw, ch, runs } = pages[pi];
        const sorted = [...runs].sort((a, b) => a.b - b.b || a.x - b.x);
        const lines = [];
        for (const r of sorted) {
          if (!r.t) continue;
          const prev = lines[lines.length - 1];
          if (prev && Math.abs(r.b - prev.b) <= Math.max(prev.fs, r.fs) * 0.45) {
            prev.runs.push(r);
            prev.b = (prev.b * (prev.runs.length - 1) + r.b) / prev.runs.length;
            prev.top = Math.min(prev.top, r.y);
            prev.bottom = Math.max(prev.bottom, r.y + r.h);
            prev.fs = Math.max(prev.fs, r.fs);
          } else {
            lines.push({
              page: pi, canvas, cw, ch, lineKey: ++lineSeq,
              b: r.b, top: r.y, bottom: r.y + r.h, fs: r.fs, runs: [r],
            });
          }
        }
        // Sort runs within each line left-to-right and measure page right margin
        let maxRight = 0;
        for (const l of lines) {
          l.runs.sort((a, b) => a.x - b.x);
          // Dedup overlapping identical runs on the same line
          const dedup = [];
          for (const r of l.runs) {
            const p = dedup[dedup.length - 1];
            if (p && p.t === r.t && Math.abs(p.x - r.x) < 1.5) continue;
            dedup.push(r);
          }
          l.runs = dedup;
          l.left = l.runs[0].x;
          l.right = Math.max(...l.runs.map((r) => r.x + r.w));
          l.h = l.bottom - l.top;
          l.text = l.runs.map((r) => r.t).join("").trim();
          if (l.right > maxRight) maxRight = l.right;
        }
        const kept = lines.filter((l) => l.text);
        for (const l of kept) { l.pageRight = maxRight; allLines.push(l); }
      }
      if (!allLines.length) return null;

      // 2. Group lines into blocks (paragraphs, headings, list items) and build flat text + pieces
      let full = "";
      const pieces = [];
      const lineBlocks = []; // parallel to allLines -> blockId
      let blockId = 0;

      for (let li = 0; li < allLines.length; li++) {
        const l = allLines[li];
        const prev = li > 0 ? allLines[li - 1] : null;
        let newBlock = false;
        if (prev) {
          if (prev.page !== l.page) {
            // Across pages: treat as new block if previous page ended with sentence end or font changed
            if (/[.!?…:"'”’)\]]$/.test(prev.text) || Math.abs(l.fs - prev.fs) > 1.5 || LIST_RE.test(l.text)) {
              newBlock = true;
            }
          } else {
            const dy = l.b - prev.b;
            const avgH = Math.max(prev.h, l.h, prev.fs * 1.15);
            const firstW = firstWordWidth(l);
            const shortPrev = l.pageRight > 0 && (prev.right + firstW + prev.fs * 0.5 < l.pageRight - prev.fs * 1.5);
            if (
              dy > avgH * 1.55 ||
              Math.abs(l.fs - prev.fs) > 1.5 ||
              LIST_RE.test(l.text) ||
              l.left - prev.left > l.fs * 1.2 ||
              shortPrev
            ) {
              newBlock = true;
            }
          }
          if (newBlock) { blockId++; full += "\n"; }
          else if (full && !/\s$/.test(full)) full += " ";
        }
        lineBlocks.push(blockId);
        const bid = blockId;
        let prevRun = null;
        for (const r of l.runs) {
          if (prevRun) {
            const gap = r.x - (prevRun.x + prevRun.w);
            if (gap > r.fs * 0.18 && full && !/\s$/.test(full) && !/^\s/.test(r.t)) full += " ";
          }
          const start = full.length;
          full += r.t;
          pieces.push({
            canvas: l.canvas,
            nx: r.x / l.cw,
            ny: r.y / l.ch,
            nw: r.w / l.cw,
            nh: r.h / l.ch,
            lineKey: l.lineKey,
            font: r.f,
            text: r.t,
            start,
            end: full.length,
            blockId: bid,
          });
          prevRun = r;
        }
      }

      if (!full.trim() || !pieces.length) return null;
      const d = buildDoc(full, pieces);
      d.isGdocs = true;
      // Group segments into blocks by blockId
      const blocks = [];
      let pi = 0;
      d.segs.forEach((s, i) => {
        while (pi + 1 < pieces.length && pieces[pi].end <= s.start) pi++;
        const bid = pieces[pi].blockId;
        const last = blocks[blocks.length - 1];
        if (last && last.id === bid) { last.last = i; last.end = s.end; }
        else blocks.push({ id: bid, first: i, last: i, start: s.start, end: s.end });
        s.block = blocks.length - 1;
      });
      d.blocks = blocks;
      return d;
    }

    // ---- hit-testing: block under screen point (x, y) -------------------------------------
    function blockAt(doc, x, y) {
      if (!doc || !doc.pieces || !doc.blocks) return -1;
      const er = editorRect();
      if (x < er.left || x > er.right || y < er.top || y > er.bottom) return -1;
      const canvasRects = new Map();
      const getCR = (c) => {
        let r = canvasRects.get(c);
        if (!r) { r = c.isConnected ? c.getBoundingClientRect() : null; canvasRects.set(c, r); }
        return r;
      };
      // Check each block's line bounding boxes (with 5px pad)
      let bestBlock = -1, bestDist = Infinity;
      for (let bi = 0; bi < doc.blocks.length; bi++) {
        const blk = doc.blocks[bi];
        const boxes = pieceRects(doc.pieces, blk.start, blk.end);
        // Merge per line so clicking between two runs on the same line hits the block
        const lineRects = new Map();
        for (const { piece: p } of boxes) {
          const cr = getCR(p.canvas);
          if (!cr) continue;
          const l = cr.left + p.nx * cr.width;
          const t = cr.top + p.ny * cr.height;
          const r = l + p.nw * cr.width;
          const b = t + p.nh * cr.height;
          const cur = lineRects.get(p.lineKey);
          if (cur) { cur.l = Math.min(cur.l, l); cur.t = Math.min(cur.t, t); cur.r = Math.max(cur.r, r); cur.b = Math.max(cur.b, b); }
          else lineRects.set(p.lineKey, { l, t, r, b });
        }
        for (const lr of lineRects.values()) {
          if (x >= lr.l - 6 && x <= lr.r + 6 && y >= lr.t - 5 && y <= lr.b + 5) {
            const dist = Math.abs(y - (lr.t + lr.b) / 2);
            if (dist < bestDist) { bestDist = dist; bestBlock = bi; }
          }
        }
      }
      return bestBlock;
    }

    // ---- Google Docs selection from hidden .docs-texteventtarget-iframe -------------------
    function getSelectionText() {
      const f = document.querySelector(".docs-texteventtarget-iframe");
      try {
        const idoc = f && f.contentDocument;
        if (!idoc) return "";
        const sel = idoc.getSelection();
        let t = sel ? sel.toString() : "";
        // Google Docs keeps only a "\u00a0" placeholder in the hidden iframe until a copy
        // event fires; trigger copy and preventDefault in bubble phase so Docs populates
        // the selection without overwriting the user's clipboard.
        if (!t.replace(/\u00a0/g, "").trim()) {
          let clip = "";
          const onCopy = (e) => {
            try { clip = e.clipboardData?.getData("text/plain") || ""; } catch {}
            e.preventDefault();
          };
          idoc.addEventListener("copy", onCopy, false);
          try { idoc.execCommand("copy"); } catch {}
          idoc.removeEventListener("copy", onCopy, false);
          t = clip || (idoc.getSelection()?.toString() || "");
        }
        t = t.replace(BIDI, "");
        return t.replace(/\u00a0/g, " ").trim() ? t : "";
      } catch {}
      return "";
    }

    // Match selection text back to the indexed canvas doc so selection reads STILL highlight!
    function grabSelection(pageIdx) {
      const selText = getSelectionText();
      if (!selText) return null;
      if (pageIdx && pageIdx.isGdocs && pageIdx.full) {
        // Normalize whitespace to match across soft wraps vs hard newlines
        const norm = (s) => {
          let out = "", map = [];
          let inWs = true;
          for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (/\s/.test(c)) {
              if (!inWs) { out += " "; map.push(i); inWs = true; }
            } else {
              out += c; map.push(i); inWs = false;
            }
          }
          if (out.endsWith(" ")) { out = out.slice(0, -1); map.pop(); }
          return { out, map };
        };
        const needle = norm(selText).out;
        const hay = norm(pageIdx.full);
        if (needle.length >= 2) {
          const hits = [];
          for (let pos = 0; (pos = hay.out.indexOf(needle, pos)) >= 0; pos += 1) {
            const start = hay.map[pos];
            const endIdx = pos + needle.length - 1;
            const end = (endIdx < hay.map.length ? hay.map[endIdx] : pageIdx.full.length - 1) + 1;
            hits.push([start, end]);
          }
          if (hits.length) {
            // Prefer a match currently visible in the editor viewport
            const er = editorRect();
            const pick = hits.find(([s, e]) => {
              const bx = pieceRects(pageIdx.pieces, s, e);
              if (!bx.length || !bx[0].piece.canvas.isConnected) return false;
              const cr = bx[0].piece.canvas.getBoundingClientRect();
              const y = cr.top + bx[0].piece.ny * cr.height;
              return y >= er.top - 50 && y <= er.bottom + 50;
            }) || hits[0];
            const [s, e] = pick;
            const sub = buildDoc(pageIdx.full.slice(s, e), pageIdx.pieces.map((p) => ({ ...p, start: p.start - s, end: p.end - s })).filter((p) => p.end > 0 && p.start < e - s));
            sub.isGdocs = true;
            return sub;
          }
        }
      }
      return buildDoc(selText, null);
    }

    // ---- forward keyboard events from .docs-texteventtarget-iframe to content.js ----------
    // Focus lives inside that about:blank iframe while editing/reading a Google Doc, so
    // Alt-tap / Hold-Alt / Esc listeners on the top window wouldn't see them otherwise.
    const wiredFrames = new WeakSet();
    function wireKeyHandlers(onKeyDown, onKeyUp) {
      const attach = () => {
        const f = document.querySelector(".docs-texteventtarget-iframe");
        try {
          const w = f && f.contentWindow;
          if (!w || wiredFrames.has(w)) return;
          wiredFrames.add(w);
          w.addEventListener("keydown", onKeyDown, { capture: true, ...sig });
          w.addEventListener("keyup", onKeyUp, { capture: true, ...sig });
        } catch {}
      };
      attach();
      const mo = new MutationObserver(attach);
      if (document.body) mo.observe(document.body, { childList: true, subtree: true });
      life.signal.addEventListener("abort", () => mo.disconnect());
    }

    // ---- subscribe to MAIN-world canvas paint stream --------------------------------------
    document.addEventListener("tts-gdocs-runs", (e) => {
      try {
        snapshot = typeof e.detail === "string" ? JSON.parse(e.detail) : (e.detail || {});
      } catch { return; }
      onUpdate();
    }, sig);
    // Request any canvases already painted before content.js booted (defer one microtask so
    // content.js finishes initializing its state before the synchronous event fires)
    queueMicrotask(() => {
      if (!life.signal.aborted) document.dispatchEvent(new CustomEvent("tts-gdocs-sync"));
    });

    function teardown() {
      if (layoutRaf) cancelAnimationFrame(layoutRaf);
      activeBoxes.clear();
      if (hlHost) { hlHost.remove(); hlHost = null; }
    }

    return {
      indexDoc,
      blockAt,
      setHighlight,
      clearHighlight,
      scrollRangeIntoView,
      getSelectionText,
      grabSelection,
      wireKeyHandlers,
      teardown,
    };
  }

  root.ttsGdocs = { create: createGdocs };
})(typeof self !== "undefined" ? self : this);
