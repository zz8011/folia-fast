// electron/mainLocale.cjs
// 主进程多语言字典与 locale 解析：托盘/对话框文案和崩溃报告共用，从 main.cjs 拆出保持行为等价。
'use strict';

const APP_LOCALE_KEY = 'APP_LOCALE';
const mainLocale = {
    'zh-CN': {
        dockNotPlaying: '未播放',
        dockRepeat: '循环模式：{mode}',
        dockRepeatOff: '关闭循环',
        dockRepeatAll: '列表循环',
        dockRepeatOne: '单曲循环',
        dockPrevious: '上一首',
        dockPlay: '播放',
        dockPause: '暂停',
        dockNext: '下一首',
        trayShowWindow: '显示窗口',
        trayHideWindow: '隐藏窗口',
        trayOpenRemote: '遥控窗口',
        trayUnlockRemote: '解锁遥控窗口',
        trayTransparentBackground: '透明背景',
        trayToggleClickThrough: '点击穿透',
        trayAlwaysOnTop: '窗口置顶',
        trayAlwaysOnTopUnavailable: '窗口置顶（Wayland 下不可用）',
        trayHideTaskbar: '隐藏任务栏图标',
        trayDesktopLyricMode: '桌面歌词',
        trayToggleWallpaperMode: '壁纸模式',
        trayWallpaperDisplay: '壁纸显示器',
        trayWallpaperDisplayAuto: '自动',
        trayWallpaperDisplayPrimary: '主显示器',
        trayResetWindow: '重置窗口',
        trayQuit: '退出',
        dialogImportTitle: '无法导入此文件夹',
        dialogImportMessage: '不能直接导入系统目录或常用用户目录。\n请选择一个专门存放音乐的文件夹。',
        dialogChooseOther: '选择其他文件夹',
        dialogCancel: '取消',
        crashTitle: 'Folia 遇到了问题',
        crashMessage: '程序发生了一次崩溃，日志已保存。把它发给开发者能帮助定位问题。',
        crashBlockedStartMessage: '页面进程刚启动就被结束了，通常是安全软件拦下了 Folia。',
        crashBlockedStartDetail: '卡巴斯基不认识 Folia.exe 时，会把它放进受限制的组，由「系统监控」拦下页面进程。\n\n办法：在卡巴斯基的「受信任的应用程序」里添加 Folia.exe，并勾选「不监控应用程序活动」。只把信任组改成「受信任」不管用。其他安全软件请把 Folia.exe 加进信任名单或排除项。\n\n改完后退出 Folia 再重新打开。日志已保存在下面的位置，还是不行请把它发给开发者。',
        crashQuit: '退出 Folia',
        crashOpenFolder: '打开日志所在文件夹',
        crashClose: '关闭',
    },
    'zh-TW': {
        dockNotPlaying: '未播放',
        dockRepeat: '迴圈模式：{mode}',
        dockRepeatOff: '關閉迴圈',
        dockRepeatAll: '清單迴圈',
        dockRepeatOne: '單曲迴圈',
        dockPrevious: '上一首',
        dockPlay: '播放',
        dockPause: '暫停',
        dockNext: '下一首',
        trayShowWindow: '顯示視窗',
        trayHideWindow: '隱藏視窗',
        trayOpenRemote: '遙控視窗',
        trayUnlockRemote: '解鎖遙控視窗',
        trayTransparentBackground: '透明背景',
        trayToggleClickThrough: '點選穿透',
        trayAlwaysOnTop: '視窗置頂',
        trayAlwaysOnTopUnavailable: '視窗置頂（Wayland 下不可用）',
        trayHideTaskbar: '隱藏工作列圖示',
        trayDesktopLyricMode: '桌面歌詞',
        trayToggleWallpaperMode: '桌布模式',
        trayWallpaperDisplay: '桌布顯示器',
        trayWallpaperDisplayAuto: '自動',
        trayWallpaperDisplayPrimary: '主顯示器',
        trayResetWindow: '重置視窗',
        trayQuit: '退出',
        dialogImportTitle: '無法匯入此資料夾',
        dialogImportMessage: '不能直接匯入系統目錄或常用使用者目錄。\n請選擇一個專門存放音樂的資料夾。',
        dialogChooseOther: '選擇其他資料夾',
        dialogCancel: '取消',
        crashTitle: 'Folia 遇到了問題',
        crashMessage: '程式發生了一次崩潰，日誌已儲存。把它發給開發者能幫助定位問題。',
        crashBlockedStartMessage: '頁面程序剛啟動就被結束了，通常是安全軟體攔下了 Folia。',
        crashBlockedStartDetail: '卡巴斯基不認識 Folia.exe 時，會把它放進受限制的組，由「系統監控」攔下頁面程序。\n\n辦法：在卡巴斯基的「受信任的應用程式」裡新增 Folia.exe，並勾選「不監控應用程式活動」。只把信任組改成「受信任」不管用。其他安全軟體請把 Folia.exe 加進信任名單或排除項。\n\n改完後退出 Folia 再重新開啟。日誌已儲存在下面的位置，還是不行請把它發給開發者。',
        crashQuit: '退出 Folia',
        crashOpenFolder: '開啟日誌所在資料夾',
        crashClose: '關閉',
    },
    en: {
        dockNotPlaying: 'Not Playing',
        dockRepeat: 'Repeat: {mode}',
        dockRepeatOff: 'Off',
        dockRepeatAll: 'All',
        dockRepeatOne: 'One',
        dockPrevious: 'Previous Track',
        dockPlay: 'Play',
        dockPause: 'Pause',
        dockNext: 'Next Track',
        trayShowWindow: 'Show Window',
        trayHideWindow: 'Hide Window',
        trayOpenRemote: 'Remote Window',
        trayUnlockRemote: 'Unlock Remote Window',
        trayTransparentBackground: 'Transparent Background',
        trayToggleClickThrough: 'Click-Through',
        trayAlwaysOnTop: 'Always on Top',
        trayAlwaysOnTopUnavailable: 'Always on Top (unavailable on Wayland)',
        trayHideTaskbar: 'Hide Taskbar Icon',
        trayDesktopLyricMode: 'Desktop Lyrics',
        trayToggleWallpaperMode: 'Wallpaper Mode',
        trayWallpaperDisplay: 'Wallpaper Display',
        trayWallpaperDisplayAuto: 'Automatic',
        trayWallpaperDisplayPrimary: 'Primary',
        trayResetWindow: 'Reset Window',
        trayQuit: 'Quit',
        dialogImportTitle: 'Cannot import this folder',
        dialogImportMessage: 'Cannot directly import system or common user directories.\nPlease choose a dedicated music folder.',
        dialogChooseOther: 'Choose Another Folder',
        dialogCancel: 'Cancel',
        crashTitle: 'Folia ran into a problem',
        crashMessage: 'The app crashed and a log has been saved. Sending it to the developer helps track the problem down.',
        crashBlockedStartMessage: 'The page process was ended as soon as it started. Security software is usually what blocks it.',
        crashBlockedStartDetail: 'When Kaspersky does not recognize Folia.exe, it puts it in a restricted group and its System Watcher stops the page process.\n\nWhat helps: in Kaspersky, add Folia.exe to "Trusted applications" and tick "Do not monitor application activity". Moving it to the Trusted group alone does not help. In other security software, add Folia.exe to the trusted list or the exclusions.\n\nThen quit Folia and open it again. A log has been saved at the path below; if this keeps happening, send it to the developer.',
        crashQuit: 'Quit Folia',
        crashOpenFolder: 'Open Log Folder',
        crashClose: 'Close',
    },
    in: {
        dockNotPlaying: 'Tidak diputar',
        dockRepeat: 'Ulangi: {mode}',
        dockRepeatOff: 'Nonaktif',
        dockRepeatAll: 'Semua',
        dockRepeatOne: 'Satu',
        dockPrevious: 'Lagu Sebelumnya',
        dockPlay: 'Putar',
        dockPause: 'Jeda',
        dockNext: 'Lagu Berikutnya',
        trayShowWindow: 'Tampilkan Jendela',
        trayHideWindow: 'Sembunyikan Jendela',
        trayOpenRemote: 'Jendela Remote',
        trayUnlockRemote: 'Buka Kunci Jendela Remote',
        trayTransparentBackground: 'Latar Belakang Transparan',
        trayToggleClickThrough: 'Click-Through',
        trayAlwaysOnTop: 'Selalu di Atas',
        trayAlwaysOnTopUnavailable: 'Selalu di Atas (tidak tersedia di Wayland)',
        trayHideTaskbar: 'Sembunyikan Ikon Taskbar',
        trayDesktopLyricMode: 'Lirik Desktop',
        trayToggleWallpaperMode: 'Mode Wallpaper',
        trayWallpaperDisplay: 'Layar Wallpaper',
        trayWallpaperDisplayAuto: 'Otomatis',
        trayWallpaperDisplayPrimary: 'Utama',
        trayResetWindow: 'Atur Ulang Jendela',
        trayQuit: 'Keluar',
        dialogImportTitle: 'Tidak dapat mengimpor folder ini',
        dialogImportMessage: 'Folder sistem atau folder pengguna umum tidak dapat diimpor langsung.\nPilih folder khusus untuk menyimpan musik.',
        dialogChooseOther: 'Pilih Folder Lain',
        dialogCancel: 'Batal',
        crashTitle: 'Folia mengalami masalah',
        crashMessage: 'Aplikasi mengalami crash dan log telah disimpan. Mengirimkannya ke pengembang membantu menemukan masalahnya.',
        crashBlockedStartMessage: 'Proses halaman dihentikan begitu dimulai, biasanya karena perangkat lunak keamanan memblokir Folia.',
        crashBlockedStartDetail: 'Jika Kaspersky tidak mengenali Folia.exe, aplikasi ini dimasukkan ke grup terbatas dan System Watcher menghentikan proses halaman.\n\nSolusinya: di Kaspersky, tambahkan Folia.exe ke "Aplikasi tepercaya" dan centang "Jangan pantau aktivitas aplikasi". Hanya memindahkannya ke grup Tepercaya tidak membantu. Di perangkat lunak keamanan lain, tambahkan Folia.exe ke daftar tepercaya atau pengecualian.\n\nSetelah itu keluar dari Folia dan buka lagi. Log telah disimpan di lokasi di bawah ini; jika masih terjadi, kirimkan ke pengembang.',
        crashQuit: 'Keluar dari Folia',
        crashOpenFolder: 'Buka Folder Log',
        crashClose: 'Tutup',
    },
    vi: {
        dockNotPlaying: 'Không phát',
        dockRepeat: 'Lặp lại: {mode}',
        dockRepeatOff: 'Tắt',
        dockRepeatAll: 'Tất cả',
        dockRepeatOne: 'Một bài',
        dockPrevious: 'Bài trước',
        dockPlay: 'Phát',
        dockPause: 'Tạm dừng',
        dockNext: 'Bài tiếp theo',
        trayShowWindow: 'Hiện cửa sổ',
        trayHideWindow: 'Ẩn cửa sổ',
        trayOpenRemote: 'Cửa sổ điều khiển',
        trayUnlockRemote: 'Mở khóa cửa sổ điều khiển',
        trayTransparentBackground: 'Nền trong suốt',
        trayToggleClickThrough: 'Nhấp xuyên qua',
        trayAlwaysOnTop: 'Luôn trên cùng',
        trayAlwaysOnTopUnavailable: 'Luôn trên cùng (không khả dụng trên Wayland)',
        trayHideTaskbar: 'Ẩn biểu tượng thanh tác vụ',
        trayDesktopLyricMode: 'Lời bài hát màn hình chính',
        trayToggleWallpaperMode: 'Chế độ hình nền',
        trayWallpaperDisplay: 'Màn hình hiển thị hình nền',
        trayWallpaperDisplayAuto: 'Tự động',
        trayWallpaperDisplayPrimary: 'Màn hình chính',
        trayResetWindow: 'Đặt lại cửa sổ',
        trayQuit: 'Thoát',
        dialogImportTitle: 'Không thể nhập thư mục này',
        dialogImportMessage: 'Không thể nhập trực tiếp thư mục hệ thống hoặc thư mục người dùng thông thường.\nVui lòng chọn một thư mục chuyên lưu nhạc.',
        dialogChooseOther: 'Chọn thư mục khác',
        dialogCancel: 'Hủy',
        crashTitle: 'Folia đã gặp sự cố',
        crashMessage: 'Ứng dụng đã gặp sự cố và tệp nhật ký đã được lưu. Gửi nhật ký cho nhà phát triển sẽ giúp giải quyết vấn đề.',
        crashBlockedStartMessage: 'Tiến trình trang bị kết thúc ngay khi vừa khởi động, thường là do phần mềm bảo mật chặn Folia.',
        crashBlockedStartDetail: 'Khi Kaspersky không nhận ra Folia.exe, nó xếp ứng dụng vào nhóm bị hạn chế và System Watcher chặn tiến trình trang.\n\nCách khắc phục: trong Kaspersky, thêm Folia.exe vào "Ứng dụng tin cậy" và chọn "Không giám sát hoạt động của ứng dụng". Chỉ chuyển sang nhóm Tin cậy thì không có tác dụng. Với phần mềm bảo mật khác, hãy thêm Folia.exe vào danh sách tin cậy hoặc danh sách loại trừ.\n\nSau đó thoát Folia và mở lại. Nhật ký đã được lưu ở vị trí bên dưới; nếu vẫn lỗi, hãy gửi nhật ký cho nhà phát triển.',
        crashQuit: 'Thoát Folia',
        crashOpenFolder: 'Mở thư mục nhật ký',
        crashClose: 'Đóng',
    },
};

