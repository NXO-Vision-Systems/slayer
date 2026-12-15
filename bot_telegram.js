/**
 * ============================================================
 *  TELEGRAM BOT — The SaaS Slayer Interface
 * ============================================================
 *
 * A standalone Telegram bot that:
 *  1. Receives a YouTube link from a user
 *  2. Runs the full pipeline (download → transcribe → AI → render)
 *  3. Sends back the viral clips
 *
 * Environment Variables:
 *   TELEGRAM_BOT_TOKEN
 *   DEEPGRAM_API_KEY
 *   OPENAI_API_KEY
 *
 * Usage:
 *   node bot_telegram.js
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

// Load environment variables
require('dotenv').config();

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads', 'SaaS_Slayer_Clips');
const WORK_DIR = path.join(os.tmpdir(), 'slayer');
const RESULT_JSON = path.join(DOWNLOADS_DIR, 'result.json');

// Ensure directories exist
if (!fs.existsSync(DOWNLOADS_DIR)) {
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(WORK_DIR)) {
    fs.mkdirSync(WORK_DIR, { recursive: true });
}
const BASE_URL = `https://api.telegram.org/bot${BOT_TOKEN}`;

// User state store for callback queries
const userState = new Map();

if (!BOT_TOKEN) {
    console.error('❌ TELEGRAM_BOT_TOKEN not set');
    process.exit(1);
}

// ─── TELEGRAM API HELPERS ────────────────────────────────────
function telegramRequest(method, params = {}) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(params);
        const options = {
            hostname: 'api.telegram.org',
            path: `/bot${BOT_TOKEN}/${method}`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const result = JSON.parse(data);
                    if (!result.ok) {
                        console.error(`❌ Telegram API Error [${method}]:`, result.description);
                    }
                    resolve(result);
                } catch (e) {
                    reject(e);
                }
            });
        });

        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

function sendMessage(chatId, text) {
    return telegramRequest('sendMessage', {
        chat_id: chatId,
        text: text,
        parse_mode: 'Markdown',
    });
}

function sendVideo(chatId, videoPath, caption) {
    return new Promise((resolve, reject) => {
        // Ensure path is absolute
        const absolutePath = path.isAbsolute(videoPath) ? videoPath : path.join(DOWNLOADS_DIR, videoPath);

        if (!fs.existsSync(absolutePath)) {
            reject(new Error(`Video file not found: ${absolutePath}`));
            return;
        }

        console.log(`📤 Sending video: ${absolutePath}`);
        const boundary = '----FormBoundary' + Date.now();
        const videoBuffer = fs.readFileSync(absolutePath);
        const fileName = path.basename(absolutePath);

        let body = '';
        body += `--${boundary}\r\n`;
        body += `Content-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`;
        body += `--${boundary}\r\n`;
        body += `Content-Disposition: form-data; name="caption"\r\n\r\n${caption || ''}\r\n`;
        body += `--${boundary}\r\n`;
        body += `Content-Disposition: form-data; name="video"; filename="${fileName}"\r\n`;
        body += `Content-Type: video/mp4\r\n\r\n`;

        const bodyStart = Buffer.from(body, 'utf-8');
        const bodyEnd = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
        const fullBody = Buffer.concat([bodyStart, videoBuffer, bodyEnd]);

        const options = {
            hostname: 'api.telegram.org',
            path: `/bot${BOT_TOKEN}/sendVideo`,
            method: 'POST',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': fullBody.length,
            },
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(e);
                }
            });
        });

        req.on('error', reject);
        req.write(fullBody);
        req.end();
    });
}

// ─── URL DETECTION ──────────────────────────────────────────
function isYoutubeUrl(text) {
    const patterns = [
        /youtube\.com\/watch\?v=/i,
        /youtu\.be\//i,
        /youtube\.com\/shorts\//i,
        /youtube\.com\/live\//i,
    ];
    return patterns.some(p => p.test(text));
}

// ─── DOWNLOAD FILE FROM TELEGRAM ────────────────────────────
async function downloadFile(fileId, destPath) {
    // Get file path from Telegram
    const fileInfo = await telegramRequest('getFile', { file_id: fileId });
    if (!fileInfo.ok) throw new Error('Could not get file info');

    const filePath = fileInfo.result.file_path;
    const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;

    // Download file
    return new Promise((resolve, reject) => {
        https.get(fileUrl, (res) => {
            const file = fs.createWriteStream(destPath);
            res.pipe(file);
            file.on('finish', () => {
                file.close();
                resolve(destPath);
            });
            file.on('error', reject);
        }).on('error', reject);
    });
}

// ─── PROCESS MESSAGE ────────────────────────────────────────
async function processMessage(message) {
    const chatId = message.chat.id;
    const text = (message.text || '').trim();
    const username = message.from.first_name || 'User';

    // Check if user already has an active job
    const existingState = userState.get(chatId);
    if (existingState && existingState.rendering) {
        await sendMessage(chatId,
            `⏳ *Please wait...*\n\n` +
            `You already have a clip being processed.\n` +
            `Send another link after this one finishes.`
        );
        return;
    }

    // Prevent duplicate processing of same message (guard against double-clicks/network retries)
    const msgId = message.message_id;
    if (userState.has(`processing_${msgId}`)) {
        console.log(`[SKIP] Message ${msgId} already being processed (duplicate guard)`);
        return;
    }
    userState.set(`processing_${msgId}`, true);
    setTimeout(() => userState.delete(`processing_${msgId}`), 30000);

    // Debug: Log what we received
    console.log('Received message:', {
        chatId: chatId,
        text: text,
        hasVideo: !!message.video,
        hasDocument: !!message.document,
        type: message.video ? 'video' : (message.document ? 'document' : 'text')
    });

    // Handle video upload (Twitch clip editing)
    if (message.video || message.document) {
        console.log('📹 Video upload detected!');
        console.log('Video object:', JSON.stringify(message.video || message.document, null, 2));

        let video = message.video;
        let isDocument = false;

        // If it's a document, check if it's a video file
        if (!video && message.document) {
            const doc = message.document;
            const mimeType = doc.mime_type || '';
            const fileName = doc.file_name || '';

            if (mimeType.startsWith('video/') || fileName.match(/\.(mp4|mov|avi|mkv|webm)$/i)) {
                video = doc;
                isDocument = true;
                console.log('Document is a video file');
            } else {
                console.log('Document is not a video:', mimeType, fileName);
                await sendMessage(chatId, '❌ Please upload a video file (MP4, MOV, AVI, etc.)');
                return;
            }
        }

        if (!video) {
            console.log('No video object found');
            return;
        }

        // Check file size (max 50MB for Telegram)
        if (video.file_size > 50 * 1024 * 1024) {
            await sendMessage(chatId, '❌ File too large. Max 50MB.');
            return;
        }

        try {
            // Check if already processing
            if (userState.get(chatId)?.rendering) {
                await sendMessage(chatId, `⏳ *Please wait...*\nYou already have a clip being processed.`);
                return;
            }

            // Store state for callback query (Local Upload Mode)
            userState.set(chatId, { localVideo: video, message });

            await telegramRequest('sendMessage', {
                chat_id: chatId,
                text: `⏳ *Video Received!*\n\n` +
                    `📐 Size: \`${(video.file_size / 1024 / 1024).toFixed(1)}MB\`\n` +
                    `⏱️ Duration: \`${video.duration}s\`\n\n` +
                    `🚀 Choose a layout mode to begin processing:`,
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '📱 Smart Auto-Crop (9:16)', callback_data: 'format:9:16' }
                        ],
                        [
                            { text: '🖼️ Blurred Fill (9:16)', callback_data: 'format:9:16_blur' }
                        ],
                        [
                            { text: '🎮 Gaming Split (Facecam)', callback_data: 'format:9:16_gaming' }
                        ]
                    ]
                },
                parse_mode: 'Markdown'
            });
            console.log('✅ Video upload menu sent');
            return;
        } catch (err) {
            console.error('❌ Video upload failed:', err);
            await sendMessage(chatId, `❌ *Upload failed:* ${err.message}`);
            return;
        }
    }

    // /start command
    if (text === '/start') {
        await sendMessage(chatId,
            `🕵️ *SaaS Slayer Engine*\n\n` +
            `Welcome, ${username}. I am your automated viral clip printer.\n\n` +
            `*HOW TO USE ME:*\n\n` +
            `📺 *YouTube Mode:*\n` +
            `Send a YouTube link. I'll find the viral moment and create a TikTok-ready clip (9:16).\n\n` +
            `📹 *Upload Mode:*\n` +
            `Upload a video file directly. I'll auto-crop to 9:16 and add captions.\n\n` +
            `*Try it now! Paste a YouTube link to get started.*`
        );
        return;
    }

    // /test command - Run diagnostics without using API credits
    if (text === '/test') {
        await sendMessage(chatId, `🧪 *Running diagnostics...*\nThis won't use any API credits.`);

        const checks = [];

        // Check 1: yt-dlp
        try {
            const ytdlp = require('child_process').execSync('yt-dlp --version', { encoding: 'utf-8', timeout: 5000 }).trim();
            checks.push(`✅ yt-dlp: ${ytdlp}`);
        } catch (e) {
            checks.push(`❌ yt-dlp: NOT INSTALLED`);
        }

        // Check 2: FFmpeg
        try {
            const ffmpeg = require('child_process').execSync('ffmpeg -version', { encoding: 'utf-8', timeout: 5000 }).split('\n')[0];
            checks.push(`✅ FFmpeg: ${ffmpeg.split(' ')[2]}`);
        } catch (e) {
            checks.push(`❌ FFmpeg: NOT INSTALLED`);
        }

        // Check 3: Downloads folder
        if (fs.existsSync(DOWNLOADS_DIR)) {
            checks.push(`✅ Downloads folder: ${DOWNLOADS_DIR}`);
        } else {
            checks.push(`❌ Downloads folder: NOT FOUND`);
        }

        // Check 4: Environment variables
        if (process.env.DEEPGRAM_API_KEY) checks.push(`✅ Deepgram API Key: SET`);
        else checks.push(`❌ Deepgram API Key: MISSING`);

        if (process.env.OPENAI_API_KEY) checks.push(`✅ OpenAI API Key: SET`);
        else checks.push(`❌ OpenAI API Key: MISSING`);

        // Check 5: Write test
        try {
            const testFile = path.join(DOWNLOADS_DIR, 'test.txt');
            fs.writeFileSync(testFile, 'test');
            fs.unlinkSync(testFile);
            checks.push(`✅ Write permissions: OK`);
        } catch (e) {
            checks.push(`❌ Write permissions: FAILED`);
        }

        await sendMessage(chatId, `*Diagnostics Results:*\n\n${checks.join('\n')}`);
        return;
    }

    // /debug command - Show system info
    if (text === '/debug') {
        const info = [
            `*System Info:*`,
            `Node version: ${process.version}`,
            `Platform: ${process.platform}`,
            `Downloads dir: \`${DOWNLOADS_DIR}\``,
            `Temp dir: \`${require('os').tmpdir()}\``,
            `Working dir: \`${__dirname}\``,
            ``,
            `*To test captions without API costs:*`,
            `Run: \`node test_subtitles.js\``,
        ];
        await sendMessage(chatId, info.join('\n'));
        return;
    }

    // /upload command - Explicitly ask for video
    if (text.startsWith('/upload')) {
        const parts = text.split(' ');
        const template = parts[1] || 'hormozi';
        await sendMessage(chatId,
            `📹 *Upload Mode* (Style: ${template})\n\n` +
            `Tap the attachment button (📎) and select:\n` +
            `• *Gallery* → Choose a video\n` +
            `• *File* → Select video file\n\n` +
            `Max size: 50MB\n` +
            `Supported: MP4, MOV, AVI\n\n` +
            `I'll remove silence and add captions!`
        );

        // We can't easily pass template state to the next upload without a database,
        // so if they just upload a video, it defaults to hormozi unless they specify it in the caption.
        return;
    }

    // Check for YouTube URL
    if (!isYoutubeUrl(text)) {
        // If they already sent a link and haven't started rendering, treat this
        // text as a TOPIC to focus the clip search on.
        const pending = userState.get(chatId);
        if (pending && (pending.url || pending.localVideo) && !pending.rendering && text.length > 1) {
            pending.topic = text.trim();
            await sendMessage(chatId,
                `🎯 *Focus set:* "${pending.topic}"\n\n` +
                `I'll hunt for clips about that. Now pick a format above 👆 (or send a different topic to change it).`
            );
            return;
        }
        await sendMessage(chatId,
            `❌ That doesn't look like a YouTube link.\n\nSend me a valid YouTube URL.`
        );
        return;
    }

    // --- YOUTUBE LINK: ask which layout mode (so Gaming Split is reachable) ---
    const parts = text.split(' ');
    const url = parts.find(p => isYoutubeUrl(p)) || text;
    const potentialTemplate = parts.find(p => p !== url)?.toLowerCase() || 'hormozi';
    const template = ['hormozi', 'beast', 'minimalist', 'kimi'].includes(potentialTemplate) ? potentialTemplate : 'hormozi';

    // Store the URL so the format buttons know what to process
    userState.set(chatId, { url, template });

    await telegramRequest('sendMessage', {
        chat_id: chatId,
        text: `🎬 *YouTube link received!*\n\n` +
            `🎨 Style: \`${template}\`\n\n` +
            `💬 *Optional:* reply with a topic to focus on (e.g. _"where George gets exposed"_), or just pick a format below for auto-detect.\n\n` +
            `🚀 Choose a layout mode:`,
        reply_markup: {
            inline_keyboard: [
                [{ text: '📱 Smart Auto-Crop (9:16)', callback_data: 'format:9:16' }],
                [{ text: '🖼️ Blurred Fill (9:16)', callback_data: 'format:9:16_blur' }],
                [{ text: '🎮 Gaming Split (Facecam)', callback_data: 'format:9:16_gaming' }]
            ]
        },
        parse_mode: 'Markdown'
    });
}


// ─── CALLBACK QUERY HANDLER ────────
async function handleCallbackQuery(callbackQuery) {
    const chatId = callbackQuery.message.chat.id;
    const data = callbackQuery.data;

    // Deduplicate callback queries by ID
    if (!markUpdateProcessed(`cb_${callbackQuery.id}`)) return;

    // Acknowledge the callback immediately to Telegram
    await telegramRequest('answerCallbackQuery', { callback_query_id: callbackQuery.id });

    const state = userState.get(chatId);
    if (!state) return;

    if (state.rendering) {
        await telegramRequest('answerCallbackQuery', {
            callback_query_id: callbackQuery.id,
            text: "⚠️ A render is already in progress. Please wait.",
            show_alert: true
        });
        return;
    }

    // STEP 1 — Format selected -> store it and ask HOW MANY clips
    if (data === 'format:9:16' || data === 'format:9:16_blur' || data === 'format:9:16_gaming') {
        const messageId = callbackQuery.message.message_id;
        const actualRatio = data.replace('format:', '');
        const formatName = actualRatio === '9:16' ? 'Smart Auto-Crop (9:16)'
            : actualRatio === '9:16_gaming' ? 'Gaming Split (Facecam)'
            : 'Blurred Fill (9:16)';

        state.ratio = actualRatio;

        await telegramRequest('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: `✅ *Format:* ${formatName}\n\n🎞 *Choose output quality:*`,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '✨ 1080p - Best quality', callback_data: 'quality:1080' }],
                    [{ text: '⚡ 720p - Faster render', callback_data: 'quality:720' }]
                ]
            }
        });
        return;
    }

    // STEP 2 - Quality selected -> ask how many clips
    if (data === 'quality:1080' || data === 'quality:720') {
        const messageId = callbackQuery.message.message_id;
        state.quality = parseInt(data.replace('quality:', ''), 10);

        await telegramRequest('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: `✅ *Quality:* ${state.quality}p\n\n🎯 *How many clips should I look for?*\n_(I only ship clips that clear the quality bar, so you may get fewer.)_`,
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🎯 Just the best (1)', callback_data: 'count:1' }],
                    [{ text: '🔥 Up to 5', callback_data: 'count:5' }],
                    [{ text: '📦 Up to 10 (slow, ~10+ min)', callback_data: 'count:10' }]
                ]
            }
        });
        return;
    }

    // STEP 3 - Clip count selected -> run the pipeline
    if (data.startsWith('count:')) {
        const messageId = callbackQuery.message.message_id;
        const maxClips = parseInt(data.replace('count:', ''), 10) || 1;
        const actualRatio = state.ratio || '9:16';
        const template = state.template || 'hormozi';
        const quality = state.quality || 1080;

        await telegramRequest('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: `🚀 *Starting...*\nLooking for up to *${maxClips}* clip${maxClips === 1 ? '' : 's'} that clear the bar.`,
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [] }
        });

        state.rendering = true;

        // YouTube link (state.url) vs uploaded file (state.localVideo)
        const isLocal = !state.url;
        const source = state.url || state.localVideo;
        const topic = state.topic || '';

        runPipeline(chatId, source, template, actualRatio, false, isLocal, maxClips, topic, quality)
            .then(() => userState.delete(chatId))
            .catch(err => {
                userState.delete(chatId);
                console.error(`Pipeline Error for ${chatId}:`, err);
                sendMessage(chatId, `❌ *Error:* ${err.message}`);
            });
    }
}

// ─── RUN PIPELINE HELPER ─────────────────────────────────────
async function runPipeline(chatId, source, template, ratio = '9:16', isPreview = false, isLocal = false, maxClips = 1, topic = '', quality = 1080) {
    const startTime = Date.now();   // for processing-time report
    const sourceLabel = isLocal ? 'Uploaded File' : source;
    const statusText = isPreview
        ? `🎬 *Preview Mode* (3 seconds)\n📐 Frame: ${ratio}`
        : `⚙️ *Full Render Mode*\n📐 Format: ${ratio}\n🎨 Style: ${template}`;

    const statusMsg = await sendMessage(chatId, statusText);
    const statusMsgId = statusMsg.result?.message_id;

    // Throttle Telegram updates to avoid rate limiting (max 1 per 5 seconds)
    let lastUpdateTime = 0;
    let lastMessage = '';
    const updateStatus = async (text) => {
        const now = Date.now();
        // Only throttle if it's the exact same message spamming (e.g., download progress)
        // If it's a completely new status update, push it through and reset timer
        if (text === lastMessage && now - lastUpdateTime < 5000) return;
        lastUpdateTime = now;
        lastMessage = text;

        try {
            await telegramRequest('editMessageText', {
                chat_id: chatId,
                message_id: statusMsgId,
                text: `${statusText}\n\n${text}`,
                parse_mode: 'Markdown'
            });
        } catch (e) { }
    };

    try {
        // If local, source is a video object from Telegram
        let inputVideo = '';
        if (isLocal) {
            updateStatus('📥 Downloading your video...');
            inputVideo = path.join(WORK_DIR, `upload_${Date.now()}.mp4`);
            await downloadFile(source.file_id || source, inputVideo);
        }

        await new Promise((resolve, reject) => {
            const pipelineScript = path.join(__dirname, 'pipeline.js');
            const pipelineArgs = [
                pipelineScript,
                isLocal ? '--local' : source,
            ];

            if (isLocal) pipelineArgs.push(inputVideo);

            pipelineArgs.push('--template', template, '--ratio', ratio, '--quality', String(quality), '--remove-silence', '--clips', String(maxClips));
            if (topic && topic.trim()) pipelineArgs.push('--topic', topic.trim());

            if (isPreview) pipelineArgs.push('--preview');

            const pipeline = spawn('node', pipelineArgs, {
                env: { ...process.env },
                // Stream stdout live to terminal — DO NOT pipe to memory (buffer-suicide bug)
                // stderr piped as a small rolling window only for error messages
                stdio: ['inherit', 'pipe', 'pipe'],
            });

            // Rolling stderr window — 5KB max, just enough for real error messages
            const errChunks = [];
            let errSize = 0;
            const MAX_ERR = 5 * 1024;

            pipeline.stdout.on('data', (data) => {
                const line = data.toString();
                // Stream to console (not stored)
                process.stdout.write('[Pipeline] ' + line);

                // Update Telegram status based on key phrases (throttled internally)
                if (line.includes('Downloaded') || line.includes('100%')) updateStatus('📥 Download complete...');
                else if (line.includes('Transcribing')) updateStatus('🎙️ Transcribing...');
                else if (line.includes('viral moment') || line.includes('Analysis complete')) updateStatus('🧠 Analysis complete. Prepping render...');
                else if (line.includes('Rendering clip')) updateStatus('🎬 Rendering captions (This can take 2-8 minutes depending on length)...');
                else if (line.includes('Remotion render complete')) updateStatus('✅ Render complete!');
                // Don't update on every frame - only on major milestones
            });

            pipeline.stderr.on('data', (data) => {
                // Print to console in real-time so we can debug
                process.stderr.write(data);
                errSize += data.length;
                errChunks.push(data);
                while (errSize > MAX_ERR && errChunks.length > 0) {
                    errSize -= errChunks.shift().length;
                }
            });

            // Multi-clip Smart Auto-Crop runs a separate CPU reframe per clip.
            // Scale the safety timeout with the requested count so healthy jobs
            // are not killed midway through later clips.
            const timeoutMinutes = Math.min(45, Math.max(20, 15 + (maxClips * 3)));
            const timer = setTimeout(() => {
                pipeline.kill('SIGTERM');
                reject(new Error(`Pipeline timed out after ${timeoutMinutes} minutes`));
            }, timeoutMinutes * 60 * 1000);

            pipeline.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) return resolve();
                const errText = Buffer.concat(errChunks).toString().trim();
                reject(new Error(`Failed (code ${code}). ${errText.slice(-300)}`));
            });

            pipeline.on('error', (err) => {
                clearTimeout(timer);
                reject(new Error(`Spawn Error: ${err.message}`));
            });
        });

        if (!fs.existsSync(RESULT_JSON)) throw new Error('Result file not found');
        const result = JSON.parse(fs.readFileSync(RESULT_JSON, 'utf-8'));

        if (result.status === 'no_clip') {
            const score = result.best_rejected_score || 0;
            await updateStatus(`No strong viral moment found.`);
            await sendMessage(chatId,
                `*No strong viral clip found.*\n\n` +
                `Best rejected candidate scored ${score}/100, so I did not render filler as a fake viral clip.`
            );
            return;
        }

        await updateStatus(`✅ Render complete! Delivery incoming...`);

        const clips = result.clips?.length ? result.clips : [result.clip].filter(Boolean);
        const segments = result.segments || [];
        // Processing time (e.g. "1m 47s")
        const elapsedSec = Math.round((Date.now() - startTime) / 1000);
        const elapsedStr = elapsedSec >= 60
            ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`
            : `${elapsedSec}s`;

        for (let i = 0; i < clips.length; i++) {
            const clipPath = clips[i];
            const segment = segments[i] || segments[0];
            const score = segment?.virality_score || 0;

            let caption = `\u{1F525} *Viral Clip ${i + 1}/${clips.length}* (Score: ${score}/100)\n\n` +
                `*Hook:* ${segment?.hook || 'n/a'}`;
            caption += `\n\n⏱️ Processed in ${elapsedStr}`;

            await sendVideo(chatId, clipPath, caption);
        }

        const doneMsg = `\u{1F389} *Done!* Sent ${clips.length} approved clip${clips.length === 1 ? '' : 's'}.\n\u{23F1}\u{FE0F} Took ${elapsedStr}`;
        await sendMessage(chatId, doneMsg);

    } catch (error) {
        console.error('Pipeline error:', error);
        // Escape markdown characters in error message
        const safeError = error.message.replace(/[_*\[\]()~`>#+={}|.!-]/g, '\\$&');
        await sendMessage(chatId, `❌ *Pipeline Failed:* ${safeError}`);
    }
}

// ─── POLLING LOOP ───────────────────────────────────────────
// Persist offset to survive container restarts
const OFFSET_FILE = path.join(WORK_DIR, 'bot_offset.txt');
const PROCESSED_MSG_FILE = path.join(WORK_DIR, 'bot_processed.txt');
let offset = fs.existsSync(OFFSET_FILE) ? parseInt(fs.readFileSync(OFFSET_FILE, 'utf-8')) || 0 : 0;
let pollCount = 0;

// Load processed message IDs from file
const processedMessages = new Set(
    fs.existsSync(PROCESSED_MSG_FILE)
        ? fs.readFileSync(PROCESSED_MSG_FILE, 'utf-8').split('\n').filter(id => id)
        : []
);

function saveOffset(newOffset) {
    try {
        fs.writeFileSync(OFFSET_FILE, String(newOffset));
    } catch (e) {
        // Ignore write errors
    }
}

function markUpdateProcessed(updateId) {
    if (processedMessages.has(String(updateId))) return false;
    processedMessages.add(String(updateId));
    // Persist to file (keep last 1000 IDs to prevent file bloat)
    const ids = Array.from(processedMessages).slice(-1000);
    try {
        fs.writeFileSync(PROCESSED_MSG_FILE, ids.join('\n'));
    } catch (e) { }
    return true;
}

async function poll() {
    try {
        pollCount++;
        console.log(`[Poll #${pollCount}] Requesting updates (offset: ${offset})...`);

        const response = await telegramRequest('getUpdates', {
            offset: offset,
            timeout: 30,
        });

        if (response.ok) {
            if (response.result.length > 0) {
                console.log(`📡 Received ${response.result.length} updates`);
            }
            for (const update of response.result) {
                offset = update.update_id + 1;
                saveOffset(offset);

                if (update.callback_query) {
                    // Non-blocking callback handling
                    handleCallbackQuery(update.callback_query).catch(err =>
                        console.error('handleCallbackQuery error:', err)
                    );
                    continue;
                }

                if (update.message) {
                    const msgId = update.message.message_id;
                    if (!markUpdateProcessed(msgId)) {
                        console.log(`[SKIP] Message ${msgId} already processed`);
                        continue;
                    }
                    console.log(`[PROCESS] Message ${msgId} from chat ${update.message.chat.id}`);
                    processMessage(update.message).catch(err => console.error('processMessage error:', err));
                }
            }
        }
    } catch (e) {
        console.error('Polling error:', e.message);
    }
    setTimeout(poll, 1000);
}

// ─── START ──────────────────────────────────────────────────
console.log('🤖 SaaS Slayer Telegram Bot is running...');
console.log('   Waiting for YouTube links and format choices...');
poll();
