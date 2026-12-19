// Local/tailnet TTS proxy with automatic local-GPU -> SaaS fallback (Fish Audio, OpenAI, ElevenLabs).
// Speaks the exact /health + /synthesize contract used by Chrome tts-highlight, openone, and Android ReadAloud.
// Zero external dependencies (Node 18+). Real API keys live in proxy/config.local.json (gitignored) or env vars.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CFG_PATH = path.join(DIR, "config.local.json");

export function loadConfig(cfgPath = process.env.TTS_PROXY_CONFIG || DEFAULT_CFG_PATH) {
  let file = {};
  if (fs.existsSync(cfgPath)) {
    file = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
  }
  const cfg = {
    host: process.env.TTS_PROXY_HOST || file.host || "127.0.0.1",
    port: Number(process.env.TTS_PROXY_PORT || file.port || 50305),
    mode: (process.env.TTS_PROXY_MODE || file.mode || "auto").toLowerCase(), // auto | saas | local
    primaryTimeoutMs: Number(process.env.TTS_PRIMARY_TIMEOUT_MS || file.primaryTimeoutMs || 2500),
    cooldownMs: Number(process.env.TTS_COOLDOWN_MS || file.cooldownMs || 20000),
    provider: (process.env.TTS_PROVIDER || file.provider || "fish").toLowerCase(), // fish | openai | elevenlabs
    fish: {
      url: "https://api.fish.audio/v1/tts",
      model: "s3-pro",
      format: "wav",
      ...(file.fish || {}),
      apiKey: process.env.FISH_API_KEY || file.fish?.apiKey || "",
      voiceId: process.env.FISH_VOICE_ID || file.fish?.voiceId || "",
      ...(process.env.FISH_MODEL ? { model: process.env.FISH_MODEL } : {}),
    },
    openai: {
      url: "https://api.openai.com/v1/audio/speech",
      model: "gpt-4o-mini-tts",
      voice: "ash",
      format: "wav",
      ...(file.openai || {}),
      apiKey: process.env.OPENAI_API_KEY || file.openai?.apiKey || "",
    },
    elevenlabs: {
      url: "https://api.elevenlabs.io/v1/text-to-speech",
      model: "eleven_flash_v2_5",
      ...(file.elevenlabs || {}),
      apiKey: process.env.ELEVENLABS_API_KEY || file.elevenlabs?.apiKey || "",
      voiceId: process.env.ELEVENLABS_VOICE_ID || file.elevenlabs?.voiceId || "",
    },
    voices: file.voices || {
      baldree: { primary: process.env.TTS_PRIMARY_URL || "http://localhost:50301" },
      clark: { primary: "http://localhost:50300" },
    },
  };
  return cfg;
}

// Parse exact duration (seconds) from a standard RIFF/WAVE header, or 0 if not WAV.
export function wavDuration(buf) {
  if (!buf || buf.length < 44) return 0;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return 0;
  let byteRate = 0;
  let dataSize = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === "fmt " && off + 20 <= buf.length) byteRate = buf.readUInt32LE(off + 16);
    else if (id === "data") { dataSize = Math.min(sz || (buf.length - off - 8), buf.length - off - 8); break; }
    off += 8 + sz + (sz & 1);
  }
  return byteRate > 0 && dataSize > 0 ? dataSize / byteRate : 0;
}

const MIME = { wav: "audio/wav", mp3: "audio/mpeg", opus: "audio/ogg", pcm: "audio/pcm" };

async function callPrimary(baseUrl, body, timeoutMs, fetchImpl) {
  const base = String(baseUrl).replace(/\/+$/, "");
  // timeoutMs only bounds "is the GPU server reachable" (a quick /health). Synthesis itself gets
  // a long timeout: a 250-char clip queued behind another can take 5+ s, and timing that out
  // flipped reads to the fallback voice mid-page.
  const h = await fetchImpl(base + "/health", { signal: AbortSignal.timeout(timeoutMs) });
  if (!h.ok) throw new Error(`primary health HTTP ${h.status}`);
  const r = await fetchImpl(base + "/synthesize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`primary HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 44) throw new Error("primary returned empty audio");
  const dur = parseFloat(r.headers.get("x-audio-duration")) || wavDuration(buf);
  return { buf, mime: r.headers.get("content-type") || "audio/wav", dur, backend: "local" };
}

async function callFish(cfg, voiceCfg, text, fetchImpl) {
  const f = cfg.fish;
  if (!f.apiKey) throw new Error("Fish API key not configured (set FISH_API_KEY or fish.apiKey in proxy/config.local.json)");
  const fmt = (f.format || "wav").toLowerCase();
  const ref = voiceCfg?.fishVoiceId || f.voiceId || "";
  const payload = { text, format: fmt, normalize: true, ...(ref ? { reference_id: ref } : {}) };
  const tryModel = (model) => fetchImpl(f.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${f.apiKey}`,
      "Content-Type": "application/json",
      model,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  const model = f.model || "s2.1-pro-free";
  let r = await tryModel(model);
  if (r.status === 402 && !model.endsWith("-free")) {
    r = await tryModel("s2.1-pro-free");
  }
  if (!r.ok) throw new Error(`fish HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 44) throw new Error("fish returned empty audio");
  const dur = wavDuration(buf);
  return { buf, mime: r.headers.get("content-type") || MIME[fmt] || "audio/wav", dur, backend: "fish" };
}

async function callOpenAI(cfg, voiceCfg, text, fetchImpl) {
  const o = cfg.openai;
  if (!o.apiKey) throw new Error("OpenAI API key not configured (set OPENAI_API_KEY or openai.apiKey)");
  const fmt = (o.format || "wav").toLowerCase();
  const r = await fetchImpl(o.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${o.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: o.model || "gpt-4o-mini-tts",
      voice: voiceCfg?.openaiVoice || o.voice || "ash",
      input: text,
      response_format: fmt,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`openai HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 44) throw new Error("openai returned empty audio");
  return { buf, mime: r.headers.get("content-type") || MIME[fmt] || "audio/wav", dur: wavDuration(buf), backend: "openai" };
}

async function callElevenLabs(cfg, voiceCfg, text, fetchImpl) {
  const e = cfg.elevenlabs;
  const vid = voiceCfg?.elevenlabsVoiceId || e.voiceId;
  if (!e.apiKey || !vid) throw new Error("ElevenLabs apiKey and voiceId are required");
  const r = await fetchImpl(`${e.url.replace(/\/+$/, "")}/${encodeURIComponent(vid)}`, {
    method: "POST",
    headers: {
      "xi-api-key": e.apiKey,
      "Content-Type": "application/json",
      Accept: "audio/mpeg",
    },
    body: JSON.stringify({ text, model_id: e.model || "eleven_flash_v2_5" }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`elevenlabs HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 44) throw new Error("elevenlabs returned empty audio");
  return { buf, mime: r.headers.get("content-type") || "audio/mpeg", dur: 0, backend: "elevenlabs" };
}

async function callSaas(cfg, voiceCfg, text, fetchImpl) {
  if (cfg.provider === "openai") return callOpenAI(cfg, voiceCfg, text, fetchImpl);
  if (cfg.provider === "elevenlabs") return callElevenLabs(cfg, voiceCfg, text, fetchImpl);
  return callFish(cfg, voiceCfg, text, fetchImpl);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { raw += c; if (raw.length > 1e6) reject(new Error("body too large")); });
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "x-audio-duration, x-tts-backend");
}