// Maps an arbitrary BCP 47 tag onto one of the five locales the main process ships.
// Returns null for unsupported tags so callers can keep walking the preference list.
function normalizeMainLocaleKey(value) {
    if (typeof value !== 'string' || !value) {
        return null;
    }

    const lowered = value.toLowerCase();
    if (lowered === 'in' || lowered.startsWith('id')) {
        return 'in';
    }
    if (lowered === 'vi' || lowered.startsWith('vi-')) {
        return 'vi';
    }
    // Same script/region split the renderer applies in src/i18n/config.ts: an explicit
    // Hant / TW / HK / MO subtag means traditional, a bare `zh` stays simplified.
    if (lowered.startsWith('zh')) {
        const subtags = lowered.split('-').slice(1);
        return subtags.some(tag => tag === 'hant' || tag === 'tw' || tag === 'hk' || tag === 'mo')
            ? 'zh-TW'
            : 'zh-CN';
    }
    if (lowered.startsWith('en')) {
        return 'en';
    }
    return null;
}

function createMainLocaleResolver({ store, app }) {
    // Used before the renderer has ever pushed APP_LOCALE, so a fresh install shows
    // tray and dialog text in the system language instead of hard-defaulting to English.
    // Both Electron locale APIs require `ready`, which every caller here is past.
    function detectSystemLocaleKey() {
        const candidates = [];

        if (typeof app.getPreferredSystemLanguages === 'function') {
            try {
                candidates.push(...app.getPreferredSystemLanguages());
            } catch (error) {
                console.warn('[Electron] Failed to read preferred system languages', error);
            }
        }

        try {
            candidates.push(app.getLocale());
        } catch (error) {
            console.warn('[Electron] Failed to read app locale', error);
        }

        for (const candidate of candidates) {
            const normalized = normalizeMainLocaleKey(candidate);
            if (normalized) {
                return normalized;
            }
        }

        return 'en';
    }

    // The locale key the main process should speak in, honouring the app setting
    // and falling back to the system locale. Split out from getMainLocale so
    // modules with their own dialog copy (the mod loader) can ask for the key.
    function getMainLocaleKey() {
        const stored = store.get(APP_LOCALE_KEY);
        if (stored === 'zh-CN' || stored === 'zh-TW' || stored === 'en' || stored === 'in' || stored === 'vi') {
            return stored;
        }
        return detectSystemLocaleKey();
    }

    function getMainLocale() {
        return mainLocale[getMainLocaleKey()];
    }

    return { getMainLocaleKey, getMainLocale };
}

module.exports = { APP_LOCALE_KEY, mainLocale, normalizeMainLocaleKey, createMainLocaleResolver };
