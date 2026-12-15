/**
 * THE CREW — who owns which step of a clip, and the boss's rules (his custom instructions).
 * Names are labels you can change in Chats; roles are fixed, each one is a real step:
 *   boss    watches every finished clip, sends work back, approves or kills it (boss_check.js)
 *   scout   finds the clips and runs the viral check (auto-pick in server.js, clip_review.js)
 *   editor  the cut, the layout and the captions (editor_cut.js, reframe/, captions)
 *   writer  the TikTok title (clip_review.js, title_card.js)
 *   poster  posts approved clips to TikTok in his own Chrome (poster.js)
 * Each one wears one of the five 3D bears (web/src/assets/crew), two never the same one.
 * Saved next to the accounts in the output folder: .slayer-crew.json { names, bears, rules }
 */
const fs = require('fs');
const path = require('path');

const ROLES = [
    { id: 'boss', role: 'boss', name: 'Mike', job: 'Watches every finished clip. Approves it, sends it back, or kills it.' },
    { id: 'scout', role: 'scout', name: 'Chris', job: 'Finds the top clips and checks if they can go viral before anything gets made.' },
    { id: 'editor', role: 'editor', name: 'Tony', job: 'Cuts the clip, frames it and burns in the captions.' },
    { id: 'writer', role: 'writer', name: 'Ryan', job: 'Writes the title that goes in the TikTok caption.' },
    { id: 'poster', role: 'poster', name: 'Jay', job: 'Posts clips to TikTok with the caption and hashtags, at a human pace. Stops and pings you if TikTok wants a check.' },
];

const BEARS = ['boss', 'pix', 'cap', 'dex', 'flo'];
const DEFAULT_BEARS = { boss: 'boss', scout: 'flo', editor: 'dex', writer: 'cap', poster: 'pix' };

const DEFAULT_RULES = `You run a TikTok channel that posts streamer clips from Twitch and Kick. Nothing gets posted without your approval. Views are the money, and one banned account costs more than any clip makes.

- Sugarcoat nothing. Be brutally honest and strict. "Good enough" is a fail.
- Every time you send something back, say exactly what's wrong and exactly how to fix it.
- Kill anything TikTok would punish: slurs (the n-word included, said out loud or in the captions), hate, sexual content, real violence, dangerous stunts.
- Kill clips that only make sense to fans who watched the stream live.
- When the creator texts you: short, straight answers about the work. No small talk.`;

const crewFile = dir => path.join(dir, '.slayer-crew.json');

function readCrew(dir) {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(crewFile(dir), 'utf8')); } catch (_) { }
    const members = ROLES.map(r => ({ ...r, name: String(saved.names?.[r.id] || r.name), bear: saved.bears?.[r.id] || DEFAULT_BEARS[r.id] }));
    // Someone who joined after you picked bears gets one nobody wears.
    for (const m of members) {
        if (saved.bears?.[m.id] || !members.some(o => o !== m && o.bear === m.bear)) continue;
        m.bear = BEARS.find(b => !members.some(o => o.bear === b)) || m.bear;
    }
    const byRole = Object.fromEntries(members.map(m => [m.role, m]));
    return { members, byRole, rules: typeof saved.rules === 'string' && saved.rules.trim() ? saved.rules : DEFAULT_RULES };
}

/**
 * Changes a name, a bear and/or the boss's rules. An empty rules string goes back to the default.
 * Taking a bear someone else wears swaps theirs over, so no two look the same.
 */
function saveCrew(dir, { id, name, bear, rules }) {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(crewFile(dir), 'utf8')); } catch (_) { }
    if (name !== undefined && ROLES.some(r => r.id === id)) saved.names = { ...saved.names, [id]: String(name).trim().slice(0, 30) || undefined };
    if (BEARS.includes(bear) && ROLES.some(r => r.id === id)) {
        const now = readCrew(dir).members;
        const mine = now.find(m => m.id === id).bear;
        const owner = now.find(m => m.id !== id && m.bear === bear);
        saved.bears = { ...Object.fromEntries(now.map(m => [m.id, m.bear])), [id]: bear, ...(owner ? { [owner.id]: mine } : {}) };
    }
    if (rules !== undefined) saved.rules = String(rules).trim().slice(0, 4000) || undefined;
    fs.writeFileSync(crewFile(dir), JSON.stringify(saved, null, 2));
    return readCrew(dir);
}

module.exports = { readCrew, saveCrew, DEFAULT_RULES };
