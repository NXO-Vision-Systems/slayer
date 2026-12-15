/**
 * THE BRAIN — the one place every AI check goes through (chats, viral check, smart extend, editor
 * cut, boss check, sound tags, title, related streamers): Gemini 4 Hydrogen through the Antigravity
 * CLI (agy), signed in with the Google account of whoever runs Slayer. No API key.
 *
 * Each job: the clip or sound is written to a temp folder agy reads (it gets real video with sound),
 * the prompt asks for JSON in the shape of the caller's zod schema, the answer is checked with that
 * schema, then agy's copy of the conversation is deleted. Callers get { data, model, seconds }.
 *
 * Which Hydrogen per job: the watching jobs on medium, the boss on high (he signs off), quick text
 * jobs (chats, sound tags, related streamers, titles) on low.
 *
 * KEY is truthy when agy is installed: callers pass it around as "apiKey" and take their "no AI"
 * path when it's null. A sign-in problem shows up as a plain error on the job that hit it.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const AGY = process.env.SLAYER_AGY || path.join(os.homedir(), '.local', 'bin', 'agy');
const KEY = fs.existsSync(AGY) ? 'antigravity' : null;
const connected = () => !!KEY;

const MODELS = { medium: 'gemini-4-hydrogen-medium', high: 'gemini-4-hydrogen-high', low: 'gemini-4-hydrogen-low' };
function modelFor(label = '') {
    if (/boss/i.test(label)) return MODELS.high;
    if (/chat$|sound tags|related streamers|classify|title rewrite/i.test(label)) return MODELS.low;
    return MODELS.medium;
}

const MIN_TIMEOUT = 45000;   // agy starts up and signs in on every call: a 20 s budget is too tight
const MAX_RUNNING = 4;        // agy processes at once
const EXT = { 'video/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'image/png': 'png', 'image/jpeg': 'jpg' };
const CLI_DATA = path.join(os.homedir(), '.gemini', 'antigravity-cli');

// zod (v3) -> a plain JSON schema for agy's --json-schema (the types our schemas use).
function toJsonSchema(zod) {
    const def = zod._def;
    switch (def.typeName) {
        case 'ZodObject': {
            const shape = def.shape();
            return { type: 'object', properties: Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, toJsonSchema(v)])), required: Object.keys(shape) };
        }
        case 'ZodArray': return { type: 'array', items: toJsonSchema(def.type) };
        case 'ZodNumber': {
            const out = { type: def.checks.some(c => c.kind === 'int') ? 'integer' : 'number' };
            for (const c of def.checks) {
                if (c.kind === 'min') out.minimum = c.value;
                if (c.kind === 'max') out.maximum = c.value;
            }
            return out;
        }
        case 'ZodString': return { type: 'string' };
        case 'ZodBoolean': return { type: 'boolean' };
        case 'ZodEnum': return { type: 'string', enum: [...def.values] };
        case 'ZodOptional': case 'ZodNullable': case 'ZodDefault': return toJsonSchema(def.innerType);
        case 'ZodEffects': return toJsonSchema(def.schema);
        default: throw new Error(`brain.js: no schema mapping for ${def.typeName}`);
    }
}

// agy doesn't always hold to --json-schema: the answer can come wrapped in text, said twice (the
// object, then a fenced copy), or wrapped once more ({"reply": "{\"reply\": ...}"}). The first whole
// object with the asked fields wins; a text field holding the same answer as JSON is unwrapped.
function parseAnswer(response, jsonSchema) {
    const text = String(response || '').trim();
    const required = jsonSchema.required || [];
    const fits = v => v && typeof v === 'object' && !Array.isArray(v) && required.every(k => k in v);
    const decode = (s) => { try { return JSON.parse(s); } catch (_) { return undefined; } };
    let answer;
    for (let a = text.indexOf('{'); a !== -1 && answer === undefined; a = text.indexOf('{', a + 1)) {
        for (let b = text.indexOf('}', a); b !== -1; b = text.indexOf('}', b + 1)) {
            const v = decode(text.slice(a, b + 1));
            if (v === undefined) continue;
            if (fits(v)) answer = v;
            break;
        }
    }
    if (answer === undefined) {
        const fields = Object.entries(jsonSchema.properties || {});
        if (text && fields.length === 1 && fields[0][1].type === 'string') return { [fields[0][0]]: text };
        throw new Error(`the answer wasn't in the asked shape: ${text.slice(0, 120)}`);
    }
    for (const [key, sub] of Object.entries(jsonSchema.properties || {})) {
        if (sub.type !== 'string' || typeof answer[key] !== 'string' || !answer[key].trim().startsWith('{')) continue;
        const inner = decode(answer[key]);
        if (inner && typeof inner[key] === 'string') answer[key] = inner[key];
    }
    return answer;
}

// A field agy had nothing for (an empty caption_fixes list) may be left out: an empty list or text
// stands in, so one missing "[]" doesn't throw the whole answer away. A missing number still fails.
function fillMissing(value, schema) {
    if (schema.type === 'array') return Array.isArray(value) ? value.map(v => fillMissing(v, schema.items)) : value;
    if (schema.type !== 'object' || !value || typeof value !== 'object') return value;
    const out = { ...value };
    for (const [key, sub] of Object.entries(schema.properties || {})) {
        if (out[key] === undefined || out[key] === null) {
            if (sub.type === 'array') out[key] = [];
            else if (sub.type === 'string' && !sub.enum) out[key] = '';
        } else {
            out[key] = fillMissing(out[key], sub);
        }
    }
    return out;
}

// agy keeps every conversation (and a copy of each file it read); a job's are of no use after.
function forget(conversationId) {
    if (!/^[\w-]+$/.test(conversationId || '')) return;
    for (const p of [path.join(CLI_DATA, 'brain', conversationId), path.join(CLI_DATA, 'conversations', `${conversationId}.db`),
        path.join(CLI_DATA, 'annotations', `${conversationId}.pbtxt`), path.join(CLI_DATA, 'presence', `${conversationId}.lock`)]) {
        fs.rmSync(p, { recursive: true, force: true });
    }
}

// Why a job failed, in one line the creator can act on.
function plainError(text) {
    const t = String(text || '').trim();
    if (/not logged in|not signed in|sign in|log in|login|unauthenticated|credential|oauth|token source/i.test(t)) {
        return 'Antigravity isn\'t signed in. Open Terminal, run agy, and sign in with your Pro Google account.';
    }
    if (/quota|rate limit|resource exhausted|429|credits/i.test(t)) return `Antigravity is out of quota for now (${t.slice(0, 120)}).`;
    return t.slice(0, 200) || 'no answer';
}

let running = 0;
const waiting = [];
async function slot() {
    if (running < MAX_RUNNING) { running++; return; }
    await new Promise(resolve => waiting.push(resolve));
    running++;
}
function release() {
    running--;
    const next = waiting.shift();
    if (next) next();
}

/**
 * One structured call. parts: [{ text } | { inlineData: { mimeType, data } }], schema: a zod schema
 * (the answer is checked with it), label: the job's name (picks the model). Returns
 * { data, model, seconds }. Throws with a plain reason when it can't answer.
 */
