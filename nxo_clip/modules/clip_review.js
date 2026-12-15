/**
 * CLIP REVIEW — the viral check for a clip that's already a clip (a Twitch/Kick clip, a short
 * upload), plus the TikTok title, in ONE AI request.
 *
 * THE BAR (2026-11-24, tested on a 5-hour Kai Cenat VOD against the clips viewers made):
 *   1. Three yes/no gates. Any "no" and it's not made, whatever the score:
 *        safe              nothing TikTok would punish
 *        something happens a face, a line, a fail, a reveal, a clash; loud alone isn't a moment
 *        makes sense cold  a scroller gets it with zero context in the first 3 seconds
 *   2. The score, 0-100 = crowd proof (0-50, crowd.js: how hard chat reacted, or the views,
 *      pure counting) + the AI (0-50: how strong the moment is 0-30, the first 2 seconds 0-20).
 *      No crowd proof at all (an upload): the AI's half counts double.
 *   3. Made if the gates pass and the score clears the account's bar (default 50).
 * 100 = chat's biggest reaction of the stream AND a moment that gets reposted everywhere AND a cut
 * that opens right on it. The old bar (4 boxes of 25, made at 65, the boss again at 80) let
 * nothing through: its boxes were one opinion counted 4 times (0.94-0.97 alike).
 *
 * The AI judges for a scroller who knows who big streamers are but didn't watch the stream.
 * What's normal FOR THIS PERSON (Kai meeting fans) still isn't a moment.
 *
 * The title is a hook in a TikTok clipper's voice around the one thing worth watching for, never
 * a description ("samurai performers stage an intense sword battle" read like an exam answer).
 * No emoji: a random 🔥 on every title looked cheap.
 *
 * taste: what the creator liked and hated (their 👍/👎 in the library, server.js tasteFor). It
 * outranks the model's own idea of viral.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON } = require('./brain');
const { crowdFor } = require('./crowd');

const MAX_CHARS = 60;
const POST_IT = 50;            // the default bar (an account sets its own)

// Field order is the order the AI answers in: it names the moment and goes through the gates
// before it scores, so the numbers follow the reasoning instead of the other way around.
const KINDS = ['face', 'line', 'fail', 'reveal', 'clash', 'skill', 'wholesome', 'none'];
const Schema = z.object({
    best_moment: z.string(),
    kind: z.enum(KINDS),
    unsafe: z.string(),              // what TikTok would punish, or ""
    something_happens: z.boolean(),  // gate
    makes_sense_cold: z.boolean(),   // gate
    cold_why: z.string(),
    moment: z.number(),              // 0-30: how strong the thing that happens is
    hook: z.number(),                // 0-20: the first 2 seconds
    verdict: z.string(),
    title: z.string(),
});

// What makes a title, for the first draft and for every rewrite the boss asks for.
const TITLE_RULES = `- VOICE: a Gen Z clipper texting a friend about this clip. Not a news caption, not a description,
  not an essay. Short and punchy: 3 to 9 words. Talk the way people talk on TikTok right now
  ("bro", "nah", "lowkey", "fr", "crashed out", "went left", "aint no way", "caught in 4k"), only
  where it fits naturally. Don't start with "bro" by habit: most titles shouldn't.
- TEASE the moment, don't narrate it: the title makes them need to see how it plays out. A reaction,
  a question, a take, a "watch his face". It still has to point at the specific thing that makes
  THIS clip this clip (the slap, the lift, the sword), so it could never sit on another clip.
- BANNED (these read like an English exam): "a man", "a woman", "a person", "performers", "stages",
  "effortlessly", "intense", "hilarious", "epic", "reacts to", "during a", "while", "in japan" or any
  place tag, and any full formal sentence of who does what to whom.
- NAMES: you can't recognize faces, so never put a name on someone because of how they look or
  because the stream's or clip's title mentions them ("W/ @kaicenat" says who's on the stream, not
  who that guy screaming is). Name a person ONLY if, in this clip, their name is said out loud to
  or about them, or written on screen naming them. Otherwise "bro", "this guy", "she", "his boy",
  "the streamer". A wrong name is worse than none.
- TRUE: never invent a game, place, event, person, reaction or mood that isn't clearly there. Never
  write a slur, not even a hint at one. If nothing interesting happens, don't hype it: a weak clip
  gets a weak title.
- No emoji, no hashtags, no quotes, no punctuation at the end. Lowercase, except one word in
  CAPS for emphasis if it hits harder ("she was NOT having it").`;

// No example titles about any topic: the model copies them (an old one put "gta rp server" on a
// street in Japan). The voice above uses only generic slang and shapes, never a scene to reuse.
// One clip's context: the link (whose channel it is), its own title and the stream's.
const contextOf = ({ sourceUrl, sourceTitle, streamTitle }) =>
    `the link ${sourceUrl || 'unknown'} (whose channel it is), the clip's own title "${sourceTitle || 'unknown'}", the stream's title "${streamTitle || 'unknown'}"`;

// The creator's 👍/👎 on past clips, for the prompt (empty when they haven't rated any).
const tasteBlock = taste => (taste ? `

THE CREATOR'S TASTE: they rated past clips. Score like THEY would; this outranks your own idea of
viral. A clip like one they hated scores low however hyped it looks.
${taste}` : '');

// Where chat went crazy, so the AI looks at the right moment (chat says where, the AI judges what).
// Only for a real spike: a few W's in a quiet chat point nowhere.
function chatHint(crowd) {
    const c = crowd?.chat;
    if (!c || c.z < 5) return '';
    return `

TWITCH CHAT: live chat went crazy around second ${c.peakAt} of this clip: ${c.reacting} different people reacting at once
(normal is ${Math.round(c.normal)})${c.laughing ? ', mostly laughing' : ''}${c.top?.length ? `, typing things like ${c.top.slice(0, 4).map(t => JSON.stringify(t)).join(', ')}` : ''}.
Chat runs a few seconds behind, so look right before that for what they reacted to: a face, a line, a fail, a
reaction you can hear. A crowd reacting is not proof on its own: if what they reacted to isn't in this clip, or a
stranger wouldn't get it, say so.`;
}

function prompt(context, taste, crowd) {
    return `Watch and listen to this short clip from a stream. You run a TikTok clip channel: decide if
it's worth posting, for a TikTok scroller who knows who big streamers are but did NOT watch this
stream, and write the on-screen title if it gets posted.${chatHint(crowd)}

1. best_moment: the single best thing that actually happens (a face someone makes, a line someone
says, a fail, a reveal, a clash, a skill play, a wholesome moment), and WHO it happens to (a name only
by the NAMES rule below, else "a fan", "a guy"...), in one plain sentence. If nothing does, say so.
kind: which of those it is: face, line, fail, reveal, clash, skill, wholesome, or none.

2. THE GATES (yes/no, be strict):
unsafe: if TikTok would punish this clip (a slur said or shown, the n-word included, hate, sexual
content, real violence, dangerous stunts), say what in a few words. Otherwise an empty string.
A word in ANY language that sounds like a slur counts as the slur (Japanese "niku" next to the
n-word, a "did he just say..." joke, a pun or a mishearing built on it): TikTok's filters and
viewers hear the slur, not the joke. However funny the clip is, that's unsafe.
something_happens: true only if something real lands: a face, a line, a fail, a reveal, a clash.
  LOUD IS NOT A MOMENT: screaming, yelling, hype, a hug or a fan freaking out over meeting a
  streamer, with nothing to react TO, is false, however loud.
  EVERYDAY IS NOT A MOMENT: what this person does every day (a famous streamer meeting fans,
  walking around, eating, chatting, routine gameplay like driving, shopping, menus) is false unless
  something unplanned or funny happens in it.
  STAGED IS NOT A MOMENT: a show, a performance, a tourist attraction, a planned bit or a costume
  is false unless something unplanned happens in it (a fail, a real reaction).
makes_sense_cold: true only if a scroller gets it within the first 3 seconds with zero context (no
inside jokes, no "you had to watch the stream"). cold_why: why, in a few words.

3. SCORE the clip:
moment (0-30): how strong is the thing that happens?
   0  nothing happens
   8  small but real: a mild funny line, a small fail, a decent reaction
  15  clearly funny or shocking: people would laugh and leave a comment
  22  people would send it to a friend or tag someone
  30  the kind of thing that gets reposted everywhere and watched twice
hook (0-20): the first 2 seconds once it's cut short and straight to the action (it will be: no intro, it
opens on the moment or the line that kicks it off, it ends on the payoff).
   0  even cut tight, nothing grabs you: the moment needs a long, slow setup to make sense
  10  you can tell something is about to happen
  20  it opens right on the action, the face or the line
Use the whole range. Don't hedge in the middle: a clearly great or clearly empty clip should score
like one. Controversy and rage bait are not points: judge funny, shocking, hype and wholesome moments.${tasteBlock(taste)}
verdict: one blunt sentence a creator would understand, saying why it will or won't pop on TikTok.

4. TITLE: the hook line in a white box on top, under ${MAX_CHARS} characters.
${TITLE_RULES}
- names written the way people say them, with spaces. Context (for what's going on, never to put a
  name on someone you see): ${context}`;
}

const clamp = (n, max) => Math.max(0, Math.min(max, Math.round(Number(n) || 0)));

// Lowercase (a word in all caps stays: that's emphasis), no emoji, no punctuation at the end.
function cleanTitle(raw) {
    let title = [...String(raw || '').replace(/[#"“”]/g, '')].filter(c => !/\p{Extended_Pictographic}/u.test(c) && c !== '️').join('');
    title = title.split(/\s+/).map(w => (/^[A-Z]{2,}[^a-z]*$/.test(w) && w !== 'I' ? w : w.toLowerCase())).join(' ')
        .replace(/[.!,;:\s]+$/, '').trim();
    if (title.length > MAX_CHARS) title = title.slice(0, MAX_CHARS).replace(/\s+\S*$/, '');
    return title || null;
}

// The AI's answer + the crowd proof -> the review the pipeline and auto-pick use.
// postIt here uses the default bar; callers re-check it against the account's own (passes()).
function toReview(data, crowd = null) {
    const moment = clamp(data.moment, 30), hook = clamp(data.hook, 20);
    const ai = moment + hook;
    const crowdScore = crowd ? clamp(crowd.score, 50) : null;
    // No crowd proof at all (an upload): the AI's half counts double.
    const score = crowdScore === null ? Math.min(100, ai * 2) : crowdScore + ai;
    const unsafe = data.unsafe.trim();
    const gates = { safe: !unsafe, happens: !!data.something_happens, cold: !!data.makes_sense_cold };
    const gatesOk = gates.safe && gates.happens && gates.cold;
    // A failed gate outscores nothing: it isn't made, whatever the score.
    const failed = !gates.safe ? `Not safe for TikTok: ${unsafe}.`
        : !gates.happens ? 'Nothing actually happens in it.'
            : !gates.cold ? `Only makes sense if you watched the stream${data.cold_why.trim() ? ` (${data.cold_why.trim().replace(/\.$/, '')})` : ''}.` : '';
    const verdict = [failed, gates.safe ? data.verdict.trim() : ''].filter(Boolean).join(' ');
    const review = {
        score, ai, moment, hook, crowd: crowdScore, crowdWhy: crowd?.why || null, gates, gatesOk, kind: data.kind,
        verdict, unsafe, bestMoment: data.best_moment.trim(), title: cleanTitle(data.title),
    };
    review.postIt = passes(review, POST_IT);
    console.log(`   ${score}/100 (crowd ${crowdScore ?? 'none'}${crowd?.why ? `: ${crowd.why}` : ''} + AI ${ai}: moment ${moment}, hook ${hook})`
        + ` gates ${gatesOk ? 'pass' : 'FAIL'}. ${review.postIt ? 'Post it.' : 'Weak.'} ${verdict}`);
    return review;
}

/** Made or not: every gate passes and the score clears the bar. */
function passes(review, bar = POST_IT) {
    return !!review && review.gatesOk !== false && !review.unsafe && review.score >= bar;
}

