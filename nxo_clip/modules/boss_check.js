/**
 * THE BOSS CHECK — the boss watches and hears the FINISHED clip (burned captions and title
 * included) and approves it, sends it back to whoever made the mistake, or kills it.
 *   writer  the title is wrong, unclear, or names someone who isn't there
 *   editor  the cut lost the setup or the payoff, or the captions/framing are broken
 *   kill    TikTok would punish it, or it only works for fans who watched live
 * Caption words the transcript misheard he fixes himself (caption_fixes): nobody else can, the
 * editor only cuts.
 * His rules (custom instructions) come from crew.js. Gemini, because it can watch and listen.
 *
 * He doesn't re-decide if it's viral: the scout already did, once, with the crowd proof (the bar,
 * clip_review.js). His own second score used to gate it at 80 on top of the scout's 65, and the
 * two together let nothing through. He signs off on the FINISHED clip: safe, something happens,
 * makes sense cold (the gates again, now on the real cut), and the craft: cut, captions, title.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON } = require('./brain');
const { cleanTitle, TITLE_RULES, MAX_CHARS } = require('./clip_review');


// Reasons first, verdict last: Gemini answers in field order.
const Schema = z.object({
    issues: z.array(z.object({ who: z.enum(['writer', 'editor']), problem: z.string(), fix: z.string(), short: z.string() })),
    new_title: z.string(),       // his own fix for a title he sent back, or ""
    caption_fixes: z.array(z.object({ heard: z.string(), said: z.string() })), // misheard caption words
    kill_reason: z.string(),
    score: z.number(),           // 0-100: how ready the finished clip is to post (for the record, it doesn't decide)
    verdict: z.enum(['approve', 'redo', 'kill']),
    note: z.string(),
});

function prompt({ rules, crew, title, transcript, scout, streamTitle }) {
    const { writer, editor } = crew.byRole;
    return `${rules}

You are ${crew.byRole.boss.name}, the boss. Watch and listen to this FINISHED clip, exactly as it would be posted.
Its title (posted in the TikTok caption, not drawn on the video) says: ${title ? `"${title}"` : '(no title)'}
The stream it's from is called: ${streamTitle || 'unknown'}
What is said (the burned-in captions): ${transcript || '(nothing)'}
${crew.byRole.scout.name} (the scout) scored it ${scout ? `${scout.score}/100 for going viral${scout.crowdWhy ? ` (${scout.crowdWhy})` : ''}: "${scout.verdict}"` : '(not scored)'}${scout && !scout.postIt ? '. That is under the bar: the creator pushed it through anyway, so be extra hard on it.' : ''}

Check, in this order:
1. KILL it if TikTok would punish it: a slur said out loud or shown in the captions (the n-word included), a word in any language that sounds like one or a joke built on that sound (a pun, a "did he just say..." mishearing), hate, sexual content, real violence, dangerous stunts. Also kill it if it only makes sense to fans who watched the stream, or nothing happens in it (screaming, hype, a hug or a fan freaking out over a streamer with nothing else going on counts as nothing happening, however loud).
2. The title (${writer.name}, the writer, fixes it): it sounds like a clipper on TikTok, not a description: short, in today's slang, teasing the one moment that makes this clip worth watching. A title that reads like an English exam answer ("a man does X during Y", "performers stage an intense...") or could sit on any clip is a writer problem. NAMES: nobody can recognize faces, so a name in the title must be said out loud or written on screen IN THIS CLIP. The stream's title ("W/ @kaicenat") says who's on the stream, not who the person on screen is: it never counts. A name you didn't hear or see written is a writer problem, and your new_title says "bro", "this guy", "she" or "the streamer" instead. It's true to the clip. No slurs. No emoji at all.
3. The cut (${editor.name}, the editor, fixes it): SHORT AND STRAIGHT TO THE ACTION. The very first second is already the action or the line that kicks it off (no intro, no warm-up); it ends right on the payoff; it's as short as the moment allows (most great clips are 8-25 seconds; past 45 is a redo unless every second hits); it makes sense from start to end, no jump that loses the story; the captions are readable (size, timing); the GAMEPLAY is clear: the ONE thing in the game the moment is about (the crash, the key line of text, the number, the menu option) is fully on screen and big enough to read on a phone, not cut off at the edge, not tiny or blurry. A punch-in that crops the rest of a menu around it is RIGHT, not a mistake: a whole menu shrunk to fit is unreadable. A clip about something on screen you can't read is a redo. ${editor.name} only cuts: he can't change a caption's words.
4. Caption words YOU fix: where the burned-in captions show words that aren't what's actually said (the transcription misheard), put each in caption_fixes: heard = the exact wrong words as the captions show them, said = the words really said (words only, no *TAGS*: the *LAUGHS*-style tags are added on their own). Never send a misheard word to ${editor.name}, and never "fix" a word into a slur. Cuss words are bleeped in the sound and starred in the captions ON PURPOSE ("F***", "s***": first letter, a star per letter), so TikTok doesn't hold the clip back: that's how they're meant to look, never a mistake, never an issue, never a caption fix (the words above are the unstarred ones). A bleeped slur still counts as said for rule 1.

Whether the moment is worth posting was already decided, once, by the scout with real crowd proof (how hard chat
reacted, the views): don't re-judge that. Your job is the FINISHED clip. Before your verdict, go through each and be honest:
- is the first second already the action, or the line that kicks it off? (an intro or warm-up is a redo)
- do the first 2 seconds give a stranger a reason to stop scrolling?
- is there a single dead second (nothing said, nothing happening, nothing about to happen)? A pause right before
  something lands is fine.
- is it as short as the moment allows, or would a scroller get bored and swipe somewhere in the middle?
- does it start where the setup starts and end right on the payoff, not trailing on after it?
- is anyone cut off mid-sentence, at the start or the end?
- does it make sense to someone who never saw the stream?
score: 0-100, how ready this finished clip is to post (cut, captions, title). It's for the record: your verdict decides.
verdict: "approve" when every answer above is a clean yes and nothing in 1-4 is wrong. "redo" when the writer or editor
can fix what's wrong: list every problem in issues with who fixes it, the problem in plain words and exactly what to
change. "kill" only for a reason in 1 (unsafe, only for fans who watched live, nothing happens): say why in kill_reason.
new_title: when the title has a problem, write the fixed title yourself so it doesn't have to come back to you
(otherwise an empty string), under ${MAX_CHARS} characters.
${TITLE_RULES}
Every issue also gets short: the problem in under 10 plain words, like a text ("wrong person in the title", "cut loses the slap").
note: one blunt line for the creator, under 15 words.`;
}

// Caption words, compared loosely: lowercase, letters and digits only.
const plain = t => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The words with the boss's caption fixes in: each misheard run of words ("be me") becomes what
 * was said ("betray me"), its new words sharing the old ones' time. Returns { words, fixed }.
 */
