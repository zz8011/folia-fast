import { type ComponentProps } from 'react';
import AppShell from './AppShell';
import SceneHost from '../scenes/engine/SceneHost';
import WallHandoffLayers from './wall-layers/WallHandoffLayers';
import SurfacePlaybackHost from './playback/surface/SurfacePlaybackHost';
import StageSessionEmptyState from './stage/StageSessionEmptyState';
import AppOverlays from './overlays/AppOverlays';
import AppHostLayers from './hosts/AppHostLayers';
import { AudioDecks } from './playback/AudioDecks';
import type { AudioDeckEventsDeps } from './playback/decks/createAudioDeckEvents';
import { PlayerBottomBarLayoutContext } from '../floating-player/PlayerBottomBarLayoutContext';
import { FoliumStageLayerSlot } from '../../mods/folium/registries/stageLayers';
import { PlayerState } from '../../types';
import type { PlaybackRoute } from '../../types/hifi';
import type { useVisualizerRendererModel } from '../visualizer/useVisualizerRendererModel';
import { visualizerBackdropStyle } from './presentation/playerVisualizerBackdrop';

// src/components/app/AppScene.tsx — 应用顶层主视图 JSX：AppShell 壳、双 deck 音频、墙切换层、可视化层、舞台空态、弹层与 Folium 舞台层，App 只把它拼起来。

