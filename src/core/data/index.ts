// src/core/data/index.ts
// Wave 2A 数据结构与算法核统一出口：SoA 曲库、扁平歌词时间轴、音频环形原地 FFT。
export {
    CompactStringTable,
    LibrarySoA,
    createLibrarySoA,
    tokenizeText,
} from './librarySoA.ts';
export type { LibraryQuery, LibrarySoAOptions, TrackInput } from './librarySoA.ts';
export {
    createLyricCursor,
    createLyricsFlat,
    parseLrcToFlat,
    parseTtmlToFlat,
} from './lyricsFlat.ts';
export type { LyricCursor, LyricLine, LyricsFlat } from './lyricsFlat.ts';
export {
    circularPhaseConfidence,
    createFloat32Ring,
    createSpectralAnalyzer,
    fftInPlace,
} from './audioRing.ts';
export type { Float32Ring, SpectralAnalyzer, SpectralFrame } from './audioRing.ts';
export { createMiniXmlDomParser } from './miniXmlDom.ts';
export type { MiniXmlAttribute, MiniXmlDocument, MiniXmlDomParser, MiniXmlElement, MiniXmlNode, MiniXmlText } from './miniXmlDom.ts';
