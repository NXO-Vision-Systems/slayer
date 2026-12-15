/**
 * 🎨 THE MUSCLE: "Hormozi/Karaoke Stack" Template Definition
 * 
 * PROOF OF CONCEPT:
 * We do NOT use AI to "draw" the text. That helps it look random/bad.
 * Instead, we use CODE to force it to look exactly like the "Opus" style.
 * 
 * This is a React component (Remotion) that defines the EXACT rules.
 * 
 * STYLE REFERENCE: TikTok karaoke captions
 * - Stacked 2-3 words centered
 * - White text with thick black stroke
 * - Cyan highlight on "active" word
 * - Pop-in spring animation
 */

import { AbsoluteFill, useCurrentFrame, interpolate, spring } from 'remotion';

// 1. THE RULES (The "DNA" of the template)
const FONT_FAMILY = 'Montserrat-Black'; // The standard "Bro" font
const COLORS = {
    primary: '#FFFFFF',      // White text
    stroke: '#000000',       // Black outline
    active: '#00E5FF',       // Cyan highlight (active word)
};

// Thick cartoon-style stroke using multiple text shadows
const TEXT_STROKE = `
    4px 4px 0px ${COLORS.stroke},
    -3px -3px 0 ${COLORS.stroke},  
    3px -3px 0 ${COLORS.stroke},
    -3px 3px 0 ${COLORS.stroke},
    3px 3px 0 ${COLORS.stroke},
    -3px 0px 0 ${COLORS.stroke},
    3px 0px 0 ${COLORS.stroke},
    0px -3px 0 ${COLORS.stroke},
    0px 3px 0 ${COLORS.stroke}
`;

/**
 * HormoziCaption - Karaoke-style stacked captions with active word highlighting
 * 
 * @param {string} text - The text to display (e.g., "WOULD EVEN THINK")
 * @param {number} startTime - Frame when this caption starts
 * @param {number} duration - How many frames this caption shows
 * @param {number} activeWordIndex - Which word (0-indexed) gets the cyan highlight, -1 for none
 */
export const HormoziCaption = ({ text, startTime, duration, activeWordIndex = -1 }) => {
    const frame = useCurrentFrame();
    
    // Split text into words
    const words = text.split(' ').filter(w => w.trim() !== '');
    
    // 2. THE ANIMATION (The "Pop")
    // Only animate when caption is active
    const isActive = frame >= startTime && frame < startTime + duration;
    
    const popProgress = spring({
        frame: frame - startTime,
        fps: 30,
        config: { 
            damping: 200, 
            stiffness: 350, 
            mass: 0.6 
        },
    });
    
    // Scale from 0.7 to 1.0 with a slight overshoot for that "pop" feel
    const currentScale = interpolate(popProgress, [0, 1], [0.75, 1.0]);
    
    // Fade in quickly
    const opacity = interpolate(
        frame - startTime,
        [0, 5],
        [0, 1],
        { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }
    );
    
    // Don't render if not yet started or already ended
    if (!isActive && frame < startTime) return null;
    if (frame >= startTime + duration + 5) return null; // Small buffer for fade out

    // 3. THE RENDER (The Visuals)
    return (
        <div style={{
            position: 'absolute',
            bottom: '12%', // Position in lower third
            left: '50%',
            transform: `translateX(-50%) scale(${currentScale})`,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '8px',
            opacity: opacity,
        }}>
            {words.map((word, index) => {
                // Determine if this word is the "active" one (highlighted in cyan)
                const isActiveWord = index === activeWordIndex;
                const wordColor = isActiveWord ? COLORS.active : COLORS.primary;
                
                // Add a subtle glow to the active word
                const activeGlow = isActiveWord 
                    ? `0 0 20px ${COLORS.active}, 0 0 40px ${COLORS.active}`
                    : 'none';
                
                return (
                    <div
                        key={index}
                        style={{
                            fontFamily: FONT_FAMILY,
                            fontSize: 68,
                            fontWeight: 900,
                            textTransform: 'uppercase',
                            textAlign: 'center',
                            lineHeight: 1.1,
                            // The "Classic" thick stroke + optional glow
                            textShadow: `${TEXT_STROKE}, ${activeGlow}`,
                            color: wordColor,
                            letterSpacing: '2px',
                            // Prevent text selection
                            userSelect: 'none',
                            WebkitUserSelect: 'none',
                        }}
                    >
                        {word}
                    </div>
                );
            })}
        </div>
    );
};

