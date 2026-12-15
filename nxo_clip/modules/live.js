/**
 * LIVE — pictures of the work while it happens, for each crew member's desk in Chats.
 * The pipeline (and reframe/autoframe.py) drop them in SLAYER_LIVE_DIR; server.js serves them.
 *   <role>.json         { label, at, steps: [{ label, img, at }], ...extra }   what's on his desk now
 *   <role>-<n>.jpg      a frame from each step (n counts up, so the app never shows a stale copy)
 *   editor-live.jpg     autoframe.py's face boxes and crop window while it works
 * Run by hand (no SLAYER_LIVE_DIR) it does nothing, and nothing here can stop a clip.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = process.env.SLAYER_LIVE_DIR || '';
const file = role => path.join(dir, `${role}.json`);

function read(role) {
    try { return JSON.parse(fs.readFileSync(file(role), 'utf8')); } catch (_) { return { steps: [] }; }
}
function write(role, data) {
    if (!dir) return;
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(`${file(role)}.tmp`, JSON.stringify(data));
        fs.renameSync(`${file(role)}.tmp`, file(role));
    } catch (_) { }
}

/** A new piece of work: his desk clears (the last one's frames go). */
function start(role, label, extra = {}) {
    if (!dir) return;
    try { for (const f of fs.readdirSync(dir)) if (f.startsWith(`${role}-`)) fs.rmSync(path.join(dir, f), { force: true }); } catch (_) { }
    write(role, { label, at: Date.now(), steps: [], ...extra });
}

/** What he's on now (and anything else his desk shows). */
function say(role, label, extra = {}) {
    if (!dir) return;
    write(role, { ...read(role), label, at: Date.now(), ...extra });
}

/** A step done: one frame of the video at `seconds`, small, onto his desk. */
function frame(role, label, video, seconds = 0, extra = {}) {
    if (!dir) return;
    try {
        const now = read(role);
        const img = `${role}-${Date.now()}.jpg`;
        execFileSync('ffmpeg', ['-y', '-ss', String(Math.max(0, seconds)), '-i', video, '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', path.join(dir, img)],
            { stdio: 'ignore', timeout: 20000 });
        write(role, { ...now, label, at: Date.now(), steps: [...(now.steps || []), { label, img, at: Date.now() }], ...extra });
    } catch (_) { }
}

/** A picture he made (the title card), copied onto his desk before the pipeline deletes it. */
function picture(role, label, src, extra = {}) {
    if (!dir || !src) return;
    try {
        const now = read(role);
        const img = `${role}-${Date.now()}${path.extname(src)}`;
        fs.copyFileSync(src, path.join(dir, img));
        write(role, { ...now, label, at: Date.now(), steps: [...(now.steps || []), { label, img, at: Date.now() }], ...extra });
    } catch (_) { }
}

module.exports = { dir, read, start, say, frame, picture };