export interface AppSceneProps {
    appStyle: ComponentProps<typeof AppShell>['appStyle'];
    isElectronWindow: boolean;
    hideFullscreenButton: boolean;
    usesCustomWindowChrome: boolean;
    transparentPlayerBackground: boolean;
    wallpaperMode: boolean;
    showTransparentWindowBorder: boolean;
    isPlayerView: boolean;
    isTitlebarRevealed: boolean;
    alwaysShowMainWindowTitlebar: boolean;
    isMainWindowClickThroughEnabled: boolean;
    isClickThroughToggleHotspotActive: boolean;
    setIsClickThroughToggleHotspotActive: (next: boolean) => void;
    isDaylight: boolean;
    theme: ComponentProps<typeof AppShell>['theme'];
    onClickThroughTransportAction: ComponentProps<typeof AppShell>['onClickThroughTransportAction'];
    audioDecksEvents: AudioDeckEventsDeps;
    playbackRoute: PlaybackRoute;
    wallToolsHost: ComponentProps<typeof WallHandoffLayers>['host'];
    wallHandoff: ComponentProps<typeof WallHandoffLayers>['wallHandoff'];
    currentView: ComponentProps<typeof WallHandoffLayers>['currentView'];
    isHomeFullyHidden: boolean;
    shouldShowHomeSurface: boolean;
    isHomeSurfaceRevealed: boolean;
    holdsHomeForFlight: boolean;
    hasWallLeft: boolean;
    homeModel: ComponentProps<typeof WallHandoffLayers>['homeModel'];
    commandPaletteContext: ComponentProps<typeof AppHostLayers>['commandPaletteContext'];
    commandPalette: ComponentProps<typeof AppHostLayers>['commandPalette'];
    effectiveLoopMode: ComponentProps<typeof WallHandoffLayers>['effectiveLoopMode'];
    onFmTrash: ComponentProps<typeof WallHandoffLayers>['onFmTrash'];
    isStageActive: boolean;
    stageControlDisabled: boolean;
    visualizerRendererModel: ReturnType<typeof useVisualizerRendererModel>;
    displaySong: ComponentProps<typeof WallHandoffLayers>['currentSong'];
    displayPlayerState: ComponentProps<typeof WallHandoffLayers>['playerState'];
    displayDuration: number;
    canTogglePlayback: boolean;
    queue: ComponentProps<typeof WallHandoffLayers>['queue'];
    reduceLatticeMotion: boolean;
    exploreProviderId: ComponentProps<typeof WallHandoffLayers>['exploreProviderId'];
    onBack: ComponentProps<typeof WallHandoffLayers>['onBack'];
    onGoHome: ComponentProps<typeof WallHandoffLayers>['onGoHome'];
    onOpenPlayer: ComponentProps<typeof WallHandoffLayers>['onOpenPlayer'];
    playSong: ComponentProps<typeof WallHandoffLayers>['playSong'];
    onTogglePlayback: ComponentProps<typeof WallHandoffLayers>['onTogglePlayback'];
    onSeek: ComponentProps<typeof WallHandoffLayers>['onSeek'];
    onOpenCollection: ComponentProps<typeof WallHandoffLayers>['onOpenCollection'];
    shouldHidePlayerCursor: boolean;
    idleCursorHidden: boolean;
    fadesIn: boolean;
    blursVisualizerBackdrop: boolean;
    handleContainerClick: () => void;
    shouldMountVisualizer: boolean;
    songThemePair: ComponentProps<typeof SceneHost>['songThemePair'];
    stageSource: ComponentProps<typeof StageSessionEmptyState>['stageSource'];
    stageActiveEntryKind: ComponentProps<typeof StageSessionEmptyState>['stageActiveEntryKind'];
    nowPlayingConnectionStatus: ComponentProps<typeof StageSessionEmptyState>['nowPlayingConnectionStatus'];
    playerCapConnectionStatus: ComponentProps<typeof StageSessionEmptyState>['playerCapConnectionStatus'];
    appOverlaysModel: ComponentProps<typeof AppOverlays>['model'];
    appDialogsModel: ComponentProps<typeof AppHostLayers>['appDialogsModel'];
    backgroundLyricHeld: boolean;
    transitionAnimation: ComponentProps<typeof AppHostLayers>['transitionAnimation'];
    transitionMode: ComponentProps<typeof AppHostLayers>['transitionMode'];
    isLyricMatchOpen: boolean;
    currentSong: ComponentProps<typeof AppHostLayers>['currentSong'];
    playerPanelModel: ComponentProps<typeof AppHostLayers>['playerPanelModel'];
    saveEditedAiDualTheme: ComponentProps<typeof AppHostLayers>['saveEditedAiDualTheme'];
    saveCustomDualTheme: ComponentProps<typeof AppHostLayers>['saveCustomDualTheme'];
    addPickedSongsToOnlinePlaylist: ComponentProps<typeof AppHostLayers>['addPickedSongsToOnlinePlaylist'];
    createOnlinePlaylistWithSongs: ComponentProps<typeof AppHostLayers>['createOnlinePlaylistWithSongs'];
    addPickedSongsToNavidromePlaylist: ComponentProps<typeof AppHostLayers>['addPickedSongsToNavidromePlaylist'];
    createNavidromePlaylistWithSongs: ComponentProps<typeof AppHostLayers>['createNavidromePlaylistWithSongs'];
    isFoliaSongLiked: ComponentProps<typeof AppHostLayers>['isFoliaSongLiked'];
    scratchpadPlayback: ComponentProps<typeof AppHostLayers>['scratchpadPlayback'];
    scratchpadQueue: ComponentProps<typeof AppHostLayers>['scratchpadQueue'];
    isPlayerChromeHidden: boolean;
    accountController: ComponentProps<typeof AppHostLayers>['accountController'];
    signOutDialog: ComponentProps<typeof AppHostLayers>['signOutDialog'];
    startupExperience: ComponentProps<typeof AppHostLayers>['startupExperience'];
    visualizerMode: ComponentProps<typeof AppHostLayers>['visualizerMode'];
    isLyricsLoading: boolean;
    lyricSegmentationActions: ComponentProps<typeof AppHostLayers>['lyricSegmentationActions'];
    stageTrackPillOnScreen: boolean;
    nextUpTrack: ComponentProps<typeof AppHostLayers>['nextUpTrack'];
}

