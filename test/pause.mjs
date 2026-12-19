// Pausing for longer than 30 s must not kill the read: Chrome closes an offscreen document
// whose only reason is AUDIO_PLAYBACK after ~30 s without sound, so resume used to do nothing.
import { chromium } from "playwright";
import path from "node:path"; import os from "node:os"; import fs from "node:fs";
const ext = path.resolve(import.meta.dirname, "../extension");
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "tts-p-")), {
  headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
for (let k = 0; k < 100 && !(await sw.evaluate(() => !!chrome.storage)); k++) await new Promise((r) => setTimeout(r, 100));
await sw.evaluate(() => chrome.storage.sync.set({ voice: "clark", rate: 2 }));
const fails = []; const check = (ok, m) => { console.log((ok ? "PASS " : "FAIL ") + m); if (!ok) fails.push(m); };
const page = await ctx.newPage();
await page.route("http://test.local/**", (r) => r.fulfill({ contentType: "text/html", body: `<div style="width:600px">` +
  ["The first sentence starts the read.", "The second sentence is where we pause for a long while.", "The third sentence plays after resuming.", "The fourth sentence ends it."].map((t) => `<p>${t}</p>`).join("") + `</div>` }));
await page.goto("http://test.local/"); await page.waitForTimeout(2000);
const sentence = () => page.evaluate(() => { const h = CSS.highlights.get("tts-sentence"); return h ? [...h][0].toString() : ""; });
const st = () => page.evaluate(() => document.querySelector("[data-tts-player]")?.shadowRoot?.querySelector(".st")?.textContent || "");
await page.keyboard.down("Alt"); await page.waitForTimeout(300);
const b = await page.locator("p").first().boundingBox(); await page.mouse.click(b.x + 10, b.y + 5); await page.keyboard.up("Alt");
await page.waitForFunction(() => { const h = CSS.highlights.get("tts-sentence"); return h && [...h][0].toString().startsWith("The second"); }, null, { timeout: 30000 });
await page.locator('div.p button[data-a="toggle"]').click();
await page.waitForTimeout(500);
const at = await st();
console.log("paused at", at, "- waiting 40 s");
await page.waitForTimeout(40000);
check((await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }))).length === 1, "offscreen document still alive after 40 s paused");
check((await st()) === at && (await sentence()).startsWith("The second"), "still paused on the same sentence");
await page.locator('div.p button[data-a="toggle"]').click();
const ok = await page.waitForFunction(() => { const h = CSS.highlights.get("tts-sentence"); return h && [...h][0].toString().startsWith("The third"); }, null, { timeout: 20000 }).then(() => true, () => false);
check(ok, "resume continues to the next sentence");
await page.locator('div.p button[data-a="stop"]').click().catch(() => {});
await ctx.close(); process.exit(fails.length ? 1 : 0);
