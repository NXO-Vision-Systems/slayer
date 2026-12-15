/**
 * SPEAKER COLOURS — caption colour = who's talking.
 *
 * Measured off a reference streamer Short: the main speaker stays white and everyone
 * else gets their own colour, in the order they first speak (yellow, then pink, cyan,
 * purple; sampled from that clip). Someone with only a word or two stays white, so a
 * noisy group clip doesn't turn into a rainbow. Needs the transcript's speaker labels.
 */

// ASS colours are &HBBGGRR: #EDC813, #FC6FB9, #05FDF8, #C900FC.
const SPEAKER_COLORS = ['&H13C8ED&', '&HB96FFC&', '&HF8FD05&', '&HFC00C9&'];
const MIN_SPEAKER_SHARE = 0.08;   // fewer words than this share (or than 4) stay white

// Diarization sometimes hands one word mid-sentence to someone else. A single word,
// said with no pause, between two words of the same speaker, goes back to that speaker.
function smoothSpeakers(words) {
    const out = words.map(w => ({ ...w }));
    for (let i = 1; i < out.length - 1; i++) {
        const prev = out[i - 1], cur = out[i], next = out[i + 1];
        if (prev.speaker === next.speaker && cur.speaker !== prev.speaker &&
            cur.start - prev.end < 0.15 && next.start - cur.end < 0.15) {
            cur.speaker = prev.speaker;
        }
    }
    return out;
}

/** Words with a `color` on everyone with real lines who isn't the main speaker (whoever says the most). */
function colorBySpeaker(words) {
    const smooth = smoothSpeakers(words);
    const counts = new Map();
    for (const w of smooth) counts.set(w.speaker, (counts.get(w.speaker) || 0) + 1);
    if (counts.size < 2) return smooth;
    const main = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const minWords = Math.max(4, MIN_SPEAKER_SHARE * smooth.length);
    const colors = new Map();
    for (const w of smooth) {
        if (w.speaker === main || colors.has(w.speaker) || counts.get(w.speaker) < minWords) continue;
        colors.set(w.speaker, SPEAKER_COLORS[colors.size % SPEAKER_COLORS.length]);
    }
    console.log(`🎨 Speaker colours: ${counts.size} speaker(s), main in white, ${colors.size} coloured, ` +
        `${counts.size - 1 - colors.size} too brief to colour`);
    return smooth.map(w => (colors.has(w.speaker) ? { ...w, color: colors.get(w.speaker) } : w));
}

module.exports = { colorBySpeaker };
