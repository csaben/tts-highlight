// Shared by content.js and background.js (importScripts). Splits text into TTS chunks.
// Returns [{start, end}] offsets into the input string. The first chunk is kept short so
// audio starts fast; later chunks are whole sentences (long ones split at commas).
(function (root) {
  const ABBREV = new Set([
    "mr", "mrs", "ms", "dr", "st", "vs", "jr", "sr", "prof", "inc", "ltd", "co", "etc",
    "e.g", "i.e", "fig", "no", "vol", "approx", "dept", "est", "u.s", "a.m", "p.m",
  ]);
  const CLOSERS = "\"'”’)]}»";
  const HAS_WORD = /[\p{L}\p{N}]/u;

  function sentences(s) {
    const out = [];
    let start = 0;
    const push = (a, b) => {
      while (a < b && /\s/.test(s[a])) a++;
      while (b > a && /\s/.test(s[b - 1])) b--;
      if (b > a && HAS_WORD.test(s.slice(a, b))) out.push({ start: a, end: b });
    };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === "\n") { push(start, i); start = i + 1; continue; }
      if (c !== "." && c !== "!" && c !== "?" && c !== "…") continue;
      let j = i + 1;
      while (j < s.length && ".!?…".includes(s[j])) j++;
      while (j < s.length && CLOSERS.includes(s[j])) j++;
      if (j < s.length && !/\s/.test(s[j])) continue; // 3.5, example.com
      // a lowercase word next means the sentence goes on: "and … and", "et al. found"
      let k = j;
      while (k < s.length && (s[k] === " " || s[k] === "\t")) k++;
      if (k < s.length && /\p{Ll}/u.test(s[k])) continue;
      if (c === ".") {
        const m = /([\p{L}.]+)$/u.exec(s.slice(Math.max(start, i - 12), i));
        const w = m ? m[1].toLowerCase() : "";
        if (ABBREV.has(w) || /^\p{Lu}$/u.test(m ? m[1] : "")) continue; // Dr. / J. Smith
      }
      push(start, j);
      start = j;
      i = j - 1;
    }
    push(start, s.length);
    return out;
  }

  function splitLong(s, seg, limit) {
    const out = [];
    let { start, end } = seg;
    while (end - start > limit) {
      const window = s.slice(start, start + limit);
      let cut = -1;
      const punct = /[,;:—–)](?=\s)/g;
      let m;
      while ((m = punct.exec(window))) if (m.index > 25) cut = m.index + 1;
      if (cut < 0) cut = window.lastIndexOf(" ");
      if (cut < 15) cut = limit;
      out.push({ start, end: start + cut });
      start += cut;
      while (start < end && /\s/.test(s[start])) start++;
    }
    if (end > start) out.push({ start, end });
    return out;
  }

  function ttsSegments(s, opts = {}) {
    const firstMax = opts.firstMax || 90;
    const maxLen = opts.maxLen || 260;
    const out = [];
    for (const sent of sentences(s)) {
      for (const p of splitLong(s, sent, out.length === 0 ? firstMax : maxLen)) {
        if (out.length === 0 && p.end - p.start > firstMax) {
          out.push(...splitLong(s, p, firstMax));
        } else if (HAS_WORD.test(s.slice(p.start, p.end))) {
          out.push(p);
        }
      }
    }
    return out;
  }

  // Groups consecutive segments into clips, one server request each: [[first, last], ...].
  // Each request costs ~1 s on top of synthesis, so sentence-sized clips came out at ~1.5×
  // realtime and ~250-char clips at ~2.4×; at 2–3× playback short clips ran the buffer dry (a
  // stall every few sentences, worst in dialogue). The first clip stays short so audio starts
  // fast, and sizes grow 1.5× per clip (90, 135, 200, 250): jumping straight from 90 to 250
  // meant clip 2 took longer to make than clip 1 took to play at 3×. Highlighting still goes
  // sentence by sentence inside a clip (content.js tick).
  function ttsPack(segs, opts = {}) {
    const firstMax = opts.firstMax || 90;
    const maxLen = opts.maxLen || 250;
    const out = [];
    let cur = null, len = 0;
    for (let i = 0; i < segs.length; i++) {
      // a clip already made from here (opts.known → its sentence count) is reused whole, so
      // jumping into text synthesized ahead of time hits the audio cache
      const kn = opts.known ? opts.known(i) : 0;
      if (kn > 0 && i + kn <= segs.length) {
        if (cur) out.push(cur);
        out.push([i, i + kn - 1]);
        cur = null; len = 0; i += kn - 1;
        continue;
      }
      const L = segs[i].end - segs[i].start;
      const lim = Math.min(maxLen, firstMax * Math.pow(1.5, out.length));
      if (cur && len + 1 + L <= lim) { cur[1] = i; len += 1 + L; continue; }
      if (cur) out.push(cur);
      cur = [i, i]; len = L;
    }
    if (cur) out.push(cur);
    return out;
  }

  function ttsClean(t) {
    return t.replace(/\s+/g, " ").trim();
  }

  // ---- pronunciation ----------------------------------------------------------------------
  // "ASI is" reads as "assie"; "A.S.I." reads as letters (checked with whisper on cradle).
  // Acronyms normally said as a word are left alone:
  const KEEP = new Set(["NASA", "NATO", "RAM", "ROM", "SCUBA", "LASER", "RADAR", "FIFA", "GIF",
    "JPEG", "PIN", "OK", "UNESCO", "COVID", "CAPTCHA", "ASAP", "SIM", "WIFI", "LAN", "WAN", "DOS",
    "YOLO", "FOMO", "NAND", "CUDA", "AIDS", "LOL", "ROI"]);

  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Math written as plain text (formulas in KaTeX/MathJax are handled by math.js instead).
  const SUP = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7",
    "⁸": "8", "⁹": "9", "⁻": "-", "⁺": "+", "ⁿ": "n", "ⁱ": "i", "ᵀ": "T" };
  const SYM = { "×": "times", "÷": "divided by", "≈": "approximately", "≤": "less than or equal to",
    "≥": "greater than or equal to", "≠": "not equal to", "±": "plus or minus", "→": "to",
    "∞": "infinity", "√": "square root of", "∑": "sum of", "∈": "in" };
  function power(p) {
    if (p === "2") return " squared";
    if (p === "3") return " cubed";
    if (p === "T") return " transpose";
    return " to the " + p.replace(/^[-−]/, "minus ").replace(/^\+/, "");
  }
  function plainMath(t) {
    // x² 10⁻⁵ Wᵀ
    t = t.replace(/([\p{L}\p{N})\]])([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ⁿⁱᵀ]+)/gu, (m, b, s) =>
      b + power([...s].map((c) => SUP[c]).join("")));
    // 2^10, 2^-10, 2^{-10}, x^2 (only right after a number, letter or bracket)
    t = t.replace(/([\p{L}\p{N})\]])\^\{?\(?([-−+]?(?:\d+(?:\.\d+)?|[a-zA-Z]))\)?\}?/gu, (m, b, p) => b + power(p));
    // 1e-5, 3e4 (ML-style scientific notation)
    t = t.replace(/\b(\d+(?:\.\d+)?)e([-−+]?)(\d+)\b/g, (m, a, s, e) => `${a} e ${s && s !== "+" ? "minus " : ""}${e}`);
    // ~5, ~10% => "about"
    t = t.replace(/(^|[\s(])~\s?(?=\d)/g, "$1about ");
    // standalone symbols
    t = t.replace(/\s?([×÷≈≤≥≠±→∞√∑∈])\s?/g, (m, c) => ` ${SYM[c]} `);
    return t.replace(/ {2,}/g, " ");
  }

  // One rule per line: "word = say it like this". Lines starting with # are ignored.
  function ttsParseLex(src) {
    const rules = [];
    for (const line of String(src || "").split(/\r?\n/)) {
      const m = /^\s*([^=#][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || !m[1]) continue;
      rules.push({
        re: new RegExp("(?<![\\p{L}\\p{N}])" + esc(m[1]) + "(?![\\p{L}\\p{N}])", "giu"),
        say: m[2],
        key: m[1].toLowerCase(),
      });
    }
    return rules;
  }

  function ttsLex(text, rules = [], auto = true) {
    const own = new Set(rules.map((r) => r.key));
    for (const r of rules) text = text.replace(r.re, () => r.say);
    text = text.replace(/(?<!\.)\.\.(?!\.)/g, "."); // "A.S.A.P.." from a rule at sentence end
    if (!auto) return text;
    text = plainMath(text);
    const letters = text.replace(/[^\p{L}]/gu, "");
    const caps = letters.replace(/[^\p{Lu}]/gu, "").length;
    if (letters.length > 12 && caps / letters.length > 0.6) return text; // SHOUTED TEXT
    return text.replace(/(?<![\p{L}\p{N}.])(\p{Lu}{2,5})(s?)(?![\p{L}\p{N}])(\.?)/gu, (all, ac, s) => {
      if (KEEP.has(ac) || own.has(ac.toLowerCase()) || own.has((ac + s).toLowerCase())) return all;
      return ac.split("").join(".") + "." + s; // trailing sentence "." is absorbed
    });
  }

  root.ttsParseLex = ttsParseLex;
  root.ttsLex = ttsLex;
  root.ttsSegments = ttsSegments;
  root.ttsPack = ttsPack;
  root.ttsClean = ttsClean;
})(typeof self !== "undefined" ? self : this);
