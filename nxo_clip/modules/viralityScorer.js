const { z } = require('zod');
const { generateJSON, youtubeVideoUri } = require('./brain');

const NICHES = [
    'rap_hip_hop',
    'interview_podcast',
    'finance_explainer',
    'motivation_self_help',
    'news_commentary',
    'sports_highlights',
    'comedy_entertainment',
    'gaming',
    'education_tutorial',
    'drama_storytelling'
];

const HOOK_TYPES = ['question', 'statement', 'statistic', 'story', 'contrast'];
const MOMENT_TYPES = ['bold_claim', 'useful_insight', 'funny_moment', 'story_reveal', 'drama_conflict', 'emotional_peak', 'quote_worthy'];

// Short and straight to the action (the creator's rule: a 1-minute clip is never a banger).
// MAX_DURATION is the pipeline's whole-clip cutoff (a source this short is already a clip);
// a clip found inside a long video is at most MAX_CLIP.
const MIN_DURATION = 6;
const MAX_CLIP = 45;
const MAX_DURATION = 90;
const APPROVAL_THRESHOLD = 65;
const MAX_RENDERED_CLIPS = 3;

const IntentSchema = z.object({
    niche: z.enum(NICHES),
    dominant_emotion: z.enum(['hype', 'curiosity', 'shock', 'inspiration', 'humor', 'controversy', 'education']),
    best_hook_strategy: z.enum(HOOK_TYPES),
    audience: z.string(),
    confidence: z.number().min(0).max(1)
});

const ViralitySchema = z.object({
    hook_score: z.number().int().min(0).max(25),
    engagement_score: z.number().int().min(0).max(25),
    value_score: z.number().int().min(0).max(25),
    shareability_score: z.number().int().min(0).max(25),
    total_score: z.number().int().min(0).max(100),
    hook_type: z.enum([...HOOK_TYPES, 'none']),
    virality_reasoning: z.string()
});

const SegmentSchema = z.object({
    start_time: z.number(),
    end_time: z.number(),
    text_preview: z.string(),
    moment_type: z.enum(MOMENT_TYPES),
    virality: ViralitySchema
});

const MultiSegmentSchema = z.object({
    segments: z.array(SegmentSchema).min(1).max(20)
});

const JudgeDecisionSchema = z.object({
    id: z.number().int().min(0),
    approved: z.boolean(),
    judge_score: z.number().int().min(0).max(100),
    first_three_seconds_score: z.number().int().min(0).max(25),
    payoff_score: z.number().int().min(0).max(25),
    rejection_reason: z.string(),
    improvement_note: z.string()
});

const JudgeResponseSchema = z.object({
    decisions: z.array(JudgeDecisionSchema).min(1).max(20)
});

const NICHE_WEIGHTS = {
    rap_hip_hop: { hook: 1.5, engagement: 1.4, value: 0.7, share: 1.4 },
    interview_podcast: { hook: 1.2, engagement: 1.3, value: 1.2, share: 1.3 },
    finance_explainer: { hook: 1.1, engagement: 1.0, value: 1.5, share: 1.4 },
    motivation_self_help: { hook: 1.3, engagement: 1.3, value: 1.4, share: 1.0 },
    news_commentary: { hook: 1.4, engagement: 1.2, value: 1.2, share: 1.2 },
    sports_highlights: { hook: 1.3, engagement: 1.5, value: 0.8, share: 1.4 },
    comedy_entertainment: { hook: 1.2, engagement: 1.5, value: 0.8, share: 1.5 },
    gaming: { hook: 1.1, engagement: 1.5, value: 0.9, share: 1.5 },
    education_tutorial: { hook: 1.0, engagement: 1.0, value: 1.6, share: 1.4 },
    drama_storytelling: { hook: 1.4, engagement: 1.4, value: 1.0, share: 1.2 },
};

