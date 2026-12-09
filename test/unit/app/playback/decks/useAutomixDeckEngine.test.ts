// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSong, SongResult } from '@/types';
import type { useAutomixDecks } from '@/services/automix/useAutomixDecks';
import { useAutomixDeckEngine, type AutomixDeckEngineDeps } from '@/components/app/playback/decks/useAutomixDeckEngine';
import { mountHook } from '../../helpers/probe';

// test/unit/app/playback/decks/useAutomixDeckEngine.test.ts — automix 的两副 deck：本地曲目字节读取器的登记与注销、HiFi / 外部播放器时的闸门、切歌与缓存回调的接线。

const mocks = vi.hoisted(() => ({
    registerLocalTrackFileReader: vi.fn(),
    getLocalSongArrayBuffer: vi.fn(),
    useHifiAutomixGate: vi.fn((): boolean => false),
    useExternalAutomixGate: vi.fn((): boolean => false),
    getActiveChain: vi.fn(),
    useAutomixDecks: vi.fn(),
    useStemMixer: vi.fn(),
}));

vi.mock('@/services/analysis/trackAudio', () => ({ registerLocalTrackFileReader: mocks.registerLocalTrackFileReader }));
vi.mock('@/services/localMusicService', () => ({ getLocalSongArrayBuffer: mocks.getLocalSongArrayBuffer }));
vi.mock('@/components/hifi/useHifiAutomixGate', () => ({ useHifiAutomixGate: mocks.useHifiAutomixGate }));
vi.mock('@/components/app/playback/externalPlaybackGate', () => ({ useExternalAutomixGate: mocks.useExternalAutomixGate }));
vi.mock('@/services/automix/useAutomixDecks', () => ({ useAutomixDecks: mocks.useAutomixDecks }));
vi.mock('@/services/stemMixer/useStemMixer', () => ({ useStemMixer: mocks.useStemMixer }));

type DeckOptions = Parameters<typeof useAutomixDecks>[0];

const song = (id: number): SongResult => ({
    id, name: `Track ${id}`, artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000,
} as SongResult);
const localSong = Object.assign(song(1), { isLocal: true, localRef: { songId: 'local-1' } });
/** 资料库里的那一首，按 id 就对上这首本地歌的 localRef.songId。 */
const librarySong = { id: 'local-1', title: 'Track 1' } as unknown as LocalSong;
const handleNextTrack = vi.fn();
const cachePlayedOut = vi.fn();

let deps: AutomixDeckEngineDeps;

beforeEach(() => {
    mocks.useAutomixDecks.mockReturnValue({ getActiveChain: mocks.getActiveChain } as unknown as ReturnType<typeof useAutomixDecks>);
    mocks.useHifiAutomixGate.mockReturnValue(false);
    mocks.useExternalAutomixGate.mockReturnValue(false);
    deps = {
        audioRef: { current: null },
        audioContextRef: { current: null },
        currentSongKeyRef: { current: null },
        coverUrl: null,
        loopMode: 'off',
        isEnabled: true,
        transition: {} as unknown as DeckOptions['transition'],
        currentSong: localSong,
        handleNextTrack,
        cachePlayedOutRef: { current: cachePlayedOut },
        localSongs: [librarySong] as unknown as AutomixDeckEngineDeps['localSongs'],
    };
});

afterEach(() => {
    vi.clearAllMocks();
});

const deckOptions = (): DeckOptions => mocks.useAutomixDecks.mock.calls.at(-1)?.[0] as DeckOptions;
/** deck 组的回调在它的选项里是可选的：这里要断言的就是它们在，缺了算这份测试写错。 */
const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('deck option missing');
    return value;
};
const mount = () => mountHook(() => useAutomixDeckEngine(deps));

