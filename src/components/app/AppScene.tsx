import { Suspense, lazy } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { MotionValue } from 'framer-motion';
import AppShell from './AppShell';
import Home from './Home';
import PlayerPanel from './PlayerPanel';
import ThemeQuickEditorHost from '../panelTab/ThemeQuickEditor';
import AppDialogs from './dialogs/AppDialogs';
import LoginHost from '../login/LoginHost';
import AppOverlays from './overlays/AppOverlays';
import SurfacePlaybackHost from './playback/surface/SurfacePlaybackHost';
import SceneHost from '../scenes/engine/SceneHost';
import CommandPalette from '../command-palette/CommandPalette';
import AddToPlaylistHost from './AddToPlaylistHost';
import ScratchpadHost from './scratchpad/ScratchpadHost';
import { SongNotePinHost } from '../song-notes/SongNoteProgress';
import { UserGuideModal } from '../modal/UserGuideModal';
import ReleaseNotesDialog from '../modal/ReleaseNotesDialog';
import LegacyModelsPrompt from '../modal/LegacyModelsPrompt';
import { PlaybackEntryViewPrompt } from '../modal/playback-entry-view/PlaybackEntryViewPrompt';
import { LocalFolderAccessPrompt } from '../local-folder-access/LocalFolderAccessPrompt';
import { QishuiRetiredPrompt } from '../qishui-retired/QishuiRetiredPrompt';
import PonderHost from '../ponder/PonderHost';
import WallToolsDockHost from '../wall/WallToolsDock';
import { AutoLyricSegmentationHost } from './playback/AutoLyricSegmentationHost';
import { TrackEndCountdownHost } from './overlays/now-playing-toast/TrackEndCountdownHost';
import { FoliumStageLayerSlot } from '../../mods/folium/registries/stageLayers';
import StageSessionEmptyState from './stage/StageSessionEmptyState';
import { wallExitCompleted, WALL_LAYER } from './lattice/wallLayer';
import { createOnlineGridViewCollection } from './home/gridViewCollectionAdapters';
import { visualizerBackdropStyle } from './presentation/playerVisualizerBackdrop';
import { isLocalPlaybackSong } from '../../utils/appPlaybackGuards';
import { PlayerState, type SongResult, type StageLoopMode, type Theme, type VisualizerMode } from '../../types';
import type { OnlineProviderId } from '../../types/onlineMusic';
import { PlayerBottomBarLayoutContext } from '../floating-player/PlayerBottomBarLayoutContext';
import { runTransportButtonAction } from './playback/bridges/useTransportCommandRefs';
import type { GridViewCollectionDescriptor } from './home/gridViewCollectionAdapters';
import type { TransportButtonAction, useTransportCommandRefs } from './playback/bridges/useTransportCommandRefs';
import type { useCommandPalette } from '../command-palette/useCommandPalette';
import type { useCommandPaletteContext } from '../../hooks/useCommandPaletteContext';
import type { useHomeModel } from './home/useHomeModel';
import type { usePlayerPanelModel } from './player-panel/usePlayerPanelModel';
import type { useAppOverlaysModel } from './overlays/useAppOverlaysModel';
import type { useAppDialogsModel } from './dialogs/useAppDialogsModel';
import type { useLibraryAccountController } from '../../library/app/useLibraryAccountController';
import type { useAppWallToolsHost } from './wall-tools/useAppWallToolsHost';
import type { useScratchpadPlayback, useScratchpadQueuePort } from './scratchpad/useScratchpadPlayback';
import type { useStartupExperienceGate } from '../../hooks/useStartupExperienceGate';
import type { createLyricSegmentationActions } from './playback/createLyricSegmentationActions';
import type { resolveWallHandoffPresentation } from './presentation/wallHandoffPresentation';
import type { VisualizerAroundWall } from './lattice/wallLayer';
import type { useProviderSignOut } from './dialogs/useProviderSignOut';
import type { useThemeController } from '../../hooks/useThemeController';
import type { useAppNavigation } from '../../hooks/useAppNavigation';
import type { usePlaybackQueueController } from './playback/start/usePlaybackQueueController';
import type { usePlaybackInteractionBridge } from './playback/bridges/usePlaybackInteractionBridge';
import type { createBlendCancelController } from './playback/createBlendCancelController';
import type { useVisualizerRendererModel } from '../visualizer/useVisualizerRendererModel';
import type { useStagePlaybackController } from './playback/useStagePlaybackController';
import type { useLibraryPlaybackController } from './playback/start/useLibraryPlaybackController';