function buildClassifierPrompt() {
    return `You are a high-precision intent and niche classifier for viral short-form video content.

Analyze the transcript and classify:
1. The content niche
2. The dominant emotion
3. The strongest hook strategy for this niche
4. The target audience
5. Your confidence

Be language-agnostic. Return JSON only.`;
}

function buildScorerPrompt(niche, dominantEmotion, hookStrategy, userQuery = '', watchesVideo = false) {
    const weights = NICHE_WEIGHTS[niche] || NICHE_WEIGHTS.interview_podcast;

    const videoBlock = watchesVideo ? `
🎥 YOU CAN WATCH AND HEAR THE VIDEO, not just read the transcript. Use it:
- Reward moments that land on screen or in the sound even when the words look weak on paper: big reactions, laughter, yelling, a stunned silence, a face that says it all, something happening on camera.
- Mark down moments that read well but play flat (mumbled, static, nobody reacting).
- start_time and end_time are in SECONDS and must line up with the transcript's [Xs - Ys] timestamps.
` : '';

    const focusBlock = userQuery ? `
🎯 USER FOCUS (HIGHEST PRIORITY): The user is specifically looking for clips about:
"${userQuery}"
- ONLY return segments that are actually about this topic. Ignore everything else, no matter how viral it seems.
- Read the transcript and find where this topic is discussed; return those moments.
- If the topic genuinely is NOT discussed anywhere in the transcript, return an empty or near-empty list rather than unrelated clips.
- Among segments that match the topic, still rank them by virality using the rubric below.
` : '';

    return `You are an expert short-form video editor scoring moments for viral potential.
${focusBlock}${videoBlock}
Content context:
- Niche: ${niche}
- Dominant emotion: ${dominantEmotion}
- Suggested hook style: ${hookStrategy}

Find 16-20 candidate clips. SHORT AND STRAIGHT TO THE ACTION: a scroller swipes the second nothing is
happening. Each clip opens ON the action (the line, the face, the thing happening; no intro, no warm-up)
and ends right on the payoff. As short as the moment allows: ${MIN_DURATION}-${MAX_CLIP} seconds, most great
ones 8-25. A pause is fine only when something lands right after it. Never pad a clip to make it longer.
For each candidate, assign exactly one moment_type: ${MOMENT_TYPES.join(', ')}.

THE STRANGER TEST (apply to every candidate):
Would a stranger with no context stop scrolling, watch to the end, and want to send it to a friend?

SCORE EACH DIMENSION 0-25 USING THESE ANCHORS. Be decisive and USE THE FULL RANGE:
- 22-25: Exceptional — a genuinely gripping reveal, hot take, payoff, or punchline.
- 16-21: Strong — a clear conflict, controversy, curiosity gap, bold claim, or useful insight. MOST genuinely good moments belong HERE.
- 11-15: Decent — watchable but not special.
- 6-10: Weak — forgettable, slow, or only makes sense with context.
- 0-5: FILLER ONLY (defined below).

IMPORTANT — DO NOT floor everything at low scores. A real moment (a feud, a defense against criticism, a bold claim, a confession, a story with a payoff, drama, controversy) should score 16-22. If the content actually works, REWARD it. Under-scoring good content is just as wrong as inflating filler.

SCORE 0-5 ONLY for true filler — no matter how loud or emotional it sounds:
- Trivial real-life reactions ("oh my phone fell", "oops", "hold on", "let me grab my drink")
- Technical/logistics chatter ("can you hear me", "where was I", "let me restart")
- Greetings/housekeeping/outros ("what's up guys", "smash that like", "link in bio")
- Rambling that never reaches a point
- A sudden exclamation or strong emotion with NO real subject behind it

KEY CALIBRATION: Emotion alone is not a hook — but emotion WITH a real subject (a feud, a confession, a claim, a story, a hot take) IS valuable and should score well. Reward the payoff; only zero out genuinely empty moments.

Niche weights (what matters most here): Hook ${weights.hook}x | Engagement ${weights.engagement}x | Value ${weights.value}x | Shareability ${weights.share}x

Return candidates sorted by total_score descending. Return JSON only.`;
}

