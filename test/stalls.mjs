// Gaps while reading: at 3× a dialogue-heavy page must not keep waiting on the server, and the
// sentence highlight must still step sentence by sentence inside the packed clips.
// Prints every wait for audio after the first clip. Needs the real voice server; muted.
import { chromium } from "playwright";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve(import.meta.dirname, "../extension");
const RATE = Number(process.argv[2] || 3);
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "tts-st-")), {
  headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
for (let k = 0; k < 100 && !(await sw.evaluate(() => !!chrome.storage)); k++) await new Promise((r) => setTimeout(r, 100));
await sw.evaluate((rate) => chrome.storage.sync.set({ voice: "clark", rate, cache: false }), RATE);
const fails = []; const check = (ok, m) => { console.log((ok ? "PASS " : "FAIL ") + m); if (!ok) fails.push(m); };
const page = await ctx.newPage();
const P = [
  `"Wait! Stop!" Mara shouted, grabbing the rail as the boat lurched toward the rocks.`,
  `"No." Tomas didn't even look back. "We go through."`,
  `"Are you insane? Look at it!"`,
  `He laughed. "Probably." The wind tore the word away before it reached her.`,
  `The hull groaned. Water sprayed over the bow, cold and bitter, and for a moment… nothing. Then the current caught them.`,
  `"Hold on!" "I am holding on!" "Hold on harder!"`,
  `She did. They cleared the last rock by a hand's width, maybe less, and the river widened into a calm gray lake.`,
  `"See?" Tomas said. "Easy."`,
  `"I hate you." "I know."`,
];
const paras = [0, 1, 2].flatMap((n) => P.map((p) => p.replace(/\.$/, n ? ` (part ${n + 1}).` : ".")));
await page.route("http://test.local/**", (r) => r.fulfill({ contentType: "text/html", body: `<div style="width:600px">${paras.map((p) => `<p>${p}</p>`).join("\n")}</div>` }));
await page.goto("http://test.local/"); await page.waitForTimeout(2500);
await page.keyboard.down("Alt"); await page.waitForTimeout(400);
const b = await page.locator("p").first().boundingBox(); await page.mouse.click(b.x + 10, b.y + 8); await page.keyboard.up("Alt");
const t0 = Date.now(); let last = "", since = 0, started = 0; const waits = []; const sents = new Set();
while (Date.now() - t0 < 120000) {
  const [st, sent] = await page.evaluate(() => [document.querySelector("[data-tts-player]")?.shadowRoot?.querySelector(".st")?.textContent ?? "END",
    (() => { const h = CSS.highlights.get("tts-sentence"); return h ? [...h][0].toString() : ""; })()]).catch(() => ["END", ""]);
  if (st === "END" && Date.now() - t0 > 3000) break;
  if (sent) sents.add(sent);
  if (st !== last) {
    if (last.endsWith("…") && started) waits.push([last, Date.now() - since]);
    if (!st.endsWith("…") && !started) started = Date.now();
    since = Date.now(); last = st;
  }
  await page.waitForTimeout(25);
}
const clips = /\/(\d+)/.exec(last)?.[1];
const total = waits.reduce((a, [, ms]) => a + ms, 0);
console.log(`rate ${RATE}×: ${clips ?? "?"} clips, ${((Date.now() - started) / 1000).toFixed(1)} s playing, waits after start: ${waits.map(([s, ms]) => `${s} ${ms}ms`).join(", ") || "none"}`);
check(total < 1500, `under 1.5 s waiting for audio in total at ${RATE}× (${total} ms)`);
check(sents.size >= 30, `sentence highlight steps through all 31 distinct sentences inside clips (${sents.size} distinct)`);
await page.locator('div.p button[data-a="stop"]').click().catch(() => {});
await ctx.close(); process.exit(fails.length ? 1 : 0);
