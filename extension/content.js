// Maps the current selection to DOM ranges, asks the background to read it, and paints
// sentence + estimated-word highlights (CSS Custom Highlight API, no DOM mutation) while
// the offscreen player reports progress. Also hosts the floating mini player.
(() => {
  // A reloaded extension re-injects this script into open tabs. The DOM event tells the
  // previous (now orphaned) copy to tear itself down; events cross isolated worlds.
  document.dispatchEvent(new CustomEvent("tts-read-aloud-reset"));
  const life = new AbortController();
  const sig = { capture: true, signal: life.signal };
  // After a reload this copy's chrome.* calls throw "Extension context invalidated".
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  // Sweep leftovers from older copies that predate the reset event (player + highlights).
  for (const el of document.documentElement.children) {
    if (el.dataset && el.dataset.ttsPlayer !== undefined) el.remove();
    else if (el.shadowRoot && el.shadowRoot.querySelector("button.voice[title='Switch voice']")) el.remove();
  }
  if (typeof CSS !== "undefined" && CSS.highlights) {
    for (const n of ["tts-sentence", "tts-word", "tts-indexed", "tts-preview"]) CSS.highlights.delete(n);
  }

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "OPTION", "TEMPLATE"]);
  const INLINE = new Set(["inline", "inline-block", "inline-flex", "contents", "ruby", "inline-grid"]);
  // page index skips chrome around the article and code blocks
  const PAGE_SKIP = "nav, footer, aside, pre, code, [role=navigation], [aria-hidden=true], [contenteditable=true], [data-no-copy=true], .no-copy, .sr-only";
  // Sites where the page index reads only the main content stream (tweets on x.com, chat
  // messages on grok.com / x.com/i/grok) without sidebar/header/button chrome. Evaluated
  // dynamically so SPA navigation (e.g. x.com/home -> x.com/i/grok) picks up the right rule.
  function pageOnly() {
    const h = location.hostname;
    if (/(^|\.)(x|twitter)\.com$/.test(h)) {
      if (/^\/i\/grok(\/|$)/.test(location.pathname)) {
        for (const sel of ['[data-message-bubble], .response-content-markdown', '[data-testid="grokResponse"]', '[data-testid="primaryColumn"]', 'main']) {
          if (document.querySelector(sel)) return sel;
        }
        return null;
      }
      return document.querySelector('[data-testid="tweetText"]') ? '[data-testid="tweetText"]' : null;
    }
    if (/(^|\.)grok\.com$/.test(h)) {
      for (const sel of ['[data-message-bubble], .response-content-markdown, .message-bubble', 'main, [role="main"]']) {
        if (document.querySelector(sel)) return sel;
      }
      return null;
    }
    return null;
  }
  const hasHL = typeof Highlight !== "undefined" && CSS.highlights;

  let doc = null; // {full, pieces, segs:[{start,end,words:[{start,end,w}]}]}
  let sessionId = null;
  let state = null; // last "seg" event
  let raf = 0;
  let lastWord = -1, lastSeg = -1;

  // ---- selection -> flat text with DOM mapping --------------------------------------------

  // ---- open shadow roots: some sites (web components) render the whole article inside one.
  // The page index walks them in rendered order, the highlight styles are adopted into each
  // (page styles don't reach inside), and hit-testing / mutation watching include them.
  const shadowRoots = new Set();
  const parentOf = (e) => e.parentElement || (e.parentNode && e.parentNode.host) || null; // crosses into the host
  function closestC(el, sel) {
    for (let e = el; e; e = e.getRootNode().host || null) { const m = e.closest(sel); if (m) return m; }
    return null;
  }
  let hlSheet = null;
  // via the background: a content script's own fetch of an extension file is blocked unless
  // the file is web-accessible (which would let pages detect the extension)
  if (alive()) chrome.runtime.sendMessage({ type: "tts-css" }).then((css) => {
    if (!css) return;
    hlSheet = new CSSStyleSheet(); hlSheet.replaceSync(css);
    for (const sr of shadowRoots) adoptHL(sr);
  }).catch(() => {});
  function adoptHL(sr) {
    if (!hlSheet || sr.adoptedStyleSheets.includes(hlSheet)) return;
    try { sr.adoptedStyleSheets = [...sr.adoptedStyleSheets, hlSheet]; } catch {}
  }
  function noteShadow(sr) {
    if (shadowRoots.has(sr)) return;
    shadowRoots.add(sr);
    adoptHL(sr);
    if (pageObserver) pageObserver.observe(sr, { childList: true, subtree: true, characterData: true });
  }
  // text nodes under `node` in rendered order: shadow content in place of the host's light DOM,
  // slotted nodes where their <slot> is; prunes skipped subtrees whole
  function composedText(node, skipSel, out = []) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) { out.push(c); continue; }
      if (c.nodeType !== 1 || SKIP.has(c.tagName) || c.dataset?.ttsPlayer !== undefined) continue;
      if (skipSel && c.matches(skipSel)) continue;
      if (c.shadowRoot) { noteShadow(c.shadowRoot); composedText(c.shadowRoot, skipSel, out); continue; }
      if (c.localName === "slot") {
        const a = c.assignedNodes();
        if (a.length) {
          for (const x of a) {
            if (x.nodeType === 3) out.push(x);
            else if (x.nodeType === 1 && !(skipSel && x.matches(skipSel))) {
              if (x.shadowRoot) { noteShadow(x.shadowRoot); composedText(x.shadowRoot, skipSel, out); }
              else composedText(x, skipSel, out);
            }
          }
          continue;
        }
      }
      composedText(c, skipSel, out);
    }
    return out;
  }

  function blockOf(el, cache) {
    let e = el;
    while (e && e !== document.body) {
      let d = cache.get(e);
      if (d === undefined) { d = getComputedStyle(e).display; cache.set(e, d); }
      if (!INLINE.has(d)) return e;
      e = parentOf(e);
    }
    return document.body;
  }

  function collect(range, page = false) {
    let root = range.commonAncestorContainer;
    if (root.nodeType !== 1) root = root.parentNode;
    const pieces = [];
    let full = "";
    let prevBlock = null;
    const cache = new Map();
    const ws = new Map();
    const keepsBreaks = (el) => {
      let v = ws.get(el);
      if (v === undefined) {
        const cs = getComputedStyle(el);
        v = cs.whiteSpaceCollapse ? cs.whiteSpaceCollapse !== "collapse" : /^(pre|break-spaces)/.test(cs.whiteSpace);
        ws.set(el, v);
      }
      return v;
    };
    let nodes;
    if (page) {
      const only = pageOnly();
      const srCache = new Map();
      // Skip 1x1 clipped screen-reader-only labels (e.g. Grok's hidden "You"/"Grok" headings)
      const isSrOnly = (el) => {
        for (let e = el; e && e !== document.body; e = parentOf(e)) {
          let v = srCache.get(e);
          if (v === undefined) {
            const r = e.getBoundingClientRect();
            if (r.width <= 1 && r.height <= 1 && (r.width > 0 || r.height > 0)) {
              const cs = getComputedStyle(e);
              v = cs.overflow === "hidden" || cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)";
            } else {
              v = false;
            }
            srCache.set(e, v);
          }
          if (v) return true;
        }
        return false;
      };
      // whole page: composed walk (enters shadow roots); PAGE_SKIP may sit above a shadow host
      nodes = composedText(document.body, PAGE_SKIP).filter((n) => {
        const p = n.parentElement;
        if (!p) return false;
        if (only && !closestC(p, only)) return false;
        if (p.getRootNode() !== document && closestC(p, PAGE_SKIP)) return false;
        if (p.checkVisibility && !p.checkVisibility()) return false;
        return !isSrOnly(p);
      });
    } else {
      nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (!range.intersectsNode(n)) return NodeFilter.FILTER_REJECT;
          const p = n.parentElement;
          if (!p || SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          if (p.checkVisibility && !p.checkVisibility()) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    }
    let curMath = null;
    for (const n of nodes) {
      // A formula (KaTeX / MathJax / <math>) becomes one piece whose text is its spoken
      // form; its other text nodes (visual spans + hidden MathML copy) are skipped.
      const mathEl = mathOf(n.parentElement);
      if (mathEl) {
        if (mathEl === curMath) continue;
        curMath = mathEl;
        const said = speakMath(mathEl);
        if (!said) continue;
        const block = blockOf(mathEl.parentElement || mathEl, cache);
        if (prevBlock && block !== prevBlock) full += "\n";
        else if (full && !/\s$/.test(full)) full += " ";
        prevBlock = block;
        pieces.push({ node: n, nodeStart: 0, start: full.length, end: full.length + said.length, block, math: mathEl });
        full += said + " ";
        continue;
      }
      const a = n === range.startContainer ? range.startOffset : 0;
      const b = n === range.endContainer ? range.endOffset : n.data.length;
      if (b <= a) continue;
      const block = blockOf(n.parentElement, cache);
      if (prevBlock && (block !== prevBlock || afterBr(n, block))) full += "\n";
      prevBlock = block;
      pieces.push({ node: n, nodeStart: a, start: full.length, end: full.length + (b - a), block });
      // Newlines in the HTML source render as spaces; only elements that keep line breaks
      // (pre, pre-wrap, pre-line: X posts) mean a real break. Read as "\n" they split
      // sentences mid-phrase ("For the last few | years"), each an audible gap. Same length,
      // so offsets still map 1:1 onto the node.
      const t = n.data.slice(a, b);
      full += t.includes("\n") && !keepsBreaks(n.parentElement) ? t.replace(/[\r\n]/g, " ") : t;
    }
    return { full, pieces };
  }

  // a <br> right before this text (possibly at an ancestor level within the block) = line break
  function afterBr(n, block) {
    for (let e = n; e && e !== block; e = e.parentNode) {
      let s = e.previousSibling;
      while (s && s.nodeType === 3 && !s.data.trim()) s = s.previousSibling;
      if (s) return s.nodeName === "BR";
    }
    return false;
  }

  const MATH_ROOTS = [".katex", "mjx-container", "math"];
  function mathOf(el) {
    if (!el) return null;
    for (const s of MATH_ROOTS) { const m = el.closest(s); if (m) return m; }
    return null;
  }
  function speakMath(el) {
    const ml = el.localName === "math" ? el : el.querySelector("math");
    let said = "";
    try { if (ml && typeof ttsMathSpeech === "function") said = ttsMathSpeech(ml); } catch {}
    return (said || el.textContent || "").replace(/\s+/g, " ").trim();
  }

  function domAt(pieces, pos, isEnd) {
    // binary search: first piece whose end > pos (start) / >= pos (end)
    let lo = 0, hi = pieces.length - 1, ans = pieces.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (isEnd ? pieces[mid].end >= pos : pieces[mid].end > pos) { ans = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    const p = pieces[ans];
    if (p.math) return isEnd ? [p.math, p.math.childNodes.length] : [p.math, 0]; // whole formula
    const off = Math.min(Math.max(pos, p.start), p.end) - p.start;
    return [p.node, p.nodeStart + off];
  }

  function makeRange(start, end) {
    try {
      const r = document.createRange();
      const [sn, so] = domAt(doc.pieces, start, false);
      const [en, eo] = domAt(doc.pieces, end, true);
      r.setStart(sn, so);
      r.setEnd(en, eo);
      return r;
    } catch { return null; }
  }

  function buildDoc(full, pieces) {
    const segs = ttsSegments(full).map((p) => {
      const words = [];
      const re = /\S+/g;
      const t = full.slice(p.start, p.end);
      let m, total = 0;
      while ((m = re.exec(t))) {
        // crude duration weight: letters + a pause bonus after punctuation
        let w = m[0].length + 2;
        if (/[,;:]$/.test(m[0])) w += 4;
        if (/[.!?…]["'”’)]*$/.test(m[0])) w += 7;
        words.push({ start: p.start + m.index, end: p.start + m.index + m[0].length, w, at: total });
        total += w;
      }
      for (const w of words) w.at /= total || 1;
      return { start: p.start, end: p.end, text: ttsClean(t), words, total: total || 1 };
    });
    return { full, pieces, segs };
  }

  // the selected range, with its real nodes when it is inside a shadow root (getRangeAt
  // reports those retargeted to the host)
  function selRange() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    if (shadowRoots.size && sel.getComposedRanges) {
      try {
        const [s] = sel.getComposedRanges({ shadowRoots: [...shadowRoots] });
        if (s && !s.collapsed && s.startContainer.getRootNode() === s.endContainer.getRootNode()) {
          const r = document.createRange(); r.setStart(s.startContainer, s.startOffset); r.setEnd(s.endContainer, s.endOffset);
          return r;
        }
      } catch {}
    }
    // older Chrome: getRangeAt has the shadow nodes but isCollapsed says true, so ask the range
    const r = sel.getRangeAt(0);
    return r.collapsed ? null : r;
  }

  function grabSelection(fallbackText) {
    if (gdocs) {
      if (pageDirty || !pageIdx) indexPage();
      const gd = gdocs.grabSelection(pageIdx);
      if (gd && gd.segs.length) return gd;
    }
    const ae = document.activeElement;
    if (ae && (ae.tagName === "TEXTAREA" || (ae.tagName === "INPUT" && /^(text|search|url|email)?$/i.test(ae.type)))) {
      const t = ae.value.slice(ae.selectionStart, ae.selectionEnd);
      if (t.trim()) return buildDoc(t, null);
    }
    const r = selRange();
    if (r) {
      const { full, pieces } = collect(r);
      if (full.trim() && pieces.length) return buildDoc(full, pieces);
    }
    if (fallbackText && fallbackText.trim()) return buildDoc(fallbackText, null);
    return null;
  }

  // ---- highlighting -----------------------------------------------------------------------

  function clearHL() {
    if (hasHL) { CSS.highlights.delete("tts-sentence"); CSS.highlights.delete("tts-word"); }
    if (gdocs) { gdocs.clearHighlight("tts-sentence"); gdocs.clearHighlight("tts-word"); }
    lastWord = lastSeg = -1;
  }

  function scrollIntoViewIfNeeded(r) {
    const b = r.getBoundingClientRect();
    if (!b.width && !b.height) return;
    const vh = window.innerHeight;
    if (b.top < 60 || b.bottom > vh - 90) {
      const el = r.startContainer.parentElement;
      if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  function tick() {
    raf = 0;
    if (!state || !doc) return;
    // state.index is a clip (several sentences, see ttsPack); find the sentence + word now
    // playing from the clip's elapsed fraction and the per-word duration weights
    const clip = doc.clips ? doc.clips[state.index] : [state.index, state.index];
    if (!clip || !doc.segs[clip[0]] || !doc.pieces) return;
    if (!doc.isGdocs && !hasHL) return;
    let t = state.t;
    if (state.playing) t += ((Date.now() - state.at) / 1000) * state.rate;
    // ~0.15 s of lead-in/out silence in each clip
    const dur = Math.max(0.3, (state.dur || 1) - 0.3);
    const frac = Math.min(0.999, Math.max(0, (t - 0.15) / dur));
    let total = 0;
    for (let k = clip[0]; k <= clip[1]; k++) total += doc.segs[k].total;
    let si = clip[0], acc = frac * total;
    while (si < clip[1] && acc >= doc.segs[si].total) { acc -= doc.segs[si].total; si++; }
    const seg = doc.segs[si];
    if (lastSeg !== si) {
      if (doc.isGdocs && gdocs) {
        gdocs.setHighlight("tts-sentence", doc, [[seg.start, seg.end]]);
        gdocs.scrollRangeIntoView(doc, seg.start, seg.end);
      } else {
        const r = makeRange(seg.start, seg.end);
        if (r) { CSS.highlights.set("tts-sentence", new Highlight(r)); scrollIntoViewIfNeeded(r); }
      }
      lastSeg = si;
      lastWord = -1;
    }
    const sf = acc / seg.total;
    let wi = 0;
    while (wi + 1 < seg.words.length && seg.words[wi + 1].at <= sf) wi++;
    if (wi !== lastWord && seg.words[wi]) {
      const w = seg.words[wi];
      if (doc.isGdocs && gdocs) {
        gdocs.setHighlight("tts-word", doc, [[w.start, w.end]]);
      } else {
        const r = makeRange(w.start, w.end);
        if (r) CSS.highlights.set("tts-word", new Highlight(r));
      }
      lastWord = wi;
    }
    if (state.playing) raf = requestAnimationFrame(tick);
  }

  // ---- mini player ------------------------------------------------------------------------

  let ui = null;
  function player(anchor) {
    if (ui) return ui;
    const host = document.createElement("div");
    host.dataset.ttsPlayer = "";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:18px;bottom:18px;";
    if (anchor && anchor.side) {
      // read-from-here: park at the right edge, level with the click, out of the text
      host.style.top = Math.min(window.innerHeight - 50, Math.max(8, anchor.y - 18)) + "px";
      host.style.bottom = "auto";
    } else if (anchor && (anchor.width || anchor.height)) {
      // just right of / below where the selection ended, clamped into the viewport
      const x = Math.min(window.innerWidth - 330, Math.max(8, anchor.right + 10));
      const y = Math.min(window.innerHeight - 50, Math.max(8, anchor.bottom + 8));
      host.style.left = x + "px"; host.style.top = y + "px";
      host.style.right = host.style.bottom = "auto";
    }
    const sh = host.attachShadow({ mode: "open" });
    sh.innerHTML = `
      <style>
        .p{font:13px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;display:flex;align-items:center;gap:4px;cursor:grab;touch-action:none;
           background:#16161a;color:#f2f2f2;border-radius:999px;padding:5px 8px;box-shadow:0 6px 24px #0006;
           user-select:none}
        button{all:unset;cursor:pointer;min-width:26px;height:26px;border-radius:999px;display:grid;place-items:center;
           color:inherit;font-size:13px;padding:0 4px}
        button:hover{background:#ffffff1c}
        .rate{min-width:38px;text-align:center;font-variant-numeric:tabular-nums;font-weight:600}
        .voice{font-weight:600;color:#ffcf4a;padding:0 8px}
        .st{color:#aaa;min-width:44px;font-variant-numeric:tabular-nums;padding-right:4px}
        .err{color:#ff8080;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      </style>
      <div class="p">
        <button class="voice" title="Switch voice"></button>
        <button data-a="prev" title="Previous sentence">⏮</button>
        <button data-a="toggle" class="pp" title="Pause / resume (Alt+Shift+P)">⏸</button>
        <button data-a="next" title="Next sentence">⏭</button>
        <button data-a="slower" title="Slower">−</button>
        <span class="rate"></span>
        <button data-a="faster" title="Faster">+</button>
        <span class="st"></span>
        <button data-a="stop" title="Stop (Alt+Shift+X)">✕</button>
      </div>`;
    const $ = (s) => sh.querySelector(s);
    let rate = 2, voice = "clark";
    let dragged = false;
    sh.addEventListener("click", (e) => {
      if (dragged) { dragged = false; return; }
      const b = e.target.closest("button");
      if (!b) return;
      const a = b.dataset.a;
      if (b.classList.contains("voice")) {
        voice = voice === "clark" ? "baldree" : "clark";
        $(".voice").textContent = voice === "clark" ? "Clark" : "Baldree";
        return send({ action: "voice", value: voice });
      }
      if (a === "slower" || a === "faster") {
        rate = Math.round((rate + (a === "faster" ? 0.25 : -0.25)) * 100) / 100;
        rate = Math.min(4, Math.max(0.5, rate));
        $(".rate").textContent = rate + "×";
        return send({ action: "rate", value: rate });
      }
      send({ action: a });
    });
    document.documentElement.appendChild(host);
    // drag from anywhere on the pill (buttons included) once the pointer moves a few px
    const pill = $(".p");
    pill.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const b = host.getBoundingClientRect();
      const x0 = e.clientX, y0 = e.clientY;
      const dx = x0 - b.left, dy = y0 - b.top;
      let moving = false;
      dragged = false;
      const move = (ev) => {
        if (!moving) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
          moving = dragged = true;
          pill.style.cursor = "grabbing";
        }
        host.style.left = Math.min(window.innerWidth - b.width, Math.max(0, ev.clientX - dx)) + "px";
        host.style.top = Math.min(window.innerHeight - b.height, Math.max(0, ev.clientY - dy)) + "px";
        host.style.right = host.style.bottom = "auto";
      };
      // window-level so a fast first move that leaves the pill still drags
      const up = () => {
        pill.style.cursor = "";
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
      e.preventDefault(); // no text selection / native drag while moving
    });
    ui = {
      set(o) {
        if (o.rate != null) { rate = o.rate; $(".rate").textContent = rate + "×"; }
        if (o.voice) { voice = o.voice; $(".voice").textContent = voice === "clark" ? "Clark" : "Baldree"; }
        if (o.playing != null) $(".pp").textContent = o.playing ? "⏸" : "▶";
        if (o.status != null) { const st = $(".st"); st.textContent = o.status; st.className = o.error ? "st err" : "st"; st.title = o.status; }
      },
      remove() { host.remove(); ui = null; },
    };
    return ui;
  }

  function send(m) {
    if (!alive()) return teardown();
    try { return chrome.runtime.sendMessage({ type: "tts-control", ...m }).catch(() => {}); }
    catch { teardown(); }
  }

  function finish() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    clearHL();
    state = null;
    doc = null;
    sessionId = null;
    if (ui) ui.remove();
  }

  // ---- messages ---------------------------------------------------------------------------

  // ---- page index: built eagerly on idle, synthesis stays lazy (offscreen fetches 3 ahead) ----

  let pageIdx = null, pageDirty = true, idxTimer = 0;
  let previewOn = false, altTimer = 0, hoverBlock = -1, mouse = [0, 0], hoverRaf = 0;
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 50));
  const gdocs = typeof ttsGdocs !== "undefined" && ttsGdocs
    ? ttsGdocs.create(life, () => {
        pageDirty = true;
        if (previewOn) { indexPage(); return; }
        scheduleIndex();
      }, buildDoc)
    : null;

  function indexPage() {
    if (!document.body) return;
    if (gdocs) {
      pageIdx = gdocs.indexDoc();
      pageDirty = false;
      if (previewOn) paintIndexed();
      return;
    }
    const r = document.createRange();
    r.selectNodeContents(document.body);
    const { full, pieces } = collect(r, true);
    pageIdx = full.trim() && pieces.length ? buildDoc(full, pieces) : null;
    if (pageIdx) {
      // group sentences into blocks (paragraph / heading / list item ...)
      const blocks = [];
      const nodeIdx = new Map(pieces.map((p, i) => [p.math || p.node, i])); // formulas keyed by element
      let pi = 0;
      pageIdx.segs.forEach((s, i) => {
        while (pi + 1 < pieces.length && pieces[pi].end <= s.start) pi++;
        const el = pieces[pi].block;
        const last = blocks[blocks.length - 1];
        if (last && last.el === el) { last.last = i; last.end = s.end; }
        else blocks.push({ el, first: i, last: i, start: s.start, end: s.end });
        s.block = blocks.length - 1;
      });
      pageIdx.blocks = blocks;
      pageIdx.nodeIdx = nodeIdx;
    }
    pageDirty = false;
    if (previewOn) paintIndexed();
  }
  function scheduleIndex() {
    pageDirty = true;
    clearTimeout(idxTimer);
    idxTimer = setTimeout(() => idle(indexPage, { timeout: 3000 }), 1000);
  }
  let pageObserver = null;
  if (document.body) {
    scheduleIndex();
    pageObserver = new MutationObserver(scheduleIndex);
    pageObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      let c = null;
      // shadowRoots option (Chrome 128+) lets the caret land inside those roots, not on the host
      if (shadowRoots.size) try { c = document.caretPositionFromPoint(x, y, { shadowRoots: [...shadowRoots] }); } catch {}
      if (!c) c = document.caretPositionFromPoint(x, y);
      return c ? [c.offsetNode, c.offset] : null;
    }
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    return r ? [r.startContainer, r.startOffset] : null;
  }

  // index of first piece at/after (node, offset) in document order
  function pieceAt(pieces, node, offset) {
    let lo = 0, hi = pieces.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1, pn = pieces[mid].node;
      const after = pn === node ? false : !!(node.compareDocumentPosition(pn) & Node.DOCUMENT_POSITION_PRECEDING);
      if (after) lo = mid + 1; else hi = mid;
    }
    const p = pieces[lo];
    if (!p) return -1;
    return p.node === node ? p.start + Math.max(0, Math.min(offset - p.nodeStart, p.end - p.start)) : p.start;
  }

  // first indexed text/math node inside an element (when caretPositionFromPoint lands on an
  // inline wrapper like <strong>, <em>, <a>, <span> instead of its child text node)
  function firstIndexedNode(el) {
    if (!el || !pageIdx) return null;
    const me = mathOf(el.nodeType === 1 ? el : el.parentElement);
    if (me && pageIdx.nodeIdx.has(me)) return me;
    if (el.nodeType === 3) return pageIdx.nodeIdx.has(el) ? el : null;
    if (el.nodeType !== 1) return null;
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const m = mathOf(n.parentElement);
      if (m && pageIdx.nodeIdx.has(m)) return m;
      if (pageIdx.nodeIdx.has(n)) return n;
    }
    return null;
  }

  // block under a screen point, or -1 (only real indexed text counts, not nav/code/gaps)
  function blockAt(x, y) {
    if (pageDirty || !pageIdx) indexPage();
    if (!pageIdx) return -1;
    if (gdocs && pageIdx.isGdocs) return gdocs.blockAt(pageIdx, x, y);
    const c = caretAt(x, y);
    if (c) {
      let [node, off] = c;
      if (node.nodeType !== 3) {
        const cand = node.childNodes[off] || node.childNodes[off - 1] || node;
        node = firstIndexedNode(cand) || firstIndexedNode(node) || cand;
        off = 0;
      }
      const me = mathOf(node.nodeType === 1 ? node : node.parentElement);
      const pi = pageIdx.nodeIdx.get(me || node);
      if (pi !== undefined) {
        // the caret snaps to the nearest text even in margins: require the point to be on the block
        const p = pageIdx.pieces[pi];
        const r = p.block.getBoundingClientRect();
        if (x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4) {
          const pos = p.math ? p.start : p.start + Math.max(0, Math.min(off - p.nodeStart, p.end - p.start));
          let lo = 0, hi = pageIdx.segs.length - 1;
          while (lo < hi) { const m = (lo + hi) >> 1; if (pageIdx.segs[m].end < pos) lo = m + 1; else hi = m; }
          return pageIdx.segs[lo] ? pageIdx.segs[lo].block : -1;
        }
      }
    }
    // Fallback when caret lands on inline borders/gaps inside an indexed block
    for (let i = 0; i < pageIdx.blocks.length; i++) {
      const blk = pageIdx.blocks[i];
      const br = blk.el.getBoundingClientRect();
      if (x < br.left - 4 || x > br.right + 4 || y < br.top - 4 || y > br.bottom + 4) continue;
      const rng = makeRangeIn(pageIdx, blk.start, blk.end);
      if (!rng) continue;
      for (const cr of rng.getClientRects()) {
        if (x >= cr.left - 4 && x <= cr.right + 4 && y >= cr.top - 4 && y <= cr.bottom + 4) return i;
      }
    }
    return -1;
  }

  async function readBlock(b, y) {
    const blk = pageIdx.blocks[b];
    await startDoc({ ...pageIdx, segs: pageIdx.segs.slice(blk.first) }, { side: true, y });
    return true;
  }

  async function readFrom(x, y) {
    const b = blockAt(x, y);
    return b < 0 ? false : readBlock(b, y);
  }

  // ---- Alt preview: hold Alt to see what's indexed + which block a click would start at ----

  function paintIndexed() {
    if (!pageIdx) return;
    if (gdocs && pageIdx.isGdocs) {
      gdocs.setHighlight("tts-indexed", pageIdx, pageIdx.blocks.map((b) => [b.start, b.end]));
      return;
    }
    if (!hasHL) return;
    const rs = [];
    for (const b of pageIdx.blocks) { const r = makeRangeIn(pageIdx, b.start, b.end); if (r) rs.push(r); }
    CSS.highlights.set("tts-indexed", new Highlight(...rs));
  }
  function makeRangeIn(d, start, end) {
    const saved = doc; doc = d;
    try { return makeRange(start, end); } finally { doc = saved; }
  }
  function paintHover() {
    hoverRaf = 0;
    if (!previewOn || (!hasHL && !gdocs)) return;
    const b = blockAt(mouse[0], mouse[1]);
    if (b === hoverBlock) return;
    hoverBlock = b;
    document.documentElement.style.cursor = b >= 0 ? "pointer" : "";
    if (gdocs && pageIdx?.isGdocs) {
      if (b < 0) { gdocs.clearHighlight("tts-preview"); return; }
      const blk = pageIdx.blocks[b];
      gdocs.setHighlight("tts-preview", pageIdx, [[blk.start, blk.end]]);
      return;
    }
    if (!hasHL) return;
    if (b < 0) { CSS.highlights.delete("tts-preview"); return; }
    const blk = pageIdx.blocks[b];
    const r = makeRangeIn(pageIdx, blk.start, blk.end);
    if (r) CSS.highlights.set("tts-preview", new Highlight(r));
  }
  function showPreview() {
    if (previewOn || !document.body) return;
    previewOn = true;
    if (pageDirty || !pageIdx) indexPage();
    paintIndexed();
    hoverBlock = -2;
    paintHover();
  }
  function hidePreview(force) {
    clearTimeout(altTimer);
    if (!previewOn || (pickMode && force !== true)) return; // pick mode stays up until Esc / pick
    if (pickMode) endPick();
    previewOn = false;
    hoverBlock = -1;
    document.documentElement.style.cursor = "";
    if (hasHL) { CSS.highlights.delete("tts-indexed"); CSS.highlights.delete("tts-preview"); }
    if (gdocs) { gdocs.clearHighlight("tts-indexed"); gdocs.clearHighlight("tts-preview"); }
  }

  // ---- pick mode: same preview, but it stays on and a plain click starts reading ----------

  // sticky = opened by tapping Alt: clicking a block reads from there and the mode stays up,
  // so you can jump around; tap Alt again (or Esc / ✕) to close.
  let pickMode = false, pickSticky = false, banner = null;
  function startPick(sticky = false) {
    if (!document.body) return;
    if (pickMode && pickSticky !== sticky) endPick(); // rebuild banner with the right text
    pickMode = true;
    pickSticky = sticky;
    previewOn = false; // force a fresh paint
    showPreview();
    if (!banner) {
      banner = document.createElement("div");
      banner.dataset.ttsPlayer = "";
      banner.style.cssText = "all:initial;position:fixed;z-index:2147483647;top:14px;left:50%;transform:translateX(-50%);";
      const sh = banner.attachShadow({ mode: "open" });
      sh.innerHTML = `<style>
          .b{font:13px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;display:flex;align-items:center;gap:10px;
             background:#16161a;color:#f2f2f2;border-radius:999px;padding:7px 8px 7px 14px;box-shadow:0 6px 24px #0006}
          i{font-style:normal;color:#7fb2ff;font-weight:600}
          button{all:unset;cursor:pointer;width:24px;height:24px;border-radius:999px;display:grid;place-items:center}
          button:hover{background:#ffffff1c}
        </style>
        <div class="b"><span><i>Click a highlighted block</i> to read from there · ${sticky ? "Alt or Esc to close" : "Esc to cancel"}</span>
          <button title="Cancel (Esc)">✕</button></div>`;
      sh.querySelector("button").addEventListener("click", () => hidePreview(true));
      document.documentElement.appendChild(banner);
    }
    if (pageIdx && !pageIdx.blocks.length) banner.shadowRoot.querySelector("span").textContent = "Nothing readable found on this page";
  }
  function endPick() {
    pickMode = pickSticky = false;
    if (banner) { banner.remove(); banner = null; }
  }

  document.addEventListener("pointermove", (e) => {
    mouse = [e.clientX, e.clientY];
    if (previewOn && !hoverRaf) hoverRaf = requestAnimationFrame(paintHover);
  }, sig);
  // the block under a still mouse changes as the page scrolls
  window.addEventListener("scroll", () => {
    if (previewOn && !hoverRaf) hoverRaf = requestAnimationFrame(paintHover);
  }, sig);
  // Alt: hold to preview (Alt+click reads); a quick tap on its own toggles sticky pick mode
  // (popup setting "Tap Alt to toggle", on by default).
  const ALT_TAP_MS = 400;
  let altToggle = true, altAt = 0, altClean = false;
  try {
    chrome.storage.sync.get({ altToggle: true }, (s) => { if (s) altToggle = s.altToggle; });
    chrome.storage.onChanged.addListener((c, area) => {
      if (area === "sync" && c.altToggle && alive()) altToggle = c.altToggle.newValue !== false;
    });
  } catch {}
  const onKeyDown = (e) => {
    if (!alive()) return teardown();
    const bareAlt = e.key === "Alt" && !e.ctrlKey && !e.shiftKey && !e.metaKey;
    if (bareAlt && !e.repeat) { altAt = Date.now(); altClean = true; }
    else if (e.key !== "Alt") altClean = false;
    if (pickMode) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hidePreview(true); }
      return; // scrolling keys etc. keep pick mode up
    }
    if (bareAlt && !e.repeat) {
      clearTimeout(altTimer);
      altTimer = setTimeout(showPreview, 150); // a quick Alt+Shift+R etc. never flashes it
    } else if (e.key !== "Alt") hidePreview();
  };
  const onKeyUp = (e) => {
    if (e.key !== "Alt") return;
    if (altToggle && altClean && Date.now() - altAt < ALT_TAP_MS) {
      altClean = false;
      e.preventDefault(); // keep Windows from moving focus to the browser menu
      if (pickMode) hidePreview(true); else startPick(true);
      return;
    }
    hidePreview();
  };
  window.addEventListener("keydown", onKeyDown, sig);
  window.addEventListener("keyup", onKeyUp, sig);
  if (gdocs) gdocs.wireKeyHandlers(onKeyDown, onKeyUp);
  document.addEventListener("pointerdown", () => (altClean = false), { capture: true, ...sig });
  // On Google Docs, prevent mousedown in pick mode / Alt+click from moving the editor caret
  if (gdocs) {
    document.addEventListener("mousedown", (e) => {
      if (!(e.altKey || pickMode) || e.shiftKey || e.ctrlKey || e.metaKey || e.button !== 0) return;
      if (e.target && e.target.dataset && e.target.dataset.ttsPlayer !== undefined) return;
      if (blockAt(e.clientX, e.clientY) >= 0) { e.preventDefault(); e.stopPropagation(); }
    }, sig);
  }
  window.addEventListener("blur", () => hidePreview(), sig);

  let lastCtx = null;
  document.addEventListener("contextmenu", (e) => (lastCtx = [e.clientX, e.clientY]), sig);
  // Click a block in pick mode (or Alt+click any time): read from the start of that block on
  document.addEventListener("click", (e) => {
    if (!(e.altKey || pickMode) || e.shiftKey || e.ctrlKey || e.metaKey || e.button !== 0) return;
    if (!alive()) return teardown(); // let the click through untouched
    const t = e.target;
    if (t && t.dataset && t.dataset.ttsPlayer !== undefined) return; // our banner / player
    if (t && t.closest && t.closest("input, textarea, select, [contenteditable=true]")) return;
    const b = blockAt(e.clientX, e.clientY);
    if (b < 0) return;
    e.preventDefault(); // a link click would otherwise navigate / Alt+click download
    e.stopPropagation();
    if (!pickSticky) hidePreview(true); // sticky mode stays up for the next jump
    readBlock(b, e.clientY);
  }, sig);

  async function start(text) {
    const d = grabSelection(text);
    let anchor = null;
    try {
      if (d && d.isGdocs) {
        anchor = { side: true, y: 120 };
      } else {
        const sr = selRange();
        if (sr) {
          const rects = sr.getClientRects();
          anchor = rects.length ? rects[rects.length - 1] : sr.getBoundingClientRect();
        } else if (document.activeElement) anchor = document.activeElement.getBoundingClientRect();
      }
    } catch {}
    if (!d || !d.segs.length) return false;
    await startDoc(d, anchor);
    return true;
  }

  const sentClips = new Map(); // first sentence text -> sentence texts of a clip already sent
  async function startDoc(d, anchor) {
    if (!alive()) return teardown();
    finish();
    doc = d;
    const p = player(anchor);
    p.set({ status: "…", playing: true });
    sessionId = Date.now().toString(36) + Math.random().toString(36).slice(2);
    // packed here, so a block read still starts at that block; clips sent before on this page
    // are reused where a read lands on their first sentence (their audio is in the cache)
    d.clips = ttsPack(d.segs, { known: (i) => {
      const c = sentClips.get(d.segs[i].text);
      return c && c.every((t, j) => d.segs[i + j] && d.segs[i + j].text === t) ? c.length : 0;
    } });
    if (sentClips.size > 5000) sentClips.clear();
    for (const [a, b] of d.clips) sentClips.set(d.segs[a].text, d.segs.slice(a, b + 1).map((s) => s.text));
    const segments = d.clips.map(([a, b]) => d.segs.slice(a, b + 1).map((s) => s.text).join(" "));
    const r = await chrome.runtime.sendMessage({ type: "tts-play", id: sessionId, segments });
    if (!r || r.error) { p.set({ status: r ? r.error : "no response", error: true }); return true; }
    p.set({ rate: r.rate, voice: r.voice });
    window.getSelection()?.removeAllRanges();
  }

  function onMessage(m, sender, reply) {
    if (m.type === "tts-start") {
      const ae = document.activeElement;
      const hasSel = !!selRange() ||
        (gdocs && !!gdocs.getSelectionText()) ||
        (ae && "selectionStart" in ae && ae.selectionEnd > ae.selectionStart);
      // command (no text) goes to every frame; only the one with a selection answers
      if (!hasSel && !m.text) return false;
      if (!m.text && !document.hasFocus()) return false;
      start(m.text).then((ok) => reply({ ok }), (e) => { console.error("[tts]", e); reply({ ok: false, error: String(e) }); });
      return true;
    }
    if (m.type === "tts-pick") {
      startPick();
      reply({ ok: true });
      return;
    }
    if (m.type === "tts-start-here") {
      if (!lastCtx || !document.hasFocus()) return false;
      readFrom(lastCtx[0], lastCtx[1]).then((ok) => reply({ ok }), () => reply({ ok: false }));
      return true;
    }
    if (m.type !== "tts-event" || m.id !== sessionId) return;
    const p = ui || player();
    if (m.ev === "seg") {
      state = m;
      p.set({ playing: m.playing, status: `${m.index + 1}/${m.total}`, rate: m.rate, voice: m.voice });
      if (raf) cancelAnimationFrame(raf);
      tick();
    } else if (m.ev === "loading") {
      if (state) state.playing = false;
      p.set({ status: `${m.index + 1}/${m.total} …`, voice: m.voice, playing: !m.paused });
    } else if (m.ev === "error") {
      p.set({ status: m.message, error: true, playing: false });
    } else if (m.ev === "done" || m.ev === "stopped") {
      finish();
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);

  function teardown() {
    if (life.signal.aborted) return;
    life.abort();
    if (pageObserver) pageObserver.disconnect();
    clearTimeout(idxTimer);
    hidePreview(true);
    finish();
    if (gdocs) gdocs.teardown();
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch {}
  }
  document.addEventListener("tts-read-aloud-reset", teardown, { signal: life.signal });
})();
