/**
 * DIRECTOR — the smart 9:16 for streamer clips: one webcam big on top, the gameplay under it, and the
 * top SWITCHES to whoever is the action (yelling, crashing out at the camera, saying the line). It goes
 * full face for the big reaction and full-screen gameplay for an in-game hit.
 *
 *   direct({ videoPath, words, outPath, workDir, python, env })   -> { shots } or null (no webcam / no AI)
 *
 * reframe/director.py measures (faces per cam, who's talking by lip sync, who lunges at the camera,
 * whose face is hidden) and makes the view Gemini watches: each cam zoomed in on top, the stream under
 * it, a clock. Gemini picks the shots with those notes (blind test 2026-11-25: zoomed cams + notes
 * 98-99% right, the plain view 50-90%). director_render.py snaps its cuts to what was measured, then
 * draws it. Cams are letters A, B...: nobody is ever named from a face.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { z } = require('zod');
const { generateJSON, KEY } = require('./brain');

const SCRIPT = path.join(__dirname, '..', '..', 'reframe', 'director.py');

// A full-screen face needs a webcam big enough: the tightest 9:16 crop (5.4x zoom) is 356 px tall,
// and past 3.2 face heights it runs off a small overlay cam into the chat under it. Not offered, not allowed.
const fullOk = c => c.usual_face_h * 3.2 >= (1080 / 5.4) * (1920 / 1080);

function prompt(sig, note) {
    const letters = sig.cams.map(c => c.letter);
    const dur = sig.video.duration;
    const side = c => (c.x < sig.video.w / 3 ? 'left' : c.x > (2 * sig.video.w) / 3 ? 'right' : 'middle');
    const camList = sig.cams.map(c => `${c.letter} (${side(c)})`).join(', ');
    const options = sig.cams.map(c => { const l = c.letter; return `- "${l}": webcam ${l} on top, the gameplay under it.` + (fullOk(c) ? `\n- "${l}_full": webcam ${l} ALONE, full screen, no gameplay: way more face. For when ${l}'s face IS the moment (the huge reaction, screaming at the camera, the punchline face) and the game doesn't matter right then.` : ''); }).join('\n');
    const lines = sig.lines.length ? sig.lines.map(l => `${l.from.toFixed(1)}-${l.to.toFixed(1)}  ${l.who}: "${l.text}"`).join('\n') : '(no words)';
    const events = sig.events.length ? sig.events.map(e => `${e.from.toFixed(1)}-${e.to.toFixed(1)}  ${e.cam}: ${e.what}`).join('\n') : '(nothing unusual)';
    return `You're the editor turning a live-stream clip into a vertical TikTok. Watch the video: it's the whole clip, ${dur.toFixed(1)} seconds. The yellow clock at the top is the clip's time. The video is split: the TOP row has a zoomed-in copy of each webcam, left to right: ${camList}; the BOTTOM is the whole stream as it really looks, with the same webcams lettered. Watch the zoomed webcams every second.

The vertical video puts ONE webcam big on top and the gameplay under it. For every moment you pick what goes on top:
${options}
- "game": no webcam, just the gameplay full screen, following the action. Use it whenever what happens IN THE GAME is the moment (the chase, the crash, the kill, the fail), then cut back to the face for the reaction.

For every shot that shows gameplay ("game" and the webcam-on-top ones), also pick "game": which part of the game screen to show. Look at the BOTTOM of the video (the whole stream) to decide:
- "follow": the default for gameplay. The crop FOLLOWS what's moving (the car, the character, the crash) like a camera operator.
- "center": the middle of the screen, standing still.
- "focus": punch in on ONE spot so it's big: the text, number or menu option the moment is about (a save slot, a score, a price, a message). Give focus_x and focus_y: where that spot's middle is on the game screen, 0-100 across (0 = left edge) and 0-100 down (0 = top), read off the bottom of the video. Text on screen is only readable this way. The punch-in is strong (a box about 45% of the screen wide), so aim it at ONE compact thing that fits in it whole: a title, one line, one number, centred on it. When the same thing shows in two places (a list on one side, a big title on the other), pick the BIGGEST, cleanest one. Never aim at a spot the stream's own overlays cover (the small webcam box, the chat, alerts sit on top of the game).
- "full": the WHOLE game screen, nothing cut off. Only on a "game" shot (the game alone fills the video) for a wide scene; under a webcam it comes out tiny, so never there, and never for text.
- "left" / "right": that part of the screen, zoomed in, when the action sits there.
Whatever the moment is ABOUT in the game (the crash, the text, the menu option) must be fully on screen and big enough to read. Never cut it off. focus_x/focus_y: 50 when not "focus".

Pick like a great editor, so nobody swipes:
1. Show whoever is the action right now: yelling, crashing out, jumping at their camera, saying the line, pulling the face.
2. The person talking is usually right, but when someone's REACTION is funnier than the line, show the reaction.
3. The punchline: show who says it, or the face reacting to it if that's the funnier shot.
4. Switch the moment the action moves to someone else, not a second late.
5. No ping-pong: every shot at least 1 second. A few switches at the right moments beat many.
6. Cut like a pro TikTok editor: go back and forth between the game and the face on the beats (every 1.5-4 s): the game full screen while the game is the action, the face for the reaction to it, face + game when both matter at once. A clip stuck in one look the whole time is boring.
7. Don't put a webcam on top while that person's face can't be seen (head down, turned away, walked off), unless that IS what's funny.

Measured from the video (exact times, trust them over your eyes for timing):
Who says what, by lip sync (? = couldn't tell):
${lines}

What the webcams do:
${events}

Give the shots in order from 0 to ${dur.toFixed(1)} with no gaps. "why": a few plain words.${note ? `

The boss sent the last version of this clip back. His notes (fix whatever is about what's on screen: what shows, what's cut off, what's too small to read):
${note}` : ''}`;
}

async function direct({ videoPath, words, outPath, workDir, python, env, note = '' }) {
    if (!KEY) return null;
    const dir = path.join(workDir, `director_${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const run = (...args) => execFileSync(python, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'inherit'], env, timeout: 900000 });
    try {
        const wordsFile = path.join(dir, 'words.json');
        fs.writeFileSync(wordsFile, JSON.stringify(words.filter(w => !w.tag)));
        console.log('🎬 Director: finding the webcams and who says what...');
        run('analyze', videoPath, wordsFile, dir);
        const sig = JSON.parse(fs.readFileSync(path.join(dir, 'signals.json'), 'utf8'));
        if (sig.error || !sig.cams?.length) {
            console.log(`   Director: ${sig.error || 'no webcam found'}, using the old layout.`);
            return null;
        }
        console.log(`   ${sig.cams.length} webcam${sig.cams.length > 1 ? 's' : ''}, ${sig.lines.length} lines, ${sig.events.length} moves`);
        run('zoomview', videoPath, dir);
        const letters = sig.cams.map(c => c.letter);
        const schema = z.object({
            shots: z.array(z.object({ from: z.number(), to: z.number(), show: z.enum([...letters, ...sig.cams.filter(fullOk).map(c => `${c.letter}_full`), 'game']), game: z.enum(['follow', 'center', 'focus', 'full', 'left', 'right']), focus_x: z.number(), focus_y: z.number(), why: z.string() })),
        });
        const { data } = await generateJSON({
            parts: [{ text: prompt(sig, note) }, { inlineData: { mimeType: 'video/mp4', data: fs.readFileSync(path.join(dir, 'zoomview.mp4')).toString('base64') } }],
            schema, label: 'layout director', timeoutMs: 240000,
        });
        const planFile = path.join(dir, 'plan.json');
        fs.writeFileSync(planFile, JSON.stringify(data));
        const said = run('render', videoPath, path.join(dir, 'signals.json'), planFile, outPath).toString();
        const report = JSON.parse(said.slice(said.search(/^\{/m)));   // the report is the last thing it prints
        for (const s of report.shots) console.log(`   ${s.from.toFixed(2)}-${s.to.toFixed(2)}s  ${s.show.padEnd(7)} game ${String(s.game).padEnd(6)}${s.game === 'focus' ? ` @${Math.round(s.focus_x)},${Math.round(s.focus_y)}` : ''} ${s.why}`);
        return { shots: report.shots };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

module.exports = { direct };
