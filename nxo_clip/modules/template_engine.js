/**
 * ============================================================
 *  NXO-CLIP TEMPLATE ENGINE — Multi-Style Subtitle Generator
 * ============================================================
 *
 * Converts Deepgram word-level timestamps into an ASS subtitle
 * file based on a configurable JSON "Template DNA" object.
 *
 * Supported Templates:
 *  - hormozi (The Classic - 3 words, yellow/green, bounce)
 *  - beast (MrBeast - 1 word, max retention, massive stroke, red/yellow)
 *  - minimalist (Ali Abdaal - 6 words, low, no stroke, smooth fade)
 */

const fs = require('fs');

// ─── TEMPLATE DEFINITIONS (THE DNA) ───────────────────────────
const TEMPLATES = {
    kimi: {
        id: "kimi",
        fontName: "Liberation Sans", // Fallback for Montserrat-Black
        fontSize: 70,
        colors: {
            primary: "&H00FFFFFF",   // White
            secondary: "&H000000FF", // Unused
            outline: "&H00000000",   // Black stroke (4px + 4px)
            back: "&H00000000",      // Kimi's React code doesn't use a drop shadow, just the 8-way stroke
            activeWord: "&HFFFFE500", // Kimi's Cyan (#00E5FF in BGR)
            powerWord1: "&HFFFFE500", // Kimi's Cyan
            powerWord2: "&HFFFFE500"  // Kimi's Cyan
        },
        layout: {
            wordsPerLine: 2,         // Kimi's stacked 2-3 words
            marginV: 230,            // Bottom 12% of 1920
            outline: 8,              // Thick 8px stroke to mimic 8-way text shadow
            shadow: 0,
            alignment: 2,
            borderStyle: 1
        },
        animation: {
            // Kimi's React spring: 0.75 -> 1.0 (75% to 100% scale pop)
            activeEffect: "\\fscx75\\fscy75\\t(0,100,\\fscx100\\fscy100)"
        }
    },
    hormozi: {
        id: "hormozi",
        fontName: "Liberation Sans", // Fallback for Montserrat-Black
        fontSize: 80,
        colors: {
            primary: "&H00FFFFFF",   // White
            secondary: "&H000000FF", // Unused
            outline: "&H00000000",   // Black stroke
            back: "&H80000000",      // Semi-transparent black shadow
            activeWord: "&HFFFFFF00", // Cyan (BGR: FFFF00)
            powerWord1: "&HFF00FFA9", // Green (BGR: 00FFA9)
            powerWord2: "&HFF00FFFF"  // Yellow (BGR: 00FFFF)
        },
        layout: {
            wordsPerLine: 3,
            marginV: 300,            // Bottom center
            outline: 8,
            shadow: 4,
            alignment: 2,
            borderStyle: 1
        },
        animation: {
            // Scale from 115% down to 100% over 150ms
            activeEffect: "\\fscx115\\fscy115\\t(0,150,\\fscx100\\fscy100)"
        }
    },
    beast: {
        id: "beast",
        fontName: "Liberation Sans", // Fallback for Komika/Obelix Pro
        fontSize: 110,
        colors: {
            primary: "&H00FFFFFF",
            secondary: "&H000000FF",
            outline: "&H00000000",   // Black stroke
            back: "&H80000000",
            activeWord: "&HFF0000FF", // Red (BGR: 0000FF)
            powerWord1: "&HFF00FFFF", // Yellow
            powerWord2: "&HFF00FFFF"  // Yellow
        },
        layout: {
            wordsPerLine: 1,         // One word per punch
            marginV: 500,            // Center screen
            outline: 14,             // Massive stroke
            shadow: 8,
            alignment: 2,
            borderStyle: 1
        },
        animation: {
            // Aggressive pop: 130% -> 100% over 100ms
            activeEffect: "\\fscx130\\fscy130\\t(0,100,\\fscx100\\fscy100)"
        }
    },
    // The CapCut/TikTok clip look: Bebas Neue (synthetic bold, a touch of tracking),
    // white with a thick black outline and a black drop shadow, one word at a time in
    // the middle of the frame, and each word pops in. Matched frame by frame to a
    // reference clip: 100% -> 110% in ~50ms, back to 100% by ~130ms, no fade.
    // The font ships in nxo_clip/fonts (pass that folder to libass as fontsdir).
    tiktok: {
        id: "tiktok",
        fontName: "Bebas Neue",
        fontSize: 169,
        colors: {
            primary: "&H00FFFFFF",   // White
            secondary: "&H000000FF", // Unused
            outline: "&H00000000",   // Black stroke
            back: "&H00000000",      // Solid black shadow
            activeWord: "&H00FFFFFF",
            powerWord1: "&H00FFFFFF",
            powerWord2: "&H00FFFFFF"
        },
        layout: {
            wordsPerLine: 1,
            marginV: 0,
            outline: 13,             // measured: ~16px of black around the letters
            shadow: 0,               // set per line as \xshad/\yshad: the shadow drops mostly down
            shadowXY: [3, 8],
            spacing: 3,
            alignment: 5,            // middle centre, placed with \pos
            position: [540, 960],    // the middle of the 9:16 (it sat at 1580, in the blur under the shot)
            borderStyle: 1
        },
        animation: {
            activeEffect: "\\fscx100\\fscy100\\t(0,50,\\fscx110\\fscy110)\\t(50,130,\\fscx100\\fscy100)"
        }
    },
    minimalist: {
        id: "minimalist",
        fontName: "Liberation Sans", // Fallback for Inter
        fontSize: 60,
        colors: {
            primary: "&H00FFFFFF",
            secondary: "&H000000FF",
            outline: "&H00FFFFFF",   // No stroke (invisible)
            back: "&HB4000000",      // Darker drop shadow to compensate for no stroke
            activeWord: "&HFF00FFFF", // Subtle Yellow
            powerWord1: "&HFF00FFFF",
            powerWord2: "&HFF00FFFF"
        },
        layout: {
            wordsPerLine: 6,         // Full lines
            marginV: 150,            // Low on screen
            outline: 0,              // Clean text
            shadow: 2,               // Soft shadow
            alignment: 2,
            borderStyle: 1
        },
        animation: {
            // Smooth fade in color, no size bounce
            activeEffect: "\\t(0,100,\\c&HFF00FFFF&)"
        }
    }
};

