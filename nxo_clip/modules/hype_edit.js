/**
 * HYPE EDIT — the streamer-clip look, done automatically.
 *
 * Measured off a reference streamer Short (Plug Finesser, "Rakai ... Jordans"). Caption
 * colour per speaker came from the same clip but is its own setting (speaker_colors.js).
 *   - On the big moments the whole screen flashes a colour and a bass boom hits:
 *     green on hype ("THANK YOU!", "YEAH!"), red on shock ("JORDANS?!").
 *     Instant on, gone in about a third of a second.
 *   - On cuts the screen flashes white, peaking right on the cut, with a whoosh.
 *
 * The AI picks the moments from the transcript; cuts come from the picture.
 * Sounds come from nxo_clip/sfx (made by make_sfx.py, so they're ours to post).
 *
 * v2, after watching v1 on a raw IRL stream: less, but on time.
 *   - Cuts are read off the ORIGINAL footage and must be a single hard change, so the
 *     reframer's own camera moves and whip pans never get a flash + whoosh. One per 8s max.
 *   - The AI only suggests moments; each boom then lands on the real loud spike nearby
 *     (a yell, a laugh) or not at all. Two per 30s max.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { OpenAI } = require('openai');
const { zodResponseFormat } = require('openai/helpers/zod');
const openaiUsage = require('./openai_usage');
const { z } = require('zod');

const SFX_DIR = path.join(__dirname, '..', 'sfx');

// Screen flash: a colour matrix (output channel <- input channels) the picture jumps to,
// then eases back to normal. The flash colour takes in brightness from all three channels,
// so even a dark podcast goes neon instead of muddy.
const FLASH = {
    hype: { matrix: { rr: 0.2, rg: 0, rb: 0, gr: 0.55, gg: 1.05, gb: 0.35, br: 0, bg: 0, bb: 0.2 }, seconds: 0.35 },   // green
    shock: { matrix: { rr: 1.05, rg: 0.55, rb: 0.35, gr: 0, gg: 0.2, gb: 0, br: 0, bg: 0, bb: 0.2 }, seconds: 0.35 },  // red
};
const IDENTITY = { rr: 1, rg: 0, rb: 0, gr: 0, gg: 1, gb: 0, br: 0, bg: 0, bb: 1 };
const FLASH_STEPS = 7;
const WHITE_BEFORE = 0.1;     // white flash ramps up this long before the cut...
const WHITE_AFTER = 0.22;     // ...and fades out over this long after it
const WHITE_PEAK = 0.85;      // 1 = pure white at the cut
const WHITE_STEPS = 8;

const MOMENT_GAP = 5;         // seconds between booms
const BOOMS_PER_30S = 2;
// A boom on "bro." is cringe. The model still picks these sometimes, so they're dropped.
const FILLER = new Set(['bro', 'bruh', 'yo', 'man', 'dude', 'like', 'what', 'oh', 'yeah', 'okay', 'ok', 'um', 'uh', 'so', 'and', 'the']);
// Where a boom may land around the suggested word, and what counts as a real spike there:
// a jump of SPIKE_RISE dB over the previous 0.3s, up into the loudest quarter of the clip.
const SPIKE_BEFORE = 0.5, SPIKE_AFTER = 1.0;
const SPIKE_RISE = 8;
const CUT_GAP = 8;            // seconds between white flashes
const CUT_CLEAR = 1;          // no white flash this close to a boom
const SCENE_THRESHOLD = 0.3;  // ffmpeg scene score that can be a cut...
const CUT_ISOLATION = 0.4;    // ...if the frames around it change less than this share of it
                              // (a hard cut is one spike; a whip pan is a run of them)

// ─── HYPE MOMENTS (AI) ──────────────────────────────────────
const MomentsSchema = z.object({
    moments: z.array(z.object({
        word_index: z.number().int(),
        mood: z.enum(['hype', 'shock']),
        reason: z.string(),
    })),
});

const MOMENTS_PROMPT = `You edit TikTok clips like the top streamer clip channels.
Pick the 2 to 4 strongest moments in this clip for a screen flash plus a bass boom.
Good moments: a punchline landing, a shocking reveal, a loud reaction, someone getting hyped,
a roast, a "no way" moment. Pick the single word where the hit should land: the payoff word,
not the setup. Fewer, stronger hits beat more. Never pick filler words
(bro, bruh, yo, man, dude, like, what, oh, yeah, okay, um, uh): pick the word that carries the moment.
mood "hype" = excitement, winning, happy, funny (flashes green).
mood "shock" = disbelief, beef, drama, something bad or crazy (flashes red).
Moments must be at least ${MOMENT_GAP} seconds apart. Skip the first second.
Words are listed as index|seconds|speaker|word.`;

async function pickMoments(words, apiKey) {
    if (!apiKey || words.length < 4) return [];
    const list = words.map((w, i) => `${i}|${w.start.toFixed(2)}|${w.speaker ?? 0}|${w.punctuated_word || w.word}`).join('\n');
    try {
        const client = new OpenAI({ apiKey });
        const completion = await client.beta.chat.completions.parse({
            model: 'gpt-4o',
            messages: [{ role: 'system', content: MOMENTS_PROMPT }, { role: 'user', content: list }],
            response_format: zodResponseFormat(MomentsSchema, 'hype_moments'),
            temperature: 0.2,
        });
        openaiUsage.count('gpt-4o');
        return completion.choices[0].message.parsed.moments
            .filter(m => words[m.word_index] && words[m.word_index].start >= 1)
            .filter(m => !FILLER.has(String(words[m.word_index].word || '').toLowerCase().replace(/[^a-z]/g, '')))
            .map(m => ({ t: words[m.word_index].start, mood: m.mood, word: words[m.word_index].punctuated_word, reason: m.reason }));
    } catch (e) {
        console.log(`   Hype moments failed (${e.message}); skipping the flashes.`);
        return [];
    }
}

// ─── BOOMS ON REAL SPIKES ───────────────────────────────────
// Loudness of the clip every 20 ms, in dB.
const HOP = 0.02;
function loudness(videoPath) {
    try {
        const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'],
            { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024 });
        const samples = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
        const hop = Math.round(16000 * HOP), db = [];
        for (let i = 0; i + hop <= samples.length; i += hop) {
            let sum = 0;
            for (let j = i; j < i + hop; j++) sum += (samples[j] / 32768) ** 2;
            db.push(10 * Math.log10(sum / hop + 1e-10));
        }
        return db;
    } catch (_) { return []; }
}

// The real loud moment near a suggested time: the biggest jump in loudness (over the
// previous 0.3 s) inside the window, if it's big enough and loud enough. Lands on the
// start of that jump. null = nothing really happens there, so no boom.
function spikeNear(db, loudLine, t) {
    const back = Math.round(0.3 / HOP);
    let best = null;
    const a = Math.max(back, Math.round((t - SPIKE_BEFORE) / HOP)), b = Math.min(db.length - 1, Math.round((t + SPIKE_AFTER) / HOP));
    for (let i = a; i <= b; i++) {
        if (db[i] < loudLine) continue;
        const floor = Math.min(...db.slice(i - back, i));
        const rise = db[i] - floor;
        if (rise >= SPIKE_RISE && (!best || rise > best.rise)) best = { i, rise, floor };
    }
    if (!best) return null;
    let onset = best.i;   // walk back to where the jump started
    while (onset > a && db[onset - 1] > best.floor + best.rise * 0.4) onset--;
    return { t: onset * HOP, strength: best.rise };
}

// Suggested moments -> booms that land on real spikes, strongest first, spaced out, capped.
function landMoments(suggested, db, duration) {
    if (!db.length) return [];
    const loudLine = [...db].sort((x, y) => x - y)[Math.floor(db.length * 0.75)];
    const landed = suggested
        .map(m => ({ ...m, spike: spikeNear(db, loudLine, m.t) }))
        .filter(m => m.spike && m.spike.t >= 0.8)
        .sort((x, y) => y.spike.strength - x.spike.strength);
    const cap = Math.max(1, Math.min(4, Math.floor((duration / 30) * BOOMS_PER_30S)));
    const kept = [];
    for (const m of landed) {
        if (kept.length >= cap) break;
        if (kept.some(k => Math.abs(k.t - m.spike.t) < MOMENT_GAP)) continue;
        kept.push({ t: m.spike.t, mood: m.mood, word: m.word, reason: m.reason, moved: m.spike.t - m.t });
    }
    const dropped = suggested.length - kept.length;
    if (dropped) console.log(`   ${dropped} suggested moment(s) dropped: no real spike there, too close, or over ${cap} per clip`);
    return kept.sort((x, y) => x.t - y.t);
}

// ─── CUTS ───────────────────────────────────────────────────
// Every frame's scene score from the original footage. A real cut is one isolated spike;
// a whip pan or a shaky walk is a run of high scores, and gets nothing.
function detectCuts(videoPath) {
    let log = '';
    try {
        log = execFileSync('ffmpeg', ['-hide_banner', '-i', videoPath, '-an', '-vf',
            `scale=270:-2,select='gte(scene,0)',metadata=print:file=-`, '-f', 'null', '-'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
        log = e.stdout || '';
    }
    const frames = [];
    let t = null;
    for (const line of log.split('\n')) {
        const time = line.match(/pts_time:([\d.]+)/);
        if (time) t = Number(time[1]);
        const score = line.match(/lavfi\.scene_score=([\d.]+)/);
        if (score && t !== null) frames.push({ t, score: Number(score[1]) });
    }
    const cuts = [];
    frames.forEach((f, i) => {
        if (f.score < SCENE_THRESHOLD) return;
        const around = frames.slice(Math.max(0, i - 3), i).concat(frames.slice(i + 1, i + 4)).map(n => n.score);
        if (Math.max(0, ...around) < f.score * CUT_ISOLATION) cuts.push(f);
    });
    return cuts;
}

function pickCuts(cuts, moments, duration) {
    const kept = [];
    for (const c of [...cuts].sort((a, b) => b.score - a.score)) {
        if (c.t < 0.4 || c.t > duration - 0.3) continue;
        if (moments.some(m => Math.abs(m.t - c.t) < CUT_CLEAR)) continue;
        if (kept.some(k => Math.abs(k.t - c.t) < CUT_GAP)) continue;
        kept.push(c);
    }
    return kept.map(c => c.t).sort((a, b) => a - b);
}

// ─── SOUNDS ─────────────────────────────────────────────────
function sounds(kind) {
    const dir = path.join(SFX_DIR, kind);
    try {
        return fs.readdirSync(dir).filter(f => /\.(wav|mp3|m4a|aac|ogg)$/i.test(f)).sort().map(f => path.join(dir, f));
    } catch (_) { return []; }
}

// Seconds from the start of a 16-bit PCM .wav to its loudest 10 ms (where a whoosh "lands").
// Other formats are assumed to hit at the start.
function loudestPoint(file) {
    try {
        const buf = fs.readFileSync(file);
        if (buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
        let p = 12, rate = 44100, channels = 2, bits = 16;
        while (p + 8 <= buf.length) {
            const id = buf.toString('ascii', p, p + 4), size = buf.readUInt32LE(p + 4);
            if (id === 'fmt ') { channels = buf.readUInt16LE(p + 10); rate = buf.readUInt32LE(p + 12); bits = buf.readUInt16LE(p + 22); }
            if (id === 'data') {
                if (bits !== 16) return 0;
                const frames = Math.floor(size / (2 * channels)), win = Math.round(rate / 100);
                let best = 0, bestAt = 0, sum = 0;
                for (let i = 0; i < frames; i++) {
                    const v = buf.readInt16LE(p + 8 + i * 2 * channels);
                    sum += v * v;
                    if (i >= win) { const o = buf.readInt16LE(p + 8 + (i - win) * 2 * channels); sum -= o * o; }
                    if (sum > best) { best = sum; bestAt = i - win / 2; }
                }
                return Math.max(0, bestAt / rate);
            }
            p += 8 + size + (size % 2);
        }
    } catch (_) { }
    return 0;
}

// volumedetect reports on stderr, which execFileSync drops on success: spawnSync keeps it.
function meanVolume(videoPath) {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', videoPath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    return Number(((r.stderr || '').match(/mean_volume: (-?[\d.]+) dB/) || [])[1]);
}

// ─── PLAN ───────────────────────────────────────────────────
/**
 * Everything the hype edit adds to one clip.
 * @returns {{ moments, whites, sfx: {file, at, gainDb}[] }}
 */
