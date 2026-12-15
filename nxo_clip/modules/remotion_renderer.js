/**
 * 🎬 REMOTION RENDERER
 *
 * Bridges the pipeline's Deepgram transcript data into the
 * Remotion TikTok template for high-quality subtitle rendering.
 *
 * Flow:
 *  1. Convert Deepgram word-level data → @remotion/captions JSON format
 *  2. Write the clipped video + captions JSON into remotion_tiktok/public/
 *  3. Run `npx remotion render` via CLI to produce the final MP4
 */

const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const { generateJumpcuts } = require('./jumpcutter');

/**
 * Get video dimensions using ffprobe
 */
function getVideoDimensions(videoPath) {
    try {
        const result = execSync(
            `ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 "${videoPath}"`,
            { encoding: 'utf-8', timeout: 10000 }
        ).trim();
        const [width, height] = result.split('x').map(Number);
        return { width: width || 1920, height: height || 1080 };
    } catch (e) {
        console.error('⚠️ Failed to get video dimensions, using defaults:', e.message);
        return { width: 1920, height: 1080 };
    }
}

// Absolute path to the remotion_tiktok project
const REMOTION_DIR = path.join(__dirname, '..', '..', 'remotion_tiktok');
const REMOTION_PUBLIC = path.join(REMOTION_DIR, 'public');

/**
 * Convert Deepgram word array to the @remotion/captions Caption[] format.
 *
 * Deepgram word object: { word, start, end, confidence, punctuated_word }
 * Remotion Caption:     { text, startMs, endMs, timestampMs, confidence }
 */
function deepgramToRemotionCaptions(words) {
    return words.map((w) => ({
        text: (w.punctuated_word || w.word) + ' ',
        startMs: Math.round(w.start * 1000),
        endMs: Math.round(w.end * 1000),
        timestampMs: Math.round(w.start * 1000),
        confidence: w.confidence ?? 1,
    }));
}

/**
 * Render a clip using the Remotion TikTok template.
 *
 * @param {object} segmentWords  - Deepgram word objects for this segment (already offset to 0)
 * @param {string} rawClipPath   - Path to the pre-cut raw clip MP4 (FFmpeg trimmed, no subtitles)
 * @param {string} outputPath    - Where to save the final rendered MP4
 * @param {number} clipIndex     - Used to name temp files
 */