function buildJudgePrompt() {
    return `You are the final approval editor. Your job is to reject weak clips, even if the first scorer liked them.

Approve only if:
- The first 2 seconds are already the action (or the line that kicks it off) and strong enough to stop a stranger
- The clip is self-contained
- There is a real payoff, reveal, punchline, useful idea, or emotional landing
- It is not just filler, setup, logistics, or contextless noise

Reject if:
- The opening is soft, or it takes more than 2 seconds to get to the action
- It drags on past the payoff, or has a stretch where nothing happens
- The payoff is unclear
- It only works for existing fans
- It is merely the least-bad part of a boring video
- The clip would embarrass the product if presented as "viral"

Be strict. A score below 65 should normally be rejected. Return JSON only.`;
}

function clampSegment(seg) {
    const copy = { ...seg, virality: { ...seg.virality } };
    if (copy.end_time - copy.start_time > MAX_CLIP) {
        copy.end_time = copy.start_time + MAX_CLIP;
    }
    return copy;
}

function tokenizePreview(text = "") {
    const stop = new Set(['the', 'and', 'you', 'that', 'this', 'with', 'for', 'are', 'was', 'but', 'not', 'they', 'have', 'from', 'like', 'just', 'what', 'when', 'where', 'how', 'why', 'then', 'than', 'your', 'our', 'his', 'her', 'him', 'she', 'has', 'had']);
    return new Set(String(text)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2 && !stop.has(w)));
}

function jaccardSimilarity(aText, bText) {
    const a = tokenizePreview(aText);
    const b = tokenizePreview(bText);
    if (!a.size || !b.size) return 0;
    let intersection = 0;
    for (const token of a) if (b.has(token)) intersection++;
    return intersection / (a.size + b.size - intersection);
}

function overlapRatio(a, b) {
    const overlap = Math.min(a.end_time, b.end_time) - Math.max(a.start_time, b.start_time);
    if (overlap <= 0) return 0;
    const minDuration = Math.min(a.end_time - a.start_time, b.end_time - b.start_time) || 1;
    return overlap / minDuration;
}

class ViralityScorer {
    // apiKey: GEMINI_API_KEY. videoUrl: the source link; a YouTube one lets the picker watch the video.
    constructor(apiKey, { videoUrl = null } = {}) {
        this.apiKey = apiKey;
        this.videoUri = youtubeVideoUri(videoUrl);
    }

    async _classifyIntent(transcriptText) {
        console.log('[BRAIN v5] Stage 1: Classifying niche and hook strategy...');
        try {
            const preview = transcriptText.slice(0, 3000);
            const { data: intent } = await generateJSON({
                apiKey: this.apiKey,
                parts: [{ text: `${buildClassifierPrompt()}\n\nClassify this transcript:\n\n${preview}` }],
                schema: IntentSchema,
                label: 'classify',
                // The first, tiny call doubles as the health check: a model that can't answer
                // this quickly is skipped before the big video call can hang on it.
                timeoutMs: 20000,
            });
            console.log(`   Niche: ${intent.niche} | Emotion: ${intent.dominant_emotion} | Hook: ${intent.best_hook_strategy}`);
            return intent;
        } catch (e) {
            console.log(`   Classification failed (${e.message}); defaulting to interview_podcast.`);
            return {
                niche: 'interview_podcast',
                dominant_emotion: 'curiosity',
                best_hook_strategy: 'question',
                audience: 'general social media audience',
                confidence: 0.5
            };
        }
    }

