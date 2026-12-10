// src/library/suites/grid/shared/gridViewportGeometry.ts
// 三张六边形网格（曲库、歌手墙、目录地图）共用的画布几何。这里只认坐标和尺寸，不认是哪一张网格：
// 离屏多远不用渲染、相机能拖到哪、方向键去哪一张、哪些按键不归网格管。各网格卡片尺寸不一样，
// 所以尺寸由调用方带进来。

/** 镜头（相机）坐标下以视口中心为圆心的三级范围。 */
export interface GridRenderRing {
    /** 这之外的距离衰减已经到头：卡片不可见，首帧就按「不渲染」给。 */
    clipRadius: number;
    /** 这之外的卡片这一帧不用更新：比 clipRadius 多出几格间距，快速拖拽时才不会凭空出现。 */
    renderRadius: number;
    /** renderRadius 合几圈列距 / 行距；虚拟窗口按它取。 */
    renderRing: number;
}

/**
 * 200 是视口半径和卡片半对角线之外再留的余量：快速拖拽时卡片在进入衰减区之前就已经在渲染。
 * renderBufferFactor 是渲染范围比可见范围多出的格数，各网格按自己的拖拽速度定。
 */
export const resolveGridRenderRing = (
    viewport: { width: number; height: number },
    box: { cardWidth: number; cardHeight: number; spacingX: number; spacingY: number },
    renderBufferFactor: number,
): GridRenderRing => {
    const viewportRadius = Math.sqrt((viewport.width / 2) ** 2 + (viewport.height / 2) ** 2);
    const cardRadius = Math.sqrt(box.cardWidth ** 2 + box.cardHeight ** 2) / 2;
    const clipRadius = viewportRadius + cardRadius + 200;
    const renderRadius = clipRadius + Math.max(box.spacingX, box.spacingY) * renderBufferFactor;
    return {
        clipRadius,
        renderRadius,
        renderRing: Math.ceil(renderRadius / Math.min(box.spacingX, box.spacingY)) + 1,
    };
};

/**
 * 相机能拖到的范围。相机坐标是卡片坐标的相反数，所以最靠右的卡片对应相机的最左端。
 * 两端各留的缓冲是视口的一半减去两格间距：最靠边的卡片拖到头时停在离视口中心两格的地方，
 * 不必拖到正中；视口比四格还窄时缓冲为 0，卡片正好停在视口中心的轴上。没有卡片时动不了。
 */
export const resolveGridDragBounds = (
    coords: readonly { baseX: number; baseY: number }[],
    viewport: { width: number; height: number },
    spacingX: number,
    spacingY: number,
) => {
    if (coords.length === 0) return { left: 0, right: 0, top: 0, bottom: 0 };

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    coords.forEach((coord) => {
        minX = Math.min(minX, coord.baseX);
        maxX = Math.max(maxX, coord.baseX);
        minY = Math.min(minY, coord.baseY);
        maxY = Math.max(maxY, coord.baseY);
    });

    const bufferX = Math.max(0, viewport.width / 2 - 2 * spacingX);
    const bufferY = Math.max(0, viewport.height / 2 - 2 * spacingY);

    return {
        left: -maxX - bufferX,
        right: -minX + bufferX,
        top: -maxY - bufferY,
        bottom: -minY + bufferY,
    };
};

/**
 * 方向键从 focusedIndex 走到哪一张：那个方向上离得最近的一张，没有就还是 focusedIndex。
 * 六边形排布里相邻两行错开半格，所以「同一行」不要求横坐标相等：左右只看差不多在同一行
 * （纵向相差不到 180），上下只看差不多在同一列（横向相差不到 200），并且至少挪过一格
 * （横向 50、纵向 50 以内的不算）。
 */
export const findGridNeighborIndex = (
    coords: readonly { baseX: number; baseY: number }[],
    focusedIndex: number,
    key: string,
): number => {
    // 下标越界时取出来的是 undefined，而下标访问的类型里没有它：这里把真实类型标回去。
    const current = coords[focusedIndex] as (typeof coords)[number] | undefined;
    // 焦点下标越界（指向已经不在的一张）就没有起点：哪也不去，而不是读它时抛错。
    if (!current) return focusedIndex;
    let bestNextIndex = focusedIndex;
    let minDist = Infinity;

    coords.forEach((coord, index) => {
        if (index === focusedIndex) return;

        const dx = coord.baseX - current.baseX;
        const dy = coord.baseY - current.baseY;

        const isMatch = (key === 'ArrowLeft' && dx < -50 && Math.abs(dy) < 180)
            || (key === 'ArrowRight' && dx > 50 && Math.abs(dy) < 180)
            || (key === 'ArrowUp' && dy < -50 && Math.abs(dx) < 200)
            || (key === 'ArrowDown' && dy > 50 && Math.abs(dx) < 200);

        if (isMatch) {
            const dist = dx * dx + dy * dy;
            if (dist < minDist) {
                minDist = dist;
                bestNextIndex = index;
            }
        }
    });

    return bestNextIndex;
};

/** 按键落在输入框、按钮、链接这类自己处理键盘的元素上：网格不接这个键。 */
export const isKeyboardHandledByTarget = (target: EventTarget | null): boolean => (
    target instanceof HTMLElement
    && (target.isContentEditable || Boolean(target.closest('button, input, select, textarea, a[href]')))
);
