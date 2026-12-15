/**
 * SOUND TAGS — *LAUGHS*, *SCREAMS*, *GASPS* in the captions, like streamer clip channels do,
 * so a viewer with the sound off still gets that everyone cracked up.
 *
 * Gemini listens to the finished clip's audio and lists the non-speech sounds with times.
 * A stock sound classifier (MIT's AudioSet AST) was tried first and scored real laughs on
 * stream audio at 0.13 out of 1 (talking and car noise drown them); Gemini found 3 of 4
 * laughs on the same clip, checked against the video frames.
 *
 * A tag only goes in a gap where nobody is talking, so it never breaks a real caption:
 * a laugh under someone's words gets no tag.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON } = require('./brain');

const MIN_CONFIDENCE = 0.75;
const MIN_GAP = 0.35;        // shortest wordless gap a tag can show in
const REACH = 0.3;           // a tag may sit this far past the sound's edges, into silence

const Schema = z.object({
    events: z.array(z.object({
        start: z.number(), end: z.number(),
        tag: z.enum(['LAUGHS', 'SCREAMS', 'GASPS']),
        confidence: z.number(),
    })),
});

const PROMPT = `Listen to this stream clip. List every moment where someone makes a clear NON-SPEECH
vocal sound: laughing, screaming or shrieking (not just loud or excited talking), gasping.
Ignore all talking, even loud talking, and background noise. Give start and end in seconds from
the start of the audio (to 0.1 s). Only include ones you are sure of.`;

// The wordless stretch inside [a, b], biggest first, or null.
function gapIn(words, a, b) {
    let best = null, cursor = a;
    for (const w of words) {
        if (w.end <= a) continue;
        if (w.start >= b) break;
        if (w.start - cursor > (best ? best[1] - best[0] : 0)) best = [cursor, w.start];
        cursor = Math.max(cursor, w.end);
    }
    if (b - cursor > (best ? best[1] - best[0] : 0)) best = [cursor, b];
    return best && best[1] - best[0] >= MIN_GAP ? best : null;
}

/**
 * Gemini lists the clip's non-speech sounds: [{ start, end, tag, confidence }] in the clip's own
 * time, or null if it can't (no key, out of requests). One request; the pipeline hears the
 * uncut clip once and reuses the list when the boss sends the cut back (see placeSoundTags).
 */
async function listenForSounds({ videoPath, apiKey, workDir }) {
    if (!apiKey) return null;
    console.log('🔊 Sound tags: listening for laughs, screams, gasps...');
    const audio = path.join(workDir, `soundtags_${Date.now()}.mp3`);
    try {
        execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', '22050', '-b:a', '64k', audio]);
        const { data } = await generateJSON({
            apiKey, label: 'sound tags', schema: Schema, timeoutMs: 180000,
            parts: [{ inlineData: { mimeType: 'audio/mpeg', data: fs.readFileSync(audio).toString('base64') } }, { text: PROMPT }],
        });
        return data.events.filter(e => e.confidence >= MIN_CONFIDENCE && e.end > e.start);
    } catch (e) {
        console.log(`   Sound tags skipped (${e.message.split('\n')[0].slice(0, 160)}).`);
        return null;
    } finally {
        fs.rmSync(audio, { force: true });
    }
}

/** The words with *TAG* caption words added in the gaps (events already on the words' timeline). */
function placeSoundTags(words, events) {
    if (!events) return words;
    const sorted = [...words].sort((x, y) => x.start - y.start);
    const tags = [];
    for (const e of events) {
        const gap = gapIn(sorted, Math.max(0, e.start - REACH), e.end + REACH);   // never before the clip starts
        if (!gap || tags.some(t => t.start < gap[1] && gap[0] < t.end)) continue;
        tags.push({ word: e.tag.toLowerCase(), punctuated_word: `*${e.tag}*`, start: gap[0] + 0.02, end: gap[1], speaker: 'sound', tag: true });
    }
    console.log(`   ${events.length} sound(s) in this cut, tagged ${tags.length}: ` +
        (tags.map(t => `${t.punctuated_word} ${t.start.toFixed(1)}s`).join(', ') || 'none in a quiet gap'));
    return [...words, ...tags].sort((x, y) => x.start - y.start);
}

/** The words with *TAG* caption words added in the gaps. Unchanged if nothing is heard (or Gemini fails). */
async function addSoundTags({ words, videoPath, apiKey, workDir }) {
    return placeSoundTags(words, await listenForSounds({ videoPath, apiKey, workDir }));
}

module.exports = { addSoundTags, listenForSounds, placeSoundTags };
