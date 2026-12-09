import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createVideoExportHost } = require('../../../electron/videoExportHost.cjs');

// test/unit/electron/videoExportHost.test.ts：视频导出宿主的来源边界（只有主窗口能贴窗、存取窗口、写文件、被捕获）与错误路径（尺寸无效、窗口没了、重复 prepare / restore）。

const MAIN = { id: 1 };
const REMOTE = { id: 2 };
const OUTSIDER = { id: 3 };
const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const ORIGINAL_BOUNDS = { x: 100, y: 80, width: 1280, height: 720 };
const UNTRUSTED = [REMOTE, OUTSIDER, null];
type Sender = { id: number } | null;

const build = (overrides: Record<string, unknown> = {}) => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    let displayMedia: ((request: { frame?: { id: number } } | null, callback: (streams: unknown) => void) => void) | null = null;
    const mainWindow = {
        __dpr: 1,
        isDestroyed: () => false,
        isMaximized: vi.fn(() => false),
        getBounds: vi.fn(() => ({ ...ORIGINAL_BOUNDS })),
        webContents: { getZoomFactor: () => 1, mainFrame: { name: 'main-frame' } },
        setContentSize: vi.fn(),
        setPosition: vi.fn(),
        focus: vi.fn(),
        unmaximize: vi.fn(),
        maximize: vi.fn(),
        setBounds: vi.fn(),
        ...((overrides.window as Record<string, unknown> | undefined) ?? {}),
    };
    const dialog = { showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: '/videos/clip.mp4' })) };
    const writer = { open: vi.fn(), append: vi.fn(), finish: vi.fn(), abort: vi.fn() };
    const throttling = { refresh: vi.fn() };
    const isTrusted = (sender: Sender) => sender?.id === MAIN.id;
    const deps: Record<string, unknown> = {
        ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
        session: { defaultSession: { setDisplayMediaRequestHandler: (handler: NonNullable<typeof displayMedia>) => { displayMedia = handler; } } },
        dialog,
        app: { getPath: vi.fn(() => '/videos') },
        screen: { getDisplayMatching: vi.fn(() => ({ workArea: WORK_AREA })) },
        electronWebContents: { fromFrame: vi.fn((frame: { id: number }) => ({ id: frame.id })) },
        getMainWindow: () => mainWindow,
        isTrustedMainWindowContents: isTrusted,
        backgroundThrottling: throttling,
        isMainWindowFullscreen: vi.fn(() => false),
        setMainWindowFullscreen: vi.fn(),
        videoExportFileWriter: writer,
        ...overrides,
    };
    const host = createVideoExportHost(deps);
    host.registerIpc();
    host.setupDisplayMediaHandler();
    const invoke = (channel: string, sender: Sender, ...args: unknown[]) =>
        (handlers.get(channel) as (event: unknown, ...rest: unknown[]) => unknown)({ sender }, ...args);
    const capture = (frameId: number | null) => {
        const answers: unknown[] = [];
        displayMedia!({ frame: frameId === null ? undefined : { id: frameId } }, (streams) => answers.push(streams));
        return answers[0];
    };
    return { host, handlers, invoke, capture, mainWindow, dialog, writer, throttling, isTrusted, deps };
};

const PREPARE_SIZE = { width: 1920, height: 1080, dpr: 2 };

describe('导出尺寸', () => {
    it('太小、不是数、缺边的尺寸一律答 null；够大的取整并封顶 3840', () => {
        const { host } = build();
        expect(host.sanitizeSize(undefined)).toBeNull();
        expect(host.sanitizeSize(null)).toBeNull();
        expect(host.sanitizeSize({ width: 319, height: 1080 })).toBeNull();
        expect(host.sanitizeSize({ width: 'wide', height: 1080 })).toBeNull();
        expect(host.sanitizeSize({ width: 1920.4, height: 1079.6 })).toEqual({ width: 1920, height: 1080 });
        expect(host.sanitizeSize({ width: 8000, height: 7680 })).toEqual({ width: 3840, height: 3840 });
    });

    it('主窗口没了就不贴窗', () => {
        const mainWindow = { isDestroyed: () => true };
        const { host } = build({ getMainWindow: () => mainWindow });
        expect(host.fitMainWindowBounds({ width: 1920, height: 1080 })).toBeNull();
    });
});