// Small copy to send: 360p, 10 fps, low bitrate. Gemini looks at ~1 frame a second anyway.
function makeProxy(videoPath, proxy) {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-vf', 'scale=-2:360,fps=10', '-c:v', 'libx264',
        '-preset', 'veryfast', '-crf', '32', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', proxy]);
}

/**
 * Watches the clip once. Returns { score, ai, crowd, gates, gatesOk, verdict, postIt, title, ... } or
 * null if the AI can't be reached (not installed, not signed in, offline).
 * crowd: the crowd proof (crowd.js) when the caller has it; left out, the chat at the clip's moment
 * is looked up here (Twitch clips), and with none the AI's half counts double.
 */
async function reviewClip({ videoPath, sourceTitle, streamTitle, sourceUrl, apiKey, workDir, taste, crowd }) {
    if (!apiKey) return null;
    console.log('🔥 Viral check: the AI is watching the clip...');
    const proxy = path.join(workDir, `review_watch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp4`);
    try {
        makeProxy(videoPath, proxy);
        // The crowd proof first: where chat went crazy tells the AI where to look.
        const proof = crowd !== undefined ? crowd : await crowdFor({ url: sourceUrl, workDir }).catch(() => null);
        const { data } = await generateJSON({
            apiKey, label: 'viral check', schema: Schema, timeoutMs: 180000,
            parts: [{ inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(proxy).toString('base64') } },
                { text: prompt(contextOf({ sourceUrl, sourceTitle, streamTitle }), taste, proof) }],
        });
        return toReview(data, proof);
    } catch (e) {
        console.log(`   Viral check skipped (${e.message.split('\n')[0].slice(0, 160)}).`);
        return null;
    } finally {
        fs.rmSync(proxy, { force: true });
    }
}

