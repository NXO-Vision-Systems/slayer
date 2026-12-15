/**
 * ============================================================
 *  PIPELINE — "SaaS Slayer" Processing Pipeline
 * ============================================================
 *
 * This script:
 *   1. Downloads YouTube audio, then only the chosen clip ranges of video (yt-dlp) OR uses a local video
 *   2. Transcribes it (Deepgram API)
 *   3. Renders the FULL video with Remotion TikTok captions
 *
 * Usage:
 *   node pipeline.js <youtube_url>
 *   node pipeline.js --local <video_file>
 *   node pipeline.js <youtube_url> --ratio 9:16
 */

// ═══════════════════════════════════════════════════════════
// FORMAT CONFIGURATION (The Money Makers)
// ═══════════════════════════════════════════════════════════
const FORMATS = {
    '9:16': { width: 1080, height: 1920, cropRatio: 9 / 16, name: 'Vertical' },   // TikTok/Shorts/Reels
    '1:1': { width: 1080, height: 1080, cropRatio: 1, name: 'Square' },      // Instagram/FB
    '16:9': { width: 1920, height: 1080, cropRatio: null, name: 'Horizontal' }   // YouTube (no crop)
};

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, execFileSync } = require('child_process');
const Ear = require('./nxo_clip/modules/ear');
const ViralityScorer = require('./nxo_clip/modules/viralityScorer');
const { KEY: BRAIN_KEY } = require('./nxo_clip/modules/brain'); // null: no AI connected, every check takes its no-AI path
const { generateASS } = require('./nxo_clip/modules/template_engine');
const footage = require('./nxo_clip/modules/youtube_footage');
const { planHype, flashFilters, sfxMix } = require('./nxo_clip/modules/hype_edit');
const { captionCut } = require('./nxo_clip/modules/source_captions');
const { editorCut, remap } = require('./nxo_clip/modules/editor_cut');
const { colorBySpeaker } = require('./nxo_clip/modules/speaker_colors');
const { listenForSounds, placeSoundTags } = require('./nxo_clip/modules/sound_tags');
const { hearAgain } = require('./nxo_clip/modules/hear_again');
const { starCussing, cussWindows, bleepFilter } = require('./nxo_clip/modules/bleep');
const { direct } = require('./nxo_clip/modules/director');
const { planFlashes, flashChain } = require('./nxo_clip/modules/flash');
const { makeTitleCard } = require('./nxo_clip/modules/title_card');
const { reviewClip, rewriteTitle, passes, POST_IT } = require('./nxo_clip/modules/clip_review');
const { bossCheck, fixCaptionWords } = require('./nxo_clip/modules/boss_check');
const { readCrew } = require('./nxo_clip/modules/crew');
const live = require('./nxo_clip/modules/live');
const smartExtend = require('./nxo_clip/modules/smart_extend');

// Save final clips to Downloads for easy access
const DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads', 'SaaS_Slayer_Clips');
const TEMP_DIR = path.join(os.tmpdir(), 'slayer');

// Working directory (temp for processing)
const WORK_DIR = process.env.WORK_DIR || TEMP_DIR;
const INPUT_VIDEO = path.join(WORK_DIR, 'input.mp4');
const INPUT_AUDIO = path.join(WORK_DIR, 'input.wav');
const WINDOW_VIDEO = path.join(WORK_DIR, 'stream_window.mp4');   // smart extend: the stream around a Twitch clip
const BOSS_ROUNDS = 2;       // the boss sends a clip back at most twice, then it's the creator's call
const EDITOR_REDOS = 1;      // and the cut only once: a recut that still loses the moment won't be saved by a third
// The boss's call on each rendered clip, by its path (renderFullVideo returns only the path).
const bossOutcomes = new Map();
const AUTO_WIDE_EXIT = 3;   // reframe/autoframe.py --auto: "too busy to follow, show it whole"
// No title box on the video (most clip pages don't use one now): the title is still written, and goes
// in the TikTok caption Jay posts. Flip this to put the white box back.
const TITLE_ON_VIDEO = false;
const TITLE_Y = 250;         // top of the TikTok title box at 1920 tall: just under TikTok's own top tabs
const PYTHON_311 = process.env.PYTHON_311 || path.join(
    os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'
);

function getVideoFps(videoPath) {
    try {
        const raw = execSync(
            `ffprobe -v error -select_streams v:0 -show_entries stream=avg_frame_rate -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
            { encoding: 'utf8' }
        ).trim();
        const [num, den = '1'] = raw.split('/').map(Number);
        const fps = num / den;
        return Number.isFinite(fps) && fps > 0 ? fps : 30;
    } catch (_) {
        return 30;
    }
}

function getDuration(videoPath) {
    try {
        return Number(execSync(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${videoPath}"`, { encoding: 'utf8' })) || 0;
    } catch (_) {
        return 0;
    }
}

function verifyAVSync(videoPath) {
    const data = JSON.parse(execSync(
        `ffprobe -v error -show_entries stream=codec_type,start_time,duration -of json "${videoPath}"`,
        { encoding: 'utf8' }
    ));
    const video = data.streams?.find(stream => stream.codec_type === 'video');
    const audio = data.streams?.find(stream => stream.codec_type === 'audio');
    if (!video || !audio) return;

    const startDelta = Math.abs(Number(video.start_time || 0) - Number(audio.start_time || 0));
    const durationDelta = Math.abs(Number(video.duration || 0) - Number(audio.duration || 0));
    console.log(`   A/V sync gate: start ${(startDelta * 1000).toFixed(1)}ms, duration ${(durationDelta * 1000).toFixed(1)}ms`);
    if (startDelta > 0.08 || durationDelta > 0.12) {
        throw new Error(`A/V sync gate failed: start=${startDelta.toFixed(3)}s duration=${durationDelta.toFixed(3)}s`);
    }
}

// Ensure Downloads folder exists
if (!fs.existsSync(DOWNLOADS_DIR)) {
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

// ─── STEP 1: DOWNLOAD FROM YOUTUBE ──────────────────────────
// Audio first: it's all the transcript and the AI need. Video is fetched later,
// one clip range at a time (see footageSource below).
function downloadAudio(youtubeUrl) {
    console.log('Downloading audio...');
    if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });
    if (fs.existsSync(INPUT_AUDIO)) fs.unlinkSync(INPUT_AUDIO);

    const outBase = path.join(WORK_DIR, 'source_audio');
    const audioFile = footage.downloadAudio(PYTHON_311, youtubeUrl, outBase);
    try {
        execSync(`ffmpeg -y -i "${audioFile}" -ar 16000 -ac 1 -c:a pcm_s16le "${INPUT_AUDIO}"`, { stdio: 'inherit', timeout: 300000 });
    } finally {
        footage.clean(outBase);
    }
}

// Whole video: only when clip-range downloads fail.
function downloadVideo(youtubeUrl, quality, outPath) {
    console.log(`Downloading the whole video (${quality}p cap)...`);
    const outBase = outPath.replace(/\.mp4$/, '');
    const file = footage.downloadVideo(PYTHON_311, youtubeUrl, quality, outBase);
    if (file !== outPath) fs.renameSync(file, outPath);
}

