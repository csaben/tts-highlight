// Google Docs canvas mode: gdocs-hook.js captures CanvasRenderingContext2D.fillText runs
// (including bidi markers and HiDPI transforms), gdocs.js groups them into paragraphs and
// renders overlay highlights, forwards Alt/Esc from .docs-texteventtarget-iframe, and reads
// selections from the hidden iframe with matching canvas highlights.
import { chromium } from "playwright";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve(import.meta.dirname, "../extension");
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "tts-gd-")), {
  headless: false,
  deviceScaleFactor: 2, // verify HiDPI canvas scaling
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
for (let k = 0; k < 100 && !(await sw.evaluate(() => !!chrome.storage)); k++) await new Promise((r) => setTimeout(r, 100));
await sw.evaluate(() => chrome.storage.sync.set({ voice: "clark", rate: 2 }));
const fails = []; const check = (ok, m) => { console.log((ok ? "PASS " : "FAIL ") + m); if (!ok) fails.push(m); };

const page = await ctx.newPage();
await page.setViewportSize({ width: 1100, height: 900 });

// Mock a realistic Google Docs canvas page (same structure as live Docs: toolbar, editor
// scroll container, HiDPI kix-canvas-tile-content, and about:blank texteventtarget iframe).
await page.route("https://docs.google.com/document/**", (r) => r.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><style>
  body{margin:0;background:#f0f2f5;font:14px Arial}
  #docs-chrome{height:60px;background:#fff;padding:12px}
  .kix-appview-editor{position:relative;height:800px;overflow:auto;display:flex;justify-content:center;padding-top:20px}
  .kix-page-paginated{width:816px;height:1056px;background:#fff;box-shadow:0 1px 4px #0002;position:relative}
  canvas.kix-canvas-tile-content{width:816px;height:1056px;display:block}
  .docs-texteventtarget-iframe{position:fixed;top:-10000px;left:0;width:10px;height:10px}
</style></head><body>
  <div id="docs-chrome"><span>File</span> <span>Edit</span> <span>View</span> <span>Insert</span></div>
  <div class="kix-appview-editor">
    <div class="kix-rotatingtilemanager">
      <div class="kix-page-paginated">
        <canvas class="kix-canvas-tile-content" width="1632" height="2112"></canvas>
      </div>
    </div>
  </div>
  <iframe class="docs-texteventtarget-iframe" src="about:blank"></iframe>
  <script>
    const c = document.querySelector("canvas.kix-canvas-tile-content");
    const ctx = c.getContext("2d");
    ctx.setTransform(2, 0, 0, 2, -10, -10); // 2x HiDPI + translate(-5,-5), matching live Docs
    ctx.clearRect(-1e8, -1e8, 2e8, 2e8);
    ctx.fillStyle = "#000";
    ctx.font = "24px Arial";
    ctx.fillText("\\u202dProject Overview\\u202c", 101, 100);
    ctx.font = "15px Arial";
    ctx.fillText("\\u202dThe first paragraph starts right here and wraps cleanly onto a second\\u202c", 101, 145);
    ctx.fillText("\\u202dline without breaking the sentence. Another sentence ends this block.\\u202c", 101, 165);
    ctx.fillText("\\u202dThe second paragraph sits lower on the page. It also has two sentences.\\u202c", 101, 215);
    // Setup editable div inside the about:blank iframe like Google Docs does
    const f = document.querySelector(".docs-texteventtarget-iframe");
    f.contentDocument.body.innerHTML = '<div id="ed" contenteditable="true" tabindex="0"></div>';
  </script>
</body></html>` }));

await page.goto("https://docs.google.com/document/d/testdoc/edit");
await page.waitForTimeout(2000);

const gdLayer = (cls) => page.evaluate((cls) => {
  const sh = document.querySelector("[data-tts-gdocs-hl]")?.shadowRoot;
  const el = sh?.querySelector("." + cls);
  if (!el) return { count: 0, text: "", rects: [] };
  return {
    count: el.children.length,
    text: el.dataset.text || "",
    rects: [...el.children].map((d) => d.getBoundingClientRect().toJSON()),
  };
}, cls);

// 1. Focus inside .docs-texteventtarget-iframe (just like real Google Docs!) and tap Alt
await page.evaluate(() => {
  const f = document.querySelector(".docs-texteventtarget-iframe");
  f.contentWindow.focus();
  f.contentDocument.getElementById("ed").focus();
});
await page.keyboard.press("Alt");
await page.waitForTimeout(400);

const idx = await gdLayer("indexed");
console.log("indexed:", idx.count, JSON.stringify(idx.text));
check(idx.count >= 4, `Alt-tap from inside Docs iframe shows overlay underlines (${idx.count} line boxes)`);
check(idx.text.includes("Project Overview") && idx.text.includes("first paragraph") && idx.text.includes("second paragraph"),
  "all 3 blocks indexed from canvas fillText");
check(!/File|Edit|View|Insert/.test(idx.text), "Docs toolbar chrome is not indexed");

// 2. Hover over the second paragraph and click it to read
const cr = await page.locator("canvas.kix-canvas-tile-content").boundingBox();
const p2x = cr.x + 150, p2y = cr.y + 205;
await page.mouse.move(p2x, p2y);
await page.waitForTimeout(250);
const prev = await gdLayer("preview");
check(prev.count === 1 && prev.text.startsWith("The second paragraph"), `hover previews paragraph 2 ("${prev.text}")`);
check(Math.abs(prev.rects[0].y - (cr.y + 195)) < 20, `HiDPI overlay aligns with canvas text (y=${Math.round(prev.rects[0].y)} vs canvas+${Math.round(prev.rects[0].y - cr.y)})`);

await page.mouse.click(p2x, p2y);
await page.waitForFunction(() => {
  const el = document.querySelector("[data-tts-gdocs-hl]")?.shadowRoot?.querySelector(".sentence");
  return el && el.children.length > 0;
}, null, { timeout: 15000 });
const sent = await gdLayer("sentence");
const word = await gdLayer("word");
console.log("sentence:", sent.text, "word:", word.text);
check(sent.text.startsWith("The second paragraph"), `click starts reading paragraph 2 ("${sent.text}")`);
check(word.count === 1 && word.text.length > 0, `word highlight paints over canvas ("${word.text}")`);
await page.locator('div.p button[data-a="stop"]').click();
await page.keyboard.press("Alt"); // close sticky pick mode
await page.waitForTimeout(200);
check((await gdLayer("indexed")).count === 0, "second Alt tap closes pick mode");

// 3. Selection inside .docs-texteventtarget-iframe (with Google Docs' real \u00a0 placeholder
// populated on copy) + Alt+Shift+R (readInTab) reads AND highlights on canvas
await page.evaluate(() => {
  const f = document.querySelector(".docs-texteventtarget-iframe");
  const ed = f.contentDocument.getElementById("ed");
  ed.textContent = "\u00a0";
  const r = f.contentDocument.createRange();
  r.selectNodeContents(ed);
  f.contentDocument.getSelection().removeAllRanges();
  f.contentDocument.getSelection().addRange(r);
  ed.addEventListener("copy", (e) => {
    ed.textContent = "Another sentence ends this block.";
    const r2 = f.contentDocument.createRange();
    r2.selectNodeContents(ed);
    f.contentDocument.getSelection().removeAllRanges();
    f.contentDocument.getSelection().addRange(r2);
    e.clipboardData?.setData("text/plain", "Another sentence ends this block.");
  }, { once: true });
  f.contentWindow.focus();
});
await sw.evaluate(async () => {
  const [t] = await chrome.tabs.query({ url: "https://docs.google.com/document/*" });
  await readInTab(t, 0, "");
});
await page.waitForFunction(() => {
  const el = document.querySelector("[data-tts-gdocs-hl]")?.shadowRoot?.querySelector(".sentence");
  return el && (el.dataset.text || "").startsWith("Another sentence");
}, null, { timeout: 15000 });
const selSent = await gdLayer("sentence");
check(selSent.count === 1 && selSent.text === "Another sentence ends this block.",
  `Docs iframe selection reads AND highlights on canvas ("${selSent.text}")`);
await page.locator('div.p button[data-a="stop"]').click();

await ctx.close();
process.exit(fails.length ? 1 : 0);