// Resolution for 9:16 vertical video
const PLAY_RES_X = 1080;
const PLAY_RES_Y = 1920;

// OpusClip simulated power words
const POWER_WORDS = new Set([
    'money', 'million', 'billion', 'rich', 'broke', 'insane', 'crazy',
    'impossible', 'incredible', 'amazing', 'powerful', 'dangerous',
    'secret', 'hack', 'viral', 'explode', 'fire', 'goat', 'legend',
    'genius', 'stupid', 'killed', 'destroyed', 'massive', 'huge',
    'obsessed', 'addicted', 'scared', 'terrified', 'love', 'hate',
    'freedom', 'prison', 'escape', 'winner', 'loser', 'champion',
    'success', 'failure', 'dream', 'nightmare', 'god', 'devil',
    'crypto', 'bitcoin', 'ai', 'artificial', 'intelligence',
    'business', 'startup', 'hustle', 'grind', 'wealth', 'passive',
    'income', 'revenue', 'profit', 'loss', 'invest', 'stock',
    'market', 'crash', 'moon', 'rocket', 'diamond', 'hands',
    'never', 'always', 'everything', 'nothing', 'everyone', 'nobody'
]);

function shouldHighlight(word) {
    const clean = word.toLowerCase().replace(/[^a-z]/g, '');
    return POWER_WORDS.has(clean);
}

function getHighlightColor(word, template) {
    // Alternates between the two power words depending on length just to mix it up
    return word.length % 2 === 0 ? template.colors.powerWord1 : template.colors.powerWord2;
}

