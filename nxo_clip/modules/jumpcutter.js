/**
 * ============================================================
 *  SILENCE CULLER (Auto-Jumpcut Engine)
 * ============================================================
 *
 * This module analyzes the word-level timestamps from Deepgram
 * and mathematically identifies "dead air" (silence). 
 * It returns a list of active speech segments and recalculates
 * all caption timestamps to perfectly match the new, compressed
 * video timeline.
 */

function generateJumpcuts(words, maxPauseMs = 400, paddingMs = 150) {
    if (!words || words.length === 0) {
        return { newWords: [], segments: [], totalDurationMs: 0 };
    }

    const segments = [];
    let currentSegWords = [words[0]];

    // 1. Group words into continuous speech blocks
    for (let i = 1; i < words.length; i++) {
        const prevWord = words[i - 1];
        const currWord = words[i];

        if (currWord.startMs - prevWord.endMs > maxPauseMs) {
            segments.push(currentSegWords);
            currentSegWords = [currWord];
        } else {
            currentSegWords.push(currWord);
        }
    }
    segments.push(currentSegWords);

    const finalSegments = [];
    const newWords = [];
    let currentNewTimeMs = 0;

    // 2. Add padding to clips so words aren't cut off instantly
    for (let i = 0; i < segments.length; i++) {
        const segWords = segments[i];

        let originalStartMs = segWords[0].startMs - paddingMs;
        if (originalStartMs < 0) originalStartMs = 0;

        // Ensure padding doesn't overlap with the previous segment
        if (i > 0) {
            const prevOriginalEndMs = finalSegments[i - 1].originalEndMs;
            if (originalStartMs < prevOriginalEndMs) {
                originalStartMs = prevOriginalEndMs;
            }
        }

        let originalEndMs = segWords[segWords.length - 1].endMs + paddingMs;
        const segDurationMs = originalEndMs - originalStartMs;

        finalSegments.push({
            originalStartMs,
            originalEndMs,
            durationMs: segDurationMs
        });

        // 3. Recalculate word timestamps to match the new compressed timeline
        for (const w of segWords) {
            const shift = w.startMs - originalStartMs;
            const wDuration = w.endMs - w.startMs;

            newWords.push({
                ...w,
                startMs: currentNewTimeMs + shift,
                endMs: currentNewTimeMs + shift + wDuration,
                timestampMs: currentNewTimeMs + shift
            });
        }

        currentNewTimeMs += segDurationMs;
    }

    console.log(`✂️  Jumpcutter removed silences. Output duration: ${(currentNewTimeMs / 1000).toFixed(2)}s`);

    return {
        newWords: newWords,
        segments: finalSegments,
        totalDurationMs: currentNewTimeMs
    };
}

module.exports = { generateJumpcuts };
