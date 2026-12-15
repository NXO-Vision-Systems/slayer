/**
 * FLASH — for a split second the whole picture turns a colour, then fades back: punctuation that makes a
 * hit land harder. Copied off a 65k-view Kai clip (Zylok's tunnel Short, measured frame by frame
 * 2026-11-26): their flash snaps on the exact first frame of the cut into the reaction and stays
 * about half a second.
 *
 *   planFlashes({ videoPath, words, workDir, python, env })  -> [{ t, color, why }] (empty: none / no AI)
 *   flashChain(picks, fps)                                    -> ffmpeg filter chain ('' for none)
 *
 * Timing is measured, never guessed: reframe/flash_moments.py finds every cut, impact and shouted word
 * to the frame; Gemini watches the clip with a clock and only PICKS from that list (the same picks 3 of 3
 * runs in testing). One colour per flash, each with a reason: GREEN = hype ("no way"), RED = shock/rage.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON, KEY } = require('./brain');

const SCRIPT = path.join(__dirname, '..', '..', 'reframe', 'flash_moments.py');
const HOLD = 0.22, FADE = 0.38;   // full colour, then the fade: ~0.5 s you can see, like theirs
// per-channel curves (gamma < 1 lifts that colour's mids, > 1 sinks them; whites stay white), then
// saturation, contrast, brightness. Tuned next to their frames and turned up after the creator's review.
const LOOKS = {
    green: { gamma: [0.85, 0.45, 1.15], sat: 1.4, contrast: 1.08, bright: 32 },
    red: { gamma: [0.6, 2.1, 2.3], sat: 1.7, contrast: 1.25, bright: 12 },
};
const LUMA = [0.299, 0.587, 0.114];

function lookFilters(color, s) {
    const { gamma, sat, contrast, bright } = LOOKS[color];
    const g = gamma.map(x => 1 + s * (x - 1)), c = 1 + s * (contrast - 1), b = s * bright, sa = 1 + s * (sat - 1);
    const ch = i => `clip((255*pow(val/255,${g[i].toFixed(3)})-128)*${c.toFixed(3)}+128+${b.toFixed(1)},0,255)`;
    const k = ['r', 'g', 'b'];
    const ccm = [0, 1, 2].flatMap(i => [0, 1, 2].map(j => `${k[i]}${k[j]}=${((1 - sa) * LUMA[j] + (i === j ? sa : 0)).toFixed(3)}`)).join(':');
    return [`lutrgb=r='${ch(0)}':g='${ch(1)}':b='${ch(2)}'`, `colorchannelmixer=${ccm}`];
}

/** One step per frame: full colour from the moment's own first frame, eased out. */
function flashChain(picks, fps = 30) {
    const f = 1 / fps, steps = [];
    for (const p of picks) {
        const n = Math.round((HOLD + FADE) / f);
        for (let i = 0; i < n; i++) {
            // a quarter frame early, so float time can't push the moment's first frame out
            const a = p.t + i * f - f / 4, mid = (i + 0.5) * f;
            const s = mid <= HOLD ? 1 : Math.pow(1 - (mid - HOLD) / FADE, 1.4);
            if (!(s > 0.02)) continue;
            const when = `enable='between(t,${a.toFixed(4)},${(a + f - 0.0005).toFixed(4)})'`;
            for (const fl of lookFilters(p.color, s)) steps.push(`${fl}:${when}`);
        }
    }
    return steps.length ? `format=gbrp,${steps.join(',')},format=yuv420p` : '';
}

const KIND = { cut: 'the picture cuts to a new shot', impact: 'a sudden burst of movement (crash, spin, hit)', shout: 'a word starts loud and sudden' };

