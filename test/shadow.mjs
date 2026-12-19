// Pages that render their article inside an open shadow root (web components, e.g.
// neuralink.com/updates): the page index walks into it, highlights are styled inside it,
// and clicking a block in pick mode reads from there.
import { chromium } from "playwright";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve(import.meta.dirname, "../extension");
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "tts-s-")), {
  headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
for (let k = 0; k < 100 && !(await sw.evaluate(() => !!chrome.storage)); k++) await new Promise((r) => setTimeout(r, 100));
await sw.evaluate(() => chrome.storage.sync.set({ voice: "clark", rate: 2 }));
const fails = []; const check = (ok, m) => { console.log((ok ? "PASS " : "FAIL ") + m); if (!ok) fails.push(m); };
const page = await ctx.newPage();
await page.setViewportSize({ width: 1000, height: 800 });
await page.route("http://test.local/**", (r) => r.fulfill({ contentType: "text/html", body: `
<p id=before style="width:500px">Light text before the article.</p>
<article id=host><p slot=lead>A slotted lead paragraph comes first.</p></article>
<footer><p>Footer text is skipped.</p></footer>
<script>
  const sr = document.getElementById("host").attachShadow({ mode: "open" });
  sr.innerHTML = '<h2>Shadow heading</h2><slot name=lead></slot>' +
    '<p id=s1 style="width:500px">The first shadow paragraph. It has two sentences.</p>' +
    '<p id=s2 style="width:500px">The second shadow paragraph follows.</p>' +
    '<nav><p>Shadow nav is skipped.</p></nav>';
</script>` }));
await page.goto("http://test.local/");
await page.waitForTimeout(2500);
const indexed = () => page.evaluate(() => (CSS.highlights.get("tts-indexed") || { size: 0 }).size);
const sentence = () => page.evaluate(() => { const h = CSS.highlights.get("tts-sentence"); return h ? [...h][0].toString() : ""; });
const until = (t) => page.waitForFunction((t) => { const h = CSS.highlights.get("tts-sentence"); return h && [...h][0].toString().startsWith(t); }, t, { timeout: 20000 });

await page.keyboard.press("Alt");
await page.waitForTimeout(400);
const texts = await page.evaluate(() => [...(CSS.highlights.get("tts-indexed") || [])].map((r) => r.toString().trim()));
console.log(texts);
check(texts.length === 5, `5 blocks indexed: light, shadow heading, slotted lead, 2 shadow paragraphs (${texts.length})`);
check(texts[1] === "Shadow heading" && texts[2].startsWith("A slotted lead") && texts[4].startsWith("The second shadow"), "in rendered order");
check(!texts.some((t) => /skipped/.test(t)), "footer and shadow nav are skipped");
check(await page.evaluate(() => document.getElementById("host").shadowRoot.adoptedStyleSheets.some((s) => [...s.cssRules].some((r) => r.cssText.includes("tts-indexed")))),
  "highlight styles adopted into the shadow root");
const b = await page.evaluate(() => { const r = document.getElementById("host").shadowRoot.getElementById("s2").getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; });
await page.mouse.click(b.x, b.y);
await until("The second shadow");
check(true, `clicking a shadow paragraph reads from it ("${await sentence()}")`);
check((await indexed()) === 5, "sticky pick mode stays up");
await page.keyboard.press("Alt");
// selection inside the shadow root → Read aloud reads just that
await page.locator('div.p button[data-a="stop"]').click().catch(() => {});
await page.waitForTimeout(300);
await page.evaluate(() => { const t = document.getElementById("host").shadowRoot.getElementById("s1").firstChild; const r = document.createRange(); r.setStart(t, 4); r.setEnd(t, 26); getSelection().removeAllRanges(); getSelection().addRange(r); });
await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: "http://test.local/*" }); return chrome.tabs.sendMessage(t.id, { type: "tts-start", text: "first shadow paragraph." }); }) // as the context menu sends it.catch(() => {});
await until("first shadow paragraph").catch(() => {});
check((await sentence()).startsWith("first shadow paragraph"), `selection inside the shadow root reads it ("${await sentence()}")`);
await page.locator('div.p button[data-a="stop"]').click().catch(() => {});
await ctx.close(); process.exit(fails.length ? 1 : 0);