describe('来源边界', () => {
    it('八条通道都登记了；主窗口以外的来源：写文件的五条和存取窗口的一律被拒，写不进一个字节', async () => {
        const { handlers, invoke, writer, mainWindow } = build();
        const guarded = [
            'video-export-choose-path',
            'video-export-prepare-window',
            'video-export-restore-window',
            'video-export-open-file',
            'video-export-append-chunk',
            'video-export-finish-file',
            'video-export-abort-file',
        ];
        expect([...handlers.keys()].sort()).toEqual([...guarded, 'report-device-pixel-ratio'].sort());

        for (const channel of guarded) {
            for (const sender of UNTRUSTED) {
                const call = () => invoke(channel, sender, 'clip', 'mp4');
                if (channel === 'video-export-choose-path') {
                    await expect(call(), `${channel} <- ${sender?.id}`).rejects.toThrow(/Untrusted renderer/);
                } else {
                    expect(call, `${channel} <- ${sender?.id}`).toThrow(/Untrusted renderer/);
                }
            }
        }
        for (const writerMethod of Object.values(writer)) {
            expect(writerMethod).not.toHaveBeenCalled();
        }
        expect(mainWindow.setContentSize).not.toHaveBeenCalled();
        expect(mainWindow.setBounds).not.toHaveBeenCalled();
    });

    it('主窗口以外的来源报 DPR：不抛错也不记下', () => {
        const { invoke, mainWindow } = build();
        for (const sender of UNTRUSTED) {
            expect(invoke('report-device-pixel-ratio', sender, 3), `${sender?.id}`).toBeUndefined();
        }
        expect(mainWindow.__dpr).toBe(1);
    });
});

describe('report-device-pixel-ratio', () => {
    it('只记主窗口报来的正数；0、负数、非数都不记', () => {
        const { invoke, mainWindow } = build();
        invoke('report-device-pixel-ratio', MAIN, 2);
        expect(mainWindow.__dpr).toBe(2);
        for (const bad of [0, -1, Number.NaN, 'x']) {
            invoke('report-device-pixel-ratio', MAIN, bad);
        }
        expect(mainWindow.__dpr).toBe(2);
    });

    it('导出中报来的 DPR 是捕获假象：不记，不改变贴窗用的那个', () => {
        const { invoke, mainWindow } = build();
        expect(invoke('video-export-prepare-window', MAIN, PREPARE_SIZE)).toEqual({ success: true, dpr: 2 });

        invoke('report-device-pixel-ratio', MAIN, 1.5);
        expect(mainWindow.__dpr).toBe(2);
        expect(invoke('video-export-restore-window', MAIN)).toBe(true);

        invoke('report-device-pixel-ratio', MAIN, 1.5);
        expect(mainWindow.__dpr).toBe(1.5);
    });
});