    async _scoreSegments(transcriptText, intent, userQuery = '') {
        const watches = Boolean(this.videoUri);
        console.log(`[BRAIN v5] Stage 2: Generating and scoring candidates (${intent.niche})${userQuery ? ` | focus: "${userQuery}"` : ''}${watches ? ' | watching the video' : ' | transcript only'}...`);
        const prompt = buildScorerPrompt(intent.niche, intent.dominant_emotion, intent.best_hook_strategy, userQuery, watches);
        const parts = [
            ...(watches ? [{ file_data: { file_uri: this.videoUri } }] : []),
            { text: `${prompt}\n\nTRANSCRIPT:\n${transcriptText}` },
        ];
        try {
            const { data } = await generateJSON({
                apiKey: this.apiKey, parts, schema: MultiSegmentSchema, label: 'pick moments',
                timeoutMs: watches ? 300000 : 120000,
            });
            return data;
        } catch (e) {
            if (!watches) throw e;
            // YouTube can refuse the video (private, age-gated, too long for the quota); the transcript still works.
            console.log(`[BRAIN v5] Watching the video failed (${e.message}); scoring from the transcript alone.`);
            this.videoUri = null;
            return this._scoreSegments(transcriptText, intent, userQuery);
        }
    }

    _applyNicheWeights(segments, niche) {
        const w = NICHE_WEIGHTS[niche] || NICHE_WEIGHTS.interview_podcast;
        return segments.map(clampSegment).map(seg => {
            const v = seg.virality;
            const weightedScore = Math.min(100, Math.round(
                (v.hook_score * w.hook) +
                (v.engagement_score * w.engagement) +
                (v.value_score * w.value) +
                (v.shareability_score * w.share)
            ) / ((w.hook + w.engagement + w.value + w.share) / 4));

            return { ...seg, _weighted_score: weightedScore };
        }).sort((a, b) => b._weighted_score - a._weighted_score);
    }

    _applyHardFilters(segments) {
        return segments.map(seg => {
            const v = seg.virality;
            const duration = seg.end_time - seg.start_time;
            const rejectionReasons = [];

            if (duration < MIN_DURATION) rejectionReasons.push(`too short (${duration.toFixed(1)}s)`);
            if (v.hook_score < 13) rejectionReasons.push('weak opening hook');
            if (v.value_score < 12) rejectionReasons.push('weak payoff/value');
            if (v.engagement_score < 12) rejectionReasons.push('low engagement');
            if (v.shareability_score < 10) rejectionReasons.push('low shareability');
            if (seg._weighted_score < 55) rejectionReasons.push('below minimum weighted score');
            if (duration > MAX_CLIP + 1) rejectionReasons.push(`too long (${duration.toFixed(1)}s)`);

            return {
                ...seg,
                _hard_filter_passed: rejectionReasons.length === 0,
                _hard_filter_reasons: rejectionReasons
            };
        });
    }

    _removeDuplicateCandidates(segments) {
        const distinct = [];
        const rejected = [];

        for (const seg of segments) {
            const segCenter = (seg.start_time + seg.end_time) / 2;
            const duplicateOf = distinct.find(kept => {
                const keptCenter = (kept.start_time + kept.end_time) / 2;
                const startsClose = Math.abs(seg.start_time - kept.start_time) < 18;
                const centersClose = Math.abs(segCenter - keptCenter) < 22;
                const tooMuchOverlap = overlapRatio(seg, kept) >= 0.35;
                const textTooSimilar = jaccardSimilarity(seg.text_preview, kept.text_preview) >= 0.48;
                return startsClose || centersClose || tooMuchOverlap || textTooSimilar;
            });

            if (duplicateOf) {
                rejected.push({
                    ...seg,
                    _duplicate_of: `${duplicateOf.start_time}s-${duplicateOf.end_time}s`,
                    _hard_filter_passed: false,
                    _hard_filter_reasons: [
                        ...(seg._hard_filter_reasons || []),
                        `duplicate/similar to ${duplicateOf.start_time}s-${duplicateOf.end_time}s`
                    ]
                });
            } else {
                distinct.push(seg);
            }
        }

        console.log(`[BRAIN v4] Duplicate killer: ${segments.length} -> ${distinct.length} distinct candidates.`);
        return { distinct, rejected };
    }