// sourcePath: the clip before reframing. Cuts and loud spikes are read off it, so the
// reframer's own camera moves never count as cuts.
async function planHype({ words, videoPath, sourcePath = videoPath, duration, apiKey }) {
    console.log('💥 Hype edit: flashes, booms, whooshes...');
    const moments = landMoments(await pickMoments(words, apiKey), loudness(sourcePath), duration);
    const whites = pickCuts(detectCuts(sourcePath), moments, duration);

    // Booms sit ~15 dB over the talking, whooshes ~10 dB, like the reference.
    const speech = meanVolume(videoPath);
    const base = Number.isFinite(speech) ? speech : -22;
    console.log(`   Talk level ${Number.isFinite(speech) ? `${speech.toFixed(1)} dB` : 'unknown (using -22 dB)'}`);
    const booms = sounds('boom'), whooshes = sounds('whoosh');
    const sfx = [];
    moments.forEach((m, i) => {
        if (booms.length) sfx.push({ file: booms[i % booms.length], at: m.t - 0.02, gainDb: Math.min(0, base + 16) });
    });
    whites.forEach((t, i) => {
        if (!whooshes.length) return;
        const file = whooshes[i % whooshes.length];
        sfx.push({ file, at: t - loudestPoint(file), gainDb: Math.min(0, base + 11) });
    });

    for (const m of moments) {
        console.log(`   ${m.mood === 'hype' ? '🟩' : '🟥'} ${m.t.toFixed(2)}s on the spike near "${m.word}" (moved ${m.moved >= 0 ? '+' : ''}${m.moved.toFixed(2)}s; ${m.reason})`);
    }
    console.log(`   ⬜ white flashes on cuts at: ${whites.map(t => t.toFixed(2) + 's').join(', ') || 'none'}`);
    if (!booms.length || !whooshes.length) console.log('   (no sound files found in nxo_clip/sfx; run make_sfx.py)');
    return { moments, whites, sfx };
}