const AppScene = ({
    appStyle,
    isElectronWindow,
    hideFullscreenButton,
    usesCustomWindowChrome,
    transparentPlayerBackground,
    wallpaperMode,
    showTransparentWindowBorder,
    isPlayerView,
    isTitlebarRevealed,
    alwaysShowMainWindowTitlebar,
    isMainWindowClickThroughEnabled,
    isClickThroughToggleHotspotActive,
    setIsClickThroughToggleHotspotActive,
    isDaylight,
    theme,
    onClickThroughTransportAction,
    audioDecksEvents,
    playbackRoute,
    wallToolsHost,
    wallHandoff,
    currentView,
    isHomeFullyHidden,
    shouldShowHomeSurface,
    isHomeSurfaceRevealed,
    holdsHomeForFlight,
    hasWallLeft,
    homeModel,
    commandPaletteContext,
    commandPalette,
    effectiveLoopMode,
    onFmTrash,
    isStageActive,
    stageControlDisabled,
    visualizerRendererModel,
    displaySong,
    displayPlayerState,
    displayDuration,
    canTogglePlayback,
    queue,
    reduceLatticeMotion,
    exploreProviderId,
    onBack,
    onGoHome,
    onOpenPlayer,
    playSong,
    onTogglePlayback,
    onSeek,
    onOpenCollection,
    shouldHidePlayerCursor,
    idleCursorHidden,
    fadesIn,
    blursVisualizerBackdrop,
    handleContainerClick,
    shouldMountVisualizer,
    songThemePair,
    stageSource,
    stageActiveEntryKind,
    nowPlayingConnectionStatus,
    playerCapConnectionStatus,
    appOverlaysModel,
    appDialogsModel,
    backgroundLyricHeld,
    transitionAnimation,
    transitionMode,
    isLyricMatchOpen,
    currentSong,
    playerPanelModel,
    saveEditedAiDualTheme,
    saveCustomDualTheme,
    addPickedSongsToOnlinePlaylist,
    createOnlinePlaylistWithSongs,
    addPickedSongsToNavidromePlaylist,
    createNavidromePlaylistWithSongs,
    isFoliaSongLiked,
    scratchpadPlayback,
    scratchpadQueue,
    isPlayerChromeHidden,
    accountController,
    signOutDialog,
    startupExperience,
    visualizerMode,
    isLyricsLoading,
    lyricSegmentationActions,
    stageTrackPillOnScreen,
    nextUpTrack,
}: AppSceneProps) => (
    <AppShell
        appStyle={appStyle}
        isElectronWindow={isElectronWindow}
        hideFullscreenButton={hideFullscreenButton}
        usesCustomWindowChrome={usesCustomWindowChrome}
        useCustomWindowRadius={isElectronWindow && transparentPlayerBackground && !wallpaperMode}
        showTransparentWindowBorder={showTransparentWindowBorder}
        isPlayerView={isPlayerView}
        isTitlebarRevealed={isTitlebarRevealed}
        alwaysShowMainWindowTitlebar={alwaysShowMainWindowTitlebar}
        isMainWindowClickThroughEnabled={isMainWindowClickThroughEnabled}
        showMainWindowClickThroughToggle={isMainWindowClickThroughEnabled ? isClickThroughToggleHotspotActive : isTitlebarRevealed}
        isDaylight={isDaylight}
        theme={theme}
        onToggleMainWindowClickThrough={() => {
            const nextEnabled = !isMainWindowClickThroughEnabled;
            if (!nextEnabled) {
                setIsClickThroughToggleHotspotActive(false);
            }
            void window.electron?.setMainWindowClickThroughEnabled?.(nextEnabled);
            if (!nextEnabled) {
                void window.electron?.setMainWindowClickThroughUnlockHover?.(false);
            }
        }}
        onClickThroughTransportAction={onClickThroughTransportAction}
        audioElement={<AudioDecks events={audioDecksEvents} playbackRoute={playbackRoute} />}
    >

        <WallHandoffLayers
            host={wallToolsHost}
            wallHandoff={wallHandoff}
            currentView={currentView}
            isHomeFullyHidden={isHomeFullyHidden}
            shouldShowHomeSurface={shouldShowHomeSurface}
            isHomeSurfaceRevealed={isHomeSurfaceRevealed}
            holdsHomeForFlight={holdsHomeForFlight}
            hasWallLeft={hasWallLeft}
            homeModel={homeModel}
            commandPaletteContext={commandPaletteContext}
            commandPalette={commandPalette}
            effectiveLoopMode={effectiveLoopMode}
            onFmTrash={onFmTrash}
            isStageActive={isStageActive}
            stageControlDisabled={stageControlDisabled}
            visualizerRendererModel={visualizerRendererModel}
            currentSong={displaySong}
            playerState={displayPlayerState}
            playbackDuration={displayDuration}
            canTogglePlayback={canTogglePlayback}
            queue={queue}
            isDaylight={isDaylight}
            reduceLatticeMotion={reduceLatticeMotion}
            exploreProviderId={exploreProviderId}
            onBack={onBack}
            onGoHome={onGoHome}
            onOpenPlayer={onOpenPlayer}
            playSong={playSong}
            onTogglePlayback={onTogglePlayback}
            onSeek={onSeek}
            onOpenCollection={onOpenCollection}
        />

        {/* Folium `playback.surface`: a source's own picture under the player page, kept for the window's life. */}
        <SurfacePlaybackHost visible={currentView === 'player'} />

        {/* --- VISUALIZER (Background Layer & Main Click Target) --- */}
        {/* 指针隐藏跟着控制栏的空闲时钟走，不另起一套计时：控件收起时页面上已经没有可点的东西，
            所以指针一起消失；任何鼠标移动都会同时唤回两者。class 只挂在这个视觉层容器上，
            弹窗、命令面板、浮动控件和标题栏按钮都是它的兄弟节点，不在作用域内。 */}
        {/* The visualizer is away while the wall covers it. When it is taken down and put
            back, and when it comes up in a fade of this layer, is wallLayer.ts's. */}
        <div
            className={`absolute inset-0 z-0${(shouldHidePlayerCursor || idleCursorHidden) ? ' cursor-auto-hidden' : ''}${fadesIn ? ' visualizer-comes-up' : ''}`}
            data-testid="player-visual-surface"
            data-library-backdrop-blur={blursVisualizerBackdrop || undefined}
            style={visualizerBackdropStyle(blursVisualizerBackdrop)}
            onClick={handleContainerClick}
        >
            <PlayerBottomBarLayoutContext.Provider value={currentView === 'player'}>
                {shouldMountVisualizer && <SceneHost {...visualizerRendererModel} songThemePair={songThemePair} animateStyleSwitch />}
            </PlayerBottomBarLayoutContext.Provider>
        </div>

        <StageSessionEmptyState
            stageSource={stageSource}
            stageActiveEntryKind={stageActiveEntryKind}
            nowPlayingConnectionStatus={nowPlayingConnectionStatus}
            playerCapConnectionStatus={playerCapConnectionStatus}
        />

        <AppOverlays model={appOverlaysModel} />

        {/* Folium `app.overlay` stage layers: above the whole app, inert unless a layer opts in. */}
        <FoliumStageLayerSlot
            slot="app.overlay"
            theme={theme}
            isDaylight={isDaylight}
            paused={displayPlayerState !== PlayerState.PLAYING || backgroundLyricHeld}
            className="fixed inset-0 pointer-events-none z-[1000]"
        />

        <AppHostLayers
            theme={theme}
            isDaylight={isDaylight}
            currentView={currentView}
            transitionAnimation={transitionAnimation}
            transitionMode={transitionMode}
            isLyricMatchOpen={isLyricMatchOpen}
            currentSong={currentSong}
            playerPanelModel={playerPanelModel}
            saveEditedAiDualTheme={saveEditedAiDualTheme}
            saveCustomDualTheme={saveCustomDualTheme}
            addPickedSongsToOnlinePlaylist={addPickedSongsToOnlinePlaylist}
            createOnlinePlaylistWithSongs={createOnlinePlaylistWithSongs}
            addPickedSongsToNavidromePlaylist={addPickedSongsToNavidromePlaylist}
            createNavidromePlaylistWithSongs={createNavidromePlaylistWithSongs}
            isFoliaSongLiked={isFoliaSongLiked}
            scratchpadPlayback={scratchpadPlayback}
            scratchpadQueue={scratchpadQueue}
            isPlayerChromeHidden={isPlayerChromeHidden}
            commandPalette={commandPalette}
            commandPaletteContext={commandPaletteContext}
            appDialogsModel={appDialogsModel}
            accountController={accountController}
            signOutDialog={signOutDialog}
            startupExperience={startupExperience}
            visualizerMode={visualizerMode}
            isLyricsLoading={isLyricsLoading}
            lyricSegmentationActions={lyricSegmentationActions}
            stageTrackPillOnScreen={stageTrackPillOnScreen}
            nextUpTrack={nextUpTrack}
            displayDuration={displayDuration}
        />
    </AppShell>
);

export default AppScene;