    _pickDiverseCandidates(segments, limit) {
        const byType = new Map();
        for (const seg of segments) {
            const type = seg.moment_type || seg.virality.hook_type || 'quote_worthy';
            if (!byType.has(type)) byType.set(type, []);
            byType.get(type).push(seg);
        }

        for (const bucket of byType.values()) {
            bucket.sort((a, b) => (b._final_score ?? b._weighted_score ?? 0) - (a._final_score ?? a._weighted_score ?? 0));
        }

        const selected = [];
        const used = new Set();
        const types = [...byType.keys()].sort((a, b) => {
            const aBest = byType.get(a)[0]?._final_score ?? byType.get(a)[0]?._weighted_score ?? 0;
            const bBest = byType.get(b)[0]?._final_score ?? byType.get(b)[0]?._weighted_score ?? 0;
            return bBest - aBest;
        });

        while (selected.length < limit) {
            let addedThisRound = false;
            for (const type of types) {
                const next = byType.get(type).find(seg => !used.has(seg));
                if (!next) continue;
                selected.push(next);
                used.add(next);
                addedThisRound = true;
                if (selected.length >= limit) break;
            }
            if (!addedThisRound) break;
        }

        const remaining = segments
            .filter(seg => !used.has(seg))
            .sort((a, b) => (b._final_score ?? b._weighted_score ?? 0) - (a._final_score ?? a._weighted_score ?? 0));

        return { selected, remaining };
    }

    async _secondPassJudge(candidates, intent) {
        console.log(`[BRAIN v5] Stage 3: Second-pass approval judge on ${candidates.length} candidates...`);

        const judgeInput = candidates.map((seg, id) => ({
            id,
            start_time: seg.start_time,
            end_time: seg.end_time,
            weighted_score: seg._weighted_score,
            hook_score: seg.virality.hook_score,
            engagement_score: seg.virality.engagement_score,
            value_score: seg.virality.value_score,
            shareability_score: seg.virality.shareability_score,
            hook_type: seg.virality.hook_type,
            moment_type: seg.moment_type,
            text_preview: seg.text_preview,
            scorer_reasoning: seg.virality.virality_reasoning
        }));

        const { data } = await generateJSON({
            apiKey: this.apiKey,
            parts: [{ text: `${buildJudgePrompt()}\n\nContext: niche=${intent.niche}, audience=${intent.audience}\n\nJudge these candidates:\n${JSON.stringify(judgeInput, null, 2)}` }],
            schema: JudgeResponseSchema,
            label: 'judge',
            timeoutMs: 90000,
        });

        const decisions = data.decisions;
        const byId = new Map(decisions.map(decision => [decision.id, decision]));

        return candidates.map((seg, id) => {
            const decision = byId.get(id);
            const approved = Boolean(decision?.approved && decision.judge_score >= APPROVAL_THRESHOLD);
            return {
                ...seg,
                _judge: decision || null,
                _approved: approved,
                _final_score: decision ? Math.round((seg._weighted_score + decision.judge_score) / 2) : seg._weighted_score
            };
        }).sort((a, b) => b._final_score - a._final_score);
    }

