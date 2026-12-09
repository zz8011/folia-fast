import { lazy, Suspense, type ComponentProps } from 'react';
import type { SongResult } from '../../../types';
import type { AppView } from '../../../stores/useAppViewStore';
import type { useAutomixSettingsStore } from '../../../stores/useAutomixSettingsStore';
import type { useCommandPalette } from '../../command-palette/useCommandPalette';
import type { useCommandPaletteContext } from '../../../hooks/useCommandPaletteContext';
import type { useProviderSignOut } from '../dialogs/useProviderSignOut';
import type { useAppDialogsModel } from '../dialogs/useAppDialogsModel';
import type { useLibraryAccountController } from '../../../library/app/useLibraryAccountController';
import type { useStartupExperienceGate } from '../../../hooks/useStartupExperienceGate';
import type { useScratchpadPlayback, useScratchpadQueuePort } from '../scratchpad/useScratchpadPlayback';
import type { createLyricSegmentationActions } from '../playback/createLyricSegmentationActions';
import { isLocalPlaybackSong } from '../../../utils/appPlaybackGuards';
import CommandPalette from '../../command-palette/CommandPalette';
import AddToPlaylistHost from '../AddToPlaylistHost';
import ScratchpadHost from '../scratchpad/ScratchpadHost';
import { SongNotePinHost } from '../../song-notes/SongNoteProgress';
import PlayerPanel from '../PlayerPanel';
import ThemeQuickEditorHost from '../../panelTab/ThemeQuickEditor';
import AppDialogs from '../dialogs/AppDialogs';
import LoginHost from '../../login/LoginHost';
import PonderHost from '../../ponder/PonderHost';
import { UserGuideModal } from '../../modal/UserGuideModal';
import ReleaseNotesDialog from '../../modal/ReleaseNotesDialog';
import LegacyModelsPrompt from '../../modal/LegacyModelsPrompt';
import { PlaybackEntryViewPrompt } from '../../modal/playback-entry-view/PlaybackEntryViewPrompt';
import { LocalFolderAccessPrompt } from '../../local-folder-access/LocalFolderAccessPrompt';
import { QishuiRetiredPrompt } from '../../qishui-retired/QishuiRetiredPrompt';
import { AutoLyricSegmentationHost } from '../playback/AutoLyricSegmentationHost';
import { TrackEndCountdownHost } from '../overlays/now-playing-toast/TrackEndCountdownHost';

// src/components/app/hosts/AppHostLayers.tsx — 应用最外层那排宿主与弹窗（命令面板、登录、速记簿、曲末倒计时等）：都排在 AppOverlays 与 Folium 舞台层之后，先后照旧。

// Lazy so animejs (~38KB gz) stays out of the bootstrap chunk: this overlay only ever draws when the
// animation switch is on AND the mode is automix, both off by default, so it is mounted only then.
const AutomixTransitionAnimation = lazy(() => import('../overlays/AutomixTransitionAnimation'));

export interface AppHostLayersProps {
    theme: ComponentProps<typeof CommandPalette>['theme'];
    isDaylight: boolean;
    currentView: AppView;
    transitionAnimation: boolean;
    transitionMode: ReturnType<typeof useAutomixSettingsStore.getState>['transitionMode'];
    isLyricMatchOpen: boolean;
    currentSong: SongResult | null;
    playerPanelModel: ComponentProps<typeof PlayerPanel>['model'];
    saveEditedAiDualTheme: ComponentProps<typeof ThemeQuickEditorHost>['onSaveAiTheme'];
    saveCustomDualTheme: ComponentProps<typeof ThemeQuickEditorHost>['onSaveCustomTheme'];
    addPickedSongsToOnlinePlaylist: ComponentProps<typeof AddToPlaylistHost>['onAddSongsToOnlinePlaylist'];
    createOnlinePlaylistWithSongs: ComponentProps<typeof AddToPlaylistHost>['onCreateOnlinePlaylistWithSongs'];
    addPickedSongsToNavidromePlaylist: ComponentProps<typeof AddToPlaylistHost>['onAddSongsToNavidromePlaylist'];
    createNavidromePlaylistWithSongs: ComponentProps<typeof AddToPlaylistHost>['onCreateNavidromePlaylistWithSongs'];
    isFoliaSongLiked: ComponentProps<typeof AddToPlaylistHost>['isFoliaSongLiked'];
    scratchpadPlayback: ReturnType<typeof useScratchpadPlayback>;
    scratchpadQueue: ReturnType<typeof useScratchpadQueuePort>;
    isPlayerChromeHidden: boolean;
    commandPalette: ReturnType<typeof useCommandPalette>;
    commandPaletteContext: ReturnType<typeof useCommandPaletteContext>;
    appDialogsModel: ReturnType<typeof useAppDialogsModel>;
    accountController: ReturnType<typeof useLibraryAccountController>;
    signOutDialog: ReturnType<typeof useProviderSignOut>['dialog'];
    startupExperience: ReturnType<typeof useStartupExperienceGate>;
    visualizerMode: ComponentProps<typeof AutoLyricSegmentationHost>['visualizerMode'];
    isLyricsLoading: boolean;
    lyricSegmentationActions: ReturnType<typeof createLyricSegmentationActions>;
    stageTrackPillOnScreen: boolean;
    nextUpTrack: SongResult | null;
    displayDuration: number;
}

const AppHostLayers = ({
    theme,
    isDaylight,
    currentView,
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
    commandPalette,
    commandPaletteContext,
    appDialogsModel,
    accountController,
    signOutDialog,
    startupExperience,
    visualizerMode,
    isLyricsLoading,
    lyricSegmentationActions,
    stageTrackPillOnScreen,
    nextUpTrack,
    displayDuration,
}: AppHostLayersProps) => (
    <>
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
        <AutoLyricSegmentationHost
            visualizerMode={visualizerMode}
            isLyricsLoading={isLyricsLoading}
            save={lyricSegmentationActions.save}
        />
        <TrackEndCountdownHost enabled={stageTrackPillOnScreen && nextUpTrack !== null} duration={displayDuration} />
    </>
);

export default AppHostLayers;
