// src/library/suites/grid/shared/gridCardLayout.ts
// Card-box adjustments the folia hex walls share. Kept out of GridView and ArtistGridView because
// both pick a card box per breakpoint and would otherwise each carry a copy of this arithmetic.

export type GridCardBox = {
    cardWidth: number;
    cardHeight: number;
    spacingX: number;
    spacingY: number;
};

/** 断点表里的一档：盒子之外，还有卡片离屏多远衰减到头、两段 LOD 从哪儿开始。 */
export type GridCardBoxTier = GridCardBox & {
    maxDistance: number;
    lodStart: number;
    lodEnd: number;
};

/** 四档断点的上界（不含）：窄屏、桌面、大屏、超宽。三张六边形网格共用这一组切点。 */
const GRID_BREAKPOINT_WIDTHS = [768, 1440, 2000] as const;

/**
 * 一张网格自己的断点表：三个切点分出的四档各一条。写成定长元组，表里少一档、多一档在编译期就不过，
 * 不会等到最宽的那一屏取到 undefined。
 */
export type GridBreakpointTiers<T> = readonly [T, T, T, T];

/**
 * 按画布宽度挑一档。表是各网格自己的（卡片尺寸不一样），切点只有这一组，
 * 所以「多宽算哪一档」只在这里写一遍。
 */
export const pickGridBreakpointTier = <T>(width: number, tiers: GridBreakpointTiers<T>): T => {
    const tier = GRID_BREAKPOINT_WIDTHS.findIndex(limit => width < limit);
    return tiers[tier === -1 ? tiers.length - 1 : tier];
};

/** 按格卡片（曲库、歌手墙）每一档的盒子、列距 / 行距和离屏衰减、LOD 的距离。 */
export const GRID_CARD_BOXES: GridBreakpointTiers<GridCardBoxTier> = [
    // 窄屏
    { cardWidth: 180, cardHeight: 280, spacingX: 205, spacingY: 270, maxDistance: 420, lodStart: 280, lodEnd: 320 },
    // 桌面
    { cardWidth: 220, cardHeight: 330, spacingX: 250, spacingY: 320, maxDistance: 500, lodStart: 340, lodEnd: 385 },
    // 大屏
    { cardWidth: 250, cardHeight: 375, spacingX: 285, spacingY: 365, maxDistance: 580, lodStart: 400, lodEnd: 450 },
    // 超宽
    { cardWidth: 280, cardHeight: 420, spacingX: 320, spacingY: 410, maxDistance: 660, lodStart: 450, lodEnd: 510 },
];

/**
 * Squares the card box for the square-card option, at constant area.
 *
 * The side is the geometric mean of the poster box, so the square card covers the same artwork
 * area the breakpoint was tuned to show — squaring by simply dropping the height instead loses a
 * third of the card and leaves the wall looking sparse. Each axis' spacing then scales by that
 * axis' own change, which keeps every gap in proportion and keeps the grid cell's area identical.
 *
 * The two scale factors multiply to exactly 1, so the wall's radial density is unchanged and
 * `maxDistance` / `lodStart` / `lodEnd` need no adjustment: a card N rings out sits where it did.
 */
export const squareGridCardBox = <T extends GridCardBox>(box: T): T => {
    const side = Math.round(Math.sqrt(box.cardWidth * box.cardHeight));
    return {
        ...box,
        cardWidth: side,
        cardHeight: side,
        spacingX: Math.round(box.spacingX * (side / box.cardWidth)),
        spacingY: Math.round(box.spacingY * (side / box.cardHeight)),
    };
};
