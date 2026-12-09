// src/services/automix/deckClock.ts
// Where a deck actually is, on the audio clock, to well under a millisecond.
//
// The question "control when the incoming deck starts" has been posed twice - pause and release it at
// the right moment, or drop media elements for a scheduled AudioBufferSourceNode. Both fix the
// ACTUATOR; the thing missing was the SENSOR.
//
// A crossfade is scheduled on the sample-accurate AudioContext clock, so the ramp is not imprecise.
// What was imprecise was knowing each deck's music position when the ramp runs, because a media
// element's `currentTime` is a staircase updating at the rendering quantum. The function underneath
// it is exactly linear - position advances at playbackRate with no jitter, derived from the same
// audio clock - so a line fit through a second of readings recovers the true position far below the
// step size; sixty readings of a 20ms staircase pin the phase to well under a millisecond.
//
// With that, alignment needs no new source node: each track's bar line is known on the shared clock,
// and the transition is placed against it.

/** One reading of a deck's media position against the audio clock. */
export interface ClockSample {
    media: number;
    context: number;
}

export interface ClockFit {
    /**
     * Media position at context time zero.
     *
     * Carries a constant bias of about half the update quantum - the staircase reports position as of
     * the last audio callback, so every reading is a little stale and least squares recovers the stale
     * line. Around ten milliseconds, deliberately not corrected: removing it means guessing whether an
     * engine floors or rounds, and every use here is either a rate (unaffected) or a comparison between
     * two decks measured the same way (cancels). What it replaced was 150ms of jitter, which cancels nowhere.
     */
    offset: number;
    /** Media seconds per context second. The deck's effective playback rate, measured. */
    rate: number;
    /** RMS of the residuals, in seconds. The staircase alone lands around a third of its step. */
    error: number;
    samples: number;
}

/**
 * Least squares through the readings.
 *
 * Deliberately unweighted and un-robust: the readings quantise a straight line, so residuals are
 * uniform not heavy-tailed, and plain least squares is the right estimator. Anything off the line - a
 * seek, a stall - is not an outlier to down-weight but a different line, and the sampler below throws
 * the window away instead.
 */
export const fitClock = (samples: readonly ClockSample[]): ClockFit | null => {
    const count = samples.length;
    if (count < 4) return null;

    let meanX = 0;
    let meanY = 0;
    for (const sample of samples) {
        meanX += sample.context;
        meanY += sample.media;
    }
    meanX /= count;
    meanY /= count;

    let top = 0;
    let bottom = 0;
    for (const sample of samples) {
        const dx = sample.context - meanX;
        top += dx * (sample.media - meanY);
        bottom += dx * dx;
    }
    // Every reading at the same instant: no baseline, no slope.
    if (!(bottom > 0)) return null;

    const rate = top / bottom;
    const offset = meanY - rate * meanX;
    let squared = 0;
    for (const sample of samples) {
        squared += (sample.media - (offset + rate * sample.context)) ** 2;
    }
    return { offset, rate, error: Math.sqrt(squared / count), samples: count };
};

/** How much history the fit runs over. Long enough to average the staircase, short enough to be now. */
const WINDOW_SEC = 1.5;
/**
 * How far a reading may fall from the fitted line before the window is thrown away.
 *
 * A seek, a stall or a track change does not bend the line, it replaces it, and a fit spanning both
 * describes neither. Generous enough that the staircase itself never trips it - a media element's
 * position quantum is tens of milliseconds at worst.
 */
const BREAK_SEC = 0.12;
/** Past this the readings are not describing a steady playback and nothing should be built on them. */
const MAX_TRUSTED_ERROR_SEC = 0.05;

/**
 * Fixed ring capacity: more than the 1.5s window at a 60Hz reading rate, so in practice the window
 * is evicted by time and the ring never wraps past its own oldest sample.
 */
const RING_CAPACITY = 256;
const RING_MASK = RING_CAPACITY - 1;