async function renderWithRemotion(segmentWords, rawClipPath, outputPath, clipIndex, aiHighlights = [], trackingJsonPath = null, removeSilence = true, ratio = '9:16', isPreview = false) {
    console.log(`🎞️  Remotion: Rendering clip ${clipIndex + 1}... (Ratio: ${ratio}, Preview: ${isPreview})`);

    // 1. Build captions JSON (and remove silence if requested)
    const rawCaptions = deepgramToRemotionCaptions(segmentWords);
    let jumpcutData;

    if (removeSilence) {
        console.log(`✂️  Silence Removal enabled. Filtering pauses...`);
        jumpcutData = generateJumpcuts(rawCaptions, 400, 150);
    } else {
        console.log(`⏩  Silence Removal bypassed (Manual Upload Mode).`);
        // Calculate total duration from last word endMs
        const totalDurationMs = rawCaptions.length > 0 ? rawCaptions[rawCaptions.length - 1].endMs + 500 : 0;
        jumpcutData = {
            newWords: rawCaptions,
            segments: [{ originalStartMs: 0, originalEndMs: totalDurationMs, durationMs: totalDurationMs }],
            totalDurationMs: totalDurationMs
        };
    }

    // 2. Copy the raw MP4 into remotion_tiktok/public/ with a unique name
    const clipName = `clip_${clipIndex}_${Date.now()}.mp4`;
    const publicClipPath = path.join(REMOTION_PUBLIC, clipName);

    fs.copyFileSync(rawClipPath, publicClipPath);

    // Check if video is already cropped (Smart Crop mode)
    const isPreCropped = !trackingJsonPath;

    if (isPreCropped) {
        console.log(`   ✅ Smart Crop mode: Video already ${ratio}, no transforms needed`);
    }

    // Calculate dimensions based on ratio
    let width = 1080;
    let height = 1920;

    if (ratio === '1:1') {
        width = 1080;
        height = 1080;
    } else if (ratio === '16:9') {
        width = 1920;
        height = 1080;
    }

    // 3. Write props to a temp file (safer than CLI args for large JSON)
    const propsPath = path.join(REMOTION_DIR, `input-props-${clipIndex}-${Date.now()}.json`);
    const propsData = {
        src: clipName,
        captions: jumpcutData.newWords,
        segments: jumpcutData.segments,
        totalDurationMs: jumpcutData.totalDurationMs,
        fontSizeMultiplier: 1.5,
        aiHighlights: aiHighlights,
        isPreCropped: isPreCropped,  // Tell Remotion: no transforms needed
        width: width,
        height: height,
        ratio: ratio  // Pass ratio for blur background mode
    };
    fs.writeFileSync(propsPath, JSON.stringify(propsData));

    console.log(`   📂 Clip copied to: ${publicClipPath}`);
    console.log(`   📝 Props written to: ${propsPath}`);

    // 4. Invoke Remotion CLI to render using npx (cross-platform)
    const isWindows = process.platform === 'win32';
    const remotionCmd = isWindows ? 'npx.cmd' : 'npx';
    const args = [
        'remotion',
        'render',
        'CaptionedVideo',
        `--props=${propsPath}`,
        '--codec=h264',
        '--video-bitrate=5M',
        '--concurrency=1',
        '--gl=angle',
        '--ignore-certificate-errors',
        '--log=error',  // ← Silences thousands of FFmpeg encoding stat lines
    ];

    // Safety check: Don't let Remotion try to render a multi-hour video
    const durationSeconds = jumpcutData.totalDurationMs / 1000;
    if (durationSeconds > 120 && !isPreview) {
        throw new Error(`Video too long for Remotion (${Math.round(durationSeconds)}s). Max 120s. Pipeline should have trimmed this first.`);
    }

    // Add preview frame limit if in preview mode
    if (isPreview) {
        console.log('   🧪 Preview mode: Limiting render to first 90 frames (3s)');
        args.push('--frames=0-90');
    }

    args.push(outputPath);

    console.log(`   🚀 Running: ${remotionCmd} ${args.join(' ')}`);

    try {
        // ──────────────────────────────────────────────────────────────────────
        // ASYNC SPAWN — The Buffer-Suicide Fix
        // ──────────────────────────────────────────────────────────────────────
        // Root cause of "exit code null" after 8 minutes:
        //   spawnSync() with stdio:'pipe' stores ALL stdout+stderr in RAM.
        //   Remotion spawns FFmpeg which produces thousands of log lines.
        //   After ~8 minutes the Node.js hidden buffer limit was hit and
        //   Node itself killed the child process, returning exit code null.
        //
        // Fix: Use async spawn() so stdout streams live to your terminal
        //   (no RAM storage), and only a tiny rolling window of stderr is kept
        //   in memory purely for error reporting.
        // ──────────────────────────────────────────────────────────────────────
        await new Promise((resolve, reject) => {
            const child = spawn(remotionCmd, args, {
                cwd: REMOTION_DIR,
                // stdout → inherit = streams directly to terminal, zero buffering
                // stderr → pipe   = we keep a tiny rolling window for error msgs
                stdio: ['inherit', 'inherit', 'pipe'],
                shell: isWindows,
            });

            // Rolling 2KB stderr window — plenty for any real error message
            const stderrChunks = [];
            let stderrSize = 0;
            const MAX_STDERR = 2 * 1024; // 2KB

            child.stderr.on('data', (chunk) => {
                // Print errors in real-time so we can see them in docker logs
                process.stderr.write(chunk);
                stderrSize += chunk.length;
                stderrChunks.push(chunk);
                // Trim oldest chunks once we exceed the rolling window
                while (stderrSize > MAX_STDERR && stderrChunks.length > 0) {
                    stderrSize -= stderrChunks.shift().length;
                }
            });

            // Hard timeout in case Remotion hangs
            const timeoutMs = isPreview ? 120000 : 600000; // 2 min / 10 min
            const timer = setTimeout(() => {
                child.kill('SIGTERM');
                reject(new Error(`Remotion timed out after ${timeoutMs / 1000}s`));
            }, timeoutMs);

            child.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) return resolve();

                const stderrText = Buffer.concat(stderrChunks).toString().trim();
                let msg;
                if (code === null) {
                    msg = 'Remotion was killed by an OS signal (SIGKILL). Possible OOM or disk full.';
                } else if (stderrText.toLowerCase().includes('out of memory')) {
                    msg = 'Chrome ran out of memory during Remotion render.';
                } else {
                    msg = `Remotion exited with code ${code}`;
                }
                reject(new Error(`${msg}\n${stderrText.slice(-800)}`));
            });

            child.on('error', (err) => {
                clearTimeout(timer);
                reject(new Error(`Failed to launch Remotion process: ${err.message}`));
            });
        });

        console.log(`   ✅ Remotion render complete: ${outputPath}`);
    } finally {
        // Clean up temp files regardless of success or failure
        try { fs.unlinkSync(publicClipPath); } catch (_) { }
        try { fs.unlinkSync(propsPath); } catch (_) { }
    }

    return outputPath;
}

module.exports = { renderWithRemotion, deepgramToRemotionCaptions };