function fixCaptionWords(words, fixes) {
    let out = [...words];
    let fixed = 0;
    for (const { heard, said } of fixes || []) {
        const wrong = String(heard).split(/\s+/).map(plain).filter(Boolean);
        const right = String(said).trim().split(/\s+/).filter(Boolean);
        if (!wrong.length || !right.length || wrong.join(' ') === right.map(plain).join(' ')) continue;
        const spoken = out.map((w, i) => ({ w, i })).filter(x => !x.w.tag);
        for (let k = 0; k + wrong.length <= spoken.length; k++) {
            if (!wrong.every((t, j) => plain(spoken[k + j].w.punctuated_word || spoken[k + j].w.word) === t)) continue;
            const first = spoken[k].w;
            const last = spoken[k + wrong.length - 1].w;
            const tail = String(last.punctuated_word || '').match(/[.!?,;:]+$/)?.[0] || '';
            const step = (last.end - first.start) / right.length;
            const fresh = right.map((r, n) => ({
                ...first, word: plain(r) || r, punctuated_word: n === right.length - 1 && !/[.!?,;:]$/.test(r) ? r + tail : r,
                start: first.start + step * n, end: first.start + step * (n + 1),
            }));
            out.splice(spoken[k].i, spoken[k + wrong.length - 1].i - spoken[k].i + 1, ...fresh);
            fixed++;
            break; // one fix, one place: run the list again for repeats
        }
    }
    return { words: out, fixed };
}