describe('useAutomixDeckEngine', () => {
    it('hands every analyser one reader for a local track, and takes it back when the decks unmount', () => {
        const probe = mount();
        expect(mocks.registerLocalTrackFileReader).toHaveBeenCalledOnce();
        expect(mocks.registerLocalTrackFileReader).toHaveBeenCalledWith(deckOptions().getLocalStemBytes);

        probe.unmount();
        expect(mocks.registerLocalTrackFileReader).toHaveBeenLastCalledWith(null);
    });

    it('the reader reads off the library song found by id, off the song itself when the library does not have it, and nothing for a song that is not local', async () => {
        mount();
        const reader = required(deckOptions().getLocalStemBytes);
        const bytes = new ArrayBuffer(8);
        mocks.getLocalSongArrayBuffer.mockResolvedValue(bytes);

        expect(await reader(localSong)).toBe(bytes);
        expect(mocks.getLocalSongArrayBuffer).toHaveBeenLastCalledWith(librarySong);

        const notInLibrary = Object.assign(song(2), { isLocal: true, localRef: { songId: 'local-2' } });
        await reader(notInLibrary);
        expect(mocks.getLocalSongArrayBuffer).toHaveBeenLastCalledWith(notInLibrary);

        expect(await reader(song(3))).toBeNull();
        expect(mocks.getLocalSongArrayBuffer).toHaveBeenCalledTimes(2);
    });

    it('a new library means a new reader, registered in place of the old one', () => {
        const probe = mount();
        const first = deckOptions().getLocalStemBytes;

        deps = { ...deps, localSongs: [librarySong, librarySong] };
        probe.rerender();
        expect(mocks.registerLocalTrackFileReader).toHaveBeenCalledTimes(3);
        expect(deckOptions().getLocalStemBytes).not.toBe(first);
    });

    it('the decks stay off while this song or the next one is on HiFi or on a provider own player', () => {
        const probe = mount();
        expect(deckOptions().isEnabled).toBe(true);

        mocks.useHifiAutomixGate.mockReturnValue(true);
        probe.rerender();
        expect(deckOptions().isEnabled).toBe(false);

        mocks.useHifiAutomixGate.mockReturnValue(false);
        mocks.useExternalAutomixGate.mockReturnValue(true);
        probe.rerender();
        expect(deckOptions().isEnabled).toBe(false);
        expect(mocks.useStemMixer).toHaveBeenLastCalledWith(expect.objectContaining({ hifiBlocked: false, externalBlocked: true }));

        mocks.useExternalAutomixGate.mockReturnValue(false);
        deps = { ...deps, isEnabled: false };
        probe.rerender();
        expect(deckOptions().isEnabled).toBe(false);
    });

    it('advances the queue from the song the app is on, early enough for the blend, and without navigating to the player', () => {
        mount();
        required(deckOptions().onAdvanceTrack)();
        expect(handleNextTrack).toHaveBeenCalledWith({
            allowStopOnMissing: true,
            shouldNavigateToPlayer: false,
            fromSong: localSong,
            isAutomixAdvance: true,
        });
    });

    it('with no song on, the advance names nothing as stepped from', () => {
        deps = { ...deps, currentSong: null };
        mount();
        required(deckOptions().onAdvanceTrack)();
        expect(handleNextTrack).toHaveBeenCalledWith({
            allowStopOnMissing: true,
            shouldNavigateToPlayer: false,
            fromSong: undefined,
            isAutomixAdvance: true,
        });
    });

    it('a deck that played out is given to the media-cache writer, and the stem mixer gets the active chain and both gates', () => {
        mount();
        required(deckOptions().onDeckPlayedOut)(localSong, 'blob:deck');
        expect(cachePlayedOut).toHaveBeenCalledWith(localSong, 'blob:deck');

        expect(mocks.useStemMixer).toHaveBeenLastCalledWith({
            audioRef: deps.audioRef,
            audioContextRef: deps.audioContextRef,
            getActiveChain: mocks.getActiveChain,
            hifiBlocked: false,
            externalBlocked: false,
        });
    });
});
