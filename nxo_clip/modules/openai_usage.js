/**
 * OPENAI USAGE — how many OpenAI requests Slayer made today, for Settings → AI accounts.
 * OpenAI's own usage numbers need an admin key, so Slayer counts its own calls (the hype edit,
 * and the editor cut's words-only backup). Pay as you go: there's no daily limit to run out of.
 *   ~/.slayer-openai-usage.json   { day, total, models: { <model>: n } }
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(os.homedir(), '.slayer-openai-usage.json');
const today = () => new Date().toLocaleDateString('en-CA');

function read() {
    try {
        const u = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (u.day === today()) return u;
    } catch (_) { }
    return { day: today(), total: 0, models: {} };
}

function count(model) {
    const u = read();
    u.total++;
    u.models[model] = (u.models[model] || 0) + 1;
    try { fs.writeFileSync(FILE, JSON.stringify(u)); } catch (_) { }
}

module.exports = { read, count };
