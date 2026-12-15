/**
 * CROWD PROOF — how hard real people reacted to a clip's moment, 0-50. Pure counting, no AI: half
 * of the viral score (the other half is the AI's, clip_review.js). Two kinds of proof:
 *
 *   chat   Twitch: the chat replay at the clip's moment against the 5 minutes around it. Counts
 *          DIFFERENT people reacting per 10 s (laughing, "?????", W, L, "clip it": one spammer is
 *          not a moment) and how far that is above that stream's normal (a robust z-score). A
 *          reaction 20x the usual spread above normal is full points, so a dead stream's biggest
 *          blip doesn't get them for free. People typing "clip" add a bonus.
 *          Chat comes from TwitchDownloaderCLI (the clip's chat says which VOD and where in it).
 *   views  the clip's views against this streamer's typical clip right now: typical = 25,
 *          4x typical = 50, every halving -12.5.
 *
 * The higher of the two counts. null when there's no proof at all (a Kick clip with no views
 * figure, an upload, a YouTube video): the viral check then scores on the AI alone.
 * Tested 2026-11-24 on a 5-hour Kai Cenat VOD: chat's #1 spike was the clip viewers made most.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const TD = process.env.SLAYER_TWITCH_DOWNLOADER || path.join(os.homedir(), '.local', 'share', 'slayer', 'tools', 'twitchdownloader', 'TwitchDownloaderCLI');
const BEFORE = 300;       // seconds of chat before the clip: the stream's normal
const AFTER = 40;         // after it: chat reacts late
const BIN = 5;            // seconds
const WIN = 2;            // bins per count (10 s)
const Z_FULL = 20;        // this far above normal = full chat points

const REACT = /(kekw|kekl|omegalul|lulw?\b|\blul\b|lmf?ao+|icant|pepelaugh|haha+|\bdead\b|💀|☠|😂|🤣|😭|^\s*\?{2,}\s*$|\bwtf\b|\bhuh\b|aint ?no ?way|ain'?t no way|^\s*w+\s*$|^\s*(w\s+)+w?\s*$|\bpog|let'?s ?go+|🔥|^\s*l+\s*$|\brip\b|nooo+|\bclip)/i;
const CLIP = /(\bclip(ped| it| that|\b)|\bclipit\b)/i;
const FUNNY = /(kekw|kekl|omegalul|lul|lmf?ao|icant|pepelaugh|haha|💀|☠|😂|🤣|😭)/i;

const run = (args, timeout) => new Promise((resolve, reject) => {
    execFile(TD, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (e) => (e ? reject(e) : resolve()));
});
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
// One chat read at a time: Twitch drops messages when several come at once (tested: a clip read
// alongside two others came back 50 -> 30).
let queue = Promise.resolve();
const oneAtATime = job => { const run = queue.then(job, job); queue = run.catch(() => { }); return run; };
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

/** The views half: this clip's views against the streamer's typical clip. */
function viewsScore(views, typicalViews) {
    if (!(views > 0) || !(typicalViews > 0)) return null;
    const score = Math.round(Math.max(0, Math.min(50, 25 + 12.5 * Math.log2((views + 1) / (typicalViews + 1)))));
    const times = views / typicalViews;
    return { score, why: `${views.toLocaleString('en-US')} views, ${times >= 1.95 ? `${times.toFixed(0)}x` : times >= 1.05 ? `${times.toFixed(1)}x` : times > 0.95 ? 'about' : `${times.toFixed(1)}x`} this streamer's typical clip` };
}

