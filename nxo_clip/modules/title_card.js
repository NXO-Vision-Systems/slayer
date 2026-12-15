/**
 * TIKTOK TITLE — the hook line streamer clip channels put on top, in a white box:
 * "kai cenat visits his actual room in fanum's gta rp server 😱".
 *
 * The words come from clip_review.js: Gemini watches and hears the clip, scores it and writes
 * the title as a hook in the same request. A whole clip was already reviewed by then, so its
 * review is passed in; a clip cut from a long video gets reviewed here. nxo_clip/title_card.py
 * draws it. No Gemini (out of free requests, offline) = no title: a guessed one is worse than none.
 */
const path = require('path');
const { execFileSync } = require('child_process');
const { reviewClip } = require('./clip_review');

/** Draws the title. Returns { title, png } or null. */
async function makeTitleCard({ review, videoPath, sourceTitle, sourceUrl, apiKey, workDir, width }) {
    console.log('🏷️  TikTok title...');
    if (review === undefined) review = await reviewClip({ videoPath, sourceTitle, sourceUrl, apiKey, workDir });
    if (!review?.title) {
        console.log('   TikTok title skipped, no title is better than a guessed one.');
        return null;
    }
    try {
        const png = path.join(workDir, `title_${Date.now()}.png`);
        execFileSync(process.env.PYTHON_311 || 'python3', [path.join(__dirname, '..', 'title_card.py'), png, String(width), review.title]);
        console.log(`   "${review.title}"`);
        return { title: review.title, png };
    } catch (e) {
        console.log(`   TikTok title skipped (${e.message.split('\n')[0].slice(0, 160)}).`);
        return null;
    }
}

module.exports = { makeTitleCard };
