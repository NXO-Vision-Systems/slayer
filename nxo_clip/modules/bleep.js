/**
 * BLEEP — cuss words get the classic TV bleep in the sound and stars in the captions ("F***":
 * the first letter, then a star for every other letter), because TikTok holds back clips full of
 * cussing. The creator picked the classic 1000 Hz bleep (2026-11-25) out of five.
 *
 *   isCuss(text)            is this word one we bleep
 *   starCussing(words)      the caption words with every cuss word starred (tags left alone)
 *   cussWindows(words)      [[from, to], ...] seconds to bleep, a hair wider than each word
 *   bleepFilter(windows)    the ffmpeg audio filter: the talk drops out and the bleep plays
 *
 * Mild words stay (damn, hell, crap, a plain "ass"): bleeping every one of those gets annoying.
 * Slurs are bleeped too, but a slur still gets the clip killed by the boss (boss_check.js).
 */

// One plain word: lowercase letters only ("Fuckin'!" -> "fuckin").
const plain = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

const CUSS = [
    /^(mother|mutha|motha)?f+u+c*k+(a|ah|as|er|ers|ed|in|ing|ings|s|y|face|head|heads|wit|tard|boy)?$/,
    /^(fck|fk|fuk|fuq|phuck|fucc)/,
    /^(bull|dip|horse|chicken)?sh+i+t+(s|ty|tier|ted|ting|head|hole|show|post|bag|load)?$/,
    /^(bitch|bitches|bitchass|bitchy|bitchin|bitching|bitched)$/,
    /^(asshole|assholes|dumbass|dumbasses|jackass|smartass|fatass|badass|asswipe)$/,
    /^nigg(a|as|az|ah|uh|er|ers)$/,
    /^(cunt|cunts|pussy|pussies|dick|dicks|dickhead|cock|cocks|cocksucker|whore|whores|slut|sluts|hoe|hoes|bastard|bastards)$/,
    /^(fag|fags|faggot|faggots|retard|retards|retarded)$/,
];

/** Is this word one we bleep? A word the transcript already starred itself ("f*ck") counts. */
function isCuss(text) {
    const raw = String(text || '');
    if (/[a-z]\*+/i.test(raw)) return true;
    const p = plain(raw);
    return !!p && CUSS.some(re => re.test(p));
}

/** "fucking," -> "f******,"  "FUCK!" -> "F***!": punctuation around the word stays. */
function star(text) {
    return String(text).replace(/[A-Za-z][A-Za-z'*]*/, w => w[0] + '*'.repeat(w.replace(/'/g, '').length - 1));
}

/** The caption words, cuss words starred. Sound tags (*LAUGHS*) aren't words: they're left alone. */
function starCussing(words = []) {
    return words.map((w) => {
        if (w.tag || !isCuss(w.punctuated_word || w.word)) return w;
        return { ...w, punctuated_word: star(w.punctuated_word || w.word), word: star(w.word || w.punctuated_word) };
    });
}

const PAD = 0.04;          // a bleep starts a hair before the word and ends a hair after: nothing leaks
const PAD_GUESSED = 0.12;  // a word whose time was worked out, not measured (hear_again.js): wider, so the "f" can't slip out
const REACH = 0.35;        // ...and over where Gemini heard it, up to this far past where it was put
const JOIN = 0.08;         // two cuss words this close: one bleep

/** Where to bleep, in seconds. */
function cussWindows(words = []) {
    const out = [];
    for (const w of words) {
        if (w.tag || !isCuss(w.punctuated_word || w.word) || !(w.end > w.start)) continue;
        let from = w.start, to = w.end, pad = PAD;
        if (w.guessed) {
            // its time was worked out, not measured: bleep wider, and also over where Gemini heard
            // it (up to REACH either side), so no part of the word slips out
            pad = PAD_GUESSED;
            if (Array.isArray(w.heardAt)) {
                from = Math.max(Math.min(from, w.heardAt[0]), w.start - REACH);
                to = Math.min(Math.max(to, w.heardAt[1]), w.end + REACH);
            }
        }
        const a = Math.max(0, from - pad), b = to + pad;
        const last = out[out.length - 1];
        if (last && a - last[1] <= JOIN) last[1] = Math.max(last[1], b);
        else out.push([a, b]);
    }
    return out;
}

/**
 * The ffmpeg audio filter for those windows ('' when there's nothing to bleep). Per sample: the
 * talk fades out over 8 ms, a 1000 Hz tone plays, the talk comes back over 15 ms (no clicks).
 * LEVEL 0.5 is what the creator heard and picked in the beep picker.
 */
const FREQ = 1000, LEVEL = 0.5;
function bleepFilter(windows = []) {
    if (!windows.length) return '';
    const one = ([a, b]) => `clip(min((t-${a.toFixed(3)})/0.008,(${b.toFixed(3)}-t)/0.015),0,1)`;
    const m = windows.map(one).reduce((acc, x) => (acc ? `max(${acc},${x})` : x), '');
    return `aeval=exprs='st(0,${m});val(ch)*(1-ld(0))+${LEVEL}*sin(2*PI*${FREQ}*t)*ld(0)':c=same`;
}

module.exports = { isCuss, star, starCussing, cussWindows, bleepFilter };