/** The chat half, for a Twitch clip link. null when there's no replay (deleted VOD, Kick, no tool). */
function chatScore(clipUrl, workDir) {
    if (!/twitch\.tv\/[^/]+\/clip\/|clips\.twitch\.tv\//i.test(clipUrl || '') || !fs.existsSync(TD)) return Promise.resolve(null);
    return oneAtATime(() => readChat(clipUrl, workDir));
}

async function readChat(clipUrl, workDir) {
    const dir = fs.mkdtempSync(path.join(workDir || os.tmpdir(), 'crowd-'));
    try {
        // The clip's own chat says which VOD it's from and where in it.
        const clipFile = path.join(dir, 'clip.json');
        await run(['chatdownload', '--id', clipUrl, '-o', clipFile, '--collision', 'Overwrite'], 60000);
        const video = readJson(clipFile).video || {};
        if (!video.id || !(video.end > video.start)) return null;
        const start = Number(video.start), end = Number(video.end);
        const from = Math.max(0, start - BEFORE), to = end + AFTER;
        // Twitch hands each request ~700 messages at most: 12 requests of ~30 s each cover even a fast chat.
        const vodFile = path.join(dir, 'vod.json');
        await run(['chatdownload', '--id', String(video.id), '-o', vodFile, '-b', `${from}s`, '-e', `${to}s`, '-t', '12', '--collision', 'Overwrite'], 90000);
        const comments = readJson(vodFile).comments || [];
        if (comments.length < 20) return null;

        const nb = Math.ceil((to - from) / BIN) + 1;
        const react = Array.from({ length: nb }, () => new Set());
        const clips = Array.from({ length: nb }, () => new Set());
        const funny = Array.from({ length: nb }, () => new Set());
        const said = Array.from({ length: nb }, () => []);
        for (const c of comments) {
            const b = Math.floor((c.content_offset_seconds - from) / BIN);
            if (b < 0 || b >= nb) continue;
            const who = c.commenter?._id || c.commenter?.name;
            const body = c.message?.body || '';
            if (c.message?.user_notice_params?.['msg-id']) continue;   // subs, gifts, raids: not a reaction
            if (REACT.test(body)) { react[b].add(who); if (body.length <= 30) said[b].push(body.trim()); }
            if (FUNNY.test(body)) funny[b].add(who);
            if (CLIP.test(body)) clips[b].add(who);
        }
        const count = b => new Set([...react[b] || [], ...react[b + 1] || []]).size;
        const counts = Array.from({ length: nb - 1 }, (_, b) => count(b));
        const bin = t => Math.max(0, Math.min(nb - 2, Math.floor((t - from) / BIN)));
        const momentBins = [];
        for (let b = bin(start - 5); b <= bin(end + 20); b++) momentBins.push(b);
        const around = counts.filter((_, b) => b < bin(start - 15) || b > bin(end + 30));
        if (around.length < 12) return null;
        const normal = median(around);
        const spread = Math.max(1, median(around.map(x => Math.abs(x - normal)))) * 1.4826;
        const peak = momentBins.reduce((best, b) => (counts[b] > counts[best] ? b : best), momentBins[0]);
        const z = (counts[peak] - normal) / spread;
        const clippers = new Set(momentBins.concat([peak + 2, peak + 3, peak + 4]).flatMap(b => [...(clips[b] || [])])).size;
        const laughing = momentBins.some(b => funny[b].size * 2 >= Math.max(1, react[b].size) && react[b].size >= 3);
        const score = Math.round(Math.min(50, 50 * Math.min(1, Math.max(0, z) / Z_FULL) + Math.min(10, 2 * clippers)));
        const why = `${counts[peak]} people reacting in chat at once (normal ${Math.round(normal)})${laughing ? ', mostly laughing' : ''}${clippers ? `, ${clippers} typed "clip"` : ''}`;
        // Where in the clip chat peaked (chat runs a few seconds behind what it reacts to).
        const peakAt = Math.max(0, Math.min(end - start, Math.round(from + peak * BIN + BIN - start)));
        return { score, why, z: Math.round(z * 10) / 10, reacting: counts[peak], normal, clippers, laughing, peakAt, vod: String(video.id), at: start, length: end - start, top: said[peak].slice(0, 5) };
    } catch (_) {
        return null;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * The crowd proof for one clip: { score 0-50, why, chat, views } or null when there's none.
 * url: the clip link; views/typicalViews: from the streamer's clip list (auto-pick knows them).
 */
async function crowdFor({ url, views = null, typicalViews = null, workDir = null } = {}) {
    const [chat, byViews] = [await chatScore(url, workDir), viewsScore(views, typicalViews)];
    if (!chat && !byViews) return null;
    const best = !byViews || (chat && chat.score >= byViews.score) ? chat : byViews;
    return { score: best.score, why: best.why, chat, views: byViews };
}

/**
 * Did the clip stop before its moment? Twitch clips are the seconds BEFORE someone hits the button,
 * so the payoff can sit right at the end or just past it: chat (which runs behind) then peaks in the
 * clip's last seconds. Judged as cut, it looks like nothing happens ("shut up 😭": 65 people laughing
 * at second 31 of a 30-second clip; the clip alone read as a guy mumbling in a parked car).
 * Returns the stretch of the VOD to judge instead { vod, from, to, shift } or null.
 */
const AFTER_EDGE = 20, BEFORE_EDGE = 5;
function cutShort(crowd) {
    const c = crowd?.chat;
    if (!c || c.z < 5 || !(c.length > 0) || c.peakAt < c.length - 3) return null;
    return { vod: c.vod, from: Math.max(0, c.at - BEFORE_EDGE), to: c.at + c.length + AFTER_EDGE, shift: Math.min(BEFORE_EDGE, c.at) };
}

module.exports = { crowdFor, chatScore, viewsScore, cutShort, median };