// ─── FOOTAGE ────────────────────────────────────────────────
// Where clip footage comes from. A local file is already whole on disk. A YouTube
// link is fetched one clip range at a time; if a range can't be fetched or lined
// up with the transcript, the whole video is downloaded once and used from then on.
function footageSource({ localFile = null, youtubeUrl = null, quality }) {
    let wholeVideo = localFile;
    const ownsWholeVideo = !localFile;

    function cut(start, end, outPath) {
        if (!wholeVideo) {
            try {
                return footage.cutClip({
                    python: PYTHON_311, url: youtubeUrl, quality, fullAudio: INPUT_AUDIO, workDir: WORK_DIR,
                    start, end, outPath, trim: trimSegmentAccurate
                });
            } catch (e) {
                console.error(`   Clip-only download failed (${e.message}). Falling back to the whole video.`);
                wholeVideo = path.join(WORK_DIR, `source_${Date.now()}.mp4`);
                downloadVideo(youtubeUrl, quality, wholeVideo);
            }
        }
        trimSegmentAccurate(wholeVideo, outPath, start, end);
    }

    function cleanup() {
        if (ownsWholeVideo && wholeVideo) try { fs.unlinkSync(wholeVideo); } catch (_) { }
    }

    return { cut, cleanup };
}

// ─── STEP 2: TRANSCRIBE ─────────────────────────────────────
// speakers: label who says each word (the hype edit colours captions by speaker).
async function transcribe(audioPath, speakers = false) {
    console.log('📝 Step 2: Transcribing audio with AssemblyAI Universal-2...');
    const apiKey = process.env.ASSEMBLY_AI_API_KEY;
    if (!apiKey) throw new Error('ASSEMBLY_AI_API_KEY not set in .env');

    const https = require('https');
    const audioBuffer = fs.readFileSync(audioPath);

    // Step 1: Upload audio
    console.log('   📤 Uploading audio to AssemblyAI...');
    const uploadUrl = await new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.assemblyai.com',
            path: '/v2/upload',
            method: 'POST',
            headers: {
                'Authorization': apiKey,
                'Content-Type': 'application/octet-stream',
                'Content-Length': audioBuffer.length,
            },
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.upload_url) resolve(json.upload_url);
                    else reject(new Error(`AssemblyAI upload failed: ${data}`));
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.write(audioBuffer);
        req.end();
    });

    // Step 2: Request transcription
    console.log('   🎙️ Requesting AssemblyAI Universal-2 transcription...');
    const transcriptId = await new Promise((resolve, reject) => {
        const body = JSON.stringify({
            audio_url: uploadUrl,
            speech_models: ['universal-2'],
            punctuate: true,
            format_text: true,
            speaker_labels: speakers,
        });
        const options = {
            hostname: 'api.assemblyai.com',
            path: '/v2/transcript',
            method: 'POST',
            headers: {
                'Authorization': apiKey,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.id) resolve(json.id);
                    else reject(new Error(`AssemblyAI request failed: ${data}`));
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });

    // Step 3: Poll until complete
    const poll = () => new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.assemblyai.com',
            path: `/v2/transcript/${transcriptId}`,
            method: 'GET',
            headers: { 'Authorization': apiKey },
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.end();
    });

    let result;
    while (true) {
        result = await poll();
        if (result.status === 'completed') break;
        if (result.status === 'error') throw new Error(`AssemblyAI transcription failed: ${result.error}`);
        console.log(`   ⏳ AssemblyAI status: ${result.status}...`);
        await new Promise(r => setTimeout(r, 3000));
    }

    console.log(`   ✅ Transcription complete. ${result.words.length} words detected.`);

    // Step 4: Normalise to Deepgram word-array format (pipeline expects this)
    // AssemblyAI: { text, start(ms), end(ms) } → Deepgram: { punctuated_word, start(s), end(s) }
    const normalisedWords = result.words.map(w => ({
        word: (w.text || '').toLowerCase(),
        punctuated_word: w.text || '',
        start: w.start / 1000,   // ms → seconds
        end: w.end / 1000,
        confidence: w.confidence ?? 1.0,
        speaker: w.speaker ?? 0,
    }));

    // Return in the same Deepgram response shape the rest of pipeline.js expects
    return {
        results: {
            channels: [{
                alternatives: [{
                    transcript: result.text || '',
                    words: normalisedWords,
                }]
            }]
        }
    };
}

