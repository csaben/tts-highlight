// Grok in the browser: both grok.com (message bubbles, skipping sr-only "You"/"Grok" labels
// and sidebar/header chrome) and x.com/i/grok (must not be blocked by x.com's tweetText-only
// rule, including after SPA navigation from an x.com timeline).
import { chromium } from "playwright";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve(import.meta.dirname, "../extension");
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "tts-grok-")), {
  headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
for (let k = 0; k < 100 && !(await sw.evaluate(() => !!chrome.storage)); k++) await new Promise((r) => setTimeout(r, 100));
await sw.evaluate(() => chrome.storage.sync.set({ voice: "clark", rate: 2 }));
const fails = []; const check = (ok, m) => { console.log((ok ? "PASS " : "FAIL ") + m); if (!ok) fails.push(m); };
const hl = (p, n) => p.evaluate((n) => [...(CSS.highlights.get(n) || [])].map((r) => r.toString()), n);

// ---- 1. grok.com -------------------------------------------------------------------------
const page = await ctx.newPage();
await page.setViewportSize({ width: 1100, height: 900 });
await page.route("https://grok.com/**", (r) => r.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><style>
  .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}
  body{font:16px system-ui;user-select:none}
  [data-message-bubble]{max-width:600px;margin:16px 0}
</style></head><body>
  <a href="#grok-content-area">Skip to main content</a>
  <div class="sidebar"><button>New chat</button><div>Old chat title</div></div>
  <div id="grok-content-area" role="main">
    <div role="article" data-testid="user-message" data-message-bubble="">
      <h2 class="sr" data-no-copy="true">You</h2>
      <p id="u1">Explain how transformers work in two sentences.</p>
    </div>
    <div role="article" data-testid="assistant-message" data-message-bubble="">
      <h2 class="sr" data-no-copy="true">Grok</h2>
      <p id="a1">Transformers process all tokens in parallel using <strong>self-attention</strong> layers. Each token attends to every other token to build context.</p>
      <p id="a2">This design scales cleanly across modern accelerators.</p>
      <pre><code>attn = softmax(Q @ K.T)</code></pre>
      <div class="actions" data-no-copy="true"><button>Copy</button><button>Regenerate</button></div>
    </div>
  </div>
  <div contenteditable="true" role="textbox">Message Grok</div>
</body></html>` }));

await page.goto("https://grok.com/c/test");
await page.waitForTimeout(2000);
await page.keyboard.press("Alt");
await page.waitForTimeout(400);
const gIdx = await hl(page, "tts-indexed");
console.log("grok.com indexed:", gIdx);
check(gIdx.length === 3, `grok.com indexes only the 3 message paragraphs (${gIdx.length})`);
check(!gIdx.some((t) => /Skip to main|Old chat|New chat|You|Grok|Copy|Regenerate|softmax|Message Grok/.test(t)),
  "grok.com skips sidebar, sr-only You/Grok headings, code, and action buttons");

// Click directly on the <strong> inline element inside assistant response
const sb = await page.locator("#a1 strong").boundingBox();
await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
await page.waitForTimeout(200);
const gPrev = await hl(page, "tts-preview");
check(gPrev[0]?.includes("self-attention"), `hovering <strong> previews the paragraph ("${gPrev[0]}")`);
await page.mouse.click(sb.x + sb.width / 2, sb.y + sb.height / 2);
await page.waitForFunction(() => CSS.highlights.has("tts-sentence"), null, { timeout: 15000 });
const { lastSpoken: gSpoken } = await sw.evaluate(() => chrome.storage.session.get("lastSpoken"));
const gAll = gSpoken.join(" ");
check(/Transformers process/.test(gSpoken[0]) && /scales cleanly/.test(gAll), "grok.com reads from clicked paragraph to end of response");
check(!/You|Grok|Copy|softmax/.test(gAll), "grok.com does not speak hidden labels or code");
await page.locator('div.p button[data-a="stop"]').click();
await page.keyboard.press("Alt");

// ---- 2. x.com/i/grok (including SPA nav from x.com/home) ---------------------------------
const xpage = await ctx.newPage();
await xpage.setViewportSize({ width: 1100, height: 900 });
await xpage.route("https://x.com/**", (r) => r.fulfill({ contentType: "text/html", body: `<!doctype html><html><body>
  <header role="banner"><nav>Home Explore Grok Profile</nav></header>
  <main>
    <div data-testid="primaryColumn" id="col">
      <article data-testid="tweet"><div data-testid="tweetText">A normal tweet on the home feed.</div></article>
    </div>
  </main>
</body></html>` }));

await xpage.goto("https://x.com/home");
await xpage.waitForTimeout(2000);
await xpage.keyboard.press("Alt");
await xpage.waitForTimeout(300);
const homeIdx = await hl(xpage, "tts-indexed");
check(homeIdx.length === 1 && /normal tweet/.test(homeIdx[0]), `x.com/home still indexes tweets (${JSON.stringify(homeIdx)})`);
await xpage.keyboard.press("Alt");

// Simulate SPA navigation from x.com/home -> x.com/i/grok (no content script reload!)
await xpage.evaluate(() => {
  history.pushState({}, "", "/i/grok");
  document.getElementById("col").innerHTML = `
    <div data-testid="grokResponse" style="max-width:600px">
      <p id="xg1">Grok on X answers right inside the browser tab. It should highlight cleanly too.</p>
      <p id="xg2">Even after navigating from the timeline without a full reload.</p>
    </div>`;
});
await xpage.waitForTimeout(1800);
await xpage.keyboard.press("Alt");
await xpage.waitForTimeout(400);
const xgIdx = await hl(xpage, "tts-indexed");
console.log("x.com/i/grok indexed:", xgIdx);
check(xgIdx.length === 2 && /Grok on X/.test(xgIdx[0]), `x.com/i/grok indexes Grok responses after SPA nav (${JSON.stringify(xgIdx)})`);
const xb = await xpage.locator("#xg1").boundingBox();
await xpage.mouse.click(xb.x + 20, xb.y + xb.height / 2);
await xpage.waitForFunction(() => CSS.highlights.has("tts-sentence"), null, { timeout: 15000 });
const xSent = (await hl(xpage, "tts-sentence"))[0] || "";
check(xSent.startsWith("Grok on X answers"), `x.com/i/grok highlights active sentence ("${xSent}")`);
await xpage.locator('div.p button[data-a="stop"]').click();

await ctx.close();
process.exit(fails.length ? 1 : 0);