    _formatResult(seg, intent) {
        const v = seg.virality;
        const judge = seg._judge;
        const duration = (seg.end_time - seg.start_time).toFixed(1);
        const hookLabel = `${v.hook_type.toUpperCase()} HOOK [${intent.best_hook_strategy} strategy for ${intent.niche}]`;
        const judgeNote = judge ? ` | Judge: ${judge.judge_score}/100 - ${judge.improvement_note || judge.rejection_reason}` : '';
        // Hard-rejected segments never reach the judge, so _final_score is undefined.
        // Fall back to the weighted score (then raw total) so we never emit NaN.
        const finalScore = seg._final_score ?? seg._weighted_score ?? v.total_score ?? 0;

        return {
            start_time: seg.start_time,
            end_time: seg.end_time,
            virality_score: Math.min(99, Math.round(finalScore)),
            raw_score: v.total_score,
            weighted_score: seg._weighted_score,
            judge_score: judge?.judge_score || 0,
            approved: Boolean(seg._approved),
            duration_seconds: Number(duration),
            text_preview: seg.text_preview,
            moment_type: seg.moment_type,
            hook_explanation: `[${hookLabel}] ${v.virality_reasoning} | Niche: ${intent.niche} | Audience: ${intent.audience} | 4D Breakdown: Hook(${v.hook_score}/25) Engagement(${v.engagement_score}/25) Value(${v.value_score}/25) Share(${v.shareability_score}/25)${judgeNote}`
        };
    }

    // Largest timestamp in the transcript ≈ the video's end (so we don't expand past it)
    _parseMaxTime(transcriptText) {
        const nums = [...String(transcriptText).matchAll(/([\d.]+)\s*s/g)].map(m => parseFloat(m[1]));
        const valid = nums.filter(n => Number.isFinite(n));
        return valid.length ? Math.max(...valid) : null;
    }

    // Pad only a pick too short to hold anything (under MIN_DURATION) up to it, clamped to the video.
    // Short is the goal: a punchy 8-second pick stays 8 seconds (it used to be padded to 34).
    _expandSegments(segments, maxTime) {
        const TARGET = MIN_DURATION;
        const cap = (maxTime && maxTime > TARGET) ? maxTime : null;
        return segments.map(seg => {
            const dur = seg.end_time - seg.start_time;
            if (dur >= TARGET) return seg;
            let start = Math.max(0, seg.start_time);
            let end = start + TARGET;
            if (cap && end > cap) { end = cap; start = Math.max(0, end - TARGET); }
            return { ...seg, start_time: Number(start.toFixed(2)), end_time: Number(end.toFixed(2)) };
        });
    }

    // Sentence timings from the timestamped transcript lines: "[12.3s - 15.8s]: text"
    _parseSentences(transcriptText) {
        return [...String(transcriptText).matchAll(/^\[([\d.]+)s - ([\d.]+)s\]:/gm)]
            .map(m => ({ start: parseFloat(m[1]), end: parseFloat(m[2]) }))
            .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
    }

    // Move both edges of every clip out to whole sentences so a clip never starts or
    // stops mid-thought (the 34s padding above lands wherever the clock says). If the
    // sentence it ends in runs past MAX_DURATION, end on the last sentence that fits.
    _snapToSentences(segments, sentences) {
        if (!sentences.length) return segments;
        const TAIL = 0.25; // word timings end right on the last syllable; give it room
        return segments.map(seg => {
            const startIdx = sentences.findIndex(s => seg.start_time < s.end);
            if (startIdx === -1) return seg;
            const start = Math.min(seg.start_time, sentences[startIdx].start);

            let endIdx = sentences.findIndex(s => seg.end_time <= s.end);
            if (endIdx === -1) endIdx = sentences.length - 1;
            if (sentences[endIdx].start >= seg.end_time && endIdx > startIdx) endIdx--; // landed in a gap
            while (endIdx > startIdx && sentences[endIdx].end - start > MAX_CLIP) endIdx--;

            const next = sentences[endIdx + 1];
            const end = Math.min(sentences[endIdx].end + TAIL, next ? next.start : Infinity);
            if (end - start > MAX_CLIP) return seg; // one unpunctuated run-on; nothing to snap to
            return { ...seg, start_time: Number(start.toFixed(2)), end_time: Number(end.toFixed(2)) };
        });
    }