// ─── ASS HEADER GENERATION ────────────────────────────────────
function generateHeader(template) {
    return `[Script Info]
Title: NXO-Clip Engine — ${template.id} style
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: None
PlayResX: ${PLAY_RES_X}
PlayResY: ${PLAY_RES_Y}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${template.fontName},${template.fontSize},${template.colors.primary},${template.colors.secondary},${template.colors.outline},${template.colors.back},-1,0,0,0,100,100,${template.layout.spacing || 0},0,${template.layout.borderStyle},${template.layout.outline},${template.layout.shadow},${template.layout.alignment},40,40,${template.layout.marginV},1
Style: Header,${template.fontName},60,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,3,6,2,8,40,40,100,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

// ─── TIMESTAMP FORMATTER ─────────────────────────────────────
function formatTime(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const cs = Math.round((seconds % 1) * 100);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

// ─── WORD GROUPING ───────────────────────────────────────────
function groupWords(words, groupSize) {
    const groups = [];
    for (let i = 0; i < words.length; i += groupSize) {
        const chunk = words.slice(i, i + groupSize);
        groups.push({
            text: chunk.map(w => w.punctuated_word || w.word).join(' '),
            words: chunk,
            start: chunk[0].start,
            end: chunk[chunk.length - 1].end,
        });
    }
    return groups;
}

// ─── DIALOGUE LINE GENERATOR ─────────────────────────────────
function generateDialogue(groups, template, highlightWords = []) {
    let lines = '';

    const customHighlights = new Set(
        highlightWords.map(w => w.toLowerCase().replace(/[^a-z]/g, ''))
    );

    for (const group of groups) {
        // If 1 word per line, we just print the word
        if (template.layout.wordsPerLine === 1) {
            for (const activeWord of group.words) {
                const startTime = formatTime(activeWord.start);
                const endTime = formatTime(activeWord.end);
                const wordStr = (activeWord.punctuated_word || activeWord.word).toUpperCase();

                // Color override if power word
                const cleanWord = wordStr.toLowerCase().replace(/[^a-z]/g, '');
                const isPower = customHighlights.has(cleanWord) || shouldHighlight(wordStr);

                // The active animation and color
                const colorTag = isPower ? `\\1c${template.colors.activeWord}` : `\\1c${template.colors.activeWord}`;

                // 1 word per line always animates
                const styledText = `{${colorTag}${template.animation.activeEffect}}${wordStr}{\\r}`;
                lines += `Dialogue: 0,${startTime},${endTime},Default,,0,0,0,,${styledText}\n`;
            }
        }
        // Multi-word groups (Hormozi, Minimalist) - the jump/karaoke effect
        else {
            for (let i = 0; i < group.words.length; i++) {
                const activeWord = group.words[i];
                const startTime = formatTime(activeWord.start);
                const nextStart = group.words[i + 1] ? group.words[i + 1].start : group.end;
                const endTime = formatTime(nextStart);

                let styledText = '';

                for (let j = 0; j < group.words.length; j++) {
                    const w = group.words[j];

                    // Only uppercase Hormozi style, Minimalist uses normal case
                    const wordStr = template.id === 'minimalist'
                        ? (w.punctuated_word || w.word)
                        : (w.punctuated_word || w.word).toUpperCase();

                    const cleanWord = wordStr.toLowerCase().replace(/[^a-z]/g, '');
                    const isCustomHighlight = customHighlights.has(cleanWord) || shouldHighlight(wordStr);

                    if (i === j) {
                        // THIS IS THE ACTIVE WORD
                        styledText += `{${template.animation.activeEffect}\\1c${template.colors.activeWord}}${wordStr}{\\r}`;
                    } else if (isCustomHighlight) {
                        const color = getHighlightColor(wordStr, template);
                        styledText += `{\\c${color}}${wordStr}{\\c${template.colors.primary}}`;
                    } else {
                        // NORMAL WORD
                        styledText += wordStr;
                    }

                    if (j < group.words.length - 1) {
                        styledText += ' ';
                    }
                }
                lines += `Dialogue: 0,${startTime},${endTime},Default,,0,0,0,,${styledText}\n`;
            }
        }
    }

    return lines;
}

// ─── TIKTOK STYLE: ONE CHUNK AT A TIME ───────────────────────
// Mostly one word per caption. A one-letter word ("I", "A") rides with the next one,
// and so does a word spoken too fast to read alone when the pair stays short
// ("YOU WILL"), like the reference. Each caption stays up until the next one starts,
// so the word swaps instead of blinking; after a long pause it clears.
const TIKTOK_FAST_WORD = 0.18;   // seconds: shorter than this is hard to read alone
const TIKTOK_PAIR_CHARS = 8;     // ...unless the pair would be longer than this
const TIKTOK_HOLD = 0.6;         // gap after which the caption clears instead of holding
const TIKTOK_TAIL = 0.3;         // how long the last word lingers before a long gap

function chunkTikTok(words) {
    // Like CapCut's captions: keep ! ? ' : but drop a trailing period or comma ("90." -> "90").
    // Abbreviations with an inner dot ("U.S.") are left alone.
    const text = w => (w.punctuated_word || w.word).toUpperCase().replace(/^([^.]+?)[.,;]+$/, '$1');
    const chunks = [];
    for (let i = 0; i < words.length; i++) {
        const chunk = [words[i]];
        const next = words[i + 1];
        if (next && next.start - words[i].end < 0.15 && next.speaker === words[i].speaker) {
            const letters = text(words[i]).replace(/[^A-Z0-9]/g, '').length;
            const fast = words[i].end - words[i].start < TIKTOK_FAST_WORD;
            const pairLen = (text(words[i]) + text(next)).length;
            if (letters === 1 || (fast && pairLen <= TIKTOK_PAIR_CHARS)) {
                chunk.push(next);
                i++;
            }
        }
        chunks.push({ text: chunk.map(text).join(' '), start: chunk[0].start, end: chunk[chunk.length - 1].end, color: chunk[0].color });
    }
    return chunks;
}

function generateTikTokDialogue(words, template) {
    const [x, y] = template.layout.position;
    const [sx, sy] = template.layout.shadowXY;
    const chunks = chunkTikTok(words);
    let lines = '';
    chunks.forEach((c, i) => {
        const next = chunks[i + 1];
        const end = next && next.start - c.end < TIKTOK_HOLD ? next.start : c.end + TIKTOK_TAIL;
        const color = c.color ? `\\1c${c.color}` : '';   // hype edit: one colour per speaker
        lines += `Dialogue: 0,${formatTime(c.start)},${formatTime(end)},Default,,0,0,0,,` +
            `{\\an5\\pos(${x},${y})\\xshad${sx}\\yshad${sy}${color}${template.animation.activeEffect}}${c.text}\n`;
    });
    return lines;
}

// ─── MAIN GENERATOR ─────────────────────────────────────────
/**
 * Generates ASS subtitle content from a Deepgram JSON response.
 * @param {object|array} deepgramResponse The word array or Deepgram output
 * @param {string} templateId "tiktok" | "hormozi" | "beast" | "minimalist" | "kimi"
 * @param {array} highlightWords Array of custom words to highlight
 * @param {string} hookText Optional text to stick at the top of the video
 * @returns {string} Raw ASS file content
 */
function generateASS(deepgramResponse, templateId = "hormozi", highlightWords = [], hookText = "") {
    let words = [];

    // Extract words
    if (deepgramResponse.results) {
        const channels = deepgramResponse.results.channels;
        if (channels && channels[0] && channels[0].alternatives && channels[0].alternatives[0]) {
            words = channels[0].alternatives[0].words || [];
        }
    } else if (deepgramResponse.words) {
        words = deepgramResponse.words;
    } else if (Array.isArray(deepgramResponse)) {
        words = deepgramResponse;
    }

    if (words.length === 0) throw new Error('No words found to template');

    // Load template
    const template = TEMPLATES[templateId] || TEMPLATES['hormozi'];
    console.log(`🎨 Using Template: ${template.id.toUpperCase()}`);

    // Generate ASS content
    const header = generateHeader(template);
    let dialogue = template.id === 'tiktok'
        ? generateTikTokDialogue(words, template)
        : generateDialogue(groupWords(words, template.layout.wordsPerLine), template, highlightWords);

    // Add Top Header (Viral Hook) if provided
    if (hookText) {
        const firstTime = formatTime(0);
        const lastTime = formatTime(words[words.length - 1].end);
        dialogue = `Dialogue: 1,${firstTime},${lastTime},Header,,0,0,0,,${hookText.toUpperCase()}\n` + dialogue;
    }

    return header + dialogue;
}

// ─── MODULE EXPORTS ─────────────────────────────────────────
module.exports = {
    generateASS,
    TEMPLATES
};
