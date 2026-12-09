// Wave 2A 数据结构与算法核测试：SoA 曲库、扁平歌词时间轴、音频环形原地 FFT 与工程守卫。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    circularPhaseConfidence,
    createFloat32Ring,
    createLibrarySoA,
    createLyricCursor,
    createLyricsFlat,
    createSpectralAnalyzer,
    fftInPlace,
    parseLrcToFlat,
    parseTtmlToFlat,
    tokenizeText,
} from '../../../../src/core/data/index.ts';
import { FoliaContractError } from '../../../../src/core/kernel/index.ts';
import type { LibrarySoA } from '../../../../src/core/data/index.ts';

function capture(run: () => unknown): FoliaContractError {
    try {
        run();
    } catch (error) {
        expect(error).toBeInstanceOf(FoliaContractError);
        return error as FoliaContractError;
    }
    throw new Error('expected a FoliaContractError to be thrown');
}

function makeLcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0xffffffff;
    };
}

interface AosTrack {
    id: number;
    title: string;
    artist: string;
    album: string;
    durationSec: number;
    bpm: number;
    gainDb: number;
    tagMask: number;
    addedAtSec: number;
}

function buildDataset(n: number): { aos: AosTrack[]; soa: LibrarySoA } {
    const rng = makeLcg(0xc0ffee);
    const titles = ['love', 'night', 'star', 'dream', '爱', '夜', '星', '梦', '月光', '海'];
    const artists = ['alpha', 'beta', 'gamma', 'delta'];
    const albums = ['one', 'two', 'three'];
    const aos: AosTrack[] = [];
    const soa = createLibrarySoA({ capacity: n });
    for (let i = 0; i < n; i += 1) {
        const track: AosTrack = {
            id: i + 1,
            title: `${titles[Math.floor(rng() * titles.length)]} ${titles[Math.floor(rng() * titles.length)]} trk${i % 5000}`,
            artist: artists[Math.floor(rng() * artists.length)],
            album: albums[Math.floor(rng() * albums.length)],
            durationSec: 60 + rng() * 400,
            bpm: 60 + rng() * 140,
            gainDb: (rng() - 0.5) * 24,
            tagMask: Math.floor(rng() * 8),
            addedAtSec: 1700000000 + rng() * 100000000,
        };
        aos.push(track);
        soa.addTrack(track);
    }
    soa.buildIndex();
    return { aos, soa };
}

function timeMs(run: () => void): number {
    const t0 = performance.now();
    run();
    return performance.now() - t0;
}

function minOf(run: () => void, reps: number): number {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < reps; i += 1) {
        const t = timeMs(run);
        if (t < best) best = t;
    }
    return best;
}