function parseRoute(urlPath, voices) {
  const segs = String(urlPath || "/").split("?")[0].split("/").filter(Boolean);
  const defaultVoice = Object.keys(voices)[0] || "default";
  if (segs.length === 1) return { voice: defaultVoice, op: segs[0] };
  if (segs.length === 2 && voices[segs[0]]) return { voice: segs[0], op: segs[1] };
  return { voice: defaultVoice, op: segs.join("/") };
}

export function createProxy(cfg, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const state = { mode: cfg.mode || "auto", downUntil: new Map() };

  const server = http.createServer(async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const { voice, op } = parseRoute(req.url, cfg.voices);
    const vcfg = cfg.voices[voice] || {};

    if (req.method === "GET" && (op === "health" || op === "")) {
      const down = (state.downUntil.get(voice) || 0) > Date.now();
      const body = JSON.stringify({
        loaded: true,
        busy: false,
        mode: state.mode,
        provider: cfg.provider,
        voice,
        primaryDown: down,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
      return;
    }

    if (req.method === "POST" && op === "mode") {
      try {
        const j = await readJson(req);
        if (!["auto", "saas", "local"].includes(j.mode)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "mode must be auto, saas, or local" }));
          return;
        }
        state.mode = j.mode;
        state.downUntil.clear();
        log(`[proxy] mode -> ${state.mode}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, mode: state.mode }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (req.method === "POST" && op === "synthesize") {
      const t0 = Date.now();
      try {
        const body = await readJson(req);
        const text = String(body.text || "").trim();
        if (!text) { res.writeHead(400); res.end("missing text"); return; }

        let result = null;
        const primaryUrl = vcfg.primary || "";
        const inCooldown = (state.downUntil.get(voice) || 0) > Date.now();
        const tryPrimary = primaryUrl && (state.mode === "local" || (state.mode === "auto" && !inCooldown));

        if (tryPrimary) {
          try {
            result = await callPrimary(primaryUrl, body, cfg.primaryTimeoutMs, fetchImpl);
            state.downUntil.delete(voice);
          } catch (err) {
            if (state.mode === "local") throw err;
            state.downUntil.set(voice, Date.now() + cfg.cooldownMs);
            log(`[${voice}] primary unavailable (${err.message}); using ${cfg.provider} for ${Math.round(cfg.cooldownMs / 1000)}s`);
          }
        }

        if (!result) {
          result = await callSaas(cfg, vcfg, text, fetchImpl);
        }

        const ms = Date.now() - t0;
        const headers = {
          "Content-Type": result.mime,
          "Content-Length": String(result.buf.length),
          "x-tts-backend": result.backend,
        };
        if (result.dur > 0) headers["x-audio-duration"] = result.dur.toFixed(3);
        res.writeHead(200, headers);
        res.end(result.buf);
        log(`[${voice}] ${result.backend} ${ms}ms (${result.dur ? result.dur.toFixed(1) + "s" : result.buf.length + "B"}): ${text.slice(0, 60)}`);
      } catch (e) {
        log(`[${voice}] ERROR: ${e.message}`);
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(String(e.message || e));
      }
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return { server, state };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const cfg = loadConfig();
  const { server } = createProxy(cfg);
  server.listen(cfg.port, cfg.host, () => {
    const base = `http://${cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host}:${cfg.port}`;
    const hasKey = !!(cfg[cfg.provider]?.apiKey);
    console.log(`tts-highlight proxy listening on ${base}`);
    console.log(`  mode: ${cfg.mode} | fallback provider: ${cfg.provider} (${hasKey ? "API key set" : "MISSING API KEY"})`);
    for (const v of Object.keys(cfg.voices)) {
      console.log(`  voice "${v}": ${base}/${v}  (primary: ${cfg.voices[v].primary || "none"})`);
    }
    console.log(`  tip: POST ${base}/mode {"mode":"saas"} to force SaaS, or {"mode":"auto"} for auto-fallback`);
  });
}