/** Returns { verdict, issues, newTitle, captionFixes, note } or null when Gemini can't be reached. */
// keep: the creator is keeping the clip whatever he thinks. He still says what he'd have killed it
// for (wouldKill), but his verdict becomes fix it (redo) or done (approve).
async function bossCheck({ videoPath, title, words, rules, crew, scout, streamTitle, apiKey, workDir, keep = false }) {
    if (!apiKey) return null;
    console.log(`🧐 Boss check: ${crew.byRole.boss.name} is watching the finished clip...`);
    const proxy = path.join(workDir, `boss_watch_${Date.now()}.mp4`);
    try {
        // 540p so he can read the captions and the title; 10 fps is plenty for that.
        execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-vf', 'scale=-2:540,fps=10', '-c:v', 'libx264',
            '-preset', 'veryfast', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', proxy]);
        const transcript = words.filter(w => !w.tag).map(w => w.punctuated_word || w.word).join(' ');
        const { data } = await generateJSON({
            apiKey, label: 'boss check', schema: Schema, timeoutMs: 180000,
            parts: [{ inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(proxy).toString('base64') } },
                { text: prompt({ rules, crew, title, transcript, scout, streamTitle }) + (keep ? `

The creator is KEEPING this clip, whatever you think of it. You can't kill it: still list every problem in issues and fix the title (new_title) and the captions (caption_fixes) so it's as good as it can be. If you'd have killed it, say why in kill_reason anyway.` : '') }],
        });
        const issues = data.issues.filter(i => i.problem.trim());
        // "redo" with nothing to redo is an approve; "approve" with open issues is a redo.
        const wouldKill = data.verdict === 'kill' ? (data.kill_reason.trim() || data.note.trim()) : null;
        // A safety kill (a slur, hate, sex, violence) stands even on a clip you kept: that's a ban.
        const safety = wouldKill && /slur|n-word|hate|sexual|violen|danger|ban|unsafe|punish/i.test(wouldKill);
        let verdict = wouldKill && (!keep || safety) ? 'kill' : issues.length ? 'redo' : 'approve';
        let note = verdict === 'kill' ? wouldKill : data.note.trim();
        // His score is for the record: whether it's worth posting was decided once, by the scout's bar.
        const score = Math.max(0, Math.min(100, Math.round(Number(data.score) || 0)));
        console.log(`   ${crew.byRole.boss.name}'s score: ${score}/100 (how ready the finished clip is)`);
        console.log(`   ${verdict.toUpperCase()}: ${note}`);
        for (const i of issues) console.log(`   → ${crew.byRole[i.who].name} (${i.who}): ${i.problem} Fix: ${i.fix}`);
        const newTitle = verdict === 'redo' && issues.some(i => i.who === 'writer') ? cleanTitle(data.new_title) : null;
        if (newTitle) console.log(`   ✍️  His fixed title: "${newTitle}"`);
        // Words for words only: a sound tag (*SCREAMS*) isn't something anyone said.
        const captionFixes = verdict === 'kill' ? [] : data.caption_fixes.filter(f => f.heard.trim() && f.said.trim() && !/[*\[\]]/.test(f.said));
        for (const f of captionFixes) console.log(`   🔤 Caption fix: "${f.heard}" -> "${f.said}"`);
        if (wouldKill && keep && verdict !== 'kill') console.log(`   (He'd have killed it: ${wouldKill} Kept on your call.)`);
        return { verdict, issues: verdict === 'kill' ? [] : issues, newTitle, captionFixes, note, wouldKill, score };
    } catch (e) {
        console.log(`   Boss check skipped (${e.message.split('\n')[0].slice(0, 160)}).`);
        return null;
    } finally {
        fs.rmSync(proxy, { force: true });
    }
}

module.exports = { bossCheck, fixCaptionWords };
