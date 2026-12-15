/**
 * ============================================================
 *  YOUTUBE FOOTAGE — download only what the pipeline uses
 * ============================================================
 *
 * Old way: download the whole video (50–100 MB+), keep 35 seconds of it.
 * New way: grab the audio first (small) for the transcript, then fetch just
 * the clip ranges the AI picked. Every range is located against the full
 * audio before it is cut, so a seek that lands early or late can never push
 * the captions out of sync. If that check fails, the caller falls back to
 * downloading the whole video.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// Tried in order. YouTube breaks clients often; null = yt-dlp's own default set.
const CLIENTS = ['youtube:player_client=default,ios', null];

// Smallest decent audio first: transcription doesn't need 128 kbps, and on a
// 2-hour podcast this is 45 MB instead of 115 MB. Twitch and Kick clips have no
// audio-only stream, so the last resort is the smallest file with sound (w).
const AUDIO_FORMATS = '249/250/139/ba[ext=m4a]/ba/w';

// Capped at the chosen quality. Kick clips are a single stream with no resolution listed,
// so an unknown height counts as fitting (<=?) and plain best is the last resort.
// Twitch: always the stream's own top quality (Source, often 1080p60, some streams 1440p),
// whatever the cap: the facecam is a small corner of the stream and gets blown up ~5x for the
// 9:16 layout, so every source pixel counts.
const videoFormats = (quality, url = '') => (/twitch\.tv\//i.test(url)
    ? '"best"'
    : `"bestvideo[height<=?${quality}]+bestaudio/best[height<=?${quality}]/best"`);

const PAD = 2;            // seconds fetched either side of a clip, so a bad seek can be corrected
const SEARCH = 3;         // how far (s) from the requested start to look for the real one
const MATCH_SECONDS = 8;  // length of audio compared when locating a section
const MIN_MATCH = 0.85;   // below this the section can't be trusted
const RATE = 16000;
const HOP = 160;          // 10 ms envelope frames at 16 kHz

// Files yt-dlp leaves for one output name: the result plus .part / .ytdl / per-format pieces.
function filesFor(outBase) {
    const dir = path.dirname(outBase);
    const name = path.basename(outBase) + '.';
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith(name)).map(f => path.join(dir, f)) : [];
}

function finishedFile(outBase) {
    return filesFor(outBase).find(f => !/\.(part|ytdl)$|\.part-Frag|\.f\d+\.\w+$|\.temp\.\w+$/.test(f) && fs.statSync(f).size > 1000);
}

function clean(outBase) {
    for (const f of filesFor(outBase)) fs.rmSync(f, { force: true });
}

/** Runs yt-dlp with each client config until one produces `${outBase}.<ext>`. Returns that path. */
function runYtDlp(python, url, args, outBase, { timeoutMs, label }) {
    let lastError = null;
    for (let i = 0; i < CLIENTS.length; i++) {
        clean(outBase);
        const cmd = [
            `"${python}"`, '-m', 'yt_dlp',
            '--no-js-runtimes', '--js-runtimes', 'node',
            '--force-ipv4', '--retries', '3', '--fragment-retries', '3',
            ...(CLIENTS[i] ? ['--extractor-args', `"${CLIENTS[i]}"`] : []),
            ...args,
            '-o', `"${outBase}.%(ext)s"`,
            `"${url}"`
        ].join(' ');
        try {
            console.log(`   yt-dlp ${label}: attempt ${i + 1}/${CLIENTS.length}`);
            execSync(cmd, { stdio: 'inherit', timeout: timeoutMs });
            const file = finishedFile(outBase);
            if (file) return file;
            throw new Error('yt-dlp finished but wrote no file');
        } catch (e) {
            lastError = e;
            console.error(`   yt-dlp ${label}: attempt ${i + 1} failed: ${String(e.message).split('\n')[0]}`);
        }
    }
    clean(outBase);
    throw new Error(`Could not download the ${label}. Last yt-dlp error: ${String(lastError?.message || 'unknown').split('\n')[0]}`);
}

/** Whole video, merged to mp4. The slow path, used only when clip ranges can't be fetched. */
function downloadVideo(python, url, quality, outBase) {
    return runYtDlp(python, url, [
        '-f', videoFormats(quality, url),
        '-S', '"res,br,fps,acodec:aac"',
        '--merge-output-format', 'mp4'
    ], outBase, { timeoutMs: 20 * 60 * 1000, label: 'full video' });
}