describe('LibrarySoA column store', () => {
    it('rejects invalid fields and __proto__ without polluting Object.prototype', () => {
        const lib = createLibrarySoA();
        const badId = capture(() => lib.addTrack({
            id: -1, title: 'x', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0,
        }));
        expect(badId.code).toBe('INVALID_ARGUMENT');
        const proto = capture(() => lib.addTrack(JSON.parse('{"__proto__":{"polluted":true},"id":1,"title":"x","artist":"","album":"","durationSec":1,"bpm":120,"gainDb":0,"addedAtSec":0}') as unknown as AosTrack));
        expect(proto.code).toBe('PROTOTYPE_POLLUTION');
        expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain('polluted');
    });

    it('filters by bitmask and numeric ranges with ascending ids', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 10, title: 'a', artist: '', album: '', durationSec: 100, bpm: 120, gainDb: 0, tagMask: 0b001, addedAtSec: 1 });
        lib.addTrack({ id: 2, title: 'b', artist: '', album: '', durationSec: 200, bpm: 90, gainDb: 0, tagMask: 0b001, addedAtSec: 1 });
        lib.addTrack({ id: 7, title: 'c', artist: '', album: '', durationSec: 150, bpm: 140, gainDb: 0, tagMask: 0b011, addedAtSec: 1 });
        lib.addTrack({ id: 5, title: 'd', artist: '', album: '', durationSec: 180, bpm: 130, gainDb: 0, tagMask: 0b100, addedAtSec: 1 });
        const hits = Array.from(lib.query({ requiredMask: 0b001, excludedMask: 0b100, minBpm: 100, maxBpm: 140 }));
        expect(hits).toEqual([7, 10]);
        const out = new Uint32Array(8);
        const view = lib.query({ minDurationSec: 150 }, out);
        expect(Array.from(view)).toEqual([2, 5, 7]);
        expect(Array.from(out.subarray(0, 3))).toEqual([2, 5, 7]);
    });

    it('ranks BM25 by term frequency and tokenizes CJK bigrams and ASCII', () => {
        expect(tokenizeText('Love 2024')).toEqual(['love', '2024']);
        const cjk = tokenizeText('爱情');
        expect(cjk).toContain('爱');
        expect(cjk).toContain('情');
        expect(cjk).toContain('爱情');
        const lib = createLibrarySoA();
        lib.addTrack({ id: 1, title: 'Love Story', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.addTrack({ id: 2, title: 'love love', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.addTrack({ id: 3, title: 'Star', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.addTrack({ id: 4, title: '爱情买卖', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.buildIndex();
        const love = Array.from(lib.search('love'));
        expect(love[0]).toBe(2);
        expect(love).toContain(1);
        expect(love).not.toContain(3);
        expect(Array.from(lib.search('爱情'))).toContain(4);
    });

    it('refuses addTrack after buildIndex (stale-index conflict)', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 1, title: 'a', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.buildIndex();
        const err = capture(() => lib.addTrack({ id: 2, title: 'b', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 }));
        expect(err.code).toBe('STATE_CONFLICT');
    });

    it('matches bit 31 masks without signed overflow in both scan paths', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 1, title: 'hit', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0x80000000, addedAtSec: 0 });
        lib.addTrack({ id: 2, title: 'hit', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0x80000001, addedAtSec: 0 });
        lib.addTrack({ id: 3, title: 'miss', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0x40000000, addedAtSec: 0 });
        lib.buildIndex();
        expect(Array.from(lib.query({ requiredMask: 0x80000000 }))).toEqual([1, 2]);
        expect(Array.from(lib.query({ requiredMask: 0x80000000, text: 'hit' }))).toEqual([1, 2]);
        expect(Array.from(lib.query({ requiredMask: 0x80000001 }))).toEqual([2]);
    });

    it('breaks BM25 ties by ascending track id', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 30, title: 'same', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.addTrack({ id: 10, title: 'same', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.addTrack({ id: 20, title: 'same', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        lib.buildIndex();
        expect(Array.from(lib.search('same'))).toEqual([10, 20, 30]);
    });

    it('rejects duplicate track ids with STATE_CONFLICT', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 7, title: 'a', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 });
        const err = capture(() => lib.addTrack({ id: 7, title: 'b', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, addedAtSec: 0 }));
        expect(err.code).toBe('STATE_CONFLICT');
    });

    it('keeps out-of-order ids ascending in query results', () => {
        const lib = createLibrarySoA();
        lib.addTrack({ id: 9, title: 'a', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0b001, addedAtSec: 0 });
        lib.addTrack({ id: 1, title: 'b', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0b001, addedAtSec: 0 });
        lib.addTrack({ id: 5, title: 'c', artist: '', album: '', durationSec: 1, bpm: 120, gainDb: 0, tagMask: 0b001, addedAtSec: 0 });
        expect(Array.from(lib.query({ requiredMask: 0b001 }))).toEqual([1, 5, 9]);
    });
});

describe('100k AoS vs SoA benchmark', () => {
    const aosBitmask = (aos: AosTrack[], required: number, excluded: number): number[] => {
        const out: number[] = [];
        for (let i = 0; i < aos.length; i += 1) {
            const t = aos[i];
            if ((t.tagMask & required) !== required) continue;
            if ((t.tagMask & excluded) !== 0) continue;
            out.push(t.id);
        }
        out.sort((a, b) => a - b);
        return out;
    };

    it('column store matches object scan exactly and is faster', { timeout: 30000 }, () => {
        const { aos, soa } = buildDataset(100000);
        const filter = { requiredMask: 0b001, excludedMask: 0b100 };
        const soaResult = Array.from(soa.query(filter));
        const aosResult = aosBitmask(aos, 0b001, 0b100);
        expect(soaResult).toEqual(aosResult);
        expect(soaResult.length).toBeGreaterThan(0);

        minOf(() => soa.query(filter), 3);
        minOf(() => aosBitmask(aos, 0b001, 0b100), 3);
        const soaMs = minOf(() => soa.query(filter), 10);
        const aosMs = minOf(() => aosBitmask(aos, 0b001, 0b100), 10);
        const speedup = aosMs / soaMs;
        console.log(`[bench] 100k bitmask SoA=${soaMs.toFixed(3)}ms AoS=${aosMs.toFixed(3)}ms speedup=${speedup.toFixed(2)}x`);
        expect(speedup).toBeGreaterThanOrEqual(1.5);
    });

    it('inverted text index beats naive 100k doc scan by at least 20x', { timeout: 30000 }, () => {
        const { aos, soa } = buildDataset(100000);
        const tokens = tokenizeText('trk7');
        const soaResult = Array.from(soa.search('trk7')).sort((a, b) => a - b);
        const aosResult: number[] = [];
        for (const t of aos) {
            const docTokens = tokenizeText(`${t.title} ${t.artist} ${t.album}`);
            let any = false;
            for (const tok of tokens) {
                if (docTokens.includes(tok)) {
                    any = true;
                    break;
                }
            }
            if (any) aosResult.push(t.id);
        }
        aosResult.sort((a, b) => a - b);
        expect(soaResult).toEqual(aosResult);
        expect(soaResult.length).toBeGreaterThan(0);

        const soaMs = minOf(() => soa.search('trk7'), 5);
        const aosMs = minOf(() => {
            for (const t of aos) {
                const docTokens = tokenizeText(`${t.title} ${t.artist} ${t.album}`);
                for (const tok of tokens) if (docTokens.includes(tok)) break;
            }
        }, 5);
        const speedup = aosMs / soaMs;
        console.log(`[bench] 100k text SoA=${soaMs.toFixed(3)}ms AoS=${aosMs.toFixed(3)}ms speedup=${speedup.toFixed(2)}x`);
        expect(speedup).toBeGreaterThanOrEqual(20);
    });
});

describe('LyricsFlat + monotonic cursor', () => {
    it('stably sorts out-of-order lines and rejects NaN/Inf/negative timestamps', () => {
        const flat = createLyricsFlat([
            { startMs: 3000, endMs: 4000, text: 'third' },
            { startMs: 1000, endMs: 1500, text: 'first' },
            { startMs: 2000, endMs: 2500, text: 'second' },
        ]);
        expect(Array.from(flat.startMs)).toEqual([1000, 2000, 3000]);
        expect(flat.texts).toEqual(['first', 'second', 'third']);
        expect(Array.from(flat.lineIndex)).toEqual([1, 2, 0]);
        expect(capture(() => createLyricsFlat([{ startMs: Number.NaN, endMs: 0, text: 'x' }])).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => createLyricsFlat([{ startMs: 0, endMs: -1, text: 'x' }])).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => createLyricsFlat([{ startMs: 500, endMs: 100, text: 'x' }])).code).toBe('INVALID_ARGUMENT');
    });

    it('locates monotonically and via binary-seek with identical results', () => {
        const n = 10000;
        const flat = createLyricsFlat(Array.from({ length: n }, (_v, i) => ({ startMs: i * 1000, endMs: i * 1000 + 500, text: `line ${i}` })));
        const reference = (time: number): number => {
            let lo = 0;
            let hi = n;
            let found = -1;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (flat.startMs[mid] <= time) {
                    found = mid;
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            return found;
        };
        const cursor = createLyricCursor(flat);
        const rng = makeLcg(0xbad);
        for (let i = 0; i < 2000; i += 1) {
            const time = Math.floor(rng() * n * 1000);
            expect(cursor.locate(time)).toBe(reference(time));
        }
        cursor.reset();
        expect(cursor.locate(0)).toBe(0);
        expect(cursor.locate(1500)).toBe(1);
        expect(cursor.locate(500)).toBe(0);
        expect(cursor.locate(-5)).toBe(-1);
        expect(capture(() => cursor.locate(Number.NaN)).code).toBe('INVALID_ARGUMENT');
    });

    it('sequential cursor beats naive linear scan by at least 20x over 10k lines', { timeout: 30000 }, () => {
        const n = 10000;
        const flat = createLyricsFlat(Array.from({ length: n }, (_v, i) => ({ startMs: i * 1000, endMs: i * 1000 + 500, text: `line ${i}` })));
        const times = Array.from({ length: n }, (_v, i) => i * 1000 + 500);
        const cursor = createLyricCursor(flat);
        const naive = (time: number): number => {
            let found = -1;
            for (let j = 0; j < n; j += 1) {
                if (flat.startMs[j] <= time) found = j;
                else break;
            }
            return found;
        };
        const cursorMs = minOf(() => {
            cursor.reset();
            for (let i = 0; i < times.length; i += 1) cursor.locate(times[i]);
        }, 10);
        const naiveMs = minOf(() => {
            for (let i = 0; i < times.length; i += 1) naive(times[i]);
        }, 3);
        const speedup = naiveMs / cursorMs;
        console.log(`[bench] 10k lyrics cursor=${cursorMs.toFixed(3)}ms naive=${naiveMs.toFixed(3)}ms speedup=${speedup.toFixed(2)}x`);
        expect(speedup).toBeGreaterThanOrEqual(20);
    });

    it('parses LRC multi-timestamp lines, skips metadata, backfills endMs', () => {
        const flat = parseLrcToFlat('[ar:someone]\n[00:01.00][00:02.50]hello\n[00:03.000]world');
        expect(flat.length).toBe(3);
        expect(Array.from(flat.startMs)).toEqual([1000, 2500, 3000]);
        expect(Array.from(flat.endMs)).toEqual([2500, 3000, 3000]);
        expect(flat.texts).toEqual(['hello', 'hello', 'world']);
    });

    it('keeps timestamped empty LRC lines and truncates the previous endMs', () => {
        const flat = parseLrcToFlat('[00:01.00]hello\n[00:02.00]\n[00:10.00]next');
        expect(flat.texts).toEqual(['hello', '', 'next']);
        expect(Array.from(flat.startMs)).toEqual([1000, 2000, 10000]);
        expect(Array.from(flat.endMs)).toEqual([2000, 10000, 10000]);
    });

    it('rejects invalid LRC timestamps, empty input, and oversized payloads', () => {
        expect(capture(() => parseLrcToFlat('[00:60.00]bad')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseLrcToFlat('[00:99.99]bad')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseLrcToFlat('   ')).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => parseLrcToFlat('[ar:someone]\n[ti:title]')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseLrcToFlat('[00:01.00]' + 'a'.repeat(1024 * 1024))).code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('parses TTML times, decodes entities in order, and blocks XXE', () => {
        const flat = parseTtmlToFlat('<tt><body><div><p begin="0s" end="2.5s">Hello &amp; bye</p><p begin="12.5s" end="12500ms">&#x4E2D;&#25991;</p></div></body></tt>');
        expect(flat.length).toBe(2);
        expect(Array.from(flat.startMs)).toEqual([0, 12500]);
        expect(Array.from(flat.endMs)).toEqual([2500, 12500]);
        expect(flat.texts).toEqual(['Hello & bye', '中文']);
        expect(parseTtmlToFlat('<p begin="0s" end="1s">&amp;lt;b&amp;gt;</p>').texts[0]).toBe('&lt;b&gt;');
        expect(parseTtmlToFlat('<p begin="01:02:03.500" end="01:02:04.000">ok</p>').startMs[0]).toBe(3723500);
        expect(capture(() => parseTtmlToFlat('<?xml version="1.0"?><!DOCTYPE tt [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><tt/>')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseTtmlToFlat('<p begin="0s" end="1s">unclosed')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseTtmlToFlat('<p begin="2s" end="1s">backwards</p>')).code).toBe('PARSE_ERROR');
    });

    it('accepts single-quoted attributes and case-insensitive <P> open tags', () => {
        const flat = parseTtmlToFlat("<p begin='0s' end='1s'>one</p><P begin='1s' end='2s'>two</P>");
        expect(flat.texts).toEqual(['one', 'two']);
        expect(Array.from(flat.startMs)).toEqual([0, 1000]);
        expect(Array.from(flat.endMs)).toEqual([1000, 2000]);
    });

    it('scans only real <p> open tags and skips pre/param/path/picture', () => {
        const flat = parseTtmlToFlat('<pre begin="0s" end="1s">a</pre><param begin="1s" end="2s">b</param><path begin="2s" end="3s">c</path><picture begin="3s" end="4s">d</picture><p begin="4s" end="5s">ok</p>');
        expect(flat.texts).toEqual(['ok']);
        expect(flat.startMs[0]).toBe(4000);
        expect(flat.endMs[0]).toBe(5000);
    });

    it('preserves CDATA literal text without tag stripping or entity decoding', () => {
        const flat = parseTtmlToFlat('<p begin="0s" end="1s">A<![CDATA[B<C>&amp;D]]>E</p>');
        expect(flat.texts).toEqual(['AB<C>&amp;DE']);
    });

    it('decodes entities in a single pass without double-decoding numeric refs', () => {
        expect(parseTtmlToFlat('<p begin="0s" end="1s">&#38;lt;</p>').texts[0]).toBe('&lt;');
        expect(parseTtmlToFlat('<p begin="0s" end="1s">&#x26;#38;</p>').texts[0]).toBe('&#38;');
    });

    it('lexically skips comments and CDATA, including fake <p> tags inside them', () => {
        expect(parseTtmlToFlat('<p begin="0s" end="1s">a<!-- fake </p> -->b</p>').texts).toEqual(['ab']);
        expect(parseTtmlToFlat('<!-- <p begin="9s" end="10s">fake</p> --><p begin="0s" end="1s">real</p>').texts).toEqual(['real']);
        expect(parseTtmlToFlat('<p begin="0s" end="1s">A<![CDATA[<p>not a line</p>]]>B</p>').texts).toEqual(['A<p>not a line</p>B']);
        expect(capture(() => parseTtmlToFlat('<p begin="0s" end="1s">a<!-- unclosed</p>')).code).toBe('PARSE_ERROR');
        expect(capture(() => parseTtmlToFlat('<p begin="0s" end="1s">a<![CDATA[unclosed</p>')).code).toBe('PARSE_ERROR');
    });

    it('turns <br> (any case or self-closing form) into newlines and strips other tags', () => {
        expect(parseTtmlToFlat('<p begin="0s" end="1s">a<br>b</p>').texts).toEqual(['a\nb']);
        expect(parseTtmlToFlat('<p begin="0s" end="1s">a<BR/>b<br />c</p>').texts).toEqual(['a\nb\nc']);
        expect(parseTtmlToFlat('<p begin="0s" end="1s">a<span>b</span>c</p>').texts).toEqual(['abc']);
    });

    it('keeps __proto__ out of Object.prototype and rejects oversized TTML', () => {
        parseTtmlToFlat('<p begin="0s" end="1s">{"__proto__":{"polluted":true}}</p>');
        expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain('polluted');
        expect(capture(() => parseTtmlToFlat('<p begin="0s" end="1s">' + 'a'.repeat(1024 * 1024) + '</p>')).code).toBe('PAYLOAD_TOO_LARGE');
    });
});

describe('audio ring, in-place FFT, and spectral analyzer', () => {
    it('ring buffer wraps, copies windows, and indexes oldest-first', () => {
        const ring = createFloat32Ring(4);
        ring.pushBlock([1, 2, 3]);
        expect(ring.length).toBe(3);
        expect(ring.at(0)).toBe(1);
        expect(ring.at(2)).toBe(3);
        expect(ring.at(3)).toBeUndefined();
        ring.push(4);
        ring.push(5);
        expect(ring.length).toBe(4);
        expect(ring.at(0)).toBe(2);
        expect(ring.at(3)).toBe(5);
        const dst = new Float32Array(3);
        ring.copyWindowInto(dst);
        expect(Array.from(dst)).toEqual([3, 4, 5]);
        ring.clear();
        expect(ring.length).toBe(0);
        expect(capture(() => createFloat32Ring(6)).code).toBe('INVALID_ARGUMENT');
    });

    it('satisfies Parseval and yields exact impulse spectrum', () => {
        const n = 1024;
        const real = new Float32Array(n);
        const imag = new Float32Array(n);
        const rng = makeLcg(0xfeed);
        let timeEnergy = 0;
        for (let i = 0; i < n; i += 1) {
            const v = (rng() - 0.5) * 2;
            real[i] = v;
            timeEnergy += v * v;
        }
        fftInPlace(real, imag);
        let freqEnergy = 0;
        for (let i = 0; i < n; i += 1) freqEnergy += real[i] * real[i] + imag[i] * imag[i];
        const ratio = freqEnergy / (n * timeEnergy);
        expect(Math.abs(ratio - 1)).toBeLessThan(1e-4);

        const delta = new Float32Array(n);
        const dimg = new Float32Array(n);
        delta[0] = 1;
        fftInPlace(delta, dimg);
        for (let i = 0; i < n; i += 1) {
            expect(Math.abs(delta[i] - 1)).toBeLessThan(1e-5);
            expect(Math.abs(dimg[i])).toBeLessThan(1e-5);
        }
        expect(capture(() => fftInPlace(new Float32Array(10), new Float32Array(10))).code).toBe('INVALID_ARGUMENT');
    });

    it('runs FFT and analyzeFrame with zero heap allocation', () => {
        const n = 1024;
        const real = new Float32Array(n);
        const imag = new Float32Array(n);
        const rng = makeLcg(0xabc);
        for (let i = 0; i < n; i += 1) real[i] = rng() - 0.5;
        const analyzer = createSpectralAnalyzer(n, 48000);
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i += 1) samples[i] = rng() - 0.5;

        const names = ['Float32Array', 'Float64Array', 'Uint32Array', 'Int32Array', 'Array'] as const;
        const g = globalThis as Record<string, unknown>;
        const originals = new Map<string, unknown>();
        let allocations = 0;
        for (const name of names) {
            originals.set(name, g[name]);
            const Ctor = g[name] as new (...args: never[]) => unknown;
            g[name] = new Proxy(Ctor, {
                construct(target, args, newTarget) {
                    allocations += 1;
                    return Reflect.construct(target, args, newTarget);
                },
            });
        }
        try {
            fftInPlace(real, imag);
            const f1 = analyzer.analyzeFrame(samples);
            const f2 = analyzer.analyzeFrame(samples);
            expect(f1).toBe(f2);
        } finally {
            for (const name of names) g[name] = originals.get(name);
        }
        expect(allocations).toBe(0);
    });

    it('computes spectral frame features and circular phase confidence', () => {
        const analyzer = createSpectralAnalyzer(1024, 48000);
        const samples = new Float32Array(1024);
        const bin = 100;
        for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin((Math.PI * 2 * bin * i) / 1024);
        const frame = analyzer.analyzeFrame(samples);
        expect(frame.rms).toBeGreaterThan(0.1);
        expect(frame.peakBin).toBe(bin);
        expect(frame.centroidHz).toBeGreaterThan(0);

        const aligned = new Float32Array(8).fill(0);
        expect(circularPhaseConfidence(aligned, 8)).toBeCloseTo(1, 5);
        const spread = new Float32Array([0, 1.5707963, 3.1415927, 4.712389]);
        expect(circularPhaseConfidence(spread, 4)).toBeCloseTo(0, 5);
        expect(capture(() => circularPhaseConfidence(aligned, 9)).code).toBe('INVALID_ARGUMENT');
    });
});

describe('zero-dep, LOC, and hygiene guards', () => {
    const dataDir = path.resolve(import.meta.dirname, '../../../../src/core/data');
    const files = ['librarySoA.ts', 'lyricsFlat.ts', 'audioRing.ts', 'index.ts'];
    const specifierPattern = /(?:from\s*|import\s*\(\s*|import\s*)(['"])([^'"]+)\1/g;

    it.each(files)('%s imports only relative .ts modules (zero third-party deps)', (file) => {
        const source = readFileSync(path.join(dataDir, file), 'utf8');
        const specifiers = Array.from(source.matchAll(specifierPattern), (match) => match[2]);
        for (const specifier of specifiers) {
            expect(specifier.startsWith('./') || specifier.startsWith('../'), `${file} imports ${specifier}`).toBe(true);
            if (specifier.startsWith('./') || specifier.startsWith('../')) {
                expect(specifier.endsWith('.ts'), `${file} must import with .ts suffix: ${specifier}`).toBe(true);
            }
        }
        expect(source).not.toMatch(/\brequire\s*\(/);
        expect(source).not.toMatch(/\bconsole\.(log|info|warn|error|debug)\s*\(/);
    });

    it('production modules stay within the 850 LOC budget, with no any / eslint-disable', () => {
        let total = 0;
        for (const file of files) {
            const source = readFileSync(path.join(dataDir, file), 'utf8');
            const loc = source.split('\n').filter((line) => {
                const trimmed = line.trim();
                return trimmed !== '' && !trimmed.startsWith('//');
            }).length;
            total += loc;
            expect(source).not.toMatch(/\bany\b/);
            expect(source).not.toMatch(/eslint-disable/);
        }
        expect(total).toBeLessThanOrEqual(850);
    });

    it('never ships .orca/bot-tools.json', () => {
        expect(existsSync(path.resolve(import.meta.dirname, '../../../../.orca/bot-tools.json'))).toBe(false);
    });
});
