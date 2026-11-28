# Read Aloud (tts-highlight)

A Chrome extension: select text, right-click **Read aloud** (or Alt+Shift+R), and hear it with a
sentence highlight and an estimated word highlight that follow the audio. Tap Alt and click any
paragraph to read from there to the end of the page. Handles math (KaTeX/MathJax), X threads and
Google Docs.

Download: https://tools.clarksaben.com (or build from `extension/`).

## Quickstart

The extension doesn't include a voice. It talks to a TTS server you run. `server/kokoro_server.py`
is a one-file server using [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0,
runs on CPU, about 1 s per sentence on a laptop; the model downloads from Hugging Face on first run).

1. Start a server (needs [uv](https://docs.astral.sh/uv/) and Python 3.10–3.12):

   ```sh
   uv run server/kokoro_server.py                              # http://127.0.0.1:50300, voice af_heart
   PORT=50301 VOICE=am_michael uv run server/kokoro_server.py  # optional second voice
   ```

   Other voices: [VOICES.md](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md).
   The first letter of a voice sets the language (`a` US English, `b` UK English, ...).

2. Install the extension: unzip the download (or use `extension/`), open `chrome://extensions`,
   turn on **Developer mode**, click **Load unpacked**, pick the folder.

3. The defaults already point at `http://localhost:50300` and `:50301`. For a server on another
   machine, set its URL in the popup → **Servers**. The dot next to each voice turns green when it is
   reachable.

The download is not in the Chrome Web Store and is unsigned, so Chrome shows a Developer mode
warning.

### Using any other TTS model

A server only needs two endpoints:

- `GET /health` → `{"loaded": true, "busy": false}`
- `POST /synthesize` with JSON `{"text": "...", "format": "wav", "num_steps": 16}` → audio bytes
  (`audio/wav`). An optional `x-audio-duration` header (seconds) improves word timing.

`num_steps` is the popup's Quality slider; ignore it if your model has no such setting.

## Development

See [AGENTS.md](AGENTS.md).