// ─── RENDER ─────────────────────────────────────────────────
const n3 = x => x.toFixed(3);
const during = (a, b) => `enable='gte(t,${n3(a)})*lt(t,${n3(b)})'`;

/** Video filters for the flashes (RGB). Empty string when there are none. */
function flashFilters(plan) {
    const steps = [];
    for (const m of plan.moments) {
        const { matrix, seconds } = FLASH[m.mood];
        for (let i = 0; i < FLASH_STEPS; i++) {
            const s = Math.pow(1 - i / FLASH_STEPS, 1.3);
            const mix = Object.keys(IDENTITY).map(k => `${k}=${(IDENTITY[k] + s * (matrix[k] - IDENTITY[k])).toFixed(3)}`).join(':');
            const a = m.t + (i * seconds) / FLASH_STEPS, e = m.t + ((i + 1) * seconds) / FLASH_STEPS;
            steps.push(`colorchannelmixer=${mix}:${during(a, e)}`);
        }
    }
    for (const t of plan.whites) {
        const a0 = t - WHITE_BEFORE, span = WHITE_BEFORE + WHITE_AFTER;
        for (let i = 0; i < WHITE_STEPS; i++) {
            const a = a0 + (i * span) / WHITE_STEPS, e = a0 + ((i + 1) * span) / WHITE_STEPS;
            const mid = (a + e) / 2;
            const s = WHITE_PEAK * (mid < t ? (mid - a0) / WHITE_BEFORE : Math.pow(1 - (mid - t) / WHITE_AFTER, 1.5));
            const v = `val+(255-val)*${Math.max(0, s).toFixed(3)}`;
            steps.push(`lutrgb=r='${v}':g='${v}':b='${v}':${during(a, e)}`);
        }
    }
    // One RGB conversion for the whole chain, not one per step.
    return steps.length ? `format=gbrp,${steps.join(',')},format=yuv420p` : '';
}

/** Extra ffmpeg inputs and the audio part of the filter graph (input 0 is the clip). */
function sfxMix(plan) {
    if (!plan.sfx.length) return null;
    const inputs = plan.sfx.flatMap(s => ['-i', s.file]);
    const fmt = 'aformat=sample_rates=48000:channel_layouts=stereo';
    const chains = plan.sfx.map((s, i) => {
        const ms = Math.max(0, Math.round(s.at * 1000));
        return `[${i + 1}:a]${fmt},adelay=delays=${ms}:all=1,volume=${s.gainDb.toFixed(1)}dB[s${i}]`;
    });
    const graph = `[0:a]${fmt}[speech];${chains.join(';')};` +
        `[speech]${plan.sfx.map((_, i) => `[s${i}]`).join('')}amix=inputs=${plan.sfx.length + 1}:normalize=0:duration=first,alimiter=limit=0.95[aout]`;
    return { inputs, graph };
}

module.exports = { planHype, flashFilters, sfxMix, detectCuts, loudness, landMoments };