describe('video-export-prepare-window / restore-window', () => {
    it('尺寸无效：答 false，窗口不动，也不进入导出状态', () => {
        const { host, invoke, mainWindow, throttling } = build();
        expect(invoke('video-export-prepare-window', MAIN, { width: 10, height: 10, dpr: 2 })).toBe(false);
        expect(invoke('video-export-prepare-window', MAIN, null)).toBe(false);
        expect(host.isWindowPrepared()).toBe(false);
        expect(throttling.refresh).not.toHaveBeenCalled();
        expect(mainWindow.setContentSize).not.toHaveBeenCalled();
    });

    it('全屏且最大化时：先记下原样，再退出全屏和最大化，把内容区贴到导出尺寸（物理像素除以 DPR）并居中', () => {
        const { host, invoke, throttling, deps, mainWindow } = build({
            window: { isMaximized: vi.fn(() => true) },
            isMainWindowFullscreen: vi.fn(() => true),
        });
        const setFullscreen = deps.setMainWindowFullscreen as ReturnType<typeof vi.fn>;

        expect(invoke('video-export-prepare-window', MAIN, PREPARE_SIZE)).toEqual({ success: true, dpr: 2 });

        expect(host.isWindowPrepared()).toBe(true);
        expect(throttling.refresh).toHaveBeenCalledTimes(1);
        expect(setFullscreen).toHaveBeenCalledWith(expect.anything(), false);
        expect(mainWindow.unmaximize).toHaveBeenCalledTimes(1);
        expect(mainWindow.setContentSize).toHaveBeenCalledWith(960, 540, false);
        expect(mainWindow.setPosition).toHaveBeenCalledWith(320, 160, false);
        expect(mainWindow.focus).toHaveBeenCalledTimes(1);

        expect(invoke('video-export-restore-window', MAIN)).toBe(true);
        expect(mainWindow.setBounds).toHaveBeenCalledWith(ORIGINAL_BOUNDS, true);
        expect(setFullscreen).toHaveBeenLastCalledWith(expect.anything(), true);
        expect(mainWindow.maximize).not.toHaveBeenCalled();
        expect(throttling.refresh).toHaveBeenCalledTimes(2);
        expect(host.isWindowPrepared()).toBe(false);
    });

    it('页面缩放算在内：缩放 0.5 时每窗口像素是 4 个物理像素', () => {
        const { invoke, mainWindow } = build({
            window: { webContents: { getZoomFactor: () => 0.5, mainFrame: {} } },
        });
        expect(invoke('video-export-prepare-window', MAIN, PREPARE_SIZE)).toEqual({ success: true, dpr: 4 });
        expect(mainWindow.setContentSize).toHaveBeenCalledWith(480, 270, false);
    });

    it('还原状态只在第一次 prepare 时记：导出中再贴一次窗，还原仍回到导出前的位置', () => {
        const { invoke, mainWindow, throttling } = build();
        invoke('video-export-prepare-window', MAIN, PREPARE_SIZE);
        mainWindow.getBounds.mockReturnValue({ x: 320, y: 160, width: 960, height: 540 });

        expect(invoke('video-export-prepare-window', MAIN, { width: 1280, height: 720, dpr: 1 })).toEqual({ success: true, dpr: 1 });
        expect(throttling.refresh).toHaveBeenCalledTimes(1);

        expect(invoke('video-export-restore-window', MAIN)).toBe(true);
        expect(mainWindow.setBounds).toHaveBeenCalledWith(ORIGINAL_BOUNDS, true);
    });

    it('透明全屏的窗口：还原用的位置取它进全屏前记下的那个', () => {
        const restoreBounds = { x: 5, y: 6, width: 1280, height: 720 };
        const { invoke, mainWindow } = build({
            window: { __transparentFullscreen: true, __transparentFullscreenRestoreBounds: restoreBounds },
        });
        invoke('video-export-prepare-window', MAIN, PREPARE_SIZE);
        invoke('video-export-restore-window', MAIN);
        expect(mainWindow.setBounds).toHaveBeenCalledWith(restoreBounds, true);
    });

    it('没进入导出状态就还原、或者还原第二次：答 false，不碰窗口，但照样刷新节流', () => {
        const { host, invoke, mainWindow, throttling } = build();
        expect(invoke('video-export-restore-window', MAIN)).toBe(false);
        expect(invoke('video-export-prepare-window', MAIN, PREPARE_SIZE)).toEqual({ success: true, dpr: 2 });
        expect(invoke('video-export-restore-window', MAIN)).toBe(true);
        expect(invoke('video-export-restore-window', MAIN)).toBe(false);

        expect(host.isWindowPrepared()).toBe(false);
        expect(mainWindow.setBounds).toHaveBeenCalledTimes(1);
        // 没有 / 已清空的导出状态：还原照样通知节流（两次）。
        expect(throttling.refresh).toHaveBeenCalledTimes(4);
    });

    it('导出前是最大化的：还原时重新最大化', () => {
        const { invoke, mainWindow } = build({ window: { isMaximized: vi.fn(() => true) } });
        invoke('video-export-prepare-window', MAIN, PREPARE_SIZE);
        invoke('video-export-restore-window', MAIN);
        expect(mainWindow.maximize).toHaveBeenCalledTimes(1);
    });

    it('窗口没了：prepare 与 restore 都答 false 并清掉导出状态', () => {
        const mainWindow = { isDestroyed: () => true, getBounds: () => ({ ...ORIGINAL_BOUNDS }), isMaximized: () => false };
        const { host, invoke, throttling } = build({ getMainWindow: () => mainWindow });
        expect(invoke('video-export-prepare-window', MAIN, PREPARE_SIZE)).toBe(false);
        expect(host.isWindowPrepared()).toBe(false);
        expect(invoke('video-export-restore-window', MAIN)).toBe(false);
        expect(throttling.refresh).toHaveBeenCalledTimes(1);
    });
});

describe('标签页捕获', () => {
    it('只在导出中、且要捕获的是主窗口自己时才给出画面', () => {
        const { capture, invoke, mainWindow } = build();
        const mainFrame = mainWindow.webContents.mainFrame;

        expect(capture(1)).toEqual({});
        expect(capture(null)).toEqual({});

        invoke('video-export-prepare-window', MAIN, PREPARE_SIZE);
        expect(capture(3)).toEqual({});
        expect(capture(null)).toEqual({});

        expect(capture(1)).toEqual({ video: mainFrame });
        invoke('video-export-restore-window', MAIN);
        expect(capture(1)).toEqual({});
    });
});