// ─── STEP 3: RENDER FULL VIDEO WITH REMOTION ────────────────
// edit: { hype, cutCaptions, speakerColors, editorCut, soundTags, bleep, hearAgain, flash, director, title, sourceTitle, sourceUrl, review } (see main)
// plus, on a rebuild the boss asked for: { rounds, cutNote, titleOverride, soundEvents, captionFixes }
async function renderFullVideo(transcript, aiHighlights = [], removeSilence = false, ratio = '9:16', isPreview = false, quality = 1080, template = 'tiktok', edit = {}) {
    console.log(`🎬 Step 3: Rendering full video with Remotion TikTok template... (Silence Removal: ${removeSilence}, Ratio: ${ratio}, Preview: ${isPreview})`);
    const { hype = false, cutCaptions = false, speakerColors = false, editorCut: tighten = false, soundTags = false,
        bleep = true, hearAgain: listenAgain = true, flash: withFlash = true, director: useDirector = true, title: withTitle = false, sourceTitle = '', streamTitle = '', accountRules = '', taste = '', sourceUrl = '', review, rounds: pastRounds, cutNote, titleOverride } = edit;
    // The sounds heard on the first build (the uncut clip's time), so a rebuild doesn't ask again.
    const heard = !soundTags ? null : 'soundEvents' in edit ? edit.soundEvents
        : await listenForSounds({ videoPath: INPUT_VIDEO, apiKey: BRAIN_KEY, workDir: WORK_DIR });

    // The cuts below trim INPUT_VIDEO in place: a rebuild for the boss starts from the clip as it came.
    const original = `${INPUT_VIDEO}.orig.mp4`;
    if (pastRounds) fs.copyFileSync(original, INPUT_VIDEO);
    else fs.copyFileSync(INPUT_VIDEO, original);
    // The editor's desk in the app: a frame at each step (40% in, where the moment usually is).
    const peek = (label, video) => live.frame('editor', label, video, getDuration(video) * 0.4);
    live.start('editor', pastRounds ? "Recutting with the boss's notes" : 'Got the clip');
    peek('The clip as it came', INPUT_VIDEO);

    let words = transcript.results?.channels[0]?.alternatives[0]?.words || [];
    if (words.length === 0) {
        throw new Error('❌ No words found in transcript!');
    }

    const timestamp = Date.now();
    const outputPath = path.join(DOWNLOADS_DIR, `clip_${timestamp}.mp4`);

    // ═══════════════════════════════════════════════════════════
    // STEP 3: CROP + CAPTIONS (FFmpeg-native, no Remotion)
    // ═══════════════════════════════════════════════════════════
    const croppedVideoPath = path.join(WORK_DIR, `cropped_${timestamp}.mp4`);
    const outputHeight = quality === 720 ? 1280 : 1920;
    const outputWidth = quality === 720 ? 720 : 1080;
    const renderEnv = { ...process.env, PYTHONUTF8: '1', OUTPUT_HEIGHT: String(outputHeight) };

    // The streamer's own live captions are baked into the stream (no clean copy exists).
    // If there's a caption strip, trim the shot just above it before any layout sees it.
    if (cutCaptions) {
        const keep = captionCut(INPUT_VIDEO);
        if (keep) {
            console.log(`✂️  Stream captions found: cutting off the bottom ${Math.round((1 - keep) * 100)}% of the shot...`);
            const trimmed = path.join(WORK_DIR, `nocaptions_${timestamp}.mp4`);
            execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "crop=iw:trunc(ih*${keep.toFixed(4)}/2)*2:0:0" -c:v libx264 -preset veryfast -crf 14 -pix_fmt yuv420p -c:a copy -movflags +faststart "${trimmed}"`, { stdio: 'inherit' });
            fs.renameSync(trimmed, INPUT_VIDEO);
            peek('Cut off the stream captions', INPUT_VIDEO);
        } else {
            console.log(`   No stream captions in the shot; nothing cut.`);
        }
    }

    // Editor cut: keep the lines the moment needs, cut on sentence edges, drop dead air.
    // Trims INPUT_VIDEO in place and re-times the words onto it.
    let sounds = heard;
    if (tighten) {
        live.say('editor', 'Cutting the clip');
        words = await editorCut({ words, videoPath: INPUT_VIDEO, duration: getDuration(INPUT_VIDEO), apiKey: process.env.OPENAI_API_KEY, brainKey: BRAIN_KEY, workDir: WORK_DIR, note: cutNote,
            onCut: (ranges) => { if (sounds) sounds = remap(sounds, ranges); } });
        peek('Cut it tight', INPUT_VIDEO);
    }
    // Gemini hears the cut again: its words (it catches the slang and the cussing AssemblyAI drops
    // or mishears) on AssemblyAI's timing (it measures when each word is said). hear_again.js.
    if (listenAgain && BRAIN_KEY) {
        live.say('editor', 'Listening to it again');
        words = await hearAgain({ words, videoPath: INPUT_VIDEO, workDir: WORK_DIR, apiKey: BRAIN_KEY });
    }
    if (speakerColors) words = colorBySpeaker(words);
    // *LAUGHS* and friends, in the quiet gaps only (added after the colours: a tag isn't a speaker).
    if (soundTags) words = placeSoundTags(words, sounds);

    // The wide shot as a sharp box across the middle; a blurred, darkened copy fills above
    // and below, and the captions land in the blur underneath. reframe/zoomed_full.py zooms
    // in as far as this clip allows: one zoom for the whole clip (a zoom that moved read
    // as a glitch), drifting lazily to keep the people in. If it fails, the plain whole
    // shot below: one ffmpeg pass, the blur at quarter size (same look, far less work).
    const fullShotBlur = () => {
        try {
            execSync(`"${PYTHON_311}" "${path.join(__dirname, 'reframe', 'zoomed_full.py')}" "${INPUT_VIDEO}" "${croppedVideoPath}" ${outputWidth} ${outputHeight}`,
                { stdio: 'inherit', env: renderEnv, timeout: 900000 });
            return;
        } catch (e) {
            console.error('⚠️ Zoomed full shot failed, showing the plain whole shot:', e.message);
        }
        const qw = Math.round(outputWidth / 4), qh = Math.round(outputHeight / 4);
        const vf = `split=2[bg][fg];` +
            `[bg]scale=${qw}:${qh}:force_original_aspect_ratio=increase,crop=${qw}:${qh},gblur=sigma=10,` +
            `scale=${outputWidth}:${outputHeight},colorchannelmixer=rr=0.75:gg=0.75:bb=0.75[bgb];` +
            `[fg]scale=${outputWidth}:${outputHeight}:force_original_aspect_ratio=decrease:flags=lanczos[fgs];` +
            `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1`;
        try {
            execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "${vf}" -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -c:a copy -movflags +faststart "${croppedVideoPath}"`, { stdio: 'inherit', timeout: 900000 });
        } catch (e) {
            console.error('⚠️ Full shot + blur failed, falling back to center crop:', e.message);
            execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=${outputWidth}:${outputHeight}:flags=lanczos" -c:v libx264 -preset fast -crf 23 -c:a aac -b:a 128k -movflags +faststart "${croppedVideoPath}"`, { stdio: 'inherit' });
        }
    };

    live.say('editor', 'Framing the shot');
    if (ratio === '16:9' || ratio === 'original') {
        console.log(`🖥️  ${ratio} Ratio: Skipping crop, using source directly.`);
        fs.copyFileSync(INPUT_VIDEO, croppedVideoPath);
    } else if (ratio === '9:16_blur') {
        console.log(`🖼️  Blurred Fill mode: Generating premium background fill...`);
        try {
            execSync(`"${PYTHON_311}" "${path.join(__dirname, 'reframe', 'blurred_fill.py')}" "${INPUT_VIDEO}" "${croppedVideoPath}"`, { stdio: 'inherit', env: renderEnv });
        } catch (e) {
            console.error('⚠️ Blurred Fill failed, falling back to center crop:', e.message);
            execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=${outputWidth}:${outputHeight}:flags=lanczos" -c:v libx264 -preset fast -crf 23 -c:a aac -b:a 128k -movflags +faststart "${croppedVideoPath}"`, { stdio: 'inherit' });
        }
    } else if (ratio === '9:16_wide') {
        console.log(`🎞️  Full shot + blur: whole frame, static...`);
        fullShotBlur();
    } else if (ratio === '9:16_gaming') {
        // The director first (director.js: the top switches to whoever is the action); the old
        // per-shot layout when it can't (no webcam found, no AI, or it broke).
        let directed = null;
        if (useDirector) {
            try {
                directed = await direct({ videoPath: INPUT_VIDEO, words, outPath: croppedVideoPath, workDir: WORK_DIR, python: PYTHON_311, env: renderEnv, note: cutNote });
            } catch (e) {
                console.error('⚠️ Director failed, using the old gaming layout:', e.message.split('\n')[0]);
            }
        }
        if (!directed) console.log(`🎮 Gaming Adaptive: per-shot layout (face / gameplay / split)...`);
        const gamingScript = path.join(__dirname, 'reframe', 'gaming_adaptive.py');
        if (!directed) try {
            execSync(`"${PYTHON_311}" "${gamingScript}" "${INPUT_VIDEO}" "${croppedVideoPath}"`, { stdio: 'inherit', env: renderEnv, timeout: 900000 });
        } catch (e) {
            console.error('⚠️ Gaming Split failed, falling back to center crop:', e.message);
            execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=${outputWidth}:${outputHeight}:flags=lanczos" -c:v libx264 -preset fast -crf 23 -c:a aac -b:a 128k -movflags +faststart "${croppedVideoPath}"`, { stdio: 'inherit' });
        }
    } else {
        // Auto: autoframe.py measures the clip first. Calm -> it follows the speaker as usual;
        // busy (camera moving, or the crop would keep jumping) -> it exits AUTO_WIDE_EXIT and
        // the whole clip is shown full shot + blur. One look per clip, never both.
        const auto = ratio === '9:16_auto';
        console.log(auto ? `🧭 Auto layout: calm clip = follow the speaker, busy clip = full shot + blur...`
            : `🎯 AutoFrame: Light-ASD active-speaker reframe (CapCut-style)...`);
        const autoframeScript = path.join(__dirname, 'reframe', 'autoframe.py');
        try {
            execSync(`"${PYTHON_311}" "${autoframeScript}" "${INPUT_VIDEO}" "${croppedVideoPath}"${auto ? ' --auto' : ''}`, { stdio: 'inherit', env: renderEnv, timeout: 900000 });
        } catch (e) {
            if (auto && e.status === AUTO_WIDE_EXIT) {
                console.log(`🎞️  Auto layout picked Full shot + blur for this clip.`);
                fullShotBlur();
            } else {
                console.error('⚠️ AutoFrame failed, falling back to center crop:', e.message);
                execSync(`ffmpeg -y -i "${INPUT_VIDEO}" -vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=${outputWidth}:${outputHeight}:flags=lanczos" -c:v libx264 -preset fast -crf 23 -c:a aac -b:a 128k -movflags +faststart "${croppedVideoPath}"`, { stdio: 'inherit' });
            }
        }
    }

    peek('Framed it 9:16', croppedVideoPath);

    // Colour flashes on the biggest hits, on the exact frame (flash.js: measured moments, Gemini picks).
    let flashPicks = [];
    if (withFlash) {
        live.say('editor', 'Picking the flashes');
        try {
            flashPicks = await planFlashes({ videoPath: croppedVideoPath, words, workDir: WORK_DIR, python: PYTHON_311, env: renderEnv });
        } catch (e) {
            console.error('⚠️ Flash picks failed, no flashes:', e.message.split('\n')[0]);
        }
    }

    // Hype edit: flashes + booms on the big moments, white flash + whoosh on cuts.
    const plan = hype
        ? await planHype({ words, videoPath: croppedVideoPath, sourcePath: INPUT_VIDEO, duration: getDuration(croppedVideoPath), apiKey: process.env.OPENAI_API_KEY })
        : null;

    // Generate ASS subtitles
    const assPath = path.join(WORK_DIR, `captions_${timestamp}.ass`);
    console.log('📝 Generating ASS captions...');
    // Caption words the boss already fixed (a rebuild starts from the transcript again).
    if (edit.captionFixes?.length) words = fixCaptionWords(words, edit.captionFixes).words;
    // Cuss words go on screen starred ("F***"), bleep.js; the sound gets bleeped in the last pass.
    const writeCaptions = () => fs.writeFileSync(assPath, generateASS({ words: bleep ? starCussing(words) : words }, template, aiHighlights));
    writeCaptions();

    // Burn captions with FFmpeg
    console.log('🔥 Burning captions into video...');
    live.say('editor', 'Burning in the captions');
    const assPathFf = assPath.replace(/\\/g, '/');
    const sourceFps = getVideoFps(croppedVideoPath);
    console.log(`   Preserving source frame rate: ${sourceFps.toFixed(2)}fps`);
    // Caption fonts ship with the app (nxo_clip/fonts); libass gets a copy under WORK_DIR
    // because the repo path can hold spaces and colons the filter string can't take.
    const fontsDir = path.join(WORK_DIR, 'fonts');
    fs.cpSync(path.join(__dirname, 'nxo_clip', 'fonts'), fontsDir, {
        recursive: true,
        filter: src => !/\.txt$/i.test(src),   // license files stay out: libass tries to load everything
    });
    const fontsDirFf = fontsDir.replace(/\\/g, '/');
    const captions = `ass='${assPathFf}':fontsdir='${fontsDirFf}'`;
    // TikTok title box near the top, under TikTok's own "Following | For You" tabs.
    const titled = withTitle
        ? await makeTitleCard({ review: titleOverride ? { title: titleOverride } : review, videoPath: INPUT_VIDEO, sourceTitle, sourceUrl, apiKey: BRAIN_KEY, workDir: WORK_DIR, width: outputWidth })
        : null;
    // The writer's desk: each title card as it's made, newest last.
    const showTitle = (card, by) => card?.png && live.picture('writer', by ? `${by} rewrote the title` : 'Wrote the title', card.png,
        { title: card.title, history: [...(live.read('writer').history || []), { title: card.title, by: by || null }] });
    if (!pastRounds) live.start('writer', 'Writing the title', { history: [] });
    // On a rebuild for the boss, the title on it is whoever's rewrite came last.
    showTitle(titled, pastRounds?.at(-1)?.writer?.by);
    // One pass: hype flashes under the captions (the words keep their colour), the title
    // box on top, hype sounds mixed into the talk. Inputs: clip, sounds, then the title.
    // The new flashes replace the hype edit's colour flashes (its white cut flashes and sounds stay).
    const flashes = [plan ? flashFilters(withFlash ? { ...plan, moments: [] } : plan) : '',
        flashPicks.length ? flashChain(flashPicks, getVideoFps(croppedVideoPath)) : ''].filter(Boolean).join(',');
    const mix = plan ? sfxMix(plan) : null;
    const titleInput = 1 + (mix ? plan.sfx.length : 0);
    // A title redo runs only this last pass again, with the new title box.
    const finalPass = (titlePng) => {
        const box = TITLE_ON_VIDEO ? titlePng : null;
        let video = `[0:v]${flashes ? `${flashes},` : ''}${captions}`;
        if (box) video += `[cap];[cap][${titleInput}:v]overlay=(W-w)/2:${Math.round(TITLE_Y * outputHeight / 1920)}`;
        // The classic TV bleep over every cuss word (bleep.js), from the words as they are now: a
        // caption the boss fixed into a cuss word gets bleeped on his re-render too.
        const bleeps = bleep ? cussWindows(words) : [];
        if (bleeps.length) console.log(`🤐 Bleeping ${bleeps.length} cuss word${bleeps.length > 1 ? 's' : ''}`);
        let audio = mix ? `;${mix.graph}` : '';
        let audioOut = mix ? '[aout]' : '0:a';
        if (bleeps.length) {
            audio += `;${mix ? '[aout]' : '[0:a]'}${bleepFilter(bleeps)}[abeep]`;
            audioOut = '[abeep]';
        }
        execFileSync('ffmpeg', ['-y', '-i', croppedVideoPath, ...(mix ? mix.inputs : []), ...(box ? ['-i', box] : []),
            '-filter_complex', `${video}[vout]${audio}`,
            '-map', '[vout]', '-map', audioOut,
            '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
            ...(audioOut !== '0:a' ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy']),
            '-movflags', '+faststart', outputPath], { stdio: 'inherit' });
        if (titlePng) try { fs.unlinkSync(titlePng); } catch (_) { }
        verifyAVSync(outputPath);
        peek(box ? 'Rendered: captions and title on' : 'Rendered: captions on', outputPath);
    };
    finalPass(titled?.png);
    const cleanup = () => {
        try { fs.unlinkSync(croppedVideoPath); } catch (_) { }
        try { fs.unlinkSync(assPath); } catch (_) { }
    };

    // The boss watches the finished clip before it counts as made. He fixes misheard caption words
    // and the title himself (only the last pass runs again); the writer steps in on a title he
    // didn't rewrite; the editor's fixes mean a rebuild with the boss's notes.
    if (!isPreview) {
        const crew = readCrew(DOWNLOADS_DIR);
        const rounds = pastRounds || [];
        let title = titled?.title || '';
        const captionFixes = [...(edit.captionFixes || [])];
        let overruled = edit.overruled || null; // what he'd have killed it for, on a clip you kept
        let outcome;
        if (!pastRounds) live.start('boss', 'Watching the finished clip', { video: path.basename(outputPath), notes: [] });
        for (;;) {
            live.say('boss', rounds.length ? 'Watching it again' : 'Watching the finished clip', { video: path.basename(outputPath) });
            const rules = `${crew.rules}${accountRules ? `\n\nThis account's own rules (break one and it's a kill):\n${accountRules}` : ''}${taste ? `\n\nThe creator's taste (their 👍/👎 on past clips; a clip like one they hated doesn't get approved):\n${taste}` : ''}`;
            const v = await bossCheck({ videoPath: outputPath, title, words, rules, crew, scout: review, streamTitle, apiKey: BRAIN_KEY, workDir: WORK_DIR, keep: !!edit.keep });
            if (v?.wouldKill) overruled = v.wouldKill;
            if (v) live.say('boss', v.verdict === 'approve' ? 'Looks good' : v.verdict === 'kill' ? 'Killing it' : 'Sending it back', {
                notes: [...(live.read('boss').notes || []), { verdict: v.verdict, note: v.note, issues: v.issues.map(i => ({ who: i.who, text: i.short || i.problem })) }],
            });
            if (!v) { outcome = { status: 'unchecked', note: `${crew.byRole.boss.name} couldn't watch it (no AI connected).` }; break; }
            if (v.verdict === 'kill') { outcome = { status: 'killed', note: v.note }; break; }
            // Misheard caption words: only he can fix them (the editor only cuts), so he does,
            // and the captions are written again.
            let captionsFixed = 0;
            if (v.captionFixes.length) {
                const fixed = fixCaptionWords(words, v.captionFixes);
                if (fixed.fixed) {
                    words = fixed.words;
                    captionsFixed = fixed.fixed;
                    captionFixes.push(...v.captionFixes);
                    writeCaptions();
                    console.log(`🔤 ${crew.byRole.boss.name} fixed ${captionsFixed} caption mistake(s) himself`);
                }
            }
            const selfNote = captionsFixed ? ` Fixed ${captionsFixed} caption mistake${captionsFixed > 1 ? 's' : ''} myself.` : '';
            if (v.verdict === 'approve') {
                if (captionsFixed) {
                    const card = withTitle && title ? await makeTitleCard({ review: { title }, workDir: WORK_DIR, width: outputWidth }) : null;
                    finalPass(card?.png);
                }
                outcome = overruled
                    ? { status: 'kept', note: `Kept on your call. I'd have killed it: ${overruled}${selfNote}` }
                    : { status: 'approved', note: v.note + selfNote };
                break;
            }
            const forWriter = v.issues.filter(i => i.who === 'writer');
            const forEditor = v.issues.filter(i => i.who === 'editor');
            // Nobody to fix it (no title box, no editor cut) or out of rounds: the creator decides.
            const recutsLeft = EDITOR_REDOS - rounds.filter(r => r.editor).length;
            const fixable = (!forWriter.length || withTitle) && (!forEditor.length || (tighten && recutsLeft > 0));
            if (rounds.length >= BOSS_ROUNDS || !fixable) {
                // Out of tries: whatever he already fixed himself still goes on the clip (his title,
                // his caption fixes), so what lands on you is as good as he could make it. Only
                // what's left is your call.
                const done = [];
                if (withTitle && forWriter.length && v.newTitle && v.newTitle !== title) {
                    rounds.push({ writer: { issues: forWriter, before: title, after: v.newTitle }, editor: null });
                    console.log(`✍️  ${crew.byRole.boss.name} rewrote the title: "${title}" -> "${v.newTitle}"`);
                    title = v.newTitle;
                    done.push('title');
                }
                if (captionsFixed) done.push('captions');
                if (done.length) {
                    const card = withTitle && title ? await makeTitleCard({ review: { title }, workDir: WORK_DIR, width: outputWidth }) : null;
                    if (done.includes('title')) showTitle(card, crew.byRole.boss.name);
                    finalPass(card?.png);
                }
                const left = v.issues.filter(i => i.who === 'editor' || !done.includes('title'));
                const fixedNote = done.length ? ` I fixed the ${done.join(' and ')} myself.` : '';
                outcome = left.length
                    ? { status: 'needs_you', note: `${v.note}${fixedNote}`, issues: left }
                    : { status: overruled ? 'kept' : 'approved', note: `${overruled ? 'Kept on your call. ' : ''}${v.note}${fixedNote}` };
                break;
            }

            // The writer goes first, so a rebuild for the editor already has the new title.
            // The boss writes the fixed title himself in the same answer; the writer only steps in
            // (one more request) when he didn't.
            let newTitle = title;
            const bossTitled = forWriter.length && !!v.newTitle;
            if (forWriter.length) {
                newTitle = v.newTitle || await rewriteTitle({ oldTitle: title, review, issues: forWriter, sourceTitle, streamTitle, sourceUrl, apiKey: BRAIN_KEY });
                if (!newTitle) { outcome = { status: 'needs_you', note: v.note, issues: v.issues }; break; }
                console.log(`✍️  ${bossTitled ? crew.byRole.boss.name : crew.byRole.writer.name} rewrote the title: "${title}" -> "${newTitle}"`);
            }
            rounds.push({
                writer: forWriter.length ? { issues: forWriter, before: title, after: newTitle, by: bossTitled ? crew.byRole.boss.name : crew.byRole.writer.name } : null,
                editor: forEditor.length ? { issues: forEditor } : null,
            });
            if (forEditor.length) {
                console.log(`✂️  ${crew.byRole.editor.name} is recutting the clip with the boss's notes...`);
                cleanup();
                fs.rmSync(outputPath, { force: true });
                return renderFullVideo(transcript, aiHighlights, removeSilence, ratio, isPreview, quality, template, {
                    ...edit, rounds, titleOverride: newTitle || undefined, soundEvents: heard, captionFixes, overruled,
                    cutNote: forEditor.map(i => `- ${i.problem} Fix: ${i.fix}`).join('\n'),
                });
            }
            const card = await makeTitleCard({ review: { title: newTitle }, workDir: WORK_DIR, width: outputWidth });
            if (!card) { outcome = { status: 'needs_you', note: v.note, issues: v.issues }; break; }
            showTitle(card, bossTitled ? crew.byRole.boss.name : crew.byRole.writer.name);
            finalPass(card.png);
            title = newTitle;
            // Only the title was wrong and he wrote the fix himself: nothing left for him to check.
            if (bossTitled) {
                outcome = overruled
                    ? { status: 'kept', note: `Kept on your call. Fixed the title myself.${selfNote} I'd have killed it: ${overruled}` }
                    : { status: 'approved', note: `${v.note} Fixed the title myself.${selfNote}` };
                break;
            }
        }
        // A clip you kept was never his to approve (he couldn't kill it): it's yours, labelled so.
        if (edit.keep && outcome.status === 'approved') outcome = { ...outcome, status: 'kept', note: `Kept on your call. ${outcome.note.replace(/^Kept on your call\. /, '')}` };
        bossOutcomes.set(outputPath, { ...outcome, rounds, title });
        live.say('boss', { approved: 'Approved', killed: 'Killed', needs_you: 'Needs your call', kept: 'Kept on your call', unchecked: "Couldn't watch it" }[outcome.status] || outcome.status, { outcome: outcome.status, verdict: outcome.note });
    }

    cleanup();
    console.log(`✅ Video rendered: ${outputPath}`);
    return outputPath;
}

