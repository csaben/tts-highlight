import test from "node:test";
import assert from "node:assert/strict";
import { createProxy, wavDuration } from "./server.mjs";

function makeWav(seconds = 1.5, sampleRate = 16000) {
  const numSamples = Math.round(seconds * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

test("wavDuration computes exact seconds from RIFF header", () => {
  const wav = makeWav(2.25);
  assert.ok(Math.abs(wavDuration(wav) - 2.25) < 0.001);
  assert.equal(wavDuration(Buffer.from("not-a-wav")), 0);
});

test("auto mode falls back to Fish Audio on primary failure, sends exact Fish headers/body, and honors cooldown", async () => {
  const calls = [];
  const fishWav = makeWav(1.25);
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes(":50301")) throw new Error("ECONNREFUSED");
    if (url === "https://api.fish.audio/v1/tts") {
      return new Response(fishWav, { status: 200, headers: { "content-type": "audio/wav" } });
    }
    throw new Error(`unexpected url ${url}`);
  };
  const cfg = {
    mode: "auto",
    primaryTimeoutMs: 500,
    cooldownMs: 30000,
    provider: "fish",
    fish: { url: "https://api.fish.audio/v1/tts", apiKey: "test-key", model: "s3-pro", format: "wav", voiceId: "default-ref" },
    openai: {},
    elevenlabs: {},
    voices: {
      baldree: { primary: "http://127.0.0.1:50301", fishVoiceId: "baldree-ref-123" },
      clark: { primary: "http://127.0.0.1:50300", fishVoiceId: "clark-ref-456" },
    },
  };
  const { server } = createProxy(cfg, { fetchImpl, log: () => {} });
  const base = await listen(server);
  try {
    // Health check with CORS
    const h = await fetch(`${base}/baldree/health`);
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("access-control-allow-origin"), "*");
    const hj = await h.json();
    assert.equal(hj.loaded, true);
    assert.equal(hj.voice, "baldree");

    // First call tries primary, fails, falls back to Fish with baldree's reference_id
    const r1 = await fetch(`${base}/baldree/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello world.", format: "wav", num_steps: 16 }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-tts-backend"), "fish");
    assert.equal(r1.headers.get("x-audio-duration"), "1.250");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].opts.headers.Authorization, "Bearer test-key");
    assert.equal(calls[1].opts.headers.model, "s3-pro");
    const sent = JSON.parse(calls[1].opts.body);
    assert.equal(sent.reference_id, "baldree-ref-123");
    assert.equal(sent.text, "Hello world.");
    assert.equal(sent.format, "wav");

    // Second call during cooldown skips primary completely and goes straight to Fish
    const r2 = await fetch(`${base}/baldree/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Second sentence.", format: "wav", num_steps: 16 }),
    });
    assert.equal(r2.status, 200);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "https://api.fish.audio/v1/tts");
  } finally {
    server.close();
  }
});

test("live POST /mode switches to saas and openai provider works cleanly", async () => {
  const calls = [];
  const wav = makeWav(0.8);
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response(wav, { status: 200, headers: { "content-type": "audio/wav" } });
  };
  const cfg = {
    mode: "auto",
    primaryTimeoutMs: 500,
    cooldownMs: 30000,
    provider: "openai",
    fish: {},
    openai: { url: "https://api.openai.com/v1/audio/speech", apiKey: "sk-test", model: "gpt-4o-mini-tts", voice: "ash", format: "wav" },
    elevenlabs: {},
    voices: { clark: { primary: "http://127.0.0.1:50300", openaiVoice: "ash" } },
  };
  const { server } = createProxy(cfg, { fetchImpl, log: () => {} });
  const base = await listen(server);
  try {
    const m = await fetch(`${base}/mode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "saas" }),
    });
    assert.equal(m.status, 200);
    const r = await fetch(`${base}/clark/synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Testing OpenAI.", format: "wav" }),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-tts-backend"), "openai");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.openai.com/v1/audio/speech");
    assert.equal(JSON.parse(calls[0].opts.body).voice, "ash");
  } finally {
    server.close();
  }
});
