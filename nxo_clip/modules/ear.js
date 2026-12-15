/**
 * 👂 THE EAR (Audio Intelligence Module) — AssemblyAI Edition
 * 
 * Purpose: Superhuman hearing for NXO-Clip.
 * Tech: AssemblyAI (like SupoClip)
 * Capabilities: 
 *  - Speech-to-Text with word-level timestamps
 *  - High accuracy for short-form content
 *  - No API key issues (uses ASSEMBLY_AI_API_KEY)
 */

const fs = require('fs');
const { execSync } = require('child_process');

class Ear {
    constructor(apiKey) {
        if (!apiKey) throw new Error("EAR_ERROR: AssemblyAI API Key missing.");
        this.apiKey = apiKey;
    }

    /**
     * Extracts audio from video using FFmpeg
     */
    extractAudio(videoPath, outputPath) {
        console.log(`👂 [EAR] Extracting audio from video...`);
        try {
            // 16kHz Mono WAV for AssemblyAI
            execSync(
                `ffmpeg -y -i "${videoPath}" -ar 16000 -ac 1 -c:a pcm_s16le "${outputPath}"`,
                { stdio: 'ignore', timeout: 60000 }
            );
            return outputPath;
        } catch (e) {
            throw new Error(`EAR_ERROR: Audio extraction failed. ${e.message}`);
        }
    }

    /**
     * Transcribes audio using AssemblyAI
     */
    async listen(audioPath) {
        console.log(`👂 [EAR] Listening with AssemblyAI...`);

        // Upload audio file
        const uploadUrl = await this.uploadFile(audioPath);
        console.log(`   ✅ Audio uploaded: ${uploadUrl.substring(0, 50)}...`);

        // Start transcription
        const transcriptId = await this.startTranscription(uploadUrl);
        console.log(`   📝 Transcription started: ${transcriptId}`);

        // Poll for completion
        const result = await this.pollForResult(transcriptId);
        console.log(`   ✅ AssemblyAI Transcription complete. (${result.words?.length || 0} words)`);

        return this.formatResult(result);
    }

    async uploadFile(filePath) {
        const audioData = fs.readFileSync(filePath);
        
        return new Promise((resolve, reject) => {
            const https = require('https');
            
            const options = {
                hostname: 'api.assemblyai.com',
                path: '/v2/upload',
                method: 'POST',
                headers: {
                    'Authorization': this.apiKey,
                    'Content-Type': 'application/octet-stream',
                },
            };

            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data);
                        if (json.upload_url) {
                            resolve(json.upload_url);
                        } else {
                            reject(new Error(`Upload failed: ${data}`));
                        }
                    } catch (e) {
                        reject(new Error(`Parse error: ${e.message}`));
                    }
                });
            });

            req.on('error', reject);
            req.write(audioData);
            req.end();
        });
    }

    async startTranscription(audioUrl) {
        return new Promise((resolve, reject) => {
            const https = require('https');
            
            const data = JSON.stringify({
                audio_url: audioUrl,
                speaker_labels: false,
                punctuate: true,
                format_text: true,
                speech_models: ["universal-2"]
            });

            const options = {
                hostname: 'api.assemblyai.com',
                path: '/v2/transcript',
                method: 'POST',
                headers: {
                    'Authorization': this.apiKey,
                    'Content-Type': 'application/json',
                },
            };

            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data);
                        if (json.id) {
                            resolve(json.id);
                        } else {
                            reject(new Error(`Transcription start failed: ${data}`));
                        }
                    } catch (e) {
                        reject(new Error(`Parse error: ${e.message}`));
                    }
                });
            });

            req.on('error', reject);
            req.write(data);
            req.end();
        });
    }

    async pollForResult(transcriptId) {
        const https = require('https');
        
        return new Promise((resolve, reject) => {
            const check = () => {
                const options = {
                    hostname: 'api.assemblyai.com',
                    path: `/v2/transcript/${transcriptId}`,
                    method: 'GET',
                    headers: {
                        'Authorization': this.apiKey,
                    },
                };

                const req = https.request(options, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        try {
                            const json = JSON.parse(data);
                            
                            if (json.status === 'completed') {
                                resolve(json);
                            } else if (json.status === 'error') {
                                reject(new Error(`Transcription error: ${json.error}`));
                            } else {
                                // Still processing, wait 3 seconds
                                setTimeout(check, 3000);
                            }
                        } catch (e) {
                            reject(new Error(`Parse error: ${e.message}`));
                        }
                    });
                });

                req.on('error', reject);
                req.end();
            };

            check();
        });
    }

    formatResult(result) {
        // Convert AssemblyAI format to match Deepgram format for compatibility
        const words = (result.words || []).map(w => ({
            word: w.text,
            punctuated_word: w.text,
            start: w.start / 1000, // Convert ms to seconds
            end: w.end / 1000,
            confidence: w.confidence || 1.0,
        }));

        return {
            results: {
                channels: [{
                    alternatives: [{
                        words: words,
                        transcript: result.text || ''
                    }]
                }]
            }
        };
    }
}

module.exports = Ear;
