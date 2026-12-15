/**
 * EDITOR CUT — a stream clip trimmed the way a person would edit it.
 *
 * The AI WATCHES and listens to the clip (Gemini, the same brain as the viral check) with its
 * sentences listed, and keeps what the moment needs: the setup that makes it make sense, the
 * funny or strong part, the payoff. It also marks the action: the moments with no words that
 * matter (a fight, a slap, a lift, a fall, a face). Reading the words alone, it cut a samurai
 * fight off before the end, because nobody was talking. Slayer then cuts only on sentence
 * edges, never inside the action, takes out dead air inside what's kept, and stitches the
 * pieces back in their original order. Nothing is reordered or added. If every line matters,
 * only the dead air goes. A short pause that isn't quiet (a laugh, a reaction) is not dead air and
 * stays; a long stretch with no words and no action goes even when it's loud: a wall-crash clip kept
 * 16 s of him just driving between "who did that?" and "how was that a wall" because the game was loud.
 * No Gemini (out of requests and no backup): the old way, reading the words only (OpenAI).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { OpenAI } = require('openai');
const { zodResponseFormat } = require('openai/helpers/zod');
const { z } = require('zod');
const { loudness } = require('./hype_edit');
const { generateJSON } = require('./brain');
const { makeProxy } = require('./clip_review');
const openaiUsage = require('./openai_usage');

const SENTENCE_GAP = 0.7;   // a pause this long also ends a sentence
const LONG_GAP = 1.5;       // nothing said for longer than this between two kept lines, and no action in it: cut,
                            // however loud (game noise, music). A pause right before action stays (the action's room).
const DEAD_AIR = 0.6;       // quiet pauses longer than this are cut out...
const AIR_KEEP = 0.15;      // ...leaving this much either side so words don't get clipped
const QUIET_BELOW = 6;      // dB under the clip's typical loudness = quiet (else it's a laugh/reaction)
const PAD_IN = 0.08, PAD_OUT = 0.2;   // around each kept sentence
const TAIL = 1.0;           // after the last kept line: room for the reaction
const MERGE_GAP = 0.25;     // pieces closer than this are one piece (no micro cuts)
const MIN_PIECE = 0.5;      // a shorter piece is dropped
const MIN_SHARE = 0.15, MIN_SECONDS = 6;  // a cut shorter than this lost the moment: don't (short is the goal)
const ACTION_BEFORE = 0.4, ACTION_AFTER = 0.6;   // room around a moment of action

const say = w => w.punctuated_word || w.word;

// Sentences: end at . ! ? , at a long pause, or when the speaker changes.
function sentences(words) {
    const out = [];
    let cur = null;
    words.forEach((w, i) => {
        const next = words[i + 1];
        if (!cur) cur = { first: i, start: w.start, speaker: w.speaker, text: [] };
        cur.text.push(say(w));
        const ends = !next || /[.!?]["')\]]*$/.test(say(w)) || next.start - w.end >= SENTENCE_GAP || next.speaker !== w.speaker;
        if (ends) {
            out.push({ ...cur, last: i, end: w.end, text: cur.text.join(' ') });
            cur = null;
        }
    });
    return out;
}

const KeepSchema = z.object({ keep: z.array(z.number().int()), why: z.string() });
const WatchSchema = z.object({
    action: z.array(z.object({ start: z.number(), end: z.number(), what: z.string() })),
    keep: z.array(z.number().int()),
    why: z.string(),
});

const PROMPT = `You edit stream clips for TikTok, like a skilled human editor.
Below is a clip, one sentence per line: index | start-end seconds | speaker | text.
Pick the sentences to KEEP. SHORT AND STRAIGHT TO THE ACTION: a scroller swipes the second nothing is
happening, so every second has to make them want the next one, and it still makes complete sense to someone
who never watched the stream:
- the first kept line already hooks: it's the moment, or the line that kicks it off. Drop every opening
  line that's just warm-up; keep setup only if the payoff makes no sense without it
- keep the funny or strong part and the payoff or reaction, and stop right after it lands
- drop filler, repeats, dead-end tangents and chatter that adds nothing
- the order can't change; never drop a line the payoff depends on
- it must still feel like one continuous moment
A pause before something lands is fine; a stretch where nothing happens is not. If every line matters,
keep them all, but most great clips end up 8 to 25 seconds.`;

const WATCH = `${PROMPT}

You also WATCH the clip and hear it. First list the action: every moment that matters with few or no
words (a fight, a hit, a slap, a lift, a fall, a stunt, a reveal, a big reaction face), as start-end
seconds and a few words of what it is. The action is never cut, so cover it all, from the start of
the move to the end of its payoff. Then pick the sentences: a line said during the action, or that
sets it up, stays.`;

const listOf = sents => sents.map((s, i) => `${i} | ${s.start.toFixed(1)}-${s.end.toFixed(1)} | ${s.speaker ?? 0} | ${s.text}`).join('\n');
const cleanKeep = (keep, n) => [...new Set(keep)].filter(i => i >= 0 && i < n).sort((a, b) => a - b);

// Watches the clip. note: the boss's problems with the last cut, when he sent it back.
async function watchAndPick(sents, { videoPath, brainKey, workDir, note, duration }) {
    const proxy = path.join(workDir, `editorcut_watch_${Date.now()}.mp4`);
    try {
        makeProxy(videoPath, proxy);
        const { data } = await generateJSON({
            apiKey: brainKey, label: 'editor cut', schema: WatchSchema, timeoutMs: 180000,
            parts: [{ inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(proxy).toString('base64') } },
                { text: `${WATCH}${note ? `\n\nYour boss sent your last cut back. Fix exactly this:\n${note}` : ''}\n\nThe clip is ${duration.toFixed(1)}s. Its sentences:\n${listOf(sents)}` }],
        });
        const action = data.action
            .map(x => ({ start: Math.max(0, Number(x.start) || 0), end: Math.min(duration, Number(x.end) || 0), what: String(x.what || '') }))
            .filter(x => x.end > x.start);
        return { keep: cleanKeep(data.keep, sents.length), action, why: data.why };
    } finally {
        fs.rmSync(proxy, { force: true });
    }
}

// Reads the words only (the backup when nothing can watch it).
async function pickSentences(sents, apiKey, note) {
    const list = listOf(sents);
    const client = new OpenAI({ apiKey });
    const completion = await client.beta.chat.completions.parse({
        model: 'gpt-4o',
        messages: [{ role: 'system', content: note ? `${PROMPT}\n\nYour boss sent your last cut back. Fix exactly this:\n${note}` : PROMPT }, { role: 'user', content: list }],
        response_format: zodResponseFormat(KeepSchema, 'editor_cut'),
        temperature: 0.2,
    });
    openaiUsage.count('gpt-4o');
    const { keep, why } = completion.choices[0].message.parsed;
    return { keep: cleanKeep(keep, sents.length), action: [], why };
}

// The action goes back in over whatever the sentences left out (with a little room either side).
function withAction(ranges, action, duration) {
    const all = [...ranges, ...action.map(x => [Math.max(0, x.start - ACTION_BEFORE), Math.min(duration, x.end + ACTION_AFTER)])]
        .sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [a, b] of all) {
        const last = out[out.length - 1];
        if (last && a - last[1] < MERGE_GAP) last[1] = Math.max(last[1], b);
        else out.push([a, b]);
    }
    return out;
}

// Kept sentences -> time ranges. Pads each sentence (never into a dropped line), splits out
// quiet pauses, joins what's close, drops crumbs.
function keepRanges(words, sents, keep, duration, db) {
    const level = db.length ? [...db].sort((a, b) => a - b)[Math.floor(db.length / 2)] : -Infinity;
    const quiet = (a, b) => {
        const s = db.slice(Math.floor(a / 0.02), Math.ceil(b / 0.02));
        return s.length > 0 && s.reduce((x, y) => x + y, 0) / s.length < level - QUIET_BELOW;
    };
    const kept = new Set(keep);
    // Each piece remembers what separates it from the one before: "next" (the line right
    // after a kept line: a natural pause, joined unless it's quiet dead air), "dropped"
    // (a cut line sits between) or "air" (dead air already taken out mid-sentence).
    const pieces = [];
    keep.forEach((si, k) => {
        const s = sents[si];
        const prevEnd = s.first > 0 && !kept.has(si - 1) ? words[s.first - 1].end + 0.02 : 0;
        const nextStart = s.last < words.length - 1 && !kept.has(si + 1) ? words[s.last + 1].start - 0.02 : duration;
        const tail = k === keep.length - 1 ? TAIL : PAD_OUT;
        let a = Math.max(prevEnd, s.start - PAD_IN), link = kept.has(si - 1) ? 'next' : 'dropped';
        for (let i = s.first; i < s.last; i++) {          // dead air inside the sentence
            const gapA = words[i].end, gapB = words[i + 1].start;
            if (gapB - gapA > DEAD_AIR && quiet(gapA, gapB)) {
                pieces.push({ a, b: gapA + AIR_KEEP, link });
                a = gapB - AIR_KEEP;
                link = 'air';
            }
        }
        pieces.push({ a, b: Math.min(nextStart, s.end + tail, duration), link });
    });
    const joined = [];
    for (const { a, b, link } of pieces) {
        const last = joined[joined.length - 1];
        const gap = last ? a - last[1] : 0;
        // Next lines join over a natural pause; a long stretch with nothing said is cut (the action
        // that happens in it comes back in withAction, with a little room before it).
        const join = last && (gap < MERGE_GAP || (link === 'next' && gap <= LONG_GAP && !(gap > DEAD_AIR && quiet(last[1], a))));
        if (join) last[1] = Math.max(last[1], b);
        else joined.push([a, b]);
    }
    return joined.filter(([a, b]) => b - a >= MIN_PIECE);
}

// Words that survive the cut, re-timed onto the stitched clip.
function remap(words, ranges) {
    const out = [];
    let offset = 0;
    for (const [a, b] of ranges) {
        for (const w of words) {
            const mid = (w.start + w.end) / 2;
            if (mid < a || mid >= b) continue;
            out.push({ ...w, start: Math.max(0, w.start - a) + offset, end: Math.min(b, w.end) - a + offset });
        }
        offset += b - a;
    }
    return out;
}

function fpsOf(videoPath) {
    const raw = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate',
        '-of', 'csv=p=0', videoPath], { encoding: 'utf8' }).trim();
    const [n, d = 1] = raw.split('/').map(Number);
    return n / d > 0 ? n / d : 30;
}

/**
 * Trim the clip at videoPath in place. Returns the words re-timed onto the new clip,
 * or the original words when there's nothing worth cutting. onCut(ranges) hears what was kept.
 */
