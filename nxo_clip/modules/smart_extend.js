/**
 * SMART EXTEND — a community clip is someone's guess at the moment: often it starts late, ends
 * early, or drags on. For a Twitch clip, Slayer grabs the stream around it (a minute either side,
 * from the stream's recording) and the AI watches that and picks the real moment: SHORT AND STRAIGHT
 * TO THE ACTION (the creator's rule: a 1-minute clip is never a banger). It opens on the action or
 * the line that kicks it off, ends right on the payoff, most land 8-25 s, never past 45. Longer than
 * the clip only when the payoff makes no sense without what's before it. Never mid-sentence.
 *
 * Twitch says where a clip sits in its stream (the same public web API server.js already uses);
 * no recording (deleted, sub-only) or no answer from Gemini = the plain clip, as before.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON } = require('./brain');
const { makeProxy } = require('./clip_review');

const TWITCH_WEB_CLIENT = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const AROUND = 60;          // seconds of stream grabbed before and after the clip
const MIN = 6, MAX = 45;    // the moment's length: short and straight to the action (most land 8-25 s)
const REACH = 4;            // how far a cut may move to land between sentences

/**
 * Where a Twitch clip sits in its stream's recording: { vod, offset, length, vodLength } or null.
 * offset: where the clip STARTS. Twitch's videoOffsetSeconds is when the clip was made, and a clip
 * is the seconds before that: on a 16s Kai clip its picture was at offset-16 to offset in the
 * recording (2026-10-26), so the start is videoOffsetSeconds - duration.
 */
async function vodSpot(url) {
    const slug = String(url).match(/twitch\.tv\/[^/]+\/clip\/([\w-]+)|clips\.twitch\.tv\/([\w-]+)/i);
    if (!slug) return null;
    try {
        const r = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
            body: JSON.stringify({ query: `{ clip(slug: ${JSON.stringify(slug[1] || slug[2])}) { durationSeconds videoOffsetSeconds video { id lengthSeconds } } }` }),
        });
        const c = (await r.json())?.data?.clip;
        if (!c?.video?.id || c.videoOffsetSeconds == null) return null;
        return { vod: `https://www.twitch.tv/videos/${c.video.id}`, offset: Math.max(0, c.videoOffsetSeconds - c.durationSeconds), length: c.durationSeconds, vodLength: c.video.lengthSeconds };
    } catch (_) {
        return null;
    }
}

/** Downloads the stream around the clip to outPath. Returns { from, clipStart, clipEnd } (seconds into the file) or null. */
function grabWindow(spot, python, quality, outPath) {
    const from = Math.max(0, spot.offset - AROUND);
    const to = Math.min(spot.vodLength || Infinity, spot.offset + spot.length + AROUND);
    fs.rmSync(outPath, { force: true });   // yt-dlp would reuse the last clip's window
    try {
        // The stream's own top quality (Source), not capped: the facecam gets blown up for 9:16.
        execFileSync(python, ['-m', 'yt_dlp', '-q', '--no-warnings', '-f', 'best', '--download-sections', `*${from}-${to}`,
            '--force-keyframes-at-cuts', '-o', outPath, spot.vod], { stdio: 'ignore', timeout: 600000 });
    } catch (e) {
        return null;
    }
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 100000) return null;
    return { from, clipStart: spot.offset - from, clipEnd: spot.offset - from + spot.length };
}

const Pick = z.object({ start: z.number(), end: z.number(), why: z.string() });

const lineOf = words => {
    const out = [];
    let cur = null;
    for (const w of words) {
        if (!cur || w.speaker !== cur.speaker || w.start - cur.end > 1.2) {
            if (cur) out.push(cur);
            cur = { start: w.start, end: w.end, speaker: w.speaker, text: w.punctuated_word || w.word };
        } else { cur.text += ` ${w.punctuated_word || w.word}`; cur.end = w.end; }
    }
    if (cur) out.push(cur);
    return out.map(l => `[${l.start.toFixed(1)}-${l.end.toFixed(1)}] ${l.speaker ?? 0}: ${l.text}`).join('\n');
};

