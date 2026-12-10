import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { DEFAULT_TEMPERA_TUNING } from '../../../types';
import type { Line, TemperaTuning } from '../../../types';
import { extractRepresentativeColors } from '../../../utils/colorExtractor';
import { loadTemperaLayerImageBlobs } from '../../../services/temperaLayerImages';
import type { VisualizerSharedProps } from '../definition';
import type { PixiSceneSong } from '../pixi/pixiSceneRuntime';
import { usePixiSceneShell } from '../pixi/usePixiSceneShell';
import type {
    TemperaPixiRuntime,
    TemperaSongContext,
} from './createTemperaPixiRuntime';
import { compileTemperaProgram } from './temperaProgram';
import type { TemperaProgram } from './types';

// src/components/visualizer/tempera/VisualizerTempera.tsx
// Mounts the lazily loaded Pixi director while React retains shell and subtitle responsibilities.
// 外壳本身（字幕层、兜底文字、换歌、暂停）在 pixi/usePixiSceneShell 里；这里只剩凝彩自己的输入：封面色、图片层、编译。
const EMPTY_TEMPERA_LINES: Line[] = [];

/** 纯音乐 / 歌词还没到：整首都是 ♪ 虚拟行，构图照常换。 */
const INSTRUMENTAL_TEMPERA_LINES: Line[] = Array.from({ length: 60 }, (_, index) => ({
    id: `virtual-block-${index}`,
    startTime: index * 8,
    endTime: index * 8 + 6,
    fullText: '♪',
    words: [],
    isChorus: false,
}));

/** 凝彩沿用自己原来那两组字幕字号（跟着歌词字号缩放）；各模式共用的那一组是给别的样式的，换过去字号就变了。 */
const resolveTemperaSubtitleFontSizes = (lyricsFontScale: number) => ({
    translationFontSize: `clamp(${1.05 * lyricsFontScale}rem, ${2.2 * lyricsFontScale}vw, ${1.25 * lyricsFontScale}rem)`,
    upcomingFontSize: `clamp(${0.9 * lyricsFontScale}rem, ${1.8 * lyricsFontScale}vw, ${1.05 * lyricsFontScale}rem)`,
});

