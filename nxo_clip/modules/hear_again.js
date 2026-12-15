/**
 * HEAR AGAIN — Gemini listens to the finished cut and writes down what's said; AssemblyAI keeps
 * the clock. Side by side on two Kai/Speed clips (2026-11-25) Gemini caught the slang and the
 * cussing AssemblyAI dropped or misheard ("what the fuck" came out "What the.", "Stop fucking
 * spamming L!" came out "the. It's been ill."), and the creator judged Gemini's words better.
 * But Gemini guesses when words are said (27 of 37 words 0.3 s+ off, worst 1 s) while AssemblyAI
 * measures it, and captions and bleeps have to land on the word. So: Gemini's words, AssemblyAI's times.
 *
 * Lining the two up (in order, longest common run of words):
 *   same word              Gemini's spelling and punctuation, AssemblyAI's time and speaker
 *   heard differently      Gemini's words spread over the time AssemblyAI's words took
 *   only Gemini heard it   where Gemini put it, shifted by how far off Gemini's clock is right
 *                          there, then onto the actual burst of voice in the sound. No voice
 *                          there at all: Gemini made it up, it's dropped.
 *   only AssemblyAI        kept (a real word Gemini skipped)
 * Words whose time isn't AssemblyAI's own measurement carry guessed: true (bleep.js bleeps them wider).
 * No AI connected, or Gemini fails: the AssemblyAI words as they were.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON } = require('./brain');

const plain = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const PROMPT = `Transcribe this clip's audio word for word, exactly as spoken: slang, cussing, cut-off words, repeats, everything. Don't clean it up, don't censor it, don't fix grammar, don't skip anything you can hear.
For every word give its start and end time in seconds (decimals). Put punctuation on the words like normal captions.`;

const schema = z.object({ words: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })) });

/** Gemini's words for the clip, or null. A small copy goes up: it's the sound and the lips it needs. */
async function geminiWords(videoPath, workDir) {
    // its own name: two clips heard at once in one work folder can't trip over each other's copy
    const small = path.join(workDir || os.tmpdir(), `hear_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);
    try {
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', videoPath, '-vf', 'scale=-2:480', '-r', '25', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
            '-c:a', 'aac', '-b:a', '96k', small]);
        const { data } = await generateJSON({
            parts: [{ text: PROMPT }, { inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(small).toString('base64') } }],
            schema, label: 'transcribe', timeoutMs: 180000,
        });
        return data.words.filter(w => plain(w.text) && w.end >= w.start);
    } finally {
        fs.rmSync(small, { force: true });
    }
}

/** How loud the voice is every 20 ms (mono, 16 kHz). */
function loudness(videoPath) {
    let pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', videoPath, '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 512 * 1024 * 1024 });
    if (pcm.byteOffset % 2) pcm = Buffer.from(pcm);   // a 16-bit view needs an even start
    const s = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
    const step = 320, out = [];
    for (let i = 0; i + step <= s.length; i += step) {
        let sum = 0;
        for (let k = i; k < i + step; k++) sum += s[k] * s[k];
        out.push(Math.sqrt(sum / step));
    }
    return out;
}

/** Longest-common-run alignment of two word lists -> [{ op: equal|replace|insert|delete, a: [i1,i2], g: [j1,j2] }]. */
function align(A, G) {
    const a = A.map(w => plain(w.punctuated_word || w.word)), g = G.map(w => plain(w.text));
    const n = a.length, m = g.length;
    const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === g[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const pairs = [];
    for (let i = 0, j = 0; i < n && j < m;) {
        if (a[i] === g[j]) { pairs.push([i, j]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
    }
    const ops = [];
    let pi = 0, pj = 0;
    for (const [i, j] of [...pairs, [n, m]]) {
        if (i > pi || j > pj) ops.push({ op: i > pi && j > pj ? 'replace' : j > pj ? 'insert' : 'delete', a: [pi, i], g: [pj, j] });
        if (i < n) ops.push({ op: 'equal', a: [i, i + 1], g: [j, j + 1] });
        pi = i + 1; pj = j + 1;
    }
    return ops;
}

/**
 * Inside a stretch the two heard differently: line the words up in order, cheapest way.
 *   same word 0 | joined (goddamn = god+damn, either side) 0 | one word for another 1
 *   one for two, not the same words 1.6 | a word only one side has 1.2
 * -> [{ a: [AssemblyAI words], g: [Gemini words], same }]
 */
function pairUp(As, Gs) {
    const a = As.map(w => plain(w.punctuated_word || w.word)), g = Gs.map(w => plain(w.text));
    const n = a.length, m = g.length;
    const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
    const move = Array.from({ length: n + 1 }, () => new Array(m + 1));
    cost[n][m] = 0;
    for (let i = n; i >= 0; i--) {
        for (let j = m; j >= 0; j--) {
            if (i === n && j === m) continue;
            const options = [];
            if (i < n && j < m) options.push([a[i] === g[j] ? 0 : 1, 1, 1]);
            if (i + 1 < n && j < m) options.push([a[i] + a[i + 1] === g[j] ? 0 : 1.6, 2, 1]);
            if (i < n && j + 1 < m) options.push([a[i] === g[j] + g[j + 1] ? 0 : 1.6, 1, 2]);
            if (i < n) options.push([1.2, 1, 0]);
            if (j < m) options.push([1.2, 0, 1]);
            for (const [c, di, dj] of options) {
                const total = c + cost[i + di][j + dj];
                if (total < cost[i][j]) { cost[i][j] = total; move[i][j] = [c, di, dj]; }
            }
        }
    }
    const out = [];
    for (let i = 0, j = 0; i < n || j < m;) {
        const [c, di, dj] = move[i][j];
        out.push({ a: As.slice(i, i + di), g: Gs.slice(j, j + dj), same: c === 0 && di > 0 && dj > 0 });
        i += di; j += dj;
    }
    return out;
}

/** Spread words over [from, to] by how long each one is (letters + a beat). */
function spread(texts, from, to, base) {
    const len = texts.map(t => plain(t).length + 1);
    const total = len.reduce((x, y) => x + y, 0);
    let t = from;
    return texts.map((text, k) => {
        const d = (to - from) * len[k] / total;
        const w = { ...base, word: plain(text) || text, punctuated_word: text, start: t, end: t + d };
        t += d;
        return w;
    });
}

/**
 * Gemini's words on AssemblyAI's clock. words: AssemblyAI's (Deepgram-style: word, punctuated_word,
 * start, end, speaker...), on the same timeline as videoPath. Returns new words (or the same ones).
 */
async function hearAgain({ words, videoPath, workDir, apiKey }) {
    const A = (words || []).filter(w => !w.tag);
    if (!apiKey || !A.length) return words;
    let G;
    try {
        G = await geminiWords(videoPath, workDir);
    } catch (e) {
        console.log(`   👂 Gemini couldn't hear it again (${e.message.split('\n')[0]}): keeping AssemblyAI's words`);
        return words;
    }
    if (!G?.length) { console.log('   👂 Gemini heard no words: keeping AssemblyAI\'s'); return words; }
    const rms = loudness(videoPath);
    const at = t => Math.max(0, Math.min(rms.length - 1, Math.round(t / 0.02)));
    // the voice's usual level: where AssemblyAI heard words
    const speech = A.flatMap(w => rms.slice(at(w.start), at(w.end) + 1)).sort((x, y) => x - y);
    const voiced = (speech[Math.floor(speech.length * 0.3)] || 0) * 0.6;

    const ops = align(A, G);
    // how far off Gemini's clock is around each matched word
    const offsets = ops.filter(o => o.op === 'equal').map(o => ({ g: G[o.g[0]].start, d: A[o.a[0]].start - G[o.g[0]].start }));
    const offsetNear = (t) => {
        const before = [...offsets].reverse().find(o => o.g <= t), after = offsets.find(o => o.g > t);
        const ds = [before, after].filter(Boolean).map(o => o.d);
        return ds.length ? ds.reduce((x, y) => x + y, 0) / ds.length : 0;
    };

    const out = [];
    let added = 0, dropped = 0, swapped = 0;
    for (const o of ops) {
        const As = A.slice(...o.a), Gs = G.slice(...o.g);
        if (o.op === 'equal') {
            out.push({ ...As[0], punctuated_word: Gs[0].text, word: plain(Gs[0].text) || As[0].word });
        } else if (o.op === 'delete') {
            out.push(...As);
        } else if (o.op === 'replace') {
            swapped += Gs.length;
            // AssemblyAI's times for words it misheard are only roughly right: marked guessed, and
            // where Gemini (clock corrected) heard each one rides along (heardAt) for the bleep.
            const shift = offsetNear(Gs[0].start);
            const heard = g => [g.start + shift, g.end + shift];
            // Word by word, in order: same word, one written as two ("Goddamn" = "God damn"), one
            // misheard for another, or one heard as two. Each of Gemini's words takes the time of the
            // AssemblyAI word(s) it lines up with: those are real word edges in the sound, even when
            // AssemblyAI got the word wrong.
            for (const p of pairUp(As, Gs)) {
                if (!p.g.length) continue;                       // AssemblyAI's extra misheard word: gone
                const texts = p.g.map(g => g.text);
                let placed;
                if (p.a.length) {
                    const base = { ...p.a[0], end: p.a[p.a.length - 1].end };
                    placed = spread(texts, base.start, base.end, p.same ? base : { ...base, guessed: true });
                } else {
                    // a word only Gemini has, inside the stretch: right after the word before it
                    const before = out[out.length - 1] || As[0];
                    const from = out.length ? before.end : Math.max(0, heard(p.g[0])[0]);
                    placed = spread(texts, from, Math.max(from + 0.15 * texts.length, heard(p.g[p.g.length - 1])[1]), { ...before, guessed: true });
                }
                out.push(...placed.map((w, n) => (p.same ? w : { ...w, heardAt: heard(p.g[n]) })));
            }
        } else {
            // only Gemini heard it: Gemini's spot, corrected, then onto the voice in the gap
            const prev = out[out.length - 1], next = A[o.a[0]];
            const gapFrom = prev ? prev.end : 0, gapTo = next ? next.start : rms.length * 0.02;
            const shift = offsetNear(Gs[0].start);
            let s = Math.max(gapFrom, Math.min(gapTo, Gs[0].start + shift));
            let e = Math.max(s, Math.min(gapTo, Gs[Gs.length - 1].end + shift));
            // the bursts of voice in the gap; take the ones that touch the guess (or the nearest)
            const runs = [];
            for (let f = at(gapFrom); f <= at(gapTo); f++) {
                if (rms[f] >= voiced) {
                    if (runs.length && f - runs[runs.length - 1][1] <= 3) runs[runs.length - 1][1] = f;
                    else runs.push([f, f]);
                }
            }
            const real = runs.filter(([x, y]) => (y - x + 1) * 0.02 >= 0.1).map(([x, y]) => [x * 0.02, (y + 1) * 0.02]);
            const touching = real.filter(([x, y]) => y >= s - 0.4 && x <= e + 0.4);
            if (!touching.length) { dropped += Gs.length; continue; }   // no voice where Gemini put it: made up
            s = Math.max(gapFrom, touching[0][0]);
            e = Math.min(gapTo, touching[touching.length - 1][1]);
            added += Gs.length;
            // sat on the voice itself: that beats Gemini's clock, so no heardAt here
            out.push(...spread(Gs.map(w => w.text), s, e, { ...(prev || next || A[0]), guessed: true }));
        }
    }
    console.log(`   👂 Gemini heard it again: ${G.length} words (${added} AssemblyAI missed, ${swapped} it misheard${dropped ? `, ${dropped} with no voice under them dropped` : ''}), on AssemblyAI's timing`);
    // sound tags (*LAUGHS*) come back in time order
    const tags = (words || []).filter(w => w.tag);
    return [...out, ...tags].sort((x, y) => x.start - y.start);
}

module.exports = { hearAgain, align, pairUp };