async function generateJSON({ parts = [], schema, label = 'AI check', timeoutMs = 120000 } = {}) {
    if (!KEY) throw new Error(`No AI brain connected (the Antigravity CLI isn't installed), so ${label} can't run.`);
    if (parts.some(p => p.file_data || p.fileData)) throw new Error('Antigravity can\'t open links, only files.');
    const model = modelFor(label);
    const jsonSchema = toJsonSchema(schema);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slayer-brain-'));
    const budget = Math.max(timeoutMs, MIN_TIMEOUT);
    await slot();
    const started = Date.now();
    try {
        let files = 0;
        const prompt = parts.map((part) => {
            if (part.text) return part.text;
            if (part.inlineData) {
                const ext = EXT[part.inlineData.mimeType] || 'bin';
                const file = path.join(dir, `file${++files}.${ext}`);
                fs.writeFileSync(file, Buffer.from(part.inlineData.data, 'base64'));
                return `[${part.inlineData.mimeType.startsWith('audio') ? 'Audio' : part.inlineData.mimeType.startsWith('image') ? 'Image' : 'Video'}: read the file ${file}]`;
            }
            return '';
        }).filter(Boolean).join('\n\n');
        const schemaFile = path.join(dir, 'schema.json');
        fs.writeFileSync(schemaFile, JSON.stringify(jsonSchema));
        const full = `${files ? 'Read each file named below once (no other tools, no searching), then answer right away.\n\n' : ''}${prompt}

Answer with ONLY a JSON object matching this JSON schema, no other text:
${JSON.stringify(jsonSchema)}`;

        const out = await new Promise((resolve, reject) => {
            const child = spawn(AGY, ['-p', full, '--output-format', 'json', '--model', model, '--json-schema', schemaFile,
                '--add-dir', dir, '--print-timeout', `${Math.round(budget / 1000)}s`], { cwd: dir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', d => { stdout += d; });
            child.stderr.on('data', d => { stderr += d; });
            const timer = setTimeout(() => child.kill('SIGTERM'), budget + 15000);
            child.on('error', (e) => { clearTimeout(timer); reject(e); });
            child.on('close', () => {
                clearTimeout(timer);
                const last = stdout.trim().split('\n').pop() || '';
                try { resolve(JSON.parse(last)); } catch (_) { reject(new Error(plainError(last || stderr) || `no answer in ${Math.round(budget / 1000)}s`)); }
            });
        });
        forget(out.conversation_id);
        if (out.status !== 'SUCCESS') throw new Error(plainError(out.error || out.response || out.status));
        const data = schema.parse(fillMissing(parseAnswer(out.response, jsonSchema), jsonSchema));
        const seconds = (Date.now() - started) / 1000;
        console.log(`   [BRAIN] ${label}: ${model} in ${seconds.toFixed(1)}s (${out.usage?.input_tokens ?? '?'} in / ${out.usage?.output_tokens ?? '?'} out tokens)`);
        return { data, model, seconds };
    } catch (e) {
        const reason = e.name === 'ZodError' ? `the answer didn't fit: ${e.issues.map(i => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ')}` : e.message;
        throw new Error(`${label}: ${String(reason).split('\n')[0].slice(0, 220)}`);
    } finally {
        release();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** A YouTube watch URL a video model can open directly, or null for anything else. */
function youtubeVideoUri(url) {
    if (!url) return null;
    try {
        const u = new URL(url);
        const host = u.hostname.replace(/^(www|m)\./, '');
        const id = host === 'youtu.be' ? u.pathname.slice(1)
            : host.endsWith('youtube.com') ? (u.searchParams.get('v') || u.pathname.match(/\/(?:shorts|live|embed)\/([^/?]+)/)?.[1])
                : null;
        return id ? `https://www.youtube.com/watch?v=${id}` : null;
    } catch (_) {
        return null;
    }
}

module.exports = { KEY, connected, generateJSON, youtubeVideoUri, toJsonSchema, MODELS };