const VisualizerTempera: React.FC<VisualizerSharedProps> = (props) => {
    const {
        showText = true,
        lyricsFontScale = 1,
        staticMode = false,
        coverUrl,
        temperaLayerImageAssets,
        temperaTuning = DEFAULT_TEMPERA_TUNING,
    } = props;
    const [coverColors, setCoverColors] = useState<string[]>([]);
    const [imageBlobs, setImageBlobs] = useState<Map<string, Blob>>(() => new Map());

    // Cover-art colours feed the gradient colour mode only; the other modes derive everything
    // from the theme, so there is no reason to decode the artwork for them.
    const needsCoverColors = temperaTuning.colorMode === 'gradient';
    useEffect(() => {
        if (!needsCoverColors || !coverUrl) {
            setCoverColors([]);
            return undefined;
        }
        let active = true;
        void extractRepresentativeColors(coverUrl, 5).then(colors => {
            if (active) setCoverColors(colors);
        }).catch(() => {
            if (active) setCoverColors([]);
        });
        return () => {
            active = false;
        };
    }, [coverUrl, needsCoverColors]);

    // The placed images live in IndexedDB; only their ids and placement ride in the tuning.
    // Blobs are handed to the renderer as-is, which decodes them itself - see the note there
    // on why an object URL would not survive Pixi's asset loader.
    const layerImages = temperaTuning.layerImages;
    const layerImagesRef = useRef(layerImages);
    layerImagesRef.current = layerImages;
    const injectedAssetsRef = useRef(temperaLayerImageAssets);
    injectedAssetsRef.current = temperaLayerImageAssets;
    // Keyed on the id set, not the array: dragging a slider hands down a new array every
    // pointer move, and re-reading storage for each of those would be pure waste.
    const layerImageIds = layerImages.map(image => image.id).join('|');
    const injectedAssetIds = (temperaLayerImageAssets ?? []).map(asset => asset.id).join('|');
    useEffect(() => {
        const placements = layerImagesRef.current;
        const injected = injectedAssetsRef.current;
        if (placements.length === 0) {
            // The map is part of the runtime's rebuild key: a new empty one in place of the empty one
            // it mounted with threw away the WebGL runtime being made and made another.
            setImageBlobs(blobs => (blobs.size === 0 ? blobs : new Map()));
            return undefined;
        }
        let active = true;
        // The OBS overlay ships the pool inline because that page has no access to the app's
        // IndexedDB; when it does, storage is not consulted at all.
        const load = injected && injected.length > 0
            ? Promise.all(injected.map(async asset => [
                asset.id,
                await fetch(asset.url).then(response => response.blob()),
            ] as const)).then(entries => new Map(entries))
            : loadTemperaLayerImageBlobs(placements);
        void load.then(blobs => {
            if (active) setImageBlobs(blobs);
        }).catch(() => {
            if (active) setImageBlobs(new Map());
        });
        return () => {
            active = false;
        };
    }, [layerImageIds, injectedAssetIds]);

    // 关了文字不画 ♪：纯音乐的虚拟行同样编成空程序。tuning 就地推给运行时，不在这里重编译。
    const wholeLineLyrics = temperaTuning.wholeLineLyrics;
    const compile = useCallback(
        (lines: Line[], songSeed: string | number | undefined) => compileTemperaProgram(
            showText ? lines : EMPTY_TEMPERA_LINES,
            songSeed,
            { wholeLineLyrics },
        ),
        [showText, wholeLineLyrics],
    );
    const compileInstrumental = useCallback(
        (songSeed: string | number | undefined) => compile(INSTRUMENTAL_TEMPERA_LINES, songSeed),
        [compile],
    );

    // 封面色只进渐变配色；它解析出来的时候歌已经换了身份，运行时经换歌就地接过去（同一个 seed，直接替换）。
    const withCoverColors = useCallback(
        (song: PixiSceneSong<TemperaProgram>): TemperaSongContext => ({ ...song, coverColors }),
        [coverColors],
    );

    // 分辨率与抗锯齿（#929）：倍数乘在 textureResolution 上，运行时就地改渲染器的 resolution；
    // 抗锯齿「自动」是原来的 !postProcessEnabled（开了后处理画面画进滤镜自己的多重采样目标，画布 MSAA 只剩画框边缘受益），
    // 建上下文时才定，所以变了由外壳重建运行时。预览（样式架小图、样式窗口、主题乐园）不跟这两个设置。
    return usePixiSceneShell<TemperaPixiRuntime, TemperaProgram, TemperaTuning, TemperaSongContext>({
        props,
        defaultSeed: 'tempera',
        tuning: temperaTuning,
        label: 'Tempera',
        compile,
        compileInstrumental,
        // Only inputs that genuinely need a new WebGL context and texture pool. The song is
        // handed to the live runtime instead - see TemperaPixiRuntime.swapSong. Tuning is pushed
        // into the live renderer rather than rebuilding it: a rebuild per pointer move
        // re-initialises WebGL, re-decodes every placed image and re-measures every line.
        rebuildKey: () => [imageBlobs, lyricsFontScale, staticMode],
        antialiasWhenAuto: tuning => !tuning.postProcessEnabled,
        isBlank: program => program.paragraphs.length === 0,
        subtitleFontSizes: resolveTemperaSubtitleFontSizes,
        song: withCoverColors,
        create: async (song, { host, signal, antialias, currentTime, latest }) => {
            const { TemperaPixiRuntime } = await import('./createTemperaPixiRuntime');
            const live = latest();
            return TemperaPixiRuntime.create({
                host,
                song,
                tuning: live.tuning,
                currentTime,
                lyricsFontScale,
                staticMode,
                imageBlobs,
                renderScale: live.renderScale,
                antialias,
                paused: live.paused,
                songTitle: live.metadata.title,
                songArtist: live.metadata.artist,
                songAlbum: live.metadata.album,
                signal,
            });
        },
        swap: (runtime, song, signal) => runtime.swapSong(song, signal),
        fallbackFontWeight: 600,
    });
};

export default VisualizerTempera;