// Moves a cut so nobody is cut off: the start back to where the sentence starts, the end on to
// where it finishes (each only so far), plus a breath of room.
function snap(words, start, end) {
    const ends = w => /[.!?]["')\]]*$/.test(w.punctuated_word || '');
    let s = start, e = end;
    const inS = words.findIndex(w => w.end > s);
    if (inS !== -1 && words[inS].start < s + 0.3) {
        let i = inS;
        while (i > 0 && !ends(words[i - 1]) && words[i].start - words[i - 1].end < 0.6 && start - words[i - 1].start <= REACH) i--;
        s = Math.min(s, words[i].start);
    }
    const before = words.filter(w => w.start < e);
    let j = before.length - 1;
    if (j >= 0 && words[j].end > e - 0.3) {
        while (j < words.length - 1 && !ends(words[j]) && words[j + 1].start - words[j].end < 0.6 && words[j + 1].end - end <= REACH) j++;
        e = Math.max(e, words[j].end);
    }
    return { start: Math.max(0, s - 0.15), end: e + 0.35 };
}

/**
 * Gemini watches the window and picks the moment. windowWords: the transcript of the window.
 * Returns { start, end, why } in seconds of the window, or null.
 */
async function pickMoment({ videoPath, windowWords, clipStart, clipEnd, duration, apiKey, workDir, taste }) {
    const proxy = path.join(workDir, `extend_watch_${Date.now()}.mp4`);
    try {
        makeProxy(videoPath, proxy);
        const { data } = await generateJSON({
            apiKey, label: 'smart extend', schema: Pick, timeoutMs: 240000,
            parts: [{ inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(proxy).toString('base64') } },
                { text: `You edit stream clips for TikTok. This is ${duration.toFixed(0)} seconds of a live stream. Someone in chat clipped
${clipStart.toFixed(1)}-${clipEnd.toFixed(1)}s of it: that's the moment people cared about. Their clip is a guess: it may start too
late (the setup is before it), end too early (the payoff is after it), or drag (only part of it hits).

Watch and listen, and pick the best TikTok clip of that moment, as start and end seconds of THIS video.
SHORT AND STRAIGHT TO THE ACTION: a scroller swipes the second nothing is happening.
- it holds the thing the clipper caught
- START ON THE ACTION: the very first second is already the moment, or the line or move that kicks it off.
  No intro, no warm-up, no "so anyway". Go back for setup ONLY if the payoff makes no sense without it, and
  then start on the setup's most gripping line.
- END RIGHT ON THE PAYOFF: the laugh, the reaction, the punchline lands, then it's over. Don't trail on.
- as short as the moment allows: most great clips are 8 to 25 seconds; never more than ${MAX}. A pause is fine
  only when something lands right after it; a stretch where nothing happens and nothing is about to happen
  is a swipe. Every second has to earn its spot.
- a stranger who never saw the stream gets it
- never start or end in the middle of someone's sentence
why: one line on what the clip is and why those cuts.${taste ? `\n\nThe creator's taste (their 👍/👎 on past clips):\n${taste}` : ''}

The transcript ([start-end seconds] speaker: text):
${lineOf(windowWords)}` }],
        });
        let { start, end } = data;
        if (!(end > start)) return null;
        ({ start, end } = snap(windowWords, Math.max(0, start), Math.min(duration, end)));
        end = Math.min(duration, end);
        if (end - start < MIN) end = Math.min(duration, start + MIN);
        if (end - start > MAX) end = start + MAX;
        return { start, end, why: data.why.trim() };
    } finally {
        fs.rmSync(proxy, { force: true });
    }
}

module.exports = { vodSpot, grabWindow, pickMoment, AROUND };