export interface DeckClock {
    /** One reading. Driven by the same timer that feeds the level analyser. */
    sample: (media: number, context: number) => void;
    /** Where the deck will be at a given audio-clock time, or null while nothing is established. */
    positionAt: (contextTime: number) => number | null;
    /** When the deck will reach a given media position, or null. The inverse, and the useful half. */
    reaches: (mediaPosition: number, notBefore: number) => number | null;
    /** The measured rate, which is the element's playbackRate as the audio actually ran. */
    rate: () => number | null;
    fit: () => ClockFit | null;
    reset: () => void;
}

export const createDeckClock = (): DeckClock => {
    // Two preallocated ring buffers, one slot per reading; `sample` never allocates, unlike the old
    // `{ media, context }` object per reading plus the O(n) Array.shift() eviction.
    const mediaBuf = new Float64Array(RING_CAPACITY);
    const contextBuf = new Float64Array(RING_CAPACITY);
    let head = 0;
    let size = 0;
    let lastContext = NaN;
    let cached: ClockFit | null = null;

    const reset = () => {
        head = 0;
        size = 0;
        lastContext = NaN;
        cached = null;
    };

    // Least squares over the current ring window, in time order, without building an array.
    const refit = (): ClockFit | null => {
        const count = size;
        if (count < 4) {
            cached = null;
            return null;
        }
        let meanX = 0;
        let meanY = 0;
        for (let i = 0; i < count; i += 1) {
            const idx = (head - count + i) & RING_MASK;
            meanX += contextBuf[idx];
            meanY += mediaBuf[idx];
        }
        meanX /= count;
        meanY /= count;
        let top = 0;
        let bottom = 0;
        for (let i = 0; i < count; i += 1) {
            const idx = (head - count + i) & RING_MASK;
            const dx = contextBuf[idx] - meanX;
            top += dx * (mediaBuf[idx] - meanY);
            bottom += dx * dx;
        }
        if (!(bottom > 0)) {
            cached = null;
            return null;
        }
        const rate = top / bottom;
        const offset = meanY - rate * meanX;
        let squared = 0;
        for (let i = 0; i < count; i += 1) {
            const idx = (head - count + i) & RING_MASK;
            squared += (mediaBuf[idx] - (offset + rate * contextBuf[idx])) ** 2;
        }
        cached = { offset, rate, error: Math.sqrt(squared / count), samples: count };
        return cached;
    };

    const trusted = () => {
        const fit = cached ?? refit();
        return fit && fit.error <= MAX_TRUSTED_ERROR_SEC && fit.rate > 0.1 ? fit : null;
    };

    return {
        sample: (media, context) => {
            if (!Number.isFinite(media) || !Number.isFinite(context)) return;
            // A negative media position is a different timeline, never a point on the fitted line.
            if (media < 0) {
                reset();
                return;
            }
            // The audio clock stepped backwards: whatever it was measuring ended, so a fit spanning
            // the discontinuity would describe neither timeline. Start the new one clean.
            if (size > 0 && context < lastContext) reset();
            const fit = cached;
            if (fit && Math.abs(media - (fit.offset + fit.rate * context)) > BREAK_SEC) reset();

            mediaBuf[head] = media;
            contextBuf[head] = context;
            head = (head + 1) & RING_MASK;
            if (size < RING_CAPACITY) size += 1;
            lastContext = context;

            // O(1) eviction from the head; the write above already evicted the oldest on overflow.
            while (size > 0 && context - contextBuf[(head - size) & RING_MASK] > WINDOW_SEC) size -= 1;
            refit();
        },
        positionAt: contextTime => {
            if (!Number.isFinite(contextTime)) return null;
            const fit = trusted();
            return fit ? fit.offset + fit.rate * contextTime : null;
        },
        reaches: (mediaPosition, notBefore) => {
            if (!Number.isFinite(mediaPosition) || !Number.isFinite(notBefore)) return null;
            const fit = trusted();
            if (!fit) return null;
            const when = (mediaPosition - fit.offset) / fit.rate;
            return when >= notBefore ? when : null;
        },
        rate: () => trusted()?.rate ?? null,
        fit: () => cached,
        reset,
    };
};