async function planFlashes({ videoPath, words, workDir, python, env }) {
    if (!KEY) return [];
    const wordsFile = path.join(workDir, `flash_words_${Date.now()}.json`);
    const clock = path.join(workDir, `flash_clock_${Date.now()}.mp4`);
    try {
        fs.writeFileSync(wordsFile, JSON.stringify(words.filter(w => !w.tag)));
        const found = JSON.parse(execFileSync(python, [SCRIPT, videoPath, wordsFile], { env, timeout: 600000 }).toString());
        const sayingAt = t => words.filter(w => !w.tag && w.end > t - 0.4 && w.start < t + 0.8).map(w => w.punctuated_word || w.word).join(' ');
        const moments = found.moments.map((m, i) => ({ ...m, id: `M${i + 1}`,
            what: `${KIND[m.kind]}${m.word ? ` ("${m.word}")` : ''}${sayingAt(m.t) ? `; said around then: "${sayingAt(m.t)}"` : ''}` }));
        if (!moments.length) return [];
        // what Gemini watches: the clip with a big clock
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', videoPath, '-vf',
            "scale=540:960,drawbox=x=0:y=0:w=200:h=64:color=black@0.75:t=fill,drawtext=fontfile=/System/Library/Fonts/Supplemental/Arial Bold.ttf:text='%{eif\\:t\\:d}.%{eif\\:mod(t*100\\,100)\\:d\\:2}':x=14:y=10:fontsize=44:fontcolor=yellow",
            '-c:v', 'libx264', '-crf', '24', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '96k', clock]);
        const prompt = `You're the editor of a TikTok streamer clip (${found.duration.toFixed(1)} s, 9:16). The yellow clock in the corner is the clip's time.
Watch AND listen to it. We're adding a FLASH: for a split second the whole picture turns a colour, then fades back in about half a second. It's punctuation: it makes a hit land harder. Used wrong (on nothing, too often, at a random moment) it looks cheap and random.

These are the only moments a flash can go on. Each time is measured to the exact frame:
${moments.map(m => `${m.id}  ${m.t.toFixed(3)} s  ${m.what}`).join('\n')}

Pick the moments that deserve a flash. Rules:
- Only the biggest hits: the ones where a viewer would feel a punch (the crash, the scream, the cut into the big reaction). 1 to 4 flashes in the whole clip (about one per 5 seconds at most), never two within 1.2 s of each other. None at all is fine if nothing hits.
- A flash must sit exactly ON the hit: if the hit is a cut into the reaction, the flash goes on the cut; if it's a crash, on the crash frame. If a crash and the cut into the scream are close together, pick the ONE that hits harder, not both.
- Never flash a quiet line, a calm moment or the ending.
- One colour per flash. GREEN = hype energy: hilarious, unbelievable, "no way" moments. RED = shock or rage: getting hurt, getting robbed, screaming in anger.
For each pick: the moment id, the colour, and why in plain words (what the viewer feels right then).`;
        const schema = z.object({ picks: z.array(z.object({ id: z.string(), color: z.enum(['green', 'red']), why: z.string() })) });
        const { data } = await generateJSON({
            parts: [{ inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(clock).toString('base64') } }, { text: prompt }],
            schema, label: 'flash picks', timeoutMs: 240000,
        });
        const byId = Object.fromEntries(moments.map(m => [m.id, m]));
        // the rules, held: on a measured moment, 1.2 s apart, not in the last second
        const picks = [];
        for (const p of data.picks.filter(p => byId[p.id]).sort((a, b) => byId[a.id].t - byId[b.id].t)) {
            const t = byId[p.id].t;
            if (t > found.duration - 1 || picks.some(q => Math.abs(q.t - t) < 1.2) || picks.length >= 4) continue;
            picks.push({ t, color: p.color, why: p.why, kind: byId[p.id].kind });
        }
        for (const p of picks) console.log(`   ⚡ ${p.color.toUpperCase()} flash at ${p.t.toFixed(3)}s (${p.kind}): ${p.why}`);
        return picks;
    } finally {
        fs.rmSync(wordsFile, { force: true });
        fs.rmSync(clock, { force: true });
    }
}

module.exports = { planFlashes, flashChain };
