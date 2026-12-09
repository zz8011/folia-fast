import { lazy, Suspense, type ComponentProps } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { PlayerState, SongResult, StageLoopMode } from '../../../types';
import type { AppView } from '../../../stores/useAppViewStore';
import type { useVisualizerRendererModel } from '../../visualizer/useVisualizerRendererModel';
import { currentTime, lyricCurrentTime } from '../../../stores/motionSignals';
import Home from '../Home';
import WallToolsDockHost from '../../wall/WallToolsDock';
import type { usePlaybackQueueController } from '../playback/start/usePlaybackQueueController';
import { createOnlineGridViewCollection } from '../home/gridViewCollectionAdapters';
import { loadLattice } from '../lattice/latticeLoader';
import { WALL_LAYER, wallExitCompleted } from '../lattice/wallLayer';
import type { WallHandoffPresentation } from '../presentation/wallHandoffPresentation';

// src/components/app/wall-layers/WallHandoffLayers.tsx — 首页层与 Lattice 两面墙的挂载点（连同共用的右下角工具按钮）：留不留、露不露、接不接指针，都由传入的交接状态决定。

const Lattice = lazy(loadLattice);

type LatticeProps = ComponentProps<typeof Lattice>;
type LatticeControls = LatticeProps['controls'];

export interface WallHandoffLayersProps {
    host: ComponentProps<typeof WallToolsDockHost>['host'];
    wallHandoff: WallHandoffPresentation;
    currentView: AppView;
    isHomeFullyHidden: boolean;
    shouldShowHomeSurface: boolean;
    isHomeSurfaceRevealed: boolean;
    holdsHomeForFlight: boolean;
    /** visualizerAroundWall.hasWallLeft：两面墙都已经离屏。 */
    hasWallLeft: boolean;
    homeModel: ComponentProps<typeof Home>['model'];
    commandPaletteContext: { playback: LatticeControls['playback']; shared: { lyrics: LatticeProps['lyrics'] } };
    commandPalette: Pick<LatticeControls, 'invokeCommandById' | 'canInvokeCommandById'>;
    effectiveLoopMode: StageLoopMode;
    onFmTrash: () => unknown;
    isStageActive: boolean;
    stageControlDisabled: boolean;
    visualizerRendererModel: ReturnType<typeof useVisualizerRendererModel>;
    currentSong: SongResult | null;
    playerState: PlayerState;
    playbackDuration: number;
    canTogglePlayback: boolean;
    queue: SongResult[];
    isDaylight: boolean;
    reduceLatticeMotion: boolean;
    exploreProviderId: Parameters<typeof createOnlineGridViewCollection>[1];
    onBack: LatticeProps['onBack'];
    onGoHome: LatticeProps['onGoHome'];
    onOpenPlayer: LatticeProps['onOpenPlayer'];
    playSong: ReturnType<typeof usePlaybackQueueController>['playSong'];
    onTogglePlayback: LatticeProps['onTogglePlayback'];
    onSeek: LatticeProps['onSeek'];
    /** 收到的是在线集合，已按 explore 页的提供方转成资料库能打开的描述。 */
    onOpenCollection: (collection: ReturnType<typeof createOnlineGridViewCollection>) => void;
}

const WallHandoffLayers = ({
    host, wallHandoff, currentView, isHomeFullyHidden, shouldShowHomeSurface, isHomeSurfaceRevealed, holdsHomeForFlight,
    hasWallLeft, homeModel, commandPaletteContext, commandPalette, effectiveLoopMode, onFmTrash, isStageActive,
    stageControlDisabled, visualizerRendererModel, currentSong, playerState, playbackDuration, canTogglePlayback, queue,
    isDaylight, reduceLatticeMotion, exploreProviderId, onBack, onGoHome, onOpenPlayer, playSong, onTogglePlayback,
    onSeek, onOpenCollection,
}: WallHandoffLayersProps) => (
    // 首页层、Lattice 与两面墙共用的右下角工具按钮（WallToolsDock：交接时按钮节点不重建）。
    <WallToolsDockHost host={host}>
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
                transition={{ duration: wallHandoff.active || !hasWallLeft ? 0 : 0.25, ease: 'easeInOut' }}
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

        <AnimatePresence initial={false} onExitComplete={wallExitCompleted}>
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
                            controls={{
                                playback: commandPaletteContext.playback,
                                loopMode: effectiveLoopMode,
                                invokeCommandById: commandPalette.invokeCommandById,
                                canInvokeCommandById: commandPalette.canInvokeCommandById,
                                fmDislike: () => { void onFmTrash(); },
                                isStageActive,
                                disabled: stageControlDisabled,
                            }}
                            lyrics={commandPaletteContext.shared.lyrics}
                            lyricSource={visualizerRendererModel}
                            lyricKeywordColoringEnabled={visualizerRendererModel.visualizerTunings.monet.keywordColoringEnabled}
                            currentSong={currentSong}
                            playerState={playerState}
                            currentTime={currentTime}
                            lyricCurrentTime={lyricCurrentTime}
                            playbackDuration={playbackDuration}
                            canTogglePlayback={canTogglePlayback}
                            queue={queue}
                            isDaylight={isDaylight}
                            onBack={onBack}
                            onGoHome={onGoHome}
                            onOpenPlayer={onOpenPlayer}
                            onPlaySong={(song, queue, asFm) => {
                                void playSong(song, queue, asFm, { shouldNavigateToPlayer: false });
                            }}
                            onTogglePlayback={onTogglePlayback}
                            onSeek={onSeek}
                            // For a wall opened from the explore tab: the page that tab shows, named as
                            // Grid3D names it, and a card's page opened as the tab opens it.
                            exploreProviderId={exploreProviderId}
                            exploreAccountId={String(homeModel.surfaceProps.user?.id ?? '')}
                            onOpenCollection={collection => onOpenCollection(
                                createOnlineGridViewCollection(collection, exploreProviderId),
                            )}
                        />
                    </Suspense>
                </motion.div>
            )}
        </AnimatePresence>
    </WallToolsDockHost>
);

export default WallHandoffLayers;
