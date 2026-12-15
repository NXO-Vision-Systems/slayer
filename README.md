# Slayer

Slayer turns long horizontal videos and stream VODs into vertical 9:16 short clips, ready for TikTok, Shorts and Reels.

It finds the moments worth clipping, keeps the person who is talking in frame, adds captions and a title card, and hands you finished clips in a local web app.

> **Demo:** _coming soon (a short screen recording of a VOD going in and clips coming out)._

## What it does

- **Finds clips:** transcribes the video and scores moments for how likely they are to hold attention.
- **Reframes to vertical:** active-speaker detection (Light-ASD) keeps whoever is talking centered, with layouts for podcasts, gaming and blurred-fill.
- **Edits like a clipper:** word-by-word captions, title cards, speaker colors, jump cuts, optional hype edits, bleeps and sound tags.
- **Reviews its own work:** a review step checks each clip before it is marked ready.
- **Runs locally:** a React web app on your own machine, plus an optional macOS app wrapper and Telegram bot.

## Requirements

- Node.js 18 or newer
- Python 3.11 with the packages in `requirements.txt`
- FFmpeg and yt-dlp on your PATH
- An AI brain: the Antigravity CLI (`agy`) at `~/.local/bin/agy`, or set `SLAYER_AGY` in `.env`
- A speech-to-text key (AssemblyAI or Deepgram) in `.env`

Slayer runs only on your own logins and keys: the `agy` sign-in on your computer and the keys in your own `.env`. The repo holds no accounts or keys.

Tested on an M1 Pro Mac. Linux should work; Windows is untested.

## Install

```bash
git clone <this repo>
cd slayer
npm install
cd web && npm install && npm run build && cd ..

python3.11 -m venv ~/.venvs/slayer
~/.venvs/slayer/bin/pip install -r requirements.txt

cp .env.example .env   # then fill in your keys
```

Active-speaker reframing needs the Light-ASD model code in `vendor_lightasd/` (it is not included in this repo):

```bash
git clone https://github.com/Junhua-Liao/Light-ASD vendor_lightasd
```

The sound effects are generated, not shipped:

```bash
python3.11 nxo_clip/sfx/make_sfx.py
```

## Use

```bash
node server.js
```

Open http://localhost:3000, paste a YouTube, Twitch or Kick link (or upload a file), and Slayer makes the clips. The Settings page has a health check that tells you what is missing and how to fix it.

Other entry points:

- `node pipeline.js` runs one video from the command line.
- `node bot_telegram.js` runs the Telegram bot (needs `TELEGRAM_BOT_TOKEN`).
- `macapp/build.sh` builds a small macOS app that starts the server and opens the web app.

## Project layout

| Folder | What is in it |
| --- | --- |
| `server.js`, `pipeline.js` | Web server and the clip pipeline |
| `nxo_clip/modules/` | Pipeline steps: scoring, captions, edits, review |
| `reframe/` | Python reframing (active speaker, gaming, blurred fill) |
| `web/` | React + Vite web app |
| `macapp/` | macOS app wrapper |

## Credits

- Active-speaker detection: [Light-ASD](https://github.com/Junhua-Liao/Light-ASD)
- Fonts: Bebas Neue and TikTok Sans, both under the SIL Open Font License (license files sit next to the fonts)

## License

MIT. See [LICENSE](LICENSE). Light-ASD and the fonts keep their own licenses.