/** Audio only. Returns the downloaded file (m4a or webm). */
function downloadAudio(python, url, outBase) {
    return runYtDlp(python, url, ['-f', `"${AUDIO_FORMATS}"`], outBase, { timeoutMs: 20 * 60 * 1000, label: 'audio' });
}

/** Loudness envelope (log energy per 10 ms) of a stretch of any file's audio. */
function envelope(file, start = 0, duration = MATCH_SECONDS) {
    const pcm = execSync(
        `ffmpeg -v error -ss ${start.toFixed(3)} -t ${duration.toFixed(3)} -i "${file}" -vn -ac 1 -ar ${RATE} -f s16le -`,
        { maxBuffer: 64 * 1024 * 1024 }
    );
    const frames = Math.floor(pcm.length / 2 / HOP);
    const env = new Float64Array(frames);
    for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let j = 0; j < HOP; j++) {
            const s = pcm.readInt16LE((i * HOP + j) * 2);
            sum += s * s;
        }
        env[i] = Math.log1p(sum / HOP);
    }
    return env;
}

/** Pearson correlation of `probe` against `ref` starting at `lag`. 0 when either side is flat. */
function correlate(probe, ref, lag) {
    const n = probe.length;
    let sa = 0, sb = 0;
    for (let i = 0; i < n; i++) { sa += probe[i]; sb += ref[lag + i]; }
    const ma = sa / n, mb = sb / n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
        const a = probe[i] - ma, b = ref[lag + i] - mb;
        num += a * b; da += a * a; db += b * b;
    }
    return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/**
 * Where (in seconds of the full audio) does this section really start?
 * Compares the section's first seconds of sound to the full audio around the
 * requested start. Accurate to 10 ms. `match` is the correlation (1 = identical).
 */
function locateSection(sectionFile, fullAudio, requestedStart) {
    const probe = envelope(sectionFile, 0, MATCH_SECONDS);
    const windowStart = Math.max(0, requestedStart - SEARCH);
    const ref = envelope(fullAudio, windowStart, MATCH_SECONDS + 2 * SEARCH);
    let best = { lag: 0, match: 0 };
    for (let lag = 0; lag + probe.length <= ref.length; lag++) {
        const match = correlate(probe, ref, lag);
        if (match > best.match) best = { lag, match };
    }
    return { start: windowStart + (best.lag * HOP) / RATE, match: best.match };
}

function durationOf(file) {
    return Number(execSync(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${file}"`, { encoding: 'utf8' }).trim());
}

/**
 * Fetches just [start, end] (plus padding) from YouTube, finds where it really
 * starts, and cuts exactly [start, end] into outPath with `trim(src, out, from, to)`.
 * Throws if the range can't be fetched or lined up; the caller then downloads
 * the whole video instead.
 */
function cutClip({ python, url, quality, fullAudio, workDir, start, end, outPath, trim }) {
    const from = Math.max(0, start - PAD);
    const to = end + PAD;
    const outBase = path.join(workDir, `section_${Date.now()}`);
    console.log(`   Fetching only ${from.toFixed(1)}s–${to.toFixed(1)}s of the video`);
    const section = runYtDlp(python, url, [
        '-f', videoFormats(quality, url),
        '-S', '"res,br,fps,acodec:aac"',
        '--merge-output-format', 'mp4',
        '--download-sections', `"*${from.toFixed(2)}-${to.toFixed(2)}"`,
        '--force-keyframes-at-cuts'
    ], outBase, { timeoutMs: 10 * 60 * 1000, label: 'clip footage' });

    try {
        const { start: actual, match } = locateSection(section, fullAudio, from);
        const drift = actual - from;
        console.log(`   Footage check: starts at ${actual.toFixed(2)}s (asked for ${from.toFixed(2)}s, off by ${(drift * 1000).toFixed(0)}ms, match ${match.toFixed(3)})`);
        if (match < MIN_MATCH) throw new Error(`footage didn't match the audio (match ${match.toFixed(2)})`);

        const localStart = start - actual;
        const length = end - start;
        const available = durationOf(section);
        if (localStart < 0 || localStart + length > available + 0.05) {
            throw new Error(`footage covers ${available.toFixed(1)}s but the clip needs ${localStart.toFixed(2)}s–${(localStart + length).toFixed(2)}s`);
        }
        trim(section, outPath, localStart, localStart + length);
    } finally {
        clean(outBase);
    }
}

module.exports = { downloadVideo, downloadAudio, cutClip, locateSection, finishedFile, clean };