// The whole AppShell scene: the layers, pages and windows App renders above the mounted audio element.
const Lattice = lazy(() => import('./lattice/Lattice'));
// Lazy so animejs (~38KB gz) stays out of the bootstrap chunk: this overlay only ever draws when the
// animation switch is on AND the mode is automix, both off by default, so it is mounted only then.
const AutomixTransitionAnimation = lazy(() => import('./overlays/AutomixTransitionAnimation'));

type CommandPaletteModel = ReturnType<typeof useCommandPalette>;
type CommandPaletteCtx = ReturnType<typeof useCommandPaletteContext>;
type HomeModel = ReturnType<typeof useHomeModel>;
type PlayerPanelModel = ReturnType<typeof usePlayerPanelModel>;
type AppOverlaysModel = ReturnType<typeof useAppOverlaysModel>;
type AppDialogsModel = ReturnType<typeof useAppDialogsModel>;
type AccountController = ReturnType<typeof useLibraryAccountController>;
type WallToolsHost = ReturnType<typeof useAppWallToolsHost>;
type ScratchpadPlayback = ReturnType<typeof useScratchpadPlayback>;
type ScratchpadQueue = ReturnType<typeof useScratchpadQueuePort>;
type StartupExperience = ReturnType<typeof useStartupExperienceGate>;
type LyricSegmentationActions = ReturnType<typeof createLyricSegmentationActions>;
type WallHandoff = ReturnType<typeof resolveWallHandoffPresentation>;
type TransportCommandRefs = ReturnType<typeof useTransportCommandRefs>;
type VisualizerRendererModel = ReturnType<typeof useVisualizerRendererModel>;
type Navigation = ReturnType<typeof useAppNavigation>;
type QueueController = ReturnType<typeof usePlaybackQueueController>;
type InteractionBridge = ReturnType<typeof usePlaybackInteractionBridge>;
type StageController = ReturnType<typeof useStagePlaybackController>;
type LibraryPlaybackController = ReturnType<typeof useLibraryPlaybackController>;