/**
 * Multi-line caption helper - renders multiple words in a stack
 * Auto-calculates active word based on timing
 */
export const HormoziCaptionStack = ({ 
    lines, 
    startTime, 
    duration, 
    activeLineIndex = 0,
    activeWordInLine = -1
}) => {
    const frame = useCurrentFrame();
    
    const isActive = frame >= startTime && frame < startTime + duration;
    
    const popProgress = spring({
        frame: frame - startTime,
        fps: 30,
        config: { 
            damping: 200, 
            stiffness: 350, 
            mass: 0.6 
        },
    });
    
    const currentScale = interpolate(popProgress, [0, 1], [0.75, 1.0]);
    const opacity = interpolate(
        frame - startTime,
        [0, 4],
        [0, 1],
        { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }
    );
    
    if (!isActive && frame < startTime) return null;
    if (frame >= startTime + duration + 3) return null;

    return (
        <div style={{
            position: 'absolute',
            bottom: '12%',
            left: '50%',
            transform: `translateX(-50%) scale(${currentScale})`,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '6px',
            opacity: opacity,
        }}>
            {lines.map((line, lineIndex) => {
                const words = line.split(' ').filter(w => w.trim() !== '');
                const isActiveLine = lineIndex === activeLineIndex;
                
                return (
                    <div 
                        key={lineIndex}
                        style={{
                            display: 'flex',
                            flexDirection: 'row',
                            gap: '12px',
                            justifyContent: 'center',
                            flexWrap: 'wrap',
                        }}
                    >
                        {words.map((word, wordIndex) => {
                            const isActiveWord = isActiveLine && wordIndex === activeWordInLine;
                            const wordColor = isActiveWord ? COLORS.active : COLORS.primary;
                            const activeGlow = isActiveWord 
                                ? `0 0 20px ${COLORS.active}, 0 0 40px ${COLORS.active}`
                                : 'none';
                            
                            return (
                                <span
                                    key={wordIndex}
                                    style={{
                                        fontFamily: FONT_FAMILY,
                                        fontSize: 64,
                                        fontWeight: 900,
                                        textTransform: 'uppercase',
                                        textAlign: 'center',
                                        lineHeight: 1.1,
                                        textShadow: `${TEXT_STROKE}, ${activeGlow}`,
                                        color: wordColor,
                                        letterSpacing: '2px',
                                        userSelect: 'none',
                                        WebkitUserSelect: 'none',
                                    }}
                                >
                                    {word}
                                </span>
                            );
                        })}
                    </div>
                );
            })}
        </div>
    );
};

/**
 * Simple word-by-word karaoke caption
 * Shows one word at a time with highlight
 */
export const HormoziWord = ({ 
    word, 
    startTime, 
    duration,
    isHighlighted = false 
}) => {
    const frame = useCurrentFrame();
    
    const isActive = frame >= startTime && frame < startTime + duration;
    if (!isActive) return null;
    
    const popProgress = spring({
        frame: frame - startTime,
        fps: 30,
        config: { 
            damping: 180, 
            stiffness: 400, 
            mass: 0.5 
        },
    });
    
    const currentScale = interpolate(popProgress, [0, 1], [0.85, 1.05]);
    
    const wordColor = isHighlighted ? COLORS.active : COLORS.primary;
    const activeGlow = isHighlighted 
        ? `0 0 25px ${COLORS.active}, 0 0 50px ${COLORS.active}`
        : 'none';
    
    return (
        <div style={{
            position: 'absolute',
            bottom: '15%',
            left: '50%',
            transform: `translateX(-50%) scale(${currentScale})`,
            fontFamily: FONT_FAMILY,
            fontSize: 72,
            fontWeight: 900,
            textTransform: 'uppercase',
            textAlign: 'center',
            textShadow: `${TEXT_STROKE}, ${activeGlow}`,
            color: wordColor,
            letterSpacing: '3px',
            userSelect: 'none',
            WebkitUserSelect: 'none',
        }}>
            {word}
        </div>
    );
};

export default HormoziCaption;