describe('video-export-choose-path', () => {
    it('扩展名只认 mp4，其余一律 webm；文件名去掉非法字符并换成那个扩展名', async () => {
        const { invoke, dialog } = build();

        expect(await invoke('video-export-choose-path', MAIN, 'a:b*c.mov', 'avi', 'Clip')).toEqual({ canceled: false, filePath: '/videos/clip.mp4' });
        expect(dialog.showSaveDialog).toHaveBeenCalledWith(
            expect.anything(),
            {
                title: 'Save video export',
                defaultPath: path.join('/videos', 'a_b_c.webm'),
                filters: [{ name: 'Clip', extensions: ['webm'] }],
            },
        );
    });

    it('名字和显示名为空时用默认值；已有的正确扩展名不重复加', async () => {
        const { invoke, dialog } = build();

        expect(await invoke('video-export-choose-path', MAIN, '  ', 'mp4', '  ')).toEqual({ canceled: false, filePath: '/videos/clip.mp4' });
        expect(dialog.showSaveDialog).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
            defaultPath: path.join('/videos', 'folia-export.mp4'),
            filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
        }));

        await invoke('video-export-choose-path', MAIN, 'take2.mp4', 'mp4', 'Take');
        expect(dialog.showSaveDialog).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
            defaultPath: path.join('/videos', 'take2.mp4'),
        }));
    });

    it('用户取消：答 canceled；没选路径时路径为空', async () => {
        const { invoke } = build({ dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: '/videos/untitled.mp4' })) } });
        expect(await invoke('video-export-choose-path', MAIN, 'clip', 'mp4', 'Clip')).toEqual({ canceled: true, filePath: '/videos/untitled.mp4' });

        const noPath = build({ dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })) } });
        expect(await noPath.invoke('video-export-choose-path', MAIN, 'clip', 'mp4', 'Clip')).toEqual({ canceled: true, filePath: null });
    });

    it('主窗口没了：不弹对话框，直接答取消', async () => {
        const mainWindow = { isDestroyed: () => true };
        const { invoke, dialog } = build({ getMainWindow: () => mainWindow });
        expect(await invoke('video-export-choose-path', MAIN, 'clip', 'mp4', 'Clip')).toEqual({ canceled: true, filePath: null });
        expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    });
});

describe('写文件的通道把参数原样交给 videoExportFileWriter', () => {
    it('open / append / finish / abort', () => {
        const { invoke, writer } = build();
        invoke('video-export-open-file', MAIN, '/videos/clip.mp4');
        invoke('video-export-append-chunk', MAIN, 'session-1', new Uint8Array([1, 2]));
        invoke('video-export-finish-file', MAIN, 'session-1');
        invoke('video-export-abort-file', MAIN, 'session-1');

        expect(writer.open).toHaveBeenCalledWith('/videos/clip.mp4');
        expect(writer.append).toHaveBeenCalledWith('session-1', new Uint8Array([1, 2]));
        expect(writer.finish).toHaveBeenCalledWith('session-1');
        expect(writer.abort).toHaveBeenCalledWith('session-1');
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');
    const moduleCjs = readFileSync(path.resolve(__dirname, '../../../electron/videoExportHost.cjs'), 'utf8');

    it('视频导出簇已整体搬走，main.cjs 只剩接线；新模块不自己 require electron（依赖全部显式注入）', () => {
        expect(mainCjs).toContain("const { createVideoExportHost } = require('./videoExportHost.cjs');");
        expect(mainCjs).toContain('const videoExportHost = createVideoExportHost({');
        expect(mainCjs).toContain('videoExportHost.registerIpc();');
        expect(mainCjs).toContain('videoExportHost.setupDisplayMediaHandler();');
        expect(mainCjs).toContain("if (videoExportHost.isWindowPrepared()) return 'video export';");
        expect(mainCjs).toContain('const exportSize = videoExportHost.sanitizeSize(command);');
        expect(mainCjs).toContain('const fit = videoExportHost.fitMainWindowBounds(exportSize);');
        expect(mainCjs).not.toContain("ipcMain.handle('video-export-");
        expect(mainCjs).not.toContain("ipcMain.handle('report-device-pixel-ratio'");
        expect(mainCjs).not.toContain('videoExportWindowRestoreState');
        expect(moduleCjs).toMatch(/ipcMain\.handle\('video-export-prepare-window'/);
        expect(moduleCjs).not.toContain("require('electron')");
    });
});