async function editorCut({ words, videoPath, duration, apiKey, brainKey, workDir, note, onCut }) {
    console.log('✂️  Editor cut: watching the clip, keeping what the moment needs...');
    if ((!apiKey && !brainKey) || words.length < 8) return words;
    const sents = sentences(words);
    let picked = null;
    if (brainKey) {
        try {
            picked = await watchAndPick(sents, { videoPath, brainKey, workDir, note, duration });
        } catch (e) {
            console.log(`   Couldn't watch it (${e.message.split('\n')[0].slice(0, 120)}), cutting by the words only.`);
        }
    }
    if (!picked && apiKey) {
        try {
            picked = await pickSentences(sents, apiKey, note);
        } catch (e) {
            console.log(`   Editor cut skipped (${e.message}).`);
            return words;
        }
    }
    if (!picked?.keep.length) return words;
    if (picked.action.length) console.log(`   Action it won't cut: ${picked.action.map(x => `${x.start.toFixed(1)}-${x.end.toFixed(1)}s ${x.what}`).join('; ')}`);

    // Cut on whole frames so every piece's picture and sound are the same length.
    const fps = fpsOf(videoPath);
    const snap = t => Math.round(t * fps) / fps;
    const ranges = withAction(keepRanges(words, sents, picked.keep, duration, loudness(videoPath)), picked.action, duration)
        .map(([a, b]) => [snap(a), snap(b)]).filter(([a, b]) => b > a);
    const total = ranges.reduce((s, [a, b]) => s + b - a, 0);
    if (!ranges.length || total < Math.min(duration, Math.max(MIN_SECONDS, MIN_SHARE * duration))) {
        console.log(`   Editor cut would leave only ${total.toFixed(1)}s; keeping the clip whole.`);
        return words;
    }
    if (duration - total < 1) {
        console.log('   Every line matters and there is no dead air; nothing cut.');
        return words;
    }
    console.log(`   Kept ${picked.keep.length} of ${sents.length} sentences, ${ranges.length} piece(s): ` +
        `${duration.toFixed(1)}s -> ${total.toFixed(1)}s (${picked.why})`);

    // One pass: each piece trimmed, a 12 ms fade on its sound so the joins don't click.
    const parts = ranges.map(([a, b], i) =>
        `[0:v]trim=start=${a.toFixed(4)}:end=${b.toFixed(4)},setpts=PTS-STARTPTS[v${i}];` +
        `[0:a]atrim=start=${a.toFixed(4)}:end=${b.toFixed(4)},asetpts=PTS-STARTPTS,` +
        `afade=t=in:d=0.012,afade=t=out:st=${Math.max(0, b - a - 0.012).toFixed(4)}:d=0.012[a${i}]`);
    const graph = `${parts.join(';')};${ranges.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${ranges.length}:v=1:a=1[v][a]`;
    const out = path.join(workDir, `editorcut_${Date.now()}.mp4`);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-filter_complex', graph, '-map', '[v]', '-map', '[a]',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart', out], { stdio: 'inherit' });
    fs.renameSync(out, videoPath);
    onCut?.(ranges);   // what was kept, so other timed things (sound tags) can follow the cut
    return remap(words, ranges);
}

module.exports = { editorCut, remap };