    async findBestMoments(transcriptText, limit = MAX_RENDERED_CLIPS, userQuery = '') {
        console.log('\n[BRAIN v4] Starting 10/10 selector: candidates -> hard filters -> second judge...');

        try {
            const intent = await this._classifyIntent(transcriptText);
            const parsedData = await this._scoreSegments(transcriptText, intent, userQuery);

            if (!parsedData?.segments?.length) {
                console.error('[BRAIN v4] No segments returned from AI.');
                return { approvedSegments: [], rejectedSegments: [], intent };
            }

            // A punchy 6-10s pick is what we want: only a pick under MIN_DURATION gets a little room.
            const maxTime = this._parseMaxTime(transcriptText);
            const expanded = this._expandSegments(parsedData.segments, maxTime);
            const snapped = this._snapToSentences(expanded, this._parseSentences(transcriptText));

            const ranked = this._applyNicheWeights(snapped, intent.niche);
            const filtered = this._applyHardFilters(ranked);
            const hardPassed = filtered.filter(seg => seg._hard_filter_passed);
            const hardRejected = filtered.filter(seg => !seg._hard_filter_passed);

            hardRejected.slice(0, 6).forEach(seg => {
                console.log(`   Hard reject ${seg.start_time}s-${seg.end_time}s: ${seg._hard_filter_reasons.join(', ')}`);
            });

            if (!hardPassed.length) {
                console.log('[BRAIN v4] No candidates survived hard quality filters.');
                return {
                    approvedSegments: [],
                    rejectedSegments: filtered.map(seg => this._formatResult({ ...seg, _approved: false }, intent)),
                    intent
                };
            }

            const { distinct, rejected: duplicateRejected } = this._removeDuplicateCandidates(
                hardPassed.sort((a, b) => b._weighted_score - a._weighted_score)
            );

            if (!distinct.length) {
                console.log('[BRAIN v4] Duplicate killer removed every candidate.');
                return {
                    approvedSegments: [],
                    rejectedSegments: [...duplicateRejected, ...hardRejected].map(seg => this._formatResult({ ...seg, _approved: false }, intent)),
                    intent
                };
            }

            const judgePoolTarget = Math.min(20, Math.max(limit * 3, limit + 6));
            const diversePool = this._pickDiverseCandidates(distinct, judgePoolTarget).selected;
            console.log(`[BRAIN v4] Diversity picker built ${diversePool.length} finalist candidates across ${new Set(diversePool.map(s => s.moment_type)).size} moment type(s).`);

            const judged = await this._secondPassJudge(diversePool, intent);
            const approvedCandidates = judged.filter(seg => seg._approved);
            const { selected: approved, remaining: approvedOverflow } = this._pickDiverseCandidates(approvedCandidates, limit);
            const rejected = [
                ...approvedOverflow,
                ...judged.filter(seg => !seg._approved),
                ...distinct.filter(seg => !diversePool.includes(seg)),
                ...duplicateRejected,
                ...hardRejected
            ];

            approved.forEach((seg, index) => {
                const score = seg._final_score ?? seg._weighted_score ?? 0;
                console.log(`   Approved #${index + 1}: ${seg.start_time}s-${seg.end_time}s | ${seg.moment_type} | score ${score}/100 | judge ${seg._judge?.judge_score || 0}/100`);
            });
            console.log(`[BRAIN v4] Returning ${approved.length} approved distinct clip(s) for a request of up to ${limit}.`);

            return {
                approvedSegments: approved.map(seg => this._formatResult(seg, intent)),
                rejectedSegments: rejected.map(seg => this._formatResult({ ...seg, _approved: false }, intent)),
                intent
            };
        } catch (e) {
            console.error('[BRAIN v4] Pipeline failed:', e.message);
            return { approvedSegments: [], rejectedSegments: [], intent: null, error: e.message };
        }
    }

    async findBestMoment(transcriptText) {
        const result = await this.findBestMoments(transcriptText, 1);
        return result.approvedSegments[0] || null;
    }
}

ViralityScorer.MAX_DURATION = MAX_DURATION;   // the pipeline takes shorter sources whole

module.exports = ViralityScorer;
