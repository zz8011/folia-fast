// src/library/suites/grid/shared/useGridViewport.ts
// 三张六边形网格（曲库、歌手墙、目录地图）共用的两个画布级状态：画布多大、滚轮从哪里接着滚。

import { useEffect, useState } from 'react';
import type { MotionValue } from 'framer-motion';
import type { RefObject } from 'react';

/** 写得到 current 的 ref：网格里是 useRef 建的那个，不跟着 React 版本的只读标注走。 */
type WritableRef<T> = { current: T };

/**
 * 画布的 CSS 尺寸，变了才更新。量出来之前按窗口的算：页面铺满窗口，卡片第一次画就在它该在的地方，
 * 不用等量完再挪一次。没有 ResizeObserver 的环境退回窗口的 resize 事件。
 */
export const useGridContainerSize = (ref: RefObject<HTMLDivElement | null>) => {
    const [size, setSize] = useState(() => {
        if (typeof window === 'undefined') {
            return { width: 0, height: 0 };
        }
        return { width: window.innerWidth, height: window.innerHeight };
    });

    useEffect(() => {
        const element = ref.current;
        if (!element) return;

        const updateSize = () => {
            const width = element.clientWidth;
            const height = element.clientHeight;

            setSize(prev => (
                prev.width === width && prev.height === height
                    ? prev
                    : { width, height }
            ));
        };

        updateSize();

        if (typeof ResizeObserver === 'undefined') {
            window.addEventListener('resize', updateSize);
            return () => window.removeEventListener('resize', updateSize);
        }

        const observer = new ResizeObserver(updateSize);
        observer.observe(element);

        return () => observer.disconnect();
    }, [ref]);

    return size;
};

/**
 * 滚轮的目标点跟着相机走。滚轮每次都是从目标点出发算下一站，而拖拽和程序直接改的是相机：
 * 拖完之后第一次滚轮要从相机现在在的地方接着滚，不是从上一次滚轮停下的地方。
 */
export const useGridWheelTargetSync = (
    dragX: MotionValue<number>,
    dragY: MotionValue<number>,
    wheelTargetRef: WritableRef<{ x: number; y: number }>,
) => {
    useEffect(() => {
        const syncWheelTarget = () => {
            wheelTargetRef.current = { x: dragX.get(), y: dragY.get() };
        };
        const unsubscribeX = dragX.on('change', syncWheelTarget);
        const unsubscribeY = dragY.on('change', syncWheelTarget);
        return () => {
            unsubscribeX();
            unsubscribeY();
        };
    }, [dragX, dragY, wheelTargetRef]);
};