// ─── PRE-FLIGHT CHECKS ─────────────────────────────────────
function preFlightChecks() {
    console.log('🔍 Pre-flight checks...');
    if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });
    if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    console.log('✅ All checks passed\n');
}

// ─── MAIN ───────────────────────────────────────────────────
function buildTimestampedTranscript(words, fallbackTranscript = "") {
    if (!words.length) return fallbackTranscript;

    let timestampedTranscript = "";
    let currentSentence = [];
    let sentenceStart = words[0].start;

    for (let i = 0; i < words.length; i++) {
        currentSentence.push(words[i].punctuated_word);
        if (words[i].punctuated_word.match(/[.!?]["')\]]*$/) || i === words.length - 1) {
            timestampedTranscript += `[${sentenceStart.toFixed(1)}s - ${words[i].end.toFixed(1)}s]: ${currentSentence.join(' ')}\n`;
            currentSentence = [];
            if (i < words.length - 1) sentenceStart = words[i + 1].start;
        }
    }

    return timestampedTranscript;
}

function wordsForSegment(words, clipStart, clipEnd) {
    return words
        .filter(w => w.start < clipEnd && w.end > clipStart)
        .map(w => ({
            ...w,
            start: Math.max(0, w.start - clipStart),
            end: Math.max(0, w.end - clipStart)
        }));
}

function trimSegmentAccurate(sourceVideoPath, outputPath, startTime, endTime) {
    const duration = Math.max(0.1, endTime - startTime);
    execSync(
        `ffmpeg -y -ss ${startTime} -i "${sourceVideoPath}" -t ${duration} ` +
        `-vf "setpts=PTS-STARTPTS" -af "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0" ` +
        `-c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p ` +
        `-c:a aac -b:a 192k -movflags +faststart "${outputPath}"`,
        { stdio: 'inherit' }
    );
}

async function renderSelectedSegment(source, segment, allWords, removeSilence, ratio, isPreview, clipIndex = 0, quality = 1080, template = 'tiktok', edit = {}) {
    const tempVideoPath = path.join(WORK_DIR, `viral_temp_${clipIndex}_${Date.now()}.mp4`);
    console.log(`Executing pre-render trim #${clipIndex + 1}: ${segment.start_time}s to ${segment.end_time}s`);

    source.cut(segment.start_time, segment.end_time, tempVideoPath);
    fs.copyFileSync(tempVideoPath, INPUT_VIDEO);
    try { fs.unlinkSync(tempVideoPath); } catch (_) { }

    const filteredTranscript = {
        results: {
            channels: [{
                alternatives: [{
                    words: wordsForSegment(allWords, segment.start_time, segment.end_time)
                }]
            }]
        }
    };

    return renderFullVideo(filteredTranscript, [], removeSilence, ratio, isPreview, quality, template, edit);
}

async function main() {
    require('dotenv').config();

    const arg1 = process.argv[2];
    const arg2 = process.argv[3];

    if (!arg1) {
        console.error('Usage: node pipeline.js <youtube_url>');
        console.error('       node pipeline.js --local <video_file>');
        process.exit(1);
    }

    const isLocalMode = arg1 === '--local';
    const localVideoPath = isLocalMode ? arg2 : null;
    const youtubeUrl = isLocalMode ? null : arg1;
    const removeSilence = process.argv.includes('--remove-silence');
    const isPreview = process.argv.includes('--preview');
    const hype = process.argv.includes('--hype');   // streamer-style edit (nxo_clip/modules/hype_edit.js)
    const cutCaptions = process.argv.includes('--cut-stream-captions');   // nxo_clip/modules/source_captions.js
    const speakerColors = process.argv.includes('--speaker-colors');      // nxo_clip/modules/speaker_colors.js
    const tighten = process.argv.includes('--editor-cut');                // nxo_clip/modules/editor_cut.js
    const soundTags = process.argv.includes('--sound-tags');              // nxo_clip/modules/sound_tags.js
    const bleep = !process.argv.includes('--no-bleep');                   // cuss words bleeped + starred (on unless turned off), bleep.js
    const listenAgain = !process.argv.includes('--no-hear-again');        // Gemini's words on AssemblyAI's timing (on unless turned off), hear_again.js
    const withFlash = !process.argv.includes('--no-flash');               // colour flashes on the big hits, frame-exact (on unless turned off), flash.js
    const useDirector = !process.argv.includes('--no-director');          // 9:16_gaming: the cam-switching director (on unless turned off), director.js
    const title = process.argv.includes('--title');                       // nxo_clip/modules/title_card.js
    const keep = process.argv.includes('--keep');                         // "Fix it anyway": the boss fixes it but can't kill it
    const force = keep || process.argv.includes('--force');               // make a whole clip the viral check called weak
    const requireCheck = process.argv.includes('--require-check');        // auto-pick: no verdict, no clip
    const barIdx = process.argv.indexOf('--bar');                          // the account's viral bar (default 50, clip_review.js)
    const bar = barIdx !== -1 ? Number(process.argv[barIdx + 1]) || POST_IT : POST_IT;
    const accountRulesIdx = process.argv.indexOf('--account-rules');       // the account's extra rules for the boss
    const accountRules = accountRulesIdx !== -1 ? process.argv[accountRulesIdx + 1] || '' : '';
    const sourceTitleIdx = process.argv.indexOf('--source-title');        // the link's own title, context for it
    const sourceTitle = sourceTitleIdx !== -1 ? process.argv[sourceTitleIdx + 1] || '' : '';
    const streamTitleIdx = process.argv.indexOf('--stream-title');       // the stream it was cut from ("RETURNING TO JAPAN W/ RAY")
    const streamTitle = streamTitleIdx !== -1 ? process.argv[streamTitleIdx + 1] || '' : '';
    const reviewFileIdx = process.argv.indexOf('--review-file');          // auto-pick's batch viral check already ran on this clip
    const reviewFile = reviewFileIdx !== -1 ? process.argv[reviewFileIdx + 1] || '' : '';
    const noExtend = process.argv.includes('--no-extend');                // a Twitch clip as it is, without the stream around it
    const tasteIdx = process.argv.indexOf('--taste-file');                 // the creator's 👍/👎 on past clips (server.js tasteFor)
    let taste = '';
    if (tasteIdx !== -1) try { taste = fs.readFileSync(process.argv[tasteIdx + 1], 'utf8').trim(); } catch (_) { }
    const edit = { hype, cutCaptions, speakerColors, editorCut: tighten, soundTags, bleep, hearAgain: listenAgain, flash: withFlash, director: useDirector, title, sourceTitle, streamTitle, accountRules, taste, keep, sourceUrl: youtubeUrl || '' };

    // Caption style (nxo_clip/modules/template_engine.js TEMPLATES)
    const templateIdx = process.argv.indexOf('--template');
    const template = (templateIdx !== -1 && process.argv[templateIdx + 1]) ? process.argv[templateIdx + 1] : 'tiktok';

    // Parse ratio
    const ratioIdx = process.argv.indexOf('--ratio');
    const ratio = (ratioIdx !== -1 && process.argv[ratioIdx + 1]) ? process.argv[ratioIdx + 1] : '9:16';

    const qualityIdx = process.argv.indexOf('--quality');
    const requestedQuality = qualityIdx !== -1 ? parseInt(process.argv[qualityIdx + 1], 10) : 1080;
    const quality = requestedQuality === 720 ? 720 : 1080;

    // Parse max clip count (how many the user asked for; the judge still decides the real number)
    const clipsIdx = process.argv.indexOf('--clips');
    const maxClips = (clipsIdx !== -1 && process.argv[clipsIdx + 1]) ? Math.max(1, parseInt(process.argv[clipsIdx + 1], 10) || 1) : 1;

    // Optional user topic to focus the clip search (e.g. "where George gets exposed")
    const topicIdx = process.argv.indexOf('--topic');
    const userTopic = (topicIdx !== -1 && process.argv[topicIdx + 1]) ? process.argv[topicIdx + 1] : '';

    preFlightChecks();

    let source = null;
    let extended = null;   // smart extend: { from, clipStart, clipEnd } of the stream window, when it worked
    let recut = false;     // smart extend picked its own moment (so a viral check of the original clip no longer fits)
    try {
        if (isLocalMode && localVideoPath) {
            console.log('📁 LOCAL VIDEO MODE');
            if (!fs.existsSync(localVideoPath)) {
                throw new Error('Local video file not found: ' + localVideoPath);
            }
            source = footageSource({ localFile: localVideoPath, quality });
            console.log('🎙️ Extracting audio (Purified 16kHz Mono)...');
            execSync(`ffmpeg -y -i "${localVideoPath}" -ar 16000 -ac 1 -c:a pcm_s16le "${INPUT_AUDIO}"`, { stdio: 'inherit', timeout: 600000 });
        } else {
            // Smart extend: a Twitch clip comes with the stream around it, so the moment can be cut
            // where it really starts and ends (nxo_clip/modules/smart_extend.js).
            const spot = noExtend || isPreview ? null : await smartExtend.vodSpot(youtubeUrl);
            if (spot) console.log(`🔭 Smart extend: grabbing ${smartExtend.AROUND}s of stream either side of the clip...`);
            extended = spot && smartExtend.grabWindow(spot, PYTHON_311, quality, WINDOW_VIDEO);
            if (extended) {
                console.log(`   Got ${getDuration(WINDOW_VIDEO).toFixed(0)}s of stream; the clip is ${extended.clipStart.toFixed(1)}-${extended.clipEnd.toFixed(1)}s of it.`);
                source = footageSource({ localFile: WINDOW_VIDEO, quality });
                execSync(`ffmpeg -y -i "${WINDOW_VIDEO}" -ar 16000 -ac 1 -c:a pcm_s16le "${INPUT_AUDIO}"`, { stdio: 'inherit', timeout: 600000 });
            } else {
                if (spot) console.log('   The stream recording isn\'t there (deleted or hidden): using the clip as it is.');
                console.log('📺 YOUTUBE MODE');
                source = footageSource({ youtubeUrl, quality });
                downloadAudio(youtubeUrl);
            }
        }

        const transcript = await transcribe(INPUT_AUDIO, hype || speakerColors);

        // --- THE SLAYER-BRAIN: VIRALITY ANALYSIS ---
        let finalWords = transcript.results?.channels[0]?.alternatives[0]?.words || [];

        // Smart extend: Gemini watches the stream around the clip and picks the real moment (longer
        // or shorter than the clip). That piece becomes the source, a clip like any other from here.
        if (extended) {
            const windowLength = getDuration(WINDOW_VIDEO);
            live.start('scout', 'Watching the stream around the clip', { title: sourceTitle || null });
            live.frame('scout', 'The stream around it', WINDOW_VIDEO, (extended.clipStart + extended.clipEnd) / 2);
            const picked = await smartExtend.pickMoment({ videoPath: WINDOW_VIDEO, windowWords: finalWords, clipStart: extended.clipStart, clipEnd: extended.clipEnd,
                duration: windowLength, apiKey: BRAIN_KEY, workDir: WORK_DIR, taste }).catch((e) => {
                console.log(`   Smart extend couldn't pick (${e.message.split('\n')[0].slice(0, 140)}): using the clip's own cut.`);
                return null;
            });
            const { start, end } = picked || { start: extended.clipStart, end: extended.clipEnd };
            recut = !!picked;
            if (picked) console.log(`🔭 Smart extend: ${start.toFixed(1)}-${end.toFixed(1)}s (${(end - start).toFixed(0)}s; the clip was ${(extended.clipEnd - extended.clipStart).toFixed(0)}s). ${picked.why}`);
            for (const f of fs.readdirSync(WORK_DIR)) if (/^moment_\d+\.mp4$/.test(f)) fs.rmSync(path.join(WORK_DIR, f), { force: true });
            const moment = path.join(WORK_DIR, `moment_${Date.now()}.mp4`);
            trimSegmentAccurate(WINDOW_VIDEO, moment, start, end);
            source.cleanup?.();
            source = footageSource({ localFile: moment, quality });
            execSync(`ffmpeg -y -i "${moment}" -ar 16000 -ac 1 -c:a pcm_s16le "${INPUT_AUDIO}"`, { stdio: 'inherit', timeout: 600000 });
            finalWords = finalWords.filter(w => w.start >= start && w.end <= end).map(w => ({ ...w, start: w.start - start, end: w.end - start }));
        }
        let brainResult = null;
        let brainMoments = null;

        // A Twitch/Kick clip is already the moment: people clipped it and the views prove it.
        // Up to the scorer's longest clip, use all of it instead of hunting inside it.
        const sourceDuration = getDuration(INPUT_AUDIO);
        const wholeSource = !isPreview && sourceDuration > 0 && sourceDuration <= ViralityScorer.MAX_DURATION;

        if (wholeSource) {
            console.log(`🎬 Short source (${sourceDuration.toFixed(0)}s): it's already a clip, using all of it.`);
            const tempVideoPath = path.join(WORK_DIR, `whole_temp_${Date.now()}.mp4`);
            source.cut(0, sourceDuration, tempVideoPath);
            fs.copyFileSync(tempVideoPath, INPUT_VIDEO);
            try { fs.unlinkSync(tempVideoPath); } catch (_) { }
            live.start('scout', 'Grabbed the clip', { title: sourceTitle || null });
            live.frame('scout', 'The clip', INPUT_VIDEO, sourceDuration * 0.4);
            // Being a clip doesn't make it viral: score it (and write its title in the same
            // request). A weak one isn't rendered unless you insist (--force). No Gemini = no
            // verdict: a clip you picked still gets made (the community already picked it), but
            // auto-pick runs unattended and only makes checked clips (--require-check).
            // Auto-pick checks its new clips in batches (one request for up to 5) and hands the
            // verdict over: no second request for the same clip.
            let review = null;
            if (reviewFile && !recut) {
                try { review = JSON.parse(fs.readFileSync(reviewFile, 'utf8')); } catch (_) { }
                if (review) console.log(`🔥 Viral check (done with the batch): ${review.score}/100. ${review.verdict}`);
            }
            if (!review) review = await reviewClip({ videoPath: INPUT_VIDEO, sourceTitle, streamTitle, sourceUrl: youtubeUrl || '',
                apiKey: BRAIN_KEY, workDir: WORK_DIR, taste });
            live.say('scout', review ? `Viral check: ${review.score}/100` : "Couldn't check it", { score: review?.score ?? null, verdict: review?.verdict || null });
            const unchecked = !review && requireCheck;
            // The account's own bar, not the default (a failed gate never passes: unsafe, nothing
            // happens, or it only makes sense to people who watched the stream).
            if (review) review.postIt = passes(review, bar);
            // Keeping a clip overrules the score, never safety: a slur still gets the account banned.
            const blocked = keep && review?.unsafe;
            if (unchecked || blocked || (review && !review.postIt && !force)) {
                console.log(unchecked ? `🗑️  Skipped: the viral check couldn't run, so it isn't made.`
                    : blocked ? `🗑️  Can't keep it: ${review.verdict}`
                        : review.gatesOk === false ? `🗑️  Skipped: ${review.verdict}`
                            : `🗑️  Skipped: ${review.score}/100 doesn't clear this account's bar of ${bar}, not rendering it.`);
                const result = {
                    status: 'no_clip',
                    whole_clip: true,
                    unchecked,
                    message: 'This clip failed the viral check.',
                    best_rejected_score: review?.score || 0,
                    best_rejected_reason: review ? review.verdict : "The viral check couldn't run (no AI connected).",
                    rejected_segments: []
                };
                fs.writeFileSync(path.join(DOWNLOADS_DIR, 'result.json'), JSON.stringify(result, null, 2));
                source.cleanup();
                return;
            }
            edit.review = review;
            brainResult = {
                start_time: 0, end_time: sourceDuration,
                virality_score: review?.score || 0,
                approved: review?.postIt || false,
                hook_explanation: review?.verdict || 'Whole clip: it was already a moment.',
                text_preview: finalWords.slice(0, 30).map(w => w.punctuated_word).join(' '),
            };
        // SKIP VIRALITY CHECK IN PREVIEW MODE FOR SPEED
        } else if (BRAIN_KEY && !isPreview) {
            // FIX: OpenAI was hallucinating timestamps because it was fed plain text. 
            // We must inject the actual timestamps into the transcript text.
            let timestampedTranscript = "";
            if (finalWords.length > 0) {
                let currentSentence = [];
                let sentenceStart = finalWords[0].start;
                for (let i = 0; i < finalWords.length; i++) {
                    currentSentence.push(finalWords[i].punctuated_word);
                    // Break chunks at punctuation to give the AI clean readable blocks
                    if (finalWords[i].punctuated_word.match(/[.!?]["')\]]*$/) || i === finalWords.length - 1) {
                        timestampedTranscript += `[${sentenceStart.toFixed(1)}s - ${finalWords[i].end.toFixed(1)}s]: ${currentSentence.join(' ')}\n`;
                        currentSentence = [];
                        if (i < finalWords.length - 1) sentenceStart = finalWords[i + 1].start;
                    }
                }
            } else {
                timestampedTranscript = transcript.results?.channels[0]?.alternatives[0]?.transcript || "";
            }

            // Gemini watches the video itself when the source is a YouTube link.
            const brain = new ViralityScorer(BRAIN_KEY, { videoUrl: youtubeUrl });
            const brainStarted = Date.now();
            if (userTopic) console.log(`🎯 [PIPELINE] User topic focus: "${userTopic}"`);
            brainMoments = await brain.findBestMoments(timestampedTranscript, maxClips, userTopic);
            console.log(`⏱️  [PIPELINE] Moment picking took ${((Date.now() - brainStarted) / 1000).toFixed(1)}s`);
            brainResult = brainMoments.approvedSegments?.[0] || null;

            if (!brainResult) {
                const rejectedBest = brainMoments?.rejectedSegments?.[0];
                console.log(`[PIPELINE] No clip cleared the bar. Writing no_clip instead of rendering filler.`);
                const result = {
                    status: 'no_clip',
                    message: 'No strong viral moment passed the quality bar.',
                    best_rejected_score: rejectedBest?.virality_score || 0,
                    best_rejected_reason: rejectedBest?.hook_explanation || brainMoments?.error || 'No segments returned.',
                    rejected_segments: brainMoments?.rejectedSegments || []
                };
                fs.writeFileSync(path.join(DOWNLOADS_DIR, 'result.json'), JSON.stringify(result, null, 2));
                return;
            }
            console.log(`✂️  [PIPELINE] Slicing video to viral segment: ${brainResult.start_time}s - ${brainResult.end_time}s`);

            // --- EXECUTE THE SLICE (The Golden Rule) ---
            const tempVideoPath = path.join(WORK_DIR, `viral_temp_${Date.now()}.mp4`);
            console.log(`🗜️  Executing pre-render trim: ${brainResult.start_time}s to ${brainResult.end_time}s`);

            // Exact trim: video and audio timestamps both restart at zero.
            source.cut(brainResult.start_time, brainResult.end_time, tempVideoPath);
            fs.copyFileSync(tempVideoPath, INPUT_VIDEO);
            try { fs.unlinkSync(tempVideoPath); } catch (_) { }
            live.start('scout', `Found the moment: ${brainResult.virality_score}/100`, { title: sourceTitle || null, score: brainResult.virality_score, verdict: brainResult.hook_explanation || null });
            live.frame('scout', `${Math.round(brainResult.start_time)}s to ${Math.round(brainResult.end_time)}s`, INPUT_VIDEO, (brainResult.end_time - brainResult.start_time) * 0.4);

            // Slice and Shift Words (Math Fix for Sync)
            const clipStart = brainResult.start_time;
            const clipEnd = brainResult.end_time;

            finalWords = finalWords.filter(w => w.start < clipEnd && w.end > clipStart);
            finalWords = finalWords.map(w => ({
                ...w,
                start: Math.max(0, w.start - clipStart),
                end: w.end - clipStart
            }));
        } else if (!isPreview) {
            // No AI brain (agy not installed or not signed in): nothing can pick a moment from a long
            // video. Stop here instead of rendering an old input.mp4 under this video's captions.
            console.log(`🛑 [PIPELINE] ${sourceDuration.toFixed(0)}s source and no AI brain connected: can't pick a moment.`);
            const result = {
                status: 'no_clip',
                message: 'No AI brain connected, so no moment could be picked from this long video.',
                best_rejected_score: 0,
                best_rejected_reason: "The Antigravity CLI (agy) isn't installed or signed in. Install it, sign in, and run this again.",
                rejected_segments: []
            };
            fs.writeFileSync(path.join(DOWNLOADS_DIR, 'result.json'), JSON.stringify(result, null, 2));
            source.cleanup();
            return;
        } else if (isPreview) {
            console.log(`🧪 Preview Mode: Trimming first 30 seconds for analysis speed.`);
            const tempVideoPath = path.join(WORK_DIR, `preview_temp_${Date.now()}.mp4`);
            source.cut(0, 30, tempVideoPath);
            fs.copyFileSync(tempVideoPath, INPUT_VIDEO);
            try { fs.unlinkSync(tempVideoPath); } catch (_) { }
            finalWords = finalWords.filter(w => w.start < 30);
        }

        // Prepare a new transcript object for the renderer
        const filteredTranscript = {
            results: {
                channels: [{
                    alternatives: [{
                        words: finalWords
                    }]
                }]
            }
        };

        // Render the first approved clip, then any additional approved clips.
        const clipPath = await renderFullVideo(filteredTranscript, [], removeSilence, ratio, isPreview, quality, template, edit);
        const clips = [clipPath];
        const renderedSegments = [{
            start_seconds: brainResult?.start_time || 0,
            end_seconds: brainResult?.end_time || 0,
            virality_score: brainResult?.virality_score || 0,
            raw_score: brainResult?.raw_score || 0,
            weighted_score: brainResult?.weighted_score || 0,
            judge_score: brainResult?.judge_score || 0,
            approved: brainResult?.approved || false,
            hook: brainResult?.hook_explanation || "No hook identified.",
            why_viral: brainResult?.hook_explanation || "Strategic viral placement.",
            text_preview: brainResult?.text_preview || ""
        }];

        const extraSegments = (!isPreview && brainMoments?.approvedSegments?.length)
            ? brainMoments.approvedSegments.slice(1, maxClips)
            : [];

        for (let i = 0; i < extraSegments.length; i++) {
            const segment = extraSegments[i];
            const extraClipPath = await renderSelectedSegment(source, segment, transcript.results?.channels[0]?.alternatives[0]?.words || [], removeSilence, ratio, isPreview, i + 1, quality, template, edit);
            clips.push(extraClipPath);
            renderedSegments.push({
                start_seconds: segment.start_time,
                end_seconds: segment.end_time,
                virality_score: segment.virality_score,
                raw_score: segment.raw_score,
                weighted_score: segment.weighted_score,
                judge_score: segment.judge_score,
                approved: segment.approved,
                hook: segment.hook_explanation,
                why_viral: segment.hook_explanation,
                text_preview: segment.text_preview
            });
        }

        source.cleanup();

        // The boss's call on each clip. A killed one leaves your clips for .rejected/.
        const keptClips = [], keptSegments = [], killed = [];
        clips.forEach((file, i) => {
            const boss = bossOutcomes.get(file) || null;
            const segment = { ...renderedSegments[i], boss, title: boss?.title || '' };
            if (boss?.status === 'killed') {
                const dir = path.join(DOWNLOADS_DIR, '.rejected');
                fs.mkdirSync(dir, { recursive: true });
                const moved = path.join(dir, path.basename(file));
                fs.renameSync(file, moved);
                killed.push({ ...segment, file: moved });
            } else {
                keptClips.push(file);
                keptSegments.push(segment);
            }
        });
        if (!keptClips.length) {
            const result = {
                status: 'no_clip',
                whole_clip: wholeSource,
                killed: true,
                message: 'The boss killed it.',
                best_rejected_score: killed[0].virality_score || 0,
                best_rejected_reason: killed[0].boss.note,
                killed_segments: killed,
                rejected_segments: []
            };
            fs.writeFileSync(path.join(DOWNLOADS_DIR, 'result.json'), JSON.stringify(result, null, 2));
            return;
        }

        // Result structure - one or more approved clips
        const result = {
            status: 'success',
            clip: keptClips[0],                // Single clip path
            clip_path: keptClips[0],           // For clarity
            virality_score: brainResult?.virality_score || 0,
            hook_explanation: brainResult?.hook_explanation || "No hook identified.",
            segment_start: brainResult?.start_time || 0,
            segment_end: brainResult?.end_time || 0,
            clips: keptClips,
            segments: keptSegments,
            killed_segments: killed,
            rejected_segments: brainMoments?.rejectedSegments || []
        };
        const resultPath = path.join(DOWNLOADS_DIR, 'result.json');
        fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));

        console.log(`\n📋 Result JSON: ${resultPath}`);

    } catch (error) {
        source?.cleanup();
        console.error('❌ Pipeline failed:', error.message);
        const result = { status: 'error', error: error.message };
        const resultPath = path.join(DOWNLOADS_DIR, 'result.json');
        fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
        process.exit(1);
    }
}

main();
