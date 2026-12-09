import { useEffect } from 'react';
import type { AppView } from '../../../stores/useAppViewStore';
import { useWallHandoffStore } from '../../../stores/useWallHandoffStore';
import { selectLibraryOccludesPlayer, selectLibraryPlayerBackdrop, useLibraryPlayerOcclusionStore } from '../../../stores/useLibraryPlayerOcclusionStore';
import { useLibraryOcclusionSettled } from '../../../hooks/useLibraryOcclusionSettled';
import { useMorphKeepsHost } from '../../collectionFlight';
import type { VisualizerAroundWall } from '../lattice/wallLayer';
import { loadLattice } from '../lattice/latticeLoader';
import { buildHomeSurfacePresentation } from '../presentation/buildHomeSurfacePresentation';
import { resolveVisualizerBackdropBlur } from '../presentation/playerVisualizerBackdrop';
import { shouldMountPlayerVisualizer } from '../presentation/playerVisualizerMount';
import { useWallHandoffDirector } from '../presentation/wallHandoffDirector';
import { resolveWallHandoffPresentation, type WallHandoffPresentation } from '../presentation/wallHandoffPresentation';

// src/components/app/wall-layers/useWallHandoffLayers.ts — 首页层与 Lattice 两面墙在翻牌交接前后怎么摆：各层留不留、首页面露不露、visualizer 挂不挂、要不要垫模糊。

export interface WallHandoffLayersDeps {
    currentView: AppView;
    isSettingsModalOpen: boolean;
    isPanelOpen: boolean;
    visualizerAroundWall: VisualizerAroundWall;
    setIsHomeFullyHidden: (next: boolean) => void;
}

export interface WallHandoffLayersState {
    wallHandoff: WallHandoffPresentation;
    shouldShowHomeSurface: boolean;
    isHomeSurfaceRevealed: boolean;
    holdsHomeForFlight: boolean;
    shouldMountVisualizer: boolean;
    blursVisualizerBackdrop: boolean;
}

export const useWallHandoffLayers = (deps: WallHandoffLayersDeps): WallHandoffLayersState => {
    const { currentView, isSettingsModalOpen, isPanelOpen, visualizerAroundWall, setIsHomeFullyHidden } = deps;

    // Optimize background layout cost: completely hide home surface when player is active.
    // Keep the mount state separate from opacity so transparent player mode never reveals Home during delayed unmount.
    // 翻牌交接（资料库墙 ↔ Lattice，设计稿 §7「进入队列」）：director 在视图切换的同一刻开会话，这里按会话决定首页层 /
    // Lattice 要不要留着、visualizer 要不要垫着。grid / TUI 没有会话，下面的一切照旧。
    useWallHandoffDirector();
    const wallHandoffSession = useWallHandoffStore(state => state.session);
    const wallHandoff = resolveWallHandoffPresentation(wallHandoffSession);
    // 首页墙能交接（bravais 的 stage 挂着）时空闲里先把 Lattice 的 chunk 取下来：第一次进 Lattice 也不用等它加载才开翻。
    const hasHomeWallPeer = useWallHandoffStore(state => state.homePeer !== null);
    useEffect(() => {
        if (!hasHomeWallPeer) return undefined;
        const timer = setTimeout(() => { void loadLattice(); }, 1500);
        return () => clearTimeout(timer);
    }, [hasHomeWallPeer]);
    const { shouldKeepHomeMounted, shouldShowHomeSurface, shouldRevealHomeSurface } = buildHomeSurfacePresentation({
        currentView,
        isSettingsModalOpen,
        isPanelOpen,
        keepsHomeForHandoff: wallHandoff.keepsHome,
    });
    // Home is taken down for the wall. A collection's page that was opened from the wall is left
    // with its cover flying back to the wall's tile (collectionOpenMorph): Home, which holds that
    // page and the flight's overlay, then stays under the wall until the flight is over: shown as
    // it was, for the wall fades in over it.
    const holdsHomeForFlight = useMorphKeepsHost(currentView === 'lattice');
    const isHomeSurfaceRevealed = shouldRevealHomeSurface || holdsHomeForFlight;
    useEffect(() => {
        if (shouldKeepHomeMounted || holdsHomeForFlight) {
            setIsHomeFullyHidden(false);
        } else {
            // Wait for the 300ms opacity transition to finish before applying display: none
            const timer = setTimeout(() => setIsHomeFullyHidden(true), 350);
            return () => clearTimeout(timer);
        }
    }, [shouldKeepHomeMounted, holdsHomeForFlight, setIsHomeFullyHidden]);
    // 资料库 stage 完全遮挡播放页时（bravais 实色档，stage 自己报告）也卸载 visualizer：首页淡入结束后才卸载，
    // 首页一被面板盖住 / 离开就立即重挂；设置弹窗盖着时首页仍显示在遮罩下面，不重挂。App 只认报告，不认识 suite。
    const libraryOccludesPlayer = useLibraryPlayerOcclusionStore(selectLibraryOccludesPlayer);
    const hasLibraryOcclusionSettled = useLibraryOcclusionSettled(shouldRevealHomeSurface && libraryOccludesPlayer);
    const shouldMountVisualizer = shouldMountPlayerVisualizer({
        currentView,
        // Around a wall, the visualizer is taken down and put back by wallLayer.ts's rule.
        hasLatticeExited: visualizerAroundWall.isUp,
        shouldRevealHomeSurface,
        libraryOccludesPlayer,
        hasLibraryOcclusionSettled,
        handoffKeepsVisualizer: wallHandoff.keepsVisualizer,
    });
    // 首页墙透出来的 visualizer 加模糊（bravais「墙后的画面」，stage 报告；只在首页墙露着时）。
    const libraryBackdropBlur = useLibraryPlayerOcclusionStore(state => selectLibraryPlayerBackdrop(state).blur);
    const blursVisualizerBackdrop = resolveVisualizerBackdropBlur({ shouldRevealHomeSurface, backdropBlur: libraryBackdropBlur });

    return {
        wallHandoff,
        shouldShowHomeSurface,
        isHomeSurfaceRevealed,
        holdsHomeForFlight,
        shouldMountVisualizer,
        blursVisualizerBackdrop,
    };
};