type AppSceneProps = {
    appStyle: CSSProperties;
    isElectronWindow: boolean;
    hideFullscreenButton: boolean;
    usesCustomWindowChrome: boolean;
    useCustomWindowRadius: boolean;
    showTransparentWindowBorder: boolean;
    isPlayerView: boolean;
    isTitlebarRevealed: boolean;
    alwaysShowMainWindowTitlebar: boolean;
    isMainWindowClickThroughEnabled: boolean;
    showMainWindowClickThroughToggle: boolean;
    isDaylight: boolean;
    theme: Theme;
    setIsClickThroughToggleHotspotActive: (active: boolean) => void;
    transportCommandRefs: TransportCommandRefs;
    isNowPlayingControlDisabledRef: RefObject<boolean>;
    audioRef: RefObject<HTMLAudioElement | null>;
    audioElement: ReactNode;
    wallToolsHost: WallToolsHost;
    shouldShowHomeSurface: boolean;
    wallHandoff: WallHandoff;
    isHomeSurfaceRevealed: boolean;
    isHomeFullyHidden: boolean;
    visualizerAroundWall: VisualizerAroundWall;
    currentView: string;
    holdsHomeForFlight: boolean;
    homeModel: HomeModel;
    reduceLatticeMotion: boolean;
    commandPaletteContext: CommandPaletteCtx;
    effectiveLoopMode: StageLoopMode;
    commandPalette: CommandPaletteModel;
    handleFmTrash: InteractionBridge['handleFmTrash'];
    isNowPlayingStageActive: boolean;
    isNowPlayingControlDisabled: boolean;
    visualizerRendererModel: VisualizerRendererModel;
    displaySong: SongResult | null;
    displayPlayerState: PlayerState;
    currentTime: MotionValue<number>;
    lyricCurrentTime: MotionValue<number>;
    displayDuration: number;
    canToggleCurrentPlayback: boolean;
    playQueue: SongResult[];
    navigateBackFromLattice: Navigation['navigateBackFromLattice'];
    navigateToHome: Navigation['navigateToHome'];
    navigateToPlayer: Navigation['navigateToPlayer'];
    playSong: QueueController['playSong'];
    togglePlay: InteractionBridge['togglePlay'];
    seekMainAudio: ReturnType<typeof createBlendCancelController>['seekMainAudio'];
    activeProviderId: OnlineProviderId;
    openHomeCollection: (collection: GridViewCollectionDescriptor) => void;
    shouldHidePlayerCursor: boolean;
    idleCursorHidden: boolean;
    blursVisualizerBackdrop: boolean;
    handleContainerClick: InteractionBridge['handleContainerClick'];
    shouldMountVisualizer: boolean;
    songThemePair: ReturnType<typeof useThemeController>['songThemePair'];
    stageSource: StageController['stageSource'];
    stageActiveEntryKind: StageController['stageActiveEntryKind'];
    nowPlayingConnectionStatus: StageController['nowPlayingConnectionStatus'];
    playerCapConnectionStatus: StageController['playerCapConnectionStatus'];
    appOverlaysModel: AppOverlaysModel;
    backgroundLyricHeld: boolean;
    transitionAnimation: boolean;
    transitionMode: string;
    isLyricMatchOpen: boolean;
    currentSong: SongResult | null;
    playerPanelModel: PlayerPanelModel;
    saveEditedAiDualTheme: ReturnType<typeof useThemeController>['saveEditedAiDualTheme'];
    saveCustomDualTheme: ReturnType<typeof useThemeController>['saveCustomDualTheme'];
    addPickedSongsToOnlinePlaylist: LibraryPlaybackController['addPickedSongsToOnlinePlaylist'];
    createOnlinePlaylistWithSongs: LibraryPlaybackController['createOnlinePlaylistWithSongs'];
    addPickedSongsToNavidromePlaylist: LibraryPlaybackController['addPickedSongsToNavidromePlaylist'];
    createNavidromePlaylistWithSongs: LibraryPlaybackController['createNavidromePlaylistWithSongs'];
    isFoliaSongLiked: LibraryPlaybackController['isFoliaSongLiked'];
    scratchpadPlayback: ScratchpadPlayback;
    scratchpadQueue: ScratchpadQueue;
    isPlayerChromeHidden: boolean;
    appDialogsModel: AppDialogsModel;
    accountController: AccountController;
    signOutDialog: ReturnType<typeof useProviderSignOut>['dialog'];
    startupExperience: StartupExperience;
    visualizerMode: VisualizerMode;
    isLyricsLoading: boolean;
    lyricSegmentationActions: LyricSegmentationActions;
    stageTrackPillOnScreen: boolean;
    nextUpTrack: SongResult | null;
};

