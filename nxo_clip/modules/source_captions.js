/**
 * The streamer's own live captions (a caption plugin on their stream) are part of the
 * picture: Twitch and Kick keep no clean copy. They sit in a strip near the bottom, and
 * that strip is the one place where text-like edges stay dense for the whole clip.
 * captionCut() finds it so the shot can be trimmed just above it.
 *
 * Measured on a Kai Cenat IRL clip: the caption rows (91-95% of the height) had edge
 * strength 20-51; every other row in the bottom half had 6-10.
 */
const { execFileSync } = require('child_process');

const W = 480, H = 270;     // analysed small, 4 frames a second
const SEARCH_FROM = 0.55;   // captions live in the bottom 45%
const EDGE_JUMP = 2.5;      // caption rows: this many times the typical edge strength there
const MARGIN = 0.015;       // cut this much above the caption's top
const MAX_CUT = 0.35;       // a "caption" that would cost more of the shot than this isn't one

/** Share of the frame height to keep (cut everything below), or null: no captions found. */
function captionCut(videoPath) {
    let raw;
    try {
        raw = execFileSync('ffmpeg', ['-v', 'error', '-i', videoPath, '-an', '-vf', `fps=4,scale=${W}:${H},format=gray`, '-f', 'rawvideo', '-'],
            { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024 });
    } catch (_) { return null; }
    const frames = Math.floor(raw.length / (W * H));
    if (!frames) return null;

    // Average horizontal edge strength per row, centre third only (where captions are centred).
    const x0 = Math.floor(W / 3), x1 = Math.floor((2 * W) / 3);
    const rowEdge = new Float64Array(H);
    for (let k = 0; k < frames; k++) {
        for (let y = 0; y < H; y++) {
            const row = k * W * H + y * W;
            let sum = 0;
            for (let x = x0; x < x1 - 1; x++) sum += Math.abs(raw[row + x + 1] - raw[row + x]);
            rowEdge[y] += sum / (x1 - x0 - 1) / frames;
        }
    }

    // Rows that jump out from the rest of the lower frame, grouped into bands;
    // the strongest band is the caption strip.
    const from = Math.floor(H * SEARCH_FROM);
    const lower = Array.from(rowEdge.slice(from)).sort((a, b) => a - b);
    const typical = lower[Math.floor(lower.length / 2)];
    let best = null, band = null;
    for (let y = from; y <= H; y++) {
        if (y < H && rowEdge[y] > typical * EDGE_JUMP) {
            band = band || { top: y, end: y, score: 0 };
            band.end = y;
            band.score += rowEdge[y] - typical;
        } else if (band) {
            if (!best || band.score > best.score) best = band;
            band = null;
        }
    }
    if (!best || best.end - best.top < 2) return null;
    const keep = best.top / H - MARGIN;
    return keep >= 1 - MAX_CUT ? keep : null;
}

module.exports = { captionCut };