/**
 * The viral check for several clips: clips is [{ videoPath, sourceTitle, streamTitle, sourceUrl, crowd }].
 * Each clip is watched on its own (a few at a time): judged one by one the answers held steady
 * (2.9 points apart between runs, no gate flips), judged ten at once they didn't.
 * Returns one review per clip, in order, or null for a clip that couldn't be checked (the
 * pipeline then checks that one on its own).
 */
const AT_ONCE = 3;
async function reviewClips({ clips, apiKey, workDir, taste }) {
    const reviews = clips.map(() => null);
    if (!apiKey || !clips.length) return reviews;
    let next = 0;
    async function worker() {
        while (next < clips.length) {
            const i = next++;
            const clip = clips[i];
            console.log(`   Clip ${i + 1} of ${clips.length}: ${clip.sourceTitle || clip.sourceUrl || 'untitled'}`);
            reviews[i] = await reviewClip({ ...clip, apiKey, workDir, taste });
        }
    }
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, clips.length) }, worker));
    return reviews;
}

const RewriteSchema = z.object({ title: z.string() });

/**
 * The writer redoes the title the boss sent back. No new watch: he has what the clip is about
 * (the viral check's notes) and the boss's exact problems. The boss checks the result again.
 */
async function rewriteTitle({ oldTitle, review, issues, sourceTitle, streamTitle, sourceUrl, apiKey }) {
    if (!apiKey) return null;
    try {
        const { data } = await generateJSON({
            apiKey, label: 'title rewrite', schema: RewriteSchema, timeoutMs: 60000,
            parts: [{ text: `You write the on-screen title for a TikTok streamer clip. Your boss sent your title back.
Your title: "${oldTitle}"
The boss's problems with it:
${issues.map(i => `- ${i.problem} Fix: ${i.fix}`).join('\n')}
What happens in the clip: ${review?.bestMoment || 'unknown'}
The clip's own title on Twitch/Kick: ${sourceTitle || 'unknown'}; the stream's title: ${streamTitle || 'unknown'} (link: ${sourceUrl || 'unknown'})

Write the new title, under ${MAX_CHARS} characters.
${TITLE_RULES}` }],
        });
        return cleanTitle(data.title);
    } catch (e) {
        console.log(`   Title rewrite failed (${e.message.split('\n')[0].slice(0, 160)}).`);
        return null;
    }
}

module.exports = { reviewClip, reviewClips, rewriteTitle, cleanTitle, makeProxy, passes, TITLE_RULES, MAX_CHARS, POST_IT };