const AppScene = ({
    appStyle, isElectronWindow, hideFullscreenButton, usesCustomWindowChrome, useCustomWindowRadius,
    showTransparentWindowBorder, isPlayerView, isTitlebarRevealed, alwaysShowMainWindowTitlebar,
    isMainWindowClickThroughEnabled, showMainWindowClickThroughToggle, isDaylight, theme,
    setIsClickThroughToggleHotspotActive, transportCommandRefs, isNowPlayingControlDisabledRef, audioRef,
    audioElement, wallToolsHost, shouldShowHomeSurface, wallHandoff, isHomeSurfaceRevealed, isHomeFullyHidden,
    visualizerAroundWall, currentView, holdsHomeForFlight, homeModel, reduceLatticeMotion,
    commandPaletteContext, effectiveLoopMode, commandPalette, handleFmTrash, isNowPlayingStageActive,
    isNowPlayingControlDisabled, visualizerRendererModel, displaySong, displayPlayerState, currentTime,
    lyricCurrentTime, displayDuration, canToggleCurrentPlayback, playQueue, navigateBackFromLattice,
    navigateToHome, navigateToPlayer, playSong, togglePlay, seekMainAudio, activeProviderId,
    openHomeCollection, shouldHidePlayerCursor, idleCursorHidden, blursVisualizerBackdrop,
    handleContainerClick, shouldMountVisualizer, songThemePair, stageSource, stageActiveEntryKind,
    nowPlayingConnectionStatus, playerCapConnectionStatus, appOverlaysModel, backgroundLyricHeld,
    transitionAnimation, transitionMode, isLyricMatchOpen, currentSong, playerPanelModel,
    saveEditedAiDualTheme, saveCustomDualTheme, addPickedSongsToOnlinePlaylist,
    createOnlinePlaylistWithSongs, addPickedSongsToNavidromePlaylist, createNavidromePlaylistWithSongs,
    isFoliaSongLiked, scratchpadPlayback, scratchpadQueue, isPlayerChromeHidden, appDialogsModel,
    accountController, signOutDialog, startupExperience, visualizerMode, isLyricsLoading,
    lyricSegmentationActions, stageTrackPillOnScreen, nextUpTrack,
}: AppSceneProps) => (
    <AppShell
        appStyle={appStyle}
        isElectronWindow={isElectronWindow}
        hideFullscreenButton={hideFullscreenButton}
        usesCustomWindowChrome={usesCustomWindowChrome}
        useCustomWindowRadius={useCustomWindowRadius}
        showTransparentWindowBorder={showTransparentWindowBorder}
        isPlayerView={isPlayerView}
        isTitlebarRevealed={isTitlebarRevealed}
        alwaysShowMainWindowTitlebar={alwaysShowMainWindowTitlebar}
        isMainWindowClickThroughEnabled={isMainWindowClickThroughEnabled}
        showMainWindowClickThroughToggle={showMainWindowClickThroughToggle}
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
        onClickThroughTransportAction={(action: TransportButtonAction) => runTransportButtonAction({ ...transportCommandRefs, isNowPlayingControlDisabledRef, audioRef }, action)}
        audioElement={audioElement}
    >

        {/* 首页层、Lattice 与两面墙共用的右下角工具按钮（WallToolsDock：交接时按钮节点不重建）。 */}
        <WallToolsDockHost host={wallToolsHost}>
            {/* Home Mount Point */}
            <div
                className="absolute inset-0 z-10"
                data-wall-handoff-layer="home"
                style={{
                    pointerEvents: shouldShowHomeSurface && !wallHandoff.active ? 'auto' : 'none',
                    visibility: isHomeSurfaceRevealed ? 'visible' : 'hidden',
                    transition: isHomeSurfaceRevealed
                        ? 'visibility 0s linear 0s'
                        : 'visibility 0s linear 0.25s',
                    display: isHomeFullyHidden && !wallHandoff.keepsHome ? 'none' : 'block',
                }}
            >
                <motion.div
                    className="absolute inset-0"
                    initial={false}
                    animate={{ opacity: isHomeSurfaceRevealed ? 1 : 0 }}
                    // 交接期间不跑整层淡入淡出：进 Lattice 时首页墙保持完全显示，回来时下面的墙要立刻是实的。
                    // Come up from the wall (it has not left the screen yet), Home is shown at
                    // once too: the wall is over it, and is what fades. A fade of both at a time
                    // lets what is under them through.
                    transition={{ duration: wallHandoff.active || !visualizerAroundWall.hasWallLeft ? 0 : 0.25, ease: 'easeInOut' }}
                >
                    {currentView === 'home' || currentView === 'player' || wallHandoff.keepsHome || holdsHomeForFlight ? (
                        <Home
                            model={homeModel}
                            isHomeFullyHidden={isHomeFullyHidden && !wallHandoff.keepsHome}
                            isInteractive={shouldShowHomeSurface}
                        />
                    ) : null}
                </motion.div>
            </div>

            <AnimatePresence
                initial={false}
                onExitComplete={wallExitCompleted}
            >
                {(currentView === 'lattice' || wallHandoff.keepsLattice) && (
                    <motion.div
                        key="lattice"
                        className={`absolute inset-0 z-10 ${wallHandoff.active ? 'pointer-events-none' : 'pointer-events-auto'}`}
                        data-wall-handoff-layer="lattice"
                        initial={wallHandoff.latticeOpacity && wallHandoff.latticeOpacity.initial !== false
                            ? { opacity: wallHandoff.latticeOpacity.initial }
                            : false}
                        animate={{ opacity: wallHandoff.latticeOpacity?.animate ?? 1 }}
                        // 交接期间：淡入淡出交叉用它自己的时长；翻牌交接时 Lattice 在翻完那一刻卸载，不再淡出。
                        // Otherwise how long the layer takes to leave depends on what the wall is left
                        // for, which is known when it leaves and not before (wallLayer.ts).
                        variants={WALL_LAYER}
                        custom={reduceLatticeMotion}
                        exit={wallHandoff.active ? { opacity: 0 } : 'gone'}
                        transition={{
                            duration: wallHandoff.latticeOpacity
                                ? wallHandoff.fadeSeconds
                                : wallHandoff.active || reduceLatticeMotion ? 0 : 0.62,
                            ease: wallHandoff.latticeOpacity ? 'easeInOut' : 'easeIn',
                        }}
                    >
                        <Suspense fallback={wallHandoff.active ? null : <div className="absolute inset-0 bg-[#070707]" />}>
                            <Lattice
                                controls={{ playback: commandPaletteContext.playback, loopMode: effectiveLoopMode,
                                    invokeCommandById: commandPalette.invokeCommandById, canInvokeCommandById: commandPalette.canInvokeCommandById,
                                    fmDislike: () => { void handleFmTrash(); },
                                    isStageActive: isNowPlayingStageActive, disabled: isNowPlayingControlDisabled }}
                                lyrics={commandPaletteContext.shared.lyrics}
                                lyricSource={visualizerRendererModel}
                                lyricKeywordColoringEnabled={visualizerRendererModel.visualizerTunings.monet.keywordColoringEnabled}
                                currentSong={displaySong}
                                playerState={displayPlayerState}
                                currentTime={currentTime}
                                lyricCurrentTime={lyricCurrentTime}
                                playbackDuration={displayDuration}
                                canTogglePlayback={canToggleCurrentPlayback}
                                queue={playQueue}
                                isDaylight={isDaylight}
                                onBack={navigateBackFromLattice}
                                onGoHome={navigateToHome}
                                onOpenPlayer={navigateToPlayer}
                                onPlaySong={(song, queue, asFm) => {
                                    void playSong(song, queue, asFm, { shouldNavigateToPlayer: false });
                                }}
                                onTogglePlayback={togglePlay}
                                onSeek={seekMainAudio}
                                // For a wall opened from the explore tab: the page that tab shows, named as
                                // Grid3D names it, and a card's page opened as the tab opens it.
                                exploreProviderId={activeProviderId}
                                exploreAccountId={String(homeModel.surfaceProps.user?.id ?? '')}
                                onOpenCollection={collection => openHomeCollection(
                                    createOnlineGridViewCollection(collection, activeProviderId),
                                )}
                            />
                        </Suspense>
                    </motion.div>
                )}
            </AnimatePresence>
        </WallToolsDockHost>

        {/* Folium `playback.surface`: a source's own picture under the player page, kept for the window's life. */}
        <SurfacePlaybackHost visible={currentView === 'player'} />

        {/* --- VISUALIZER (Background Layer & Main Click Target) --- */}
        {/* 指针隐藏跟着控制栏的空闲时钟走，不另起一套计时：控件收起时页面上已经没有可点的东西，
            所以指针一起消失；任何鼠标移动都会同时唤回两者。class 只挂在这个视觉层容器上，
            弹窗、命令面板、浮动控件和标题栏按钮都是它的兄弟节点，不在作用域内。 */}
        {/* The visualizer is away while the wall covers it. When it is taken down and put
            back, and when it comes up in a fade of this layer, is wallLayer.ts's. */}
        <div
            className={`absolute inset-0 z-0${(shouldHidePlayerCursor || idleCursorHidden) ? ' cursor-auto-hidden' : ''}${visualizerAroundWall.fadesIn ? ' visualizer-comes-up' : ''}`}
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

        {/* Not in the overlays model: it takes no state from this file and no click from anyone.
            Mounted whenever its own switch is on, so the lazy animejs chunk loads only when it is
            wanted; the fallback is empty because it draws nothing until a cue arrives anyway.

            Its own switch, not shared with the card's border. It used to hide itself wherever the
            card was up, which on the lyrics page - the one people watch - meant the ring was never
            seen again after the card shipped. Two pictures of one blend is now something the
            listener asks for rather than something this file rules out. */}
        {transitionAnimation && transitionMode === 'automix' && (
            <Suspense fallback={null}>
                <AutomixTransitionAnimation theme={theme} isDaylight={isDaylight} />
            </Suspense>
        )}

        {/* 旧版 automix 模型留在用户自选目录里时，问一次要不要删；没有就什么都不画。 */}
        <LegacyModelsPrompt isDaylight={isDaylight} />

        {/* 思索教程。常驻的只有悬停探测和提示胶囊；教程层自己走 React.lazy，
            animejs 不进 bootstrap chunk。 */}
        <PonderHost theme={theme} isDaylight={isDaylight} />

        {currentView === 'player' && !(isLyricMatchOpen && isLocalPlaybackSong(currentSong)) && (
            <PlayerPanel model={playerPanelModel} />
        )}

        <ThemeQuickEditorHost onSaveAiTheme={saveEditedAiDualTheme} onSaveCustomTheme={saveCustomDualTheme} />

        {/* Mounted here rather than inside the panel that used to own it: the picker answers a
            question about the current song, and a shortcut has to reach it with the panel shut. */}
        <AddToPlaylistHost
            isDaylight={isDaylight}
            onAddSongsToOnlinePlaylist={addPickedSongsToOnlinePlaylist}
            onCreateOnlinePlaylistWithSongs={createOnlinePlaylistWithSongs}
            onAddSongsToNavidromePlaylist={addPickedSongsToNavidromePlaylist}
            onCreateNavidromePlaylistWithSongs={createNavidromePlaylistWithSongs}
            isFoliaSongLiked={isFoliaSongLiked}
        />

        {/* 速记簿：左缘的把手与滑出的抽屉，非模态，三个视图里都在；播放页隐藏 UI 时把手跟着藏起来。 */}
        <ScratchpadHost
            isDaylight={isDaylight}
            playback={scratchpadPlayback}
            queue={scratchpadQueue}
            isHandleHidden={currentView === 'player' && isPlayerChromeHidden}
        />

        {/* 胶囊槽位「记下这个时刻」弹出的小框：全局一份，钉在点下的那个按钮上方。 */}
        <SongNotePinHost />

        <CommandPalette
            activeIndex={commandPalette.activeIndex}
            activePreview={commandPalette.activePreview}
            activeCommand={commandPalette.activeCommand}
            availableCommands={commandPalette.availableCommands}
            context={commandPaletteContext}
            isDaylight={isDaylight}
            isComposing={commandPalette.isComposing}
            isExecuting={commandPalette.isExecuting}
            isOpen={commandPalette.isOpen}
            matches={commandPalette.matches}
            pinnedCommands={commandPalette.pinnedCommands}
            query={commandPalette.query}
            theme={theme}
            onActiveCommandChange={commandPalette.setActiveCommand}
            onActiveIndexChange={commandPalette.setActiveIndex}
            onClose={commandPalette.close}
            onCompositionEnd={(value) => {
                commandPalette.setIsComposing(false);
                commandPalette.commitQuery(value);
            }}
            onCompositionStart={() => commandPalette.setIsComposing(true)}
            onExecuteActive={commandPalette.executeActive}
            onExecuteMatch={commandPalette.executeMatch}
            onExecutePinnedCommand={commandPalette.executePinnedCommand}
            onQueryChange={commandPalette.setQuery}
            onQueryCommit={commandPalette.commitQuery}
        />

        <AppDialogs model={appDialogsModel} />
        {/* 登录窗口挂在最外层：每个资料库界面（网格、Bravais、文本）都用 openLoginWindow 打开同一个窗口。 */}
        <LoginHost account={accountController} />
        {signOutDialog}
        <ReleaseNotesDialog
            isOpen={startupExperience.isReleaseNotesOpen}
            isDaylight={isDaylight}
            onClose={startupExperience.closeReleaseNotes}
        />
        <UserGuideModal theme={theme} />
        <PlaybackEntryViewPrompt theme={theme} />
        <LocalFolderAccessPrompt theme={theme} />
        <QishuiRetiredPrompt />
        {/* With 自动 AI 分词 on, segments a song that has no saved split by itself (issue #960). */}
        <AutoLyricSegmentationHost visualizerMode={visualizerMode} isLyricsLoading={isLyricsLoading} save={lyricSegmentationActions.save} />
        <TrackEndCountdownHost enabled={stageTrackPillOnScreen && nextUpTrack !== null} duration={displayDuration} />
    </AppShell>
);

export default AppScene;
