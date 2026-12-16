// -----------------------
//     main.js
//     ver 2.6.1
// -----------------------

// ---------------------
// 初期設定
// ---------------------


// 依存読込
const { app, BrowserWindow, ipcMain, dialog, protocol, Menu, globalShortcut, session, shell, powerSaveBlocker, nativeImage } = require('electron');
let screen;

app.setName('VTR-PON2');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
let ffmpegStatic = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const fs = require('fs');
const statecontrol = require('./statecontrol.js');
const fixWebmDuration = require('fix-webm-duration');
const { Atem } = require('atem-connection');
const { exec, execFile } = require('child_process');
const messages = require('./messages');
const {
    buildAlacToAacArguments,
    buildFlacPictureRemovalArguments,
    buildPngToVideoArguments,
    buildPptxToMp4Arguments,
    validateMediaPath,
    validateMovToWebmPayload
} = require('./externalMediaArguments');
const {
    saveScreenshotFile,
    saveTemporaryCaptureFile
} = require('./fileSaveValidation');
const {
    SCREEN_LOCK_BACKGROUND_IMAGE_FILE_EXTENSIONS,
    SCREEN_LOCK_BACKGROUND_VIDEO_FILE_EXTENSIONS,
    getDefaultScreenLockBackgroundSettings,
    normalizeScreenLockBackgroundSettings,
    inferScreenLockBackgroundMediaType
} = require('./screenLockBackgroundSettingsUtils');
const {
    loadSplitPonOptionalRuntime
} = require('./splitPonOptionalRuntime');
const SPLITPON_ADDON_PLATFORM_SUPPORTED =
    process.platform === 'win32';

// グローバル変数
let mainWindow, fullscreenWindow, deviceSettingsWindow, playlistOnAirSettingsWindow, atemSettingsWindow, screenLockBackgroundSettingsWindow;
let isDebugMode = false;
let isLiveMode = false;
let playlistState = [];
let powerSaveBlockerId;
let ignoreAtemEvent = false;
let isModalActive = false;
let isScreenLocked = false;
let screenLockBackgroundSettings;
let hasPendingPlaylistOnAirSettingsSave = false;
let lastRefreshRateWarningSignature = '';

const SCREEN_LOCK_BACKGROUND_DIRNAME = 'screen-lock-background';
const SCREEN_LOCK_BACKGROUND_BASENAME = 'background-image';
const SCREEN_LOCK_BACKGROUND_FILE_EXTENSIONS = [
    ...SCREEN_LOCK_BACKGROUND_IMAGE_FILE_EXTENSIONS,
    ...SCREEN_LOCK_BACKGROUND_VIDEO_FILE_EXTENSIONS
];
const ALLOWED_SCREEN_LOCK_BACKGROUND_EXTENSIONS = new Set(
    SCREEN_LOCK_BACKGROUND_FILE_EXTENSIONS.map((extension) => `.${extension}`)
);
const MAX_SCREEN_LOCK_BACKGROUND_FILE_SIZE = 20 * 1024 * 1024;

// ---------------------------------
// ffmpeg/ffprobe
// ---------------------------------

// パス指定
const fixAsar = (p) => (p && p.includes('app.asar')) ? p.replace('app.asar', 'app.asar.unpacked') : p;

// ffmpeg-static
let ffmpegPath = fixAsar(ffmpegStatic);
if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    ffmpeg.setFfmpegPath(path.normalize(ffmpegPath));
} else {
    console.error('[main.js] ffmpeg not found via ffmpeg-static:', ffmpegPath);
}

// ffprobe-static
let ffprobePath = fixAsar(ffprobeStatic.path);
if (ffprobePath && fs.existsSync(ffprobePath)) {
    ffmpeg.setFfprobePath(path.normalize(ffprobePath));
} else {
    console.error('[main.js] ffprobe not found via ffprobe-static:', ffprobePath);
}

// ffmpeg操作IPC
// P2-1: migrated media conversions use validated argv and bypass the shell.
// 未移行機能との互換性のため、従来のIPCは残す。
ipcMain.handle('exec-ffmpeg', async (event, args) => {
    const command = `"${ffmpegPath}" ${args}`;
    return new Promise((resolve, reject) => {
        exec(command, { shell: true, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error) {
                if (!stderr.includes('Unsupported pixel format: -1')) {
                    reject(stderr || error.message);
                } else {
                    resolve(stdout);
                }
            } else {
                resolve(stdout);
            }
        });
    });
});

ipcMain.handle('convert-alac-to-aac', async (event, payload) => {
    const args = buildAlacToAacArguments(payload);

    return new Promise((resolve, reject) => {
        execFile(ffmpegPath, args, { windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error) {
                if (!stderr.includes('Unsupported pixel format: -1')) {
                    console.error(`FFmpeg ALAC conversion error: ${stderr}`);
                    reject(stderr || error.message);
                } else {
                    console.warn('Filtered FFmpeg warning: Unsupported pixel format');
                    resolve(stdout);
                }
            } else {
                console.log(`FFmpeg ALAC conversion output: ${stdout}`);
                resolve(stdout);
            }
        });
    });
});

function runFfmpegArguments(args, operationName) {
    return new Promise((resolve, reject) => {
        execFile(ffmpegPath, args, { windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error) {
                console.error(`FFmpeg ${operationName} error: ${stderr}`);
                reject(stderr || error.message);
                return;
            }
            resolve(stdout);
        });
    });
}

ipcMain.handle('convert-png-to-video', async (event, payload) => {
    return runFfmpegArguments(buildPngToVideoArguments(payload), 'PNG conversion');
});

ipcMain.handle('convert-pptx-slides-to-mp4', async (event, payload) => {
    return runFfmpegArguments(buildPptxToMp4Arguments(payload), 'PPTX slide conversion');
});

// ---------------------------------
// 設定保存・読込
// ---------------------------------

// 設定ファイル読込
function loadConfig() {
    const configPath = path.join(app.getPath('userData'), 'config.json');
    if (fs.existsSync(configPath)) {
        try {
            const data = fs.readFileSync(configPath, 'utf-8');
            return JSON.parse(data);
        } catch (e) {
            console.error('[main.js] Failed to parse config.json:', e);
            return {};
        }
    } else {
        return {};
    }
}

// 設定ファイル保存
function saveConfig(config) {
    const configPath = path.join(app.getPath('userData'), 'config.json');
    try {
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
    } catch (e) {
        console.error('[main.js] Failed to save config.json:', e);
    }
}

function getDefaultPlaylistOnAirSettings() {
    return {
        preferAudioAlbumArt: true,
        autoSelectNextAfterOffAir: true,
        disableFtbButton: false,
        useHardwareAcceleration: true,
        ftbButtonFadeSec: 1,
        dskFadeSec: 1,
        restoreOnStartup: false,
        clockSize: 1,
        remainTimerSize: 1
    };
}

// Playlist / ONAIR 設定を正規化する関数
function normalizePlaylistOnAirSettings(settings = {}) {
    const defaults = getDefaultPlaylistOnAirSettings();
    const rawClockSize = Number(settings.clockSize ?? defaults.clockSize);
    const clockSize = Number.isFinite(rawClockSize)
        ? Math.min(2.0, Math.max(0.6, Math.round(rawClockSize * 10) / 10))
        : defaults.clockSize;
    const rawRemainTimerSize = Number(settings.remainTimerSize ?? defaults.remainTimerSize);
    const remainTimerSize = Number.isFinite(rawRemainTimerSize)
        ? Math.min(1.3, Math.max(0.6, Math.round(rawRemainTimerSize * 10) / 10))
        : defaults.remainTimerSize;

    return {
        preferAudioAlbumArt: settings.preferAudioAlbumArt !== false,
        autoSelectNextAfterOffAir: settings.autoSelectNextAfterOffAir !== false,
        disableFtbButton: settings.disableFtbButton === true,
        useHardwareAcceleration: settings.useHardwareAcceleration !== false,
        ftbButtonFadeSec: Math.max(0, Number(settings.ftbButtonFadeSec ?? defaults.ftbButtonFadeSec) || defaults.ftbButtonFadeSec),
        dskFadeSec: Math.max(0, Number(settings.dskFadeSec ?? defaults.dskFadeSec) || defaults.dskFadeSec),
        restoreOnStartup: settings.restoreOnStartup === true,
        clockSize,
        remainTimerSize
    };
}

const startupPlaylistOnAirSettings = normalizePlaylistOnAirSettings(loadConfig().playlistOnAirSettings || {});
if (startupPlaylistOnAirSettings.useHardwareAcceleration === false) {
    app.disableHardwareAcceleration();
}

function getScreenLockBackgroundSettings() {
    if (!screenLockBackgroundSettings) {
        const config = loadConfig();
        screenLockBackgroundSettings = normalizeScreenLockBackgroundSettings(config.screenLockBackground);
    }

    return screenLockBackgroundSettings;
}

function getScreenLockBackgroundAssetsDir() {
    return path.join(app.getPath('userData'), SCREEN_LOCK_BACKGROUND_DIRNAME);
}

function ensureScreenLockBackgroundAssetsDir() {
    const assetsDir = getScreenLockBackgroundAssetsDir();
    fs.mkdirSync(assetsDir, { recursive: true });
    return assetsDir;
}

function isAllowedScreenLockBackgroundExtension(filePath) {
    const ext = path.extname(filePath || '').toLowerCase();
    return ALLOWED_SCREEN_LOCK_BACKGROUND_EXTENSIONS.has(ext);
}

function getScreenLockBackgroundMediaType(filePath) {
    return inferScreenLockBackgroundMediaType(filePath);
}

function getManagedScreenLockBackgroundFileName(filePath) {
    const ext = path.extname(filePath || '').toLowerCase();
    return `${SCREEN_LOCK_BACKGROUND_BASENAME}${ext}`;
}

function isPathInsideDirectory(targetPath, directoryPath) {
    const relativePath = path.relative(directoryPath, targetPath);
    return relativePath !== '' && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}

function removeScreenLockBackgroundAsset(assetPath) {
    if (typeof assetPath !== 'string' || assetPath.trim() === '') {
        return;
    }

    const resolvedAssetPath = path.resolve(assetPath);
    const assetsDir = path.resolve(getScreenLockBackgroundAssetsDir());

    if (!isPathInsideDirectory(resolvedAssetPath, assetsDir)) {
        console.warn('[main.js] Skipped removing screen lock background asset outside managed directory:', resolvedAssetPath);
        return;
    }

    if (!fs.existsSync(resolvedAssetPath)) {
        return;
    }

    fs.unlinkSync(resolvedAssetPath);
}

function removeObsoleteScreenLockBackgroundAssets(excludeAssetPath = '') {
    const assetsDir = path.resolve(getScreenLockBackgroundAssetsDir());
    if (!fs.existsSync(assetsDir)) {
        return;
    }

    const resolvedExcludePath = excludeAssetPath ? path.resolve(excludeAssetPath) : '';
    fs.readdirSync(assetsDir).forEach((entryName) => {
        const entryPath = path.join(assetsDir, entryName);
        const baseName = path.basename(entryName, path.extname(entryName));

        if (baseName !== SCREEN_LOCK_BACKGROUND_BASENAME) {
            return;
        }

        if (resolvedExcludePath && path.resolve(entryPath) === resolvedExcludePath) {
            return;
        }

        removeScreenLockBackgroundAsset(entryPath);
    });
}

function storeScreenLockBackgroundAsset(sourcePath, previousAssetPath = '') {
    const assetsDir = ensureScreenLockBackgroundAssetsDir();
    const destinationPath = path.join(assetsDir, getManagedScreenLockBackgroundFileName(sourcePath));

    if (path.resolve(sourcePath) !== path.resolve(destinationPath)) {
        fs.copyFileSync(sourcePath, destinationPath);
    }

    if (previousAssetPath && path.resolve(previousAssetPath) !== path.resolve(destinationPath)) {
        removeScreenLockBackgroundAsset(previousAssetPath);
    }

    removeObsoleteScreenLockBackgroundAssets(destinationPath);
    return destinationPath;
}

function broadcastScreenLockBackgroundSettings() {
    const currentSettings = getScreenLockBackgroundSettings();
    BrowserWindow.getAllWindows().forEach((win) => {
        win.webContents.send('screen-lock-background-settings-changed', currentSettings);
    });
}

function persistScreenLockBackgroundSettings(settings) {
    const normalized = normalizeScreenLockBackgroundSettings(settings);
    screenLockBackgroundSettings = normalized;

    const config = loadConfig();
    config.screenLockBackground = normalized;
    saveConfig(config);

    return normalized;
}

function updateScreenLockBackgroundSettings(settings, logReason) {
    const normalized = persistScreenLockBackgroundSettings(settings);
    console.log('[main.js] Screen lock background settings updated:', {
        reason: logReason,
        enabled: normalized.enabled,
        mediaType: normalized.mediaType,
        assetPath: normalized.assetPath,
        originalFileName: normalized.originalFileName,
        updatedAt: normalized.updatedAt
    });
    broadcastScreenLockBackgroundSettings();
    rebuildMenu();
    return normalized;
}

function validateScreenLockBackgroundImage(filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
        return { valid: false, error: 'No file selected' };
    }

    if (!isAllowedScreenLockBackgroundExtension(filePath)) {
        return { valid: false, error: 'Unsupported file extension' };
    }

    if (!fs.existsSync(filePath)) {
        return { valid: false, error: 'Selected file does not exist' };
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
        return { valid: false, error: 'Selected path is not a file' };
    }

    if (stat.size > MAX_SCREEN_LOCK_BACKGROUND_FILE_SIZE) {
        return { valid: false, error: `File size exceeds limit (${MAX_SCREEN_LOCK_BACKGROUND_FILE_SIZE} bytes)` };
    }

    const mediaType = getScreenLockBackgroundMediaType(filePath);
    if (!mediaType) {
        return { valid: false, error: 'Unsupported media type' };
    }

    if (mediaType === 'video') {
        return { valid: true, mediaType };
    }

    const image = nativeImage.createFromPath(filePath);
    const { width, height } = image.getSize();
    if (image.isEmpty() || width <= 0 || height <= 0) {
        return { valid: false, error: 'Selected file could not be loaded as an image' };
    }

    return { valid: true, mediaType };
}

async function selectScreenLockBackgroundImage() {
    const dialogOwnerWindow = screenLockBackgroundSettingsWindow && !screenLockBackgroundSettingsWindow.isDestroyed()
        ? screenLockBackgroundSettingsWindow
        : mainWindow;

    const result = await dialog.showOpenDialog(dialogOwnerWindow, {
        title: 'Select Screen Lock Background Image / Video',
        properties: ['openFile'],
        filters: [
            {
                name: 'Images / Videos',
                extensions: SCREEN_LOCK_BACKGROUND_FILE_EXTENSIONS
            }
        ]
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return {
            success: false,
            canceled: true,
            error: null,
            settings: getScreenLockBackgroundSettings()
        };
    }

    const selectedFilePath = result.filePaths[0];
    const validation = validateScreenLockBackgroundImage(selectedFilePath);
    if (!validation.valid) {
        console.warn('[main.js] Screen lock background media validation failed:', validation.error);
        return {
            success: false,
            canceled: false,
            error: validation.error,
            settings: getScreenLockBackgroundSettings()
        };
    }

    const currentSettings = getScreenLockBackgroundSettings();
    const storedAssetPath = storeScreenLockBackgroundAsset(selectedFilePath, currentSettings.assetPath);
    const storedValidation = validateScreenLockBackgroundImage(storedAssetPath);
    if (!storedValidation.valid) {
        removeScreenLockBackgroundAsset(storedAssetPath);
        return {
            success: false,
            canceled: false,
            error: storedValidation.error,
            settings: getScreenLockBackgroundSettings()
        };
    }

    const nextSettings = updateScreenLockBackgroundSettings({
        enabled: true,
        mediaType: storedValidation.mediaType,
        assetPath: storedAssetPath,
        originalFileName: path.basename(selectedFilePath),
        updatedAt: new Date().toISOString()
    }, 'select-image');

    return {
        success: true,
        canceled: false,
        error: null,
        settings: nextSettings
    };
}

function clearScreenLockBackgroundImage() {
    const currentSettings = getScreenLockBackgroundSettings();
    removeScreenLockBackgroundAsset(currentSettings.assetPath);
    removeObsoleteScreenLockBackgroundAssets();

    const clearedSettings = updateScreenLockBackgroundSettings(
        getDefaultScreenLockBackgroundSettings(),
        'clear-image'
    );

    return {
        success: true,
        error: null,
        settings: clearedSettings
    };
}

// ---------------------------------
// 時間フォーマット
// ---------------------------------

// hh:mm:ss.xx
function formatDuration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        seconds = 0;
    }
    const totalCentiseconds = Math.floor(seconds * 100);
    const h = Math.floor(totalCentiseconds / (3600 * 100));
    const m = Math.floor((totalCentiseconds % (3600 * 100)) / (60 * 100));
    const s = Math.floor((totalCentiseconds % (60 * 100)) / 100);
    const cs = totalCentiseconds % 100; 
    return (
        String(h).padStart(2, '0') + ':' +
        String(m).padStart(2, '0') + ':' +
        String(s).padStart(2, '0') + '.' +
        String(cs).padStart(2, '0')
    );
}

// hh:mm:ss:ff
function formatTimeWithFrames(seconds, fps) {
    const totalFrames = Math.round(seconds * fps);
    const h = Math.floor(totalFrames / (3600 * fps));
    const m = Math.floor((totalFrames % (3600 * fps)) / (60 * fps));
    const s = Math.floor((totalFrames % (60 * fps)) / fps);
    const frames = totalFrames % fps;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

// ---------------------
// 更新確認
// ---------------------

function initUpdateCheck() {
    function fetchVersionInfo() {
        const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
        const versionCSVUrl = 'https://docs.google.com/spreadsheets/d/1j8OPEgq_hzeHKwDTKPlXKM-PSQpT3QiofrOsn6hnBSE/export?format=csv';
        const Papa = require('papaparse');

        return fetch(versionCSVUrl)
            .then(response => response.ok ? response.text() : Promise.reject(`HTTP error: ${response.status}`))
            .then(csvText => Papa.parse(csvText, { header: true, skipEmptyLines: true }).data)
            .catch(error => {
                console.error('[Update Check] Version info error:', error);
                return null;
            });
    }

    function compareVersions(v1, v2) {
        const a = v1.split('.').map(Number);
        const b = v2.split('.').map(Number);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            const diff = (a[i] || 0) - (b[i] || 0);
            if (diff !== 0) return diff;
        }
        return 0;
    }

    function getUpdateDialogLabels() {
        if (global.currentLanguage === 'ja') {
            return {
                downloadButton: '新バージョンのダウンロード',
                cancelButton: 'キャンセル',
                title: 'アップデートのお知らせ',
                upToDateTitle: 'アップデート確認',
                upToDateMessage: '現在のバージョンは最新です。',
                noInfoMessage: 'バージョン情報を取得できませんでした。'
            };
        } else {
            return {
                downloadButton: 'Download New Version',
                cancelButton: 'Cancel',
                title: 'Update Available',
                upToDateTitle: 'Update Check',
                upToDateMessage: 'Your version is up to date.',
                noInfoMessage: 'Unable to retrieve version information.'
            };
        }
    }

    function showUpdateDialog(latestInfo) {
        const labels = getUpdateDialogLabels();
        const updateDetails = global.currentLanguage === 'ja'
            ? latestInfo['Update Contents (JA)'] || '情報なし'
            : latestInfo['Update Contents (EN)'] || 'No information';

        const options = {
            type: 'info',
            buttons: [labels.downloadButton, labels.cancelButton],
            title: labels.title,
            message: global.currentLanguage === 'ja'
                ? `新しいバージョン (${latestInfo['Version']}) が利用可能です。`
                : `A new version (${latestInfo['Version']}) is available.`,
            detail: global.currentLanguage === 'ja'
                ? `リリース日: ${latestInfo['Release Date'] || '不明'}\n更新内容\n${updateDetails}`
                : `Release Date: ${latestInfo['Release Date'] || 'Unknown'}\nUpdate Details\n${updateDetails}`
        };

        dialog.showMessageBox(mainWindow, options).then(result => {
            if (result.response === 0) {
                // macOS
                const downloadUrl = process.platform === 'darwin'
                    ? latestInfo['Download URL (mac)']
                    : latestInfo['Download URL'];
                shell.openExternal(downloadUrl);
            }
        });
    }

    function checkForUpdates() {
        fetchVersionInfo().then(dataRows => {
            if (!dataRows || dataRows.length === 0) return;
            const latestInfo = dataRows[dataRows.length - 1];

            if (compareVersions(app.getVersion(), latestInfo['Version']) < 0) {
                showUpdateDialog(latestInfo);
            }
        });
    }

    function checkForUpdatesFromMenu() {
        fetchVersionInfo().then(dataRows => {
            const labels = getUpdateDialogLabels();
            if (!dataRows || dataRows.length === 0) {
                dialog.showMessageBox(mainWindow, {
                    type: 'info',
                    buttons: ['OK'],
                    title: labels.upToDateTitle,
                    message: labels.noInfoMessage
                });
                return;
            }

            const latestInfo = dataRows[dataRows.length - 1];

            if (compareVersions(app.getVersion(), latestInfo['Version']) < 0) {
                showUpdateDialog(latestInfo);
            } else {
                dialog.showMessageBox(mainWindow, {
                    type: 'info',
                    buttons: ['OK'],
                    title: labels.upToDateTitle,
                    message: labels.upToDateMessage,
                    detail: `${labels.upToDateMessage}: ${app.getVersion()}`
                });
            }
        });
    }
    return { checkForUpdates, checkForUpdatesFromMenu };
}

// UpdateCheck呼出
const { checkForUpdates, checkForUpdatesFromMenu } = initUpdateCheck();

// ---------------------
// メニューの生成
// ---------------------

// 既定言語設定
const config = loadConfig();
global.currentLanguage = config.language || 'en';
screenLockBackgroundSettings = normalizeScreenLockBackgroundSettings(config.screenLockBackground);
const splitPonOptionalRuntime = loadSplitPonOptionalRuntime({
    clientVersion: app.getVersion(),
    allowDevelopmentOverrides: !app.isPackaged
});
const splitPonAddonController = splitPonOptionalRuntime.controller;
const splitPonOperatorMonitorBridge =
    splitPonOptionalRuntime.operatorMonitorBridge;
const CAPTURE_BORDER_SETTINGS_URI =
    splitPonOptionalRuntime.captureBorderSettingsUri;
const buildCapturePermissionDialogOptions =
    splitPonOptionalRuntime.buildCapturePermissionDialogOptions;
if (splitPonOptionalRuntime.initializationError) {
    console.error(
        '[main.js] Optional SPLIT-PON integration is unavailable:',
        splitPonOptionalRuntime.initializationError
    );
}
let splitPonAddonStatus = splitPonAddonController.getStatus();
let splitPonAddonMenuRefreshPending = false;
let splitPonOperatorMonitorEnabled = false;
let splitPonOperatorMonitorOsdDesired = true;
let splitPonCapturePermissionCheckPending = null;
let splitPonCapturePermissionAllowed = false;
let splitPonOutputRequestPending = Promise.resolve();
let splitPonPresentationRevision = 0;

splitPonOperatorMonitorBridge.onCloseRequested?.(() => {
    const current = splitPonAddonController.getStatus();
    if (current.outputs.operatorMonitor.desired !== true) return;
    console.log(
        '[main.js] Operator Monitor window close requested output OFF'
    );
    void requestSplitPonOperatorMonitorEnabled(false).catch((error) => {
        console.error(
            '[main.js] Operator Monitor window close OFF failed:',
            error
        );
    });
});

function sendSplitPonAudioEnabled(enabled) {
    if (
        !SPLITPON_ADDON_PLATFORM_SUPPORTED ||
        !fullscreenWindow ||
        fullscreenWindow.isDestroyed() ||
        fullscreenWindow.webContents.isDestroyed()
    ) {
        return;
    }
    fullscreenWindow.webContents.send(
        'splitpon-audio-set-enabled',
        enabled === true
    );
}

function sendSplitPonOperatorMonitorEnabled() {
    if (
        !SPLITPON_ADDON_PLATFORM_SUPPORTED ||
        !mainWindow ||
        mainWindow.isDestroyed()
    ) return;
    mainWindow.webContents.send(
        'splitpon-operator-monitor-enabled',
        splitPonOperatorMonitorEnabled
    );
}

function setSplitPonOperatorMonitorEnabled(enabled) {
    const nextEnabled =
        splitPonOperatorMonitorBridge.enabled && enabled === true;
    if (splitPonOperatorMonitorEnabled === nextEnabled) return;
    splitPonOperatorMonitorEnabled = nextEnabled;
    if (!splitPonOperatorMonitorEnabled) {
        splitPonOperatorMonitorBridge.publish({
            enabled: false
        });
    }
    sendSplitPonOperatorMonitorEnabled();
}

function refreshSplitPonOperatorMonitorEnabled() {
    const operatorMonitorRunning =
        splitPonAddonStatus.outputs.operatorMonitor.desired &&
        splitPonAddonStatus.outputs.operatorMonitor.observedState ===
            'running';
    setSplitPonOperatorMonitorEnabled(
        splitPonOperatorMonitorOsdDesired &&
        operatorMonitorRunning
    );
}

function setSplitPonOperatorMonitorOsdDesired(enabled) {
    splitPonOperatorMonitorOsdDesired = enabled === true;
    refreshSplitPonOperatorMonitorEnabled();
    sendSplitPonOutputControlStatus();
    if (app.isReady()) rebuildMenu();
}

async function checkSplitPonCapturePermission() {
    if (splitPonCapturePermissionCheckPending) {
        return splitPonCapturePermissionCheckPending;
    }
    splitPonCapturePermissionCheckPending =
        splitPonAddonController.checkCaptureBorderAccess();
    try {
        return await splitPonCapturePermissionCheckPending;
    } finally {
        splitPonCapturePermissionCheckPending = null;
    }
}

async function ensureSplitPonCapturePermission() {
    if (splitPonCapturePermissionAllowed) return true;
    const checked = await checkSplitPonCapturePermission();
    if (!checked.ok || !checked.access) {
        await showSplitPonAddonStatus('error');
        return false;
    }
    if (checked.access.allowed) {
        splitPonCapturePermissionAllowed = true;
        return true;
    }

    const labels =
        require('./labels.js')[global.currentLanguage] ||
        require('./labels.js').en;
    const result = await dialog.showMessageBox(
        mainWindow,
        buildCapturePermissionDialogOptions(labels)
    );
    if (result.response === 0) {
        await shell.openExternal(
            checked.access.settingsUri ||
            CAPTURE_BORDER_SETTINGS_URI
        );
    }
    return false;
}

function getSplitPonPresentation() {
    if (
        !fullscreenWindow ||
        fullscreenWindow.isDestroyed() ||
        fullscreenWindow.webContents.isDestroyed()
    ) {
        return null;
    }
    const handle = fullscreenWindow.getNativeWindowHandle();
    let value = 0n;
    if (handle.length >= 8) {
        value = handle.readBigUInt64LE(0);
    } else if (handle.length >= 4) {
        value = BigInt(handle.readUInt32LE(0));
    }
    const rendererPid =
        fullscreenWindow.webContents.getOSProcessId();
    if (value === 0n || !Number.isSafeInteger(rendererPid) ||
        rendererPid <= 0) {
        return null;
    }
    splitPonPresentationRevision += 1;
    return {
        fullscreenHwnd: `0x${value.toString(16)}`,
        rendererPid,
        presentationRevision: splitPonPresentationRevision
    };
}

function requestSplitPonOutputEnabled(output, enabled) {
    const run = async () => {
        const current = splitPonAddonController.getStatus();
        const desired = {
            ndi: current.outputs.ndi.desired,
            operatorMonitor:
                current.outputs.operatorMonitor.desired,
            [output]: enabled === true
        };
        if (
            desired.ndi === current.outputs.ndi.desired &&
            desired.operatorMonitor ===
                current.outputs.operatorMonitor.desired
        ) {
            return;
        }

        const firstOutputStarting =
            (desired.ndi || desired.operatorMonitor) &&
            !current.sharedCaptureDesired;
        if (
            firstOutputStarting &&
            !(await ensureSplitPonCapturePermission())
        ) {
            return;
        }
        if (desired.ndi || desired.operatorMonitor) {
            sendSplitPonAudioEnabled(true);
            const presentation = getSplitPonPresentation();
            if (!presentation) {
                if (!current.sharedCaptureDesired) {
                    sendSplitPonAudioEnabled(false);
                }
                await showSplitPonAddonStatus('error');
                return;
            }
            const updated =
                await splitPonAddonController.updatePresentation(
                    presentation
                );
            if (!updated.ok) {
                if (!current.sharedCaptureDesired) {
                    sendSplitPonAudioEnabled(false);
                }
                await showSplitPonAddonStatus(
                    'error',
                    updated.error
                );
                return;
            }
        }

        const result =
            await splitPonAddonController.setOutputs(desired);
        if (!result.ok) {
            if (!current.sharedCaptureDesired) {
                sendSplitPonAudioEnabled(false);
            }
            await showSplitPonAddonStatus(
                result.error?.code === 'second_display_required'
                    ? 'warning'
                    : 'error',
                result.error
            );
        } else if (!desired.ndi && !desired.operatorMonitor) {
            sendSplitPonAudioEnabled(false);
        }
    };
    const pending = splitPonOutputRequestPending.then(run, run);
    splitPonOutputRequestPending = pending.catch(() => {});
    return pending;
}

async function refreshSplitPonPresentationIfActive() {
    if (
        !splitPonAddonController.getStatus().sharedCaptureDesired
    ) {
        return;
    }
    const presentation = getSplitPonPresentation();
    if (!presentation) return;
    sendSplitPonAudioEnabled(true);
    const updated =
        await splitPonAddonController.updatePresentation(
            presentation
        );
    if (!updated.ok) {
        console.error(
            '[main.js] SPLIT-PON presentation refresh failed:',
            updated.error
        );
    }
}

async function requestSplitPonOperatorMonitorEnabled(enabled) {
    return requestSplitPonOutputEnabled(
        'operatorMonitor',
        enabled
    );
}

function getSplitPonOutputControlStatus() {
    const status = splitPonAddonController.getStatus();
    return {
        installed: status.installed === true,
        available: status.available === true,
        repairRequired:
            status.installed === true && status.available !== true,
        state: String(status.state || 'unavailable'),
        outputs: {
            ndi: {
                desired: status.outputs.ndi.desired === true,
                observedState: String(
                    status.outputs.ndi.observedState || 'stopped'
                )
            },
            operatorMonitor: {
                desired:
                    status.outputs.operatorMonitor.desired === true,
                observedState: String(
                    status.outputs.operatorMonitor.observedState ||
                    'stopped'
                )
            }
        },
        osd: {
            desired: splitPonOperatorMonitorOsdDesired,
            enabled: splitPonOperatorMonitorEnabled
        }
    };
}

function sendSplitPonOutputControlStatus() {
    if (
        !SPLITPON_ADDON_PLATFORM_SUPPORTED ||
        !mainWindow ||
        mainWindow.isDestroyed() ||
        mainWindow.webContents.isDestroyed()
    ) {
        return;
    }
    mainWindow.webContents.send(
        'splitpon-output-control-status',
        getSplitPonOutputControlStatus()
    );
}

function requireSplitPonOutputControlSender(event) {
    if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender !== mainWindow.webContents
    ) {
        throw new Error('SPLIT-PON output control sender is not allowed');
    }
}

function requireAvailableSplitPonOutputControl() {
    const status = splitPonAddonController.getStatus();
    if (status.installed !== true || status.available !== true) {
        throw new Error('SPLIT-PON output control is unavailable');
    }
}

if (SPLITPON_ADDON_PLATFORM_SUPPORTED) {
    ipcMain.handle('splitpon-output-control-get-status', (event) => {
        requireSplitPonOutputControlSender(event);
        return getSplitPonOutputControlStatus();
    });

    ipcMain.handle(
        'splitpon-output-control-set-output',
        async (event, payload) => {
            requireSplitPonOutputControlSender(event);
            requireAvailableSplitPonOutputControl();
            if (
                !payload ||
                !['ndi', 'operatorMonitor'].includes(payload.output) ||
                typeof payload.enabled !== 'boolean'
            ) {
                throw new Error('Invalid SPLIT-PON output request');
            }
            await requestSplitPonOutputEnabled(
                payload.output,
                payload.enabled
            );
            return getSplitPonOutputControlStatus();
        }
    );

    ipcMain.handle(
        'splitpon-output-control-set-osd',
        (event, payload) => {
            requireSplitPonOutputControlSender(event);
            requireAvailableSplitPonOutputControl();
            if (!payload || typeof payload.enabled !== 'boolean') {
                throw new Error('Invalid SPLIT-PON OSD request');
            }
            setSplitPonOperatorMonitorOsdDesired(payload.enabled);
            return getSplitPonOutputControlStatus();
        }
    );

    ipcMain.on('splitpon-operator-monitor-state', (event, payload) => {
        if (
            !mainWindow ||
            mainWindow.isDestroyed() ||
            event.sender !== mainWindow.webContents
        ) {
            return;
        }
        splitPonOperatorMonitorBridge.publish({
            ...(payload && typeof payload === 'object' ? payload : {}),
            enabled: splitPonOperatorMonitorEnabled
        });
    });
}

splitPonAddonController.on('status', (status) => {
    splitPonAddonStatus = status;
    if (!status.hostRunning) {
        sendSplitPonAudioEnabled(false);
    }
    if (
        status.outputs.operatorMonitor.desired === true &&
        status.outputs.operatorMonitor.observedState === 'running' &&
        splitPonOperatorMonitorBridge.getStats().connected !== true
    ) {
        splitPonOperatorMonitorBridge.reconnectNow?.();
    }
    refreshSplitPonOperatorMonitorEnabled();
    sendSplitPonOutputControlStatus();
    console.log(
        `[main.js] SPLIT-PON Addon state=${status.state}` +
        ` host=${status.hostRunning ? 'running' : 'stopped'}` +
        ` ndi=${status.outputs.ndi.observedState}` +
        ` operatorMonitor=` +
        `${status.outputs.operatorMonitor.observedState}` +
        ` sharedCapture=${status.sharedCaptureObservedState}`
    );
    if (status.error) {
        console.error(
            `[main.js] SPLIT-PON Addon ${status.error.scope}/${status.error.code}:` +
            ` ${status.error.message}`
        );
    }
    if (splitPonAddonMenuRefreshPending || !app.isReady()) return;
    splitPonAddonMenuRefreshPending = true;
    setImmediate(() => {
        splitPonAddonMenuRefreshPending = false;
        rebuildMenu();
    });
});

function splitPonAddonMenuLabel(labels) {
    if (
        splitPonAddonStatus.installed === true &&
        splitPonAddonStatus.available !== true
    ) {
        return (
            `${labels["menu-tools-splitpon-addon"]} ` +
            `[${labels["menu-tools-splitpon-addon-state-repair-required"]}]`
        );
    }
    const stateLabel =
        labels[`menu-tools-splitpon-addon-state-${splitPonAddonStatus.state}`] ||
        splitPonAddonStatus.state;
    return `${labels["menu-tools-splitpon-addon"]} [${stateLabel}]`;
}

function splitPonAddonStatusDetail(errorOverride = null) {
    const isJapanese = global.currentLanguage === 'ja';
    const error = errorOverride || splitPonAddonStatus.error;
    const lines = isJapanese
        ? [
            `利用可能: ${splitPonAddonStatus.available ? 'はい' : 'いいえ'}`,
            `Manifest: ${splitPonAddonStatus.manifestVersion ?? '-'}`,
            `ADDON host: ${splitPonAddonStatus.hostRunning ? '起動中' : '停止'} (PID ${splitPonAddonStatus.hostPid ?? '-'})`,
            `状態: ${splitPonAddonStatus.state}`,
            `共有Input/Core: ${splitPonAddonStatus.sharedCaptureObservedState}`,
            `NDI: desired=${splitPonAddonStatus.outputs.ndi.desired ? 'ON' : 'OFF'}, observed=${splitPonAddonStatus.outputs.ndi.observedState}`,
            `オペレーターモニター: desired=${splitPonAddonStatus.outputs.operatorMonitor.desired ? 'ON' : 'OFF'}, observed=${splitPonAddonStatus.outputs.operatorMonitor.observedState}`
        ]
        : [
            `Available: ${splitPonAddonStatus.available ? 'yes' : 'no'}`,
            `Manifest: ${splitPonAddonStatus.manifestVersion ?? '-'}`,
            `ADDON host: ${splitPonAddonStatus.hostRunning ? 'running' : 'stopped'} (PID ${splitPonAddonStatus.hostPid ?? '-'})`,
            `State: ${splitPonAddonStatus.state}`,
            `Shared Input/Core: ${splitPonAddonStatus.sharedCaptureObservedState}`,
            `NDI: desired=${splitPonAddonStatus.outputs.ndi.desired ? 'ON' : 'OFF'}, observed=${splitPonAddonStatus.outputs.ndi.observedState}`,
            `Operator Monitor: desired=${splitPonAddonStatus.outputs.operatorMonitor.desired ? 'ON' : 'OFF'}, observed=${splitPonAddonStatus.outputs.operatorMonitor.observedState}`
        ];
    if (splitPonAddonStatus.unavailableReason) {
        lines.push(
            `${isJapanese ? '利用不可理由' : 'Unavailable reason'}: ` +
            splitPonAddonStatus.unavailableReason
        );
    }
    if (error) {
        lines.push(
            `${isJapanese ? 'エラー' : 'Error'}: ` +
            `${error.scope}/${error.code} (${error.nativeCode})`,
            error.message
        );
    }
    return lines.join('\n');
}

async function showSplitPonAddonStatus(
    type = 'info',
    errorOverride = null
) {
    await splitPonAddonController.refresh();
    const labels = require('./labels.js')[global.currentLanguage];
    await dialog.showMessageBox(mainWindow, {
        type,
        title: labels["menu-tools-splitpon-status-title"],
        message: splitPonAddonMenuLabel(labels),
        detail: splitPonAddonStatusDetail(errorOverride),
        buttons: ['OK']
    });
}

async function stopSplitPonAddon() {
    const result = await splitPonAddonController.stop();
    if (!result.ok) {
        await showSplitPonAddonStatus('error');
    } else {
        sendSplitPonAudioEnabled(false);
    }
}

// メニュー生成
function isSplitPonOutputTransitioning(output) {
    return ['starting', 'stopping'].includes(
        splitPonAddonStatus.outputs[output].observedState
    );
}

function buildSplitPonAddonMenuItems(labels) {
    if (
        !SPLITPON_ADDON_PLATFORM_SUPPORTED ||
        splitPonAddonStatus.installed !== true
    ) return [];
    const controlsAvailable =
        splitPonAddonStatus.available === true;
    const operatorMonitorActive =
        splitPonAddonStatus.outputs.operatorMonitor.observedState ===
            'running';
    return [
        {
          label: splitPonAddonMenuLabel(labels),
          submenu: [
            {
              label: labels["menu-tools-splitpon-output-operator-window"],
              type: 'checkbox',
              checked:
                splitPonAddonStatus.outputs.operatorMonitor.desired,
              enabled:
                controlsAvailable &&
                !isSplitPonOutputTransitioning('operatorMonitor'),
              click: () => {
                void requestSplitPonOperatorMonitorEnabled(
                  !splitPonAddonStatus.outputs.operatorMonitor.desired
                );
              }
            },
            {
              label: labels["menu-tools-splitpon-output-osd"],
              type: 'checkbox',
              checked: splitPonOperatorMonitorEnabled,
              enabled:
                controlsAvailable &&
                operatorMonitorActive &&
                !isSplitPonOutputTransitioning('operatorMonitor'),
              click: () => {
                setSplitPonOperatorMonitorOsdDesired(
                  !splitPonOperatorMonitorOsdDesired
                );
              }
            },
            {
              label: labels["menu-tools-splitpon-output-ndi"],
              type: 'checkbox',
              checked: splitPonAddonStatus.outputs.ndi.desired,
              enabled:
                controlsAvailable &&
                !isSplitPonOutputTransitioning('ndi'),
              click: () => {
                void requestSplitPonOutputEnabled(
                  'ndi',
                  !splitPonAddonStatus.outputs.ndi.desired
                );
              }
            },
            {
              label: labels["menu-tools-splitpon-ndi-info"],
              click: () => {
                void shell.openExternal('https://ndi.video/').catch(
                  (error) => {
                    console.error(
                      '[main.js] Failed to open NDI website:',
                      error
                    );
                  }
                );
              }
            },
            { type: 'separator' },
            {
              label: labels["menu-tools-splitpon-addon-stop"],
              enabled: splitPonAddonStatus.hostRunning,
              click: () => {
                void stopSplitPonAddon();
              }
            },
            {
              label: labels["menu-tools-splitpon-addon-status"],
              click: () => {
                void showSplitPonAddonStatus();
              }
            }
          ]
        },
        { type: 'separator' }
    ];
}

function buildMenuTemplate(labels) {
  const isMac = process.platform === 'darwin';
  const opt = isMac ? 'Option' : 'Alt';
  const cmd = isMac ? 'Command' : 'Control';

  return [
    {
      label: labels["menu-file"],
      submenu: [
        {
          label: labels["menu-add-file"],
          accelerator: `${cmd}+F`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'add-file');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-export-playlist"],
          accelerator: `${cmd}+E`,
          click: () => {
            mainWindow.webContents.send('export-playlist');
          }
        },
        {
          label: labels["menu-import-playlist"],
          accelerator: `${cmd}+I`,
          click: () => {
            mainWindow.webContents.send('import-playlist');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-device-settings"],
          click: () => {
            createDeviceSettingsWindow();
          }
        },
        {
          label: labels["menu-playlist-onair-settings"],
          click: () => {
            createPlaylistOnAirSettingsWindow();
          }
        },
        {
          label: labels["menu-screen-lock-background-settings"],
          click: () => {
            createScreenLockBackgroundSettingsWindow();
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-tools-atem-connection"],
          click: () => {
            createAtemSettingsWindow();
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-language"],
          submenu: [
            {
              label: labels["menu-language-english"] || "English",
              type: 'radio',
              checked: global.currentLanguage === 'en',
              click: () => {
                if (global.currentLanguage === 'en') return;
                global.currentLanguage = 'en';
                const cfg = loadConfig();
                cfg.language = 'en';
                saveConfig(cfg);

                BrowserWindow.getAllWindows().forEach(win => {
                  win.webContents.send('language-changed', 'en');
                });
                rebuildMenu();
                console.log('[main.js] Language changed to English.');
              }
            },
            {
              label: labels["menu-language-japanese"] || "Japanese",
              type: 'radio',
              checked: global.currentLanguage === 'ja',
              click: () => {
                if (global.currentLanguage === 'ja') return;
                global.currentLanguage = 'ja';
                const cfg = loadConfig();
                cfg.language = 'ja';
                saveConfig(cfg);

                BrowserWindow.getAllWindows().forEach(win => {
                  win.webContents.send('language-changed', 'ja');
                });
                rebuildMenu();
                console.log('[main.js] Language changed to Japanese.');
              }
            }
          ]
        },
        { type: 'separator' },
        {
          label: labels["menu-exit"],
          accelerator: `${cmd}+Q`,
          click: () => {
            app.quit();
          }
        }
      ]
    },
    {
      label: labels["menu-edit"],
      submenu: [
        {
          label: labels["menu-toggle-start-mode"],
          accelerator: `${opt}+S`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'toggle-start-mode');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-end-mode-off"],
          accelerator: `${opt}+O`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'end-mode-off');
          }
        },
        {
          label: labels["menu-end-mode-pause"],
          accelerator: `${opt}+P`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'end-mode-pause');
          }
        },
        {
          label: labels["menu-end-mode-repeat"],
          accelerator: `${opt}+R`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'end-mode-repeat');
          }
        },
        {
          label: labels["menu-end-mode-next"],
          accelerator: `${opt}+N`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'end-mode-next');
          }
        },
        {
          label: labels["menu-end-mode-ftb"],
          accelerator: `${opt}+F`,
          type: 'checkbox',
          checked: false,
          click: (menuItem) => {
            mainWindow.webContents.send('shortcut-trigger', 'set-ftb-enabled', { enabled: menuItem.checked });
          }
        },
        {
          label: labels["menu-reset-edit-area"],
          accelerator: 'Right',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'reset-edit-area');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-set-in-point"],
          accelerator: `Shift+${opt}+I`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'in-point');
          }
        },
        {
          label: labels["menu-set-out-point"],
          accelerator: `Shift+${opt}+O`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'out-point');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-copy-item-state"],
          accelerator: `${cmd}+C`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'copy-item-state');
          }
        },
        {
          label: labels["menu-paste-item-state"],
          accelerator: `${cmd}+V`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'paste-item-state');
          }
        }
      ]
    },
    {
      label: labels["menu-playlist"],
      submenu: [
        {
          label: labels["menu-playlist1"],
          accelerator: `${cmd}+1`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '1');
          }
        },
        {
          label: labels["menu-playlist2"],
          accelerator: `${cmd}+2`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '2');
          }
        },
        {
          label: labels["menu-playlist3"],
          accelerator: `${cmd}+3`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '3');
          }
        },
        {
          label: labels["menu-playlist4"],
          accelerator: `${cmd}+4`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '4');
          }
        },
        {
          label: labels["menu-playlist5"],
          accelerator: `${cmd}+5`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '5');
          }
        },
        {
          label: labels["menu-playlist6"],
          accelerator: `${cmd}+6`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '6');
          }
        },
        {
          label: labels["menu-playlist7"],
          accelerator: `${cmd}+7`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '7');
          }
        },
        {
          label: labels["menu-playlist8"],
          accelerator: `${cmd}+8`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '8');
          }
        },
        {
          label: labels["menu-playlist9"],
          accelerator: `${cmd}+9`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', '9');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-clear-playlist"],
          accelerator: `${cmd}+K`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'clear');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-select-item-up"],
          accelerator: 'Up',
          enabled: false
        },
        {
          label: labels["menu-select-item-down"],
          accelerator: 'Down',
          enabled: false
        }
      ]
    },
    {
      label: labels["menu-on-air"],
      submenu: [
        {
          label: labels["menu-on-air"],
          accelerator: 'Shift+Enter',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+Enter');
          }
        },
        {
          label: labels["menu-off-air"],
          accelerator: 'Esc',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Esc');
          }
        },
        {
          label: labels["menu-ftb"],
          accelerator: 'Shift+F',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+F');
          }
        },
        {
          label: labels["menu-play-pause"],
          accelerator: 'Space',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Space');
          }
        },
        {
          label: labels["menu-audio-fade-in"],
          accelerator: `${cmd}+,`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', `${cmd}+,`);
          }
        },
        {
          label: labels["menu-audio-fade-out"],
          accelerator: `${cmd}+.`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', `${cmd}+.`);
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-capture-fullscreen"],
          accelerator: 'Shift+S',
          click: () => {
            if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
              fullscreenWindow.webContents.send('capture-screenshot');
              console.log('[main.js] Menu: Capture Screenshot triggered.');
            } else {
              console.log('[main.js] Menu: Fullscreen window not available.');
            }
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-dsk-toggle"],
          accelerator: 'Shift+D',
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+D');
          }
        }
      ]
    },
    {
      label: labels["menu-mode"],
      submenu: [
        {
          label: labels["menu-list-mode-repeat"],
          accelerator: `${cmd}+R`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'repeat');
          }
        },
        {
          label: labels["menu-list-mode-list"],
          accelerator: `${cmd}+L`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'list');
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-direct-mode"],
          accelerator: `Shift+${opt}+D`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+Alt+D');
          }
        },
        {
          label: labels["menu-soundpad-mode"],
          accelerator: `Shift+${opt}+S`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+Alt+S');
          }
        },
        {
          label: labels["menu-fillkey-mode"],
          accelerator: `Shift+${opt}+F`,
          click: () => {
            mainWindow.webContents.send('shortcut-trigger', 'Shift+Alt+F');
          }
        }
      ]
    },
    {
      label: labels["menu-window"],
      submenu: [
        {
          label: labels["menu-debug-mode"],
          accelerator: 'F10',
          click: () => {
            isDebugMode = !isDebugMode;
            toggleDebugMode(isDebugMode);
          }
        },
        {
          label: labels["menu-live-mode"],
          type: 'checkbox',
          checked: isLiveMode,
          accelerator: 'Control+Alt+L',
          click: () => {
            setLiveModeState(!isLiveMode);
          }
        },
        {
          label: labels["menu-fullscreen"],
          accelerator: 'F11',
          click: () => {
            mainWindow.setFullScreen(!mainWindow.isFullScreen());
          }
        },
        {
          label: labels["menu-move-fullscreen"],
          accelerator: `${opt}+W`,
          click: () => {
            moveFullscreenToNextDisplay();
          }
        },
        {
          label: labels["menu-screen-lock"],
          type: 'normal',
          enabled: !isScreenLocked,
          click: () => {
            setScreenLockState(true);
          }
        },
        {
          label: labels["menu-fullscreen-toggle-minimize-maximize"],
          click: () => {
            if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
              if (fullscreenWindow.isMinimized()) {
                fullscreenWindow.restore();
              } else {
                fullscreenWindow.minimize();
              }
            }
          }
        }
      ]
    },
    {
      label: labels["menu-tools"],
      submenu: [
        ...buildSplitPonAddonMenuItems(labels),
        {
          label: 'Clock Sync',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('sync-time');
            }
          }
        },
        { type: 'separator' },
        {
          label: labels["menu-tools-testpattern"],
          submenu: [
            {
              label: labels["menu-tools-generate-smpte-bars"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'smpte' });
                }
              }
            },
            {
              label: labels["menu-tools-generate-checker"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'checker' });
                }
              }
            },
            {
              label: labels["menu-tools-generate-grid"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'grid' });
                }
              }
            },
            {
              label: labels["menu-tools-generate-gray"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'gray' });
                }
              }
            },
            {
              label: labels["menu-tools-generate-pink"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'pink' });
                }
              }
            },
            {
              label: labels["menu-tools-generate-1khz-tone"],
              click: () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('tools-generate-testpattern', { type: 'tone' });
                }
              }
            }
          ]
        }
      ]
    },
    {
      label: labels["menu-help"],
      submenu: [
        {
          label: labels["menu-check-update"],
          click: () => {
            if (typeof checkForUpdatesFromMenu === "function") {
              checkForUpdatesFromMenu();
            } else {
              console.error("[main.js] checkForUpdatesFromMenu is not defined.");
            }
          }
        },
        {
          label: labels["menu-about"],
          click: () => {
            const splitPonNotice =
              SPLITPON_ADDON_PLATFORM_SUPPORTED
                ? '\n\nThe separately installed SPLIT-PON ADDON provides NDI® Output. NDI® is a registered trademark of Vizrt NDI AB.'
                : '';
            void dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About',
              message: `VTR-PON 2\nVersion: ${app.getVersion()}\nCopyright (c) 2024-2026 Tetsu Suzuki\n\nVTR-PON2 program code is licensed under GNU GPL-3.0-or-later. Third-party components remain under their respective licenses.${splitPonNotice}`,
              detail:
                SPLITPON_ADDON_PLATFORM_SUPPORTED
                  ? 'NDI: https://ndi.video/'
                  : '',
              buttons:
                SPLITPON_ADDON_PLATFORM_SUPPORTED
                  ? ['OK', 'Source code', 'NDI® website']
                  : ['OK', 'Source code'],
              defaultId: 0,
              cancelId: 0
            }).then(({ response }) => {
              if (response === 1) {
                return shell.openExternal(
                  `https://github.com/pondashicom/vtrpon/tree/v${app.getVersion()}`
                );
              }
              if (
                SPLITPON_ADDON_PLATFORM_SUPPORTED &&
                response === 2
              ) {
                return shell.openExternal('https://ndi.video/');
              }
              return undefined;
            }).catch((error) => {
              console.error('[main.js] About dialog failed:', error);
            });
          }
        },
        {
          label: labels["menu-readme"],
          click: () => {
            shell.openExternal('https://pondashi.com/vtrpon/');
          }
        }
      ]
    }
  ];
}

// メニュー生成
const initialLabels = require('./labels.js')[global.currentLanguage];
const menuTemplate = buildMenuTemplate(initialLabels);
Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));

// メニュー再構築
function rebuildMenu() {
    const updatedLabels = require('./labels.js')[global.currentLanguage];
    const newMenuTemplate = buildMenuTemplate(updatedLabels);
    Menu.setApplicationMenu(Menu.buildFromTemplate(newMenuTemplate));
}

// ---------------------
// ウインドウ生成・制御
// ---------------------

// アイコン
const iconPath = process.platform === 'darwin'
    ? path.join(__dirname, 'assets/icons/icon_256x256.png')
    : path.join(__dirname, 'assets/icons/icon.ico');

// メインウインドウサイズ
const LAYOUT_W = 1920;
const LAYOUT_H = 1080;

// メインウインドウ生成
function createMainWindow() {
  // ディスプレイ情報取得
  const disp = screen.getPrimaryDisplay();
  const physW = disp.size.width;
  const physH = disp.size.height;
  const scaleFactor = disp.scaleFactor;
  const workArea = disp.workArea;
  const WA_W = workArea.width;
  const WA_H = workArea.height;

  // 基本ズーム係数
  const baseZoom = (physW === LAYOUT_W && physH === LAYOUT_H)
                  ? 1
                  : scaleFactor;

  // 理想サイズ
  const idealPxW = Math.round(LAYOUT_W * baseZoom);
  const idealPxH = Math.round(LAYOUT_H * baseZoom);

  // ワークエリア縮小係数
  const fitRatioW = WA_W / idealPxW;
  const fitRatioH = WA_H / idealPxH;
  //  拡大防止
  const fitZoom = Math.min(1, fitRatioW, fitRatioH);

  // 最終ウインドウズームとウインドウサイズ
  const finalZoom = baseZoom * fitZoom;
  const winPxW   = Math.round(LAYOUT_W * finalZoom);
  const winPxH   = Math.round(LAYOUT_H * finalZoom);

  // 画面中央オフセット
  const offsetX = Math.floor((WA_W - winPxW) / 2) + workArea.x;
  const offsetY = Math.floor((WA_H - winPxH) / 2) + workArea.y;

  // BrowserWindow 生成
  mainWindow = new BrowserWindow({
    x: offsetX,
    y: offsetY,
    width: winPxW,
    height: winPxH,
    icon: iconPath,
    useContentSize: true,
    resizable: true,
    maximizable: true,
    backgroundColor: '#222',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });

  if (process.platform === 'darwin') {
      app.dock.setIcon(iconPath);
  }

  mainWindow.loadFile('index.html');

  mainWindow.once('ready-to-show', () => {
    mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.webContents.once('did-finish-load', () => {
    if (mainWindow.isDestroyed()) return;
    mainWindow.webContents.setZoomFactor(finalZoom);

    // フォントサイズ
    mainWindow.webContents.insertCSS(`html { font-size: 15px !important; }`);

    // 言語通知とタイトル
    mainWindow.webContents.send('language-changed', global.currentLanguage);
    sendSplitPonOperatorMonitorEnabled();
    sendSplitPonOutputControlStatus();
    mainWindow.setTitle(`VTR-PON2  ver.${app.getVersion()}`);
  });

    // 操作ウインドウを閉じる
    mainWindow.on('closed', () => {

        // フルスクリーンウインドウ停止
        if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
            fullscreenWindow.close();
        }

        // powerSaveBlocker停止
        if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
            powerSaveBlocker.stop(powerSaveBlockerId);
        }

        // ATEM 監視・制御停止
        stopATEMMonitor();
        disableAtemControl();

        // アプリ終了
        app.quit();
    });

  return mainWindow;
}

// フルスクリーンウインドウ生成
function createFullscreenWindow() {
    const displays = screen.getAllDisplays();
    const externalDisplay = displays.find((display) => display.bounds.x !== 0 || display.bounds.y !== 0);
    const target = externalDisplay || displays[0];

    // mac
    const isMac = process.platform === 'darwin';

    fullscreenWindow = new BrowserWindow({
        fullscreen: isMac ? false : true, 
        frame: isMac ? false : undefined, 
        backgroundColor: '#000', 
        x: isMac ? undefined : target.bounds.x, 
        y: isMac ? undefined : target.bounds.y,
        fullscreenable: isMac ? false : true, 
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            additionalArguments: ['--vtrpon2-fullscreen-renderer'],
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            backgroundThrottling: false
        }
    });

    fullscreenWindow.loadFile('fullscreen.html');
    fullscreenWindow.webContents.on('did-finish-load', () => {
        void refreshSplitPonPresentationIfActive();
    });
    fullscreenWindow.setMenuBarVisibility(false);

    if (isMac) {
        macEnterFakeFullscreen(fullscreenWindow, target);
        fullscreenWindow.setAlwaysOnTop(true, 'screen-saver');
    }

    // win/linux
    fullscreenWindow.on('closed', () => {
        fullscreenWindow = null;
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });
}

// リフレッシュレート表示用文字列を作る関数
function formatDisplayRefreshRate(display) {
    if (!display || !Number.isFinite(display.displayFrequency) || display.displayFrequency <= 0) {
        return 'Unknown';
    }

    return `${Math.round(display.displayFrequency * 100) / 100} Hz`;
}

// フルスクリーン対象ディスプレイを取得する関数
function getFullscreenTargetDisplay() {
    const displays = screen.getAllDisplays();
    const preferId = global.deviceSettings?.fullscreenVideoOutputDevice ?? null;

    return (
        displays.find((display) => display.id === preferId) ||
        (fullscreenWindow && !fullscreenWindow.isDestroyed()
            ? screen.getDisplayMatching(fullscreenWindow.getBounds())
            : null) ||
        displays.find((display) => display.bounds.x !== 0 || display.bounds.y !== 0) ||
        displays[0] ||
        null
    );
}

// 操作ウインドウとフルスクリーン表示先のリフレッシュレートを確認する関数
function checkDisplayRefreshRateMismatch() {
    if (process.platform !== 'win32') {
        return;
    }

    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }

    const operatorDisplay = screen.getDisplayMatching(mainWindow.getBounds());
    const fullscreenDisplay = getFullscreenTargetDisplay();

    if (!operatorDisplay || !fullscreenDisplay) {
        return;
    }

    if (
        !Number.isFinite(operatorDisplay.displayFrequency) ||
        !Number.isFinite(fullscreenDisplay.displayFrequency) ||
        operatorDisplay.displayFrequency <= 0 ||
        fullscreenDisplay.displayFrequency <= 0
    ) {
        return;
    }

    const operatorRate = Math.round(operatorDisplay.displayFrequency * 100) / 100;
    const fullscreenRate = Math.round(fullscreenDisplay.displayFrequency * 100) / 100;

    if (operatorDisplay.id === fullscreenDisplay.id) {
        lastRefreshRateWarningSignature = '';
        return;
    }

    if (operatorRate === fullscreenRate) {
        lastRefreshRateWarningSignature = '';
        return;
    }

    const signature = `${operatorDisplay.id}:${operatorRate}->${fullscreenDisplay.id}:${fullscreenRate}`;
    if (signature === lastRefreshRateWarningSignature) {
        return;
    }
    lastRefreshRateWarningSignature = signature;

    const currentLabels = require('./labels.js')[global.currentLanguage] || require('./labels.js').en;

    dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: currentLabels["refresh-rate-warning-title"],
        message: currentLabels["refresh-rate-warning-message"],
        detail:
            `${currentLabels["refresh-rate-warning-operator"]}: ${formatDisplayRefreshRate(operatorDisplay)}\n` +
            `${currentLabels["refresh-rate-warning-fullscreen"]}: ${formatDisplayRefreshRate(fullscreenDisplay)}\n\n` +
            currentLabels["refresh-rate-warning-detail"],
        buttons: ['OK'],
        defaultId: 0,
        cancelId: 0,
        modal: false
    }).catch((error) => {
        console.error('[main.js] Failed to show refresh rate warning dialog:', error);
    });
}

// ---------------------
// 起動シーケンス
// ---------------------

// シングルインスタンスロック
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    console.log('[main.js] Another instance is already running. Exiting.');
    app.quit();
} else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });
}

// 起動シーケンス
app.whenReady().then(async () => {

    // スクリーン初期化
    screen = require('electron').screen;

    // macOS Dockアイコン
    if (process.platform === 'darwin') {
        const dockIcon = nativeImage.createFromPath(iconPath);
        if (!dockIcon.isEmpty()) {
            app.dock.setIcon(dockIcon);
        }
    }

    const displays = screen.getAllDisplays();

    // スクリーンセーバー・ディスプレイスリープ防止
    powerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    console.log('[main.js] powerSaveBlocker started with id:', powerSaveBlockerId);

    // キャッシュ・ローカルストレージクリア
    session.defaultSession.clearStorageData({
        storages: ['localstorage', 'caches'],
    }).then(() => {
        console.log('[main.js] Cache and local storage cleared.');
    });

    // ATEM設定読込
    const cfg = loadConfig().atem || { control: false, autoSwitch: false, ip: '', input: 1 };

    // VTR-PON→ATEM接続
    if (cfg.control && cfg.ip) {
        await prepareAtemControl(cfg.ip);
    }

    // ATEM→VTR-PON監視
    if (cfg.autoSwitch && cfg.ip) {
        await startATEMMonitor(cfg.ip);
    }

    // プレイリスト保存ファイル削除
    removeOldPlaylistFile();

    // デフォルトディスプレイ設定読込
    let defaultFullscreenVideoOutputDevice = null;
    if (displays.length >= 2) {
        defaultFullscreenVideoOutputDevice = displays[1].id;
    } else if (displays.length === 1) {
        defaultFullscreenVideoOutputDevice = displays[0].id;
    }

    // デバイス設定読込
    const appConfig = loadConfig();
    const savedDeviceSettings = appConfig.deviceSettings || {};

    global.deviceSettings = {
        editAudioMonitorDevice:
            savedDeviceSettings.editAudioMonitorDevice ?? "non-default", 
        onairAudioOutputDevice:
            savedDeviceSettings.onairAudioOutputDevice ?? "default",
        fullscreenVideoOutputDevice:
            savedDeviceSettings.fullscreenVideoOutputDevice ?? defaultFullscreenVideoOutputDevice,
        // UVC音声デバイスマッピング
        uvcAudioBindings:
            savedDeviceSettings.uvcAudioBindings || {}
    };
    console.log('[main.js] Initial device setup:', global.deviceSettings);

    // Playlist / ONAIR 設定読込
    const savedPlaylistOnAirSettings = normalizePlaylistOnAirSettings(appConfig.playlistOnAirSettings || {});
    global.playlistOnAirSettings = savedPlaylistOnAirSettings.restoreOnStartup
        ? {
            ...savedPlaylistOnAirSettings,
            ftbButtonFadeSec: 1,
            dskFadeSec: 1
        }
        : getDefaultPlaylistOnAirSettings();
    console.log('[main.js] Initial playlist/onair settings:', global.playlistOnAirSettings);

    // ウインドウ生成
    createMainWindow();
    createFullscreenWindow();
    checkDisplayRefreshRateMismatch();

    // mac:前面復帰時擬似フルスクリーン再適用
    app.on('activate', () => {
        if (process.platform !== 'darwin') return;
        if (!fullscreenWindow || fullscreenWindow.isDestroyed()) return;

        const displays2 = screen.getAllDisplays();
        const target2 = displays2.find(d => d.bounds.x !== 0 || d.bounds.y !== 0) || displays2[0];
        macEnterFakeFullscreen(fullscreenWindow, target2);
    });

    // mac:ディスプレイ構成変化時再適用
    if (process.platform === 'darwin') {
        const reenterFakeFS = () => {
            if (!fullscreenWindow || fullscreenWindow.isDestroyed()) return;
            const displays3 = screen.getAllDisplays();
            if (displays3.length < 2) {
                collapseFullscreenSafely();
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.focus();
                }
                return;
            }
            const preferId = (global.deviceSettings && global.deviceSettings.fullscreenVideoOutputDevice) || null;
            const target3 =
                displays3.find(d => d.id === preferId) ||
                displays3.find(d => d.bounds.x !== 0 || d.bounds.y !== 0) ||
                displays3[0];

            macEnterFakeFullscreen(fullscreenWindow, target3);
        };
        screen.on('display-added', reenterFakeFS);
        screen.on('display-removed', reenterFakeFS);
        screen.on('display-metrics-changed', reenterFakeFS);
    }

    // ディスプレイ1枚警告ダイアログ
    if (displays.length < 2) {
        const config = loadConfig();
        const suppressSingleDisplayWarning = config.suppressSingleDisplayWarning === true;

        if (!suppressSingleDisplayWarning) {
            dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: messages[global.currentLanguage]["single-display-dialog-title"],
                message: messages[global.currentLanguage]["single-display-dialog-message"],
                buttons: [
                    messages[global.currentLanguage]["single-display-dialog-button-continue"],
                    messages[global.currentLanguage]["single-display-dialog-button-exit"]
                ],
                defaultId: 0,
                cancelId: 1,
                modal: true,
                checkboxLabel: messages[global.currentLanguage]["single-display-dialog-checkbox-hide-next-time"],
                checkboxChecked: false
            }).then(result => {
                if (result.checkboxChecked) {
                    const nextConfig = loadConfig();
                    nextConfig.suppressSingleDisplayWarning = true;
                    saveConfig(nextConfig);
                }

                if (result.response === 1) {
                    app.quit();
                    return;
                }
            });
        }
    }

    // ディスプレイが1枚の場合フルスクリーンウィンドウを最小化
    if (displays.length < 2 && fullscreenWindow && !fullscreenWindow.isDestroyed()) {
        fullscreenWindow.minimize();
    }

    // 起動時アップデートチェック
    checkForUpdates();

    // ローカルストレージ初期化
    mainWindow.webContents.once('did-finish-load', () => {
        clearPlaylistStorage(mainWindow);
    });
});

// ---------------------------------------------
// デバイス設定機能
// ---------------------------------------------

// デバイス設定ウインドウ生成
function createDeviceSettingsWindow() {
    if (!canOpenSettingsWindow('device settings window')) {
        return;
    }

    deviceSettingsWindow = new BrowserWindow({
        width: 500,
        height: 650,
        title: 'Device Settings',
        parent: mainWindow,
        modal: true,
        frame: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });
    deviceSettingsWindow.loadFile('devicesettings.html');
    deviceSettingsWindow.setMenuBarVisibility(false);
    deviceSettingsWindow.on('closed', () => {
        deviceSettingsWindow = null;
    });
}

// Playlist / ONAIR 設定ウインドウ生成
function createPlaylistOnAirSettingsWindow() {
    if (!canOpenSettingsWindow('playlist/onair settings window')) {
        return;
    }

    if (playlistOnAirSettingsWindow) {
        playlistOnAirSettingsWindow.focus();
        return;
    }

    playlistOnAirSettingsWindow = new BrowserWindow({
        width: 500,
        height: 560,
        title: 'Playlist / ONAIR Settings',
        parent: mainWindow,
        modal: true,
        frame: false,
        resizable: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });

    playlistOnAirSettingsWindow.loadFile('playlistonairsettings.html');
    playlistOnAirSettingsWindow.setMenuBarVisibility(false);
    playlistOnAirSettingsWindow.on('closed', () => {
        if (hasPendingPlaylistOnAirSettingsSave && global.playlistOnAirSettings) {
            const cfg = loadConfig();
            cfg.playlistOnAirSettings = normalizePlaylistOnAirSettings(global.playlistOnAirSettings);
            saveConfig(cfg);
            hasPendingPlaylistOnAirSettingsSave = false;
        }

        playlistOnAirSettingsWindow = null;
    });
}

function createScreenLockBackgroundSettingsWindow() {
    if (!canOpenSettingsWindow('screen lock background settings window')) {
        return;
    }

    if (screenLockBackgroundSettingsWindow) {
        screenLockBackgroundSettingsWindow.focus();
        return;
    }

    screenLockBackgroundSettingsWindow = new BrowserWindow({
        width: 520,
        height: 420,
        title: 'Screen Lock Background Settings',
        parent: mainWindow,
        modal: true,
        frame: false,
        resizable: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });

    screenLockBackgroundSettingsWindow.loadFile('screenlockbackgroundsettings.html');
    screenLockBackgroundSettingsWindow.setMenuBarVisibility(false);
    screenLockBackgroundSettingsWindow.on('closed', () => {
        screenLockBackgroundSettingsWindow = null;
    });
}

// デバイス設定ウインドウを閉じるIPC
ipcMain.on('close-device-settings', (event) => {
    if (deviceSettingsWindow) {
        deviceSettingsWindow.close();
    }
});

// Playlist / ONAIR 設定ウインドウを閉じるIPC
ipcMain.on('close-playlist-onair-settings', () => {
    if (playlistOnAirSettingsWindow) {
        playlistOnAirSettingsWindow.close();
    }
});

ipcMain.on('close-screen-lock-background-settings', () => {
    if (screenLockBackgroundSettingsWindow) {
        screenLockBackgroundSettingsWindow.close();
    }
});

// ディスプレー情報取得IPC
const { execSync } = require('child_process');

ipcMain.handle('get-display-list', () => {
    const displays = screen.getAllDisplays();
    let monitorNames = [];

    if (process.platform === 'win32') {
        try {
            const stdout = execSync('wmic path Win32_PnPEntity where "Service=\'monitor\'" get Name', { encoding: 'utf8' });

            const lines = stdout.split('\n').map(line => line.trim()).filter(line => line && line !== 'Name');
            monitorNames = lines;
        } catch (e) {
            console.error('[main.js]Error during acquisition of monitor information by WMIC:', e);
        }
    }
    return displays.map((display, index) => {
        let modelName = monitorNames[index] || (display.internal ? "Built-in Display" : "External Display");
        const resolution = `${display.bounds.width}×${display.bounds.height}`;
        return {
            id: display.id,
            label: `${modelName} (${resolution})`
        };
    });
});

// デバイス設定保存・通知IPC
ipcMain.on('set-device-settings', (event, settings) => {
    const current = global.deviceSettings || {};
    global.deviceSettings = {
        ...current,
        ...settings
    };
    console.log('[main.js] Updated device settings:', global.deviceSettings);
    // 設定永続化
    const cfg = loadConfig();
    cfg.deviceSettings = global.deviceSettings;
    saveConfig(cfg);
    console.log('[main.js] set-device-settings saved deviceSettings:', cfg.deviceSettings);

    // デバイス設定ブロードキャスト
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('device-settings-updated', global.deviceSettings);
    });

    checkDisplayRefreshRateMismatch();
});

// Playlist / ONAIR 設定保存・通知IPC
ipcMain.on('set-playlist-onair-settings', (event, settings) => {
    const normalized = normalizePlaylistOnAirSettings(settings);
    global.playlistOnAirSettings = normalized;

    if (playlistOnAirSettingsWindow && !playlistOnAirSettingsWindow.isDestroyed()) {
        hasPendingPlaylistOnAirSettingsSave = true;
    } else {
        const cfg = loadConfig();
        cfg.playlistOnAirSettings = normalized;
        saveConfig(cfg);
        hasPendingPlaylistOnAirSettingsSave = false;
    }

    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('playlist-onair-settings-updated', global.playlistOnAirSettings);
    });
});

// デバイス設定呼出・適用IPC
ipcMain.handle('get-device-settings', () => {
    // config から設定呼び出し
    const cfg = loadConfig();
    const saved = cfg.deviceSettings || {};

    // config 側の設定を採用
    global.deviceSettings = saved;

    console.log('[main.js] get-device-settings returning:', global.deviceSettings);

    return global.deviceSettings;
});

// Playlist / ONAIR 設定呼出IPC
ipcMain.handle('get-playlist-onair-settings', () => {
    if (!global.playlistOnAirSettings) {
        const cfg = loadConfig();
        const saved = normalizePlaylistOnAirSettings(cfg.playlistOnAirSettings || {});
        global.playlistOnAirSettings = saved.restoreOnStartup
            ? {
                ...saved,
                ftbButtonFadeSec: 1,
                dskFadeSec: 1
            }
            : getDefaultPlaylistOnAirSettings();
    }

    return global.playlistOnAirSettings;
});

// ---------------------------------
// プレイリストアイテム操作機能IPC
// ---------------------------------

// ファイル選択ダイアログ
ipcMain.handle('select-files', async () => {
    let extensions = ['mp4', 'mkv', 'avi', 'webm', 'mov', 'wav', 'mp3', 'flac', 'aac', 'm4a', 'png', 'jpg', 'jpeg', 'mpeg'];
    if (pptxConverterWinax.available()) {
        extensions.push('pptx'); // Windowsのみ
    }
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Media Files', extensions: extensions }]
    });
    if (canceled) return [];

    return filePaths.map(filePath => ({
        path: filePath,
        name: path.basename(filePath),
        resolution: 'Unknown',
        duration: 'Unknown',
        creationDate: new Date().toLocaleDateString()
    }));
});

// ドラッグ＆ドロップアイテム追加
ipcMain.on('files-dropped', (event, files) => {
    console.log('[main.js] Received dropped files:', files);
    const allowedExtensions = ['mp4', 'mkv', 'avi', 'webm', 'mov', 'wav', 'mp3', 'flac', 'aac', 'm4a', 'png', 'jpg', 'jpeg', 'mpeg', 'pptx'];
    const validFiles = [];
    const invalidFiles = [];

    files.forEach(filePath => {
        if (!filePath || typeof filePath !== 'string') {
            console.warn('[main.js] Invalid file path received:', filePath);
            return;
        }
        const ext = path.extname(filePath).toLowerCase().replace('.', '');
        if (allowedExtensions.includes(ext)) {
            validFiles.push({
                path: filePath,
                name: path.basename(filePath),
                resolution: 'Unknown',
                duration: 'Unknown',
                creationDate: new Date().toLocaleDateString()
            });
        } else {
            invalidFiles.push(filePath);
        }
    });

    if (invalidFiles.length > 0) {
        // 読み込めないファイルが含まれる場合
        mainWindow.webContents.send('invalid-files-dropped', invalidFiles);
    }
    if (validFiles.length > 0) {
        // 読み込めるファイルがある場合
        mainWindow.webContents.send('add-dropped-file', validFiles);
    }
});

// メタデータ取得
ipcMain.handle('get-metadata', async (event, filePath) => {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) {
                console.error(`[main.js]Error getting metadata for ${filePath}:`, err);
                reject(err);
            } else {
                const videoStream = metadata.streams.find(stream => stream.codec_type === 'video');
                const resolution = videoStream ? `${videoStream.width}x${videoStream.height}` : 'unknown';

                const durationRaw = metadata.format.duration || '0';
                let durationInSeconds = parseFloat(durationRaw);
                if (isNaN(durationInSeconds)) {
                    durationInSeconds = 0;
                }
                const creationDate = (metadata.format.tags && metadata.format.tags.creation_time) || 'unknown';

                resolve({
                    resolution: resolution,
                    duration: formatDuration(durationInSeconds),
                    creationDate: creationDate
                });
            }
        });
    });
});

// 音声コーデック取得
ipcMain.handle('get-audio-codec', async (event, filePath) => {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) {
                console.error(`[main.js]Error getting audio codec for ${filePath}:`, err);
                reject(err);
                return;
            }

            const audioStream = Array.isArray(metadata.streams)
                ? metadata.streams.find(stream => stream.codec_type === 'audio')
                : null;

            resolve(audioStream && audioStream.codec_name ? audioStream.codec_name : '');
        });
    });
});

// 波形サムネイル生成
ipcMain.handle('generate-waveform-thumbnail', async (event, filePath) => {
    return new Promise((resolve, reject) => {
         // 出力ファイル名：元の拡張子部分を _waveform.png に置換
         const outputFilePath = filePath.replace(/\.[^/.]+$/, "_waveform.png");
         ffmpeg(filePath)
             .outputOptions([
                  '-filter_complex', 'showwavespic=s=112x63:colors=white',
                  '-frames:v', '1'
             ])
             .on('end', () => {
                 fs.readFile(outputFilePath, (err, data) => {
                     if (err) {
                         reject(err);
                     } else {
                         const dataUrl = 'data:image/png;base64,' + data.toString('base64');
                         fs.unlink(outputFilePath, () => {});
                         resolve(dataUrl);
                     }
                 });
             })
             .on('error', (err) => {
                 reject(err);
             })
             .save(outputFilePath);
    });
});

// 埋め込みアルバムアート取得
ipcMain.handle('get-embedded-audio-artwork', async (event, filePath) => {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (probeErr, metadata) => {
            if (probeErr) {
                resolve(null);
                return;
            }

            const hasArtwork = Array.isArray(metadata.streams) && metadata.streams.some(stream => {
                if (!stream || stream.codec_type !== 'video') {
                    return false;
                }
                if (stream.disposition && Number(stream.disposition.attached_pic) === 1) {
                    return true;
                }
                return true;
            });

            if (!hasArtwork) {
                resolve(null);
                return;
            }

            const outputFilePath = path.join(
                app.getPath('temp'),
                `vtrpon_artwork_${Date.now()}_${Math.random().toString(36).slice(2)}.png`
            );

            ffmpeg(filePath)
                .outputOptions([
                    '-map 0:v:0',
                    '-frames:v 1',
                    '-c:v png',
                    '-an'
                ])
                .on('end', () => {
                    fs.readFile(outputFilePath, (readErr, data) => {
                        fs.unlink(outputFilePath, () => {});

                        if (readErr) {
                            resolve(null);
                            return;
                        }

                        resolve('data:image/png;base64,' + data.toString('base64'));
                    });
                })
                .on('error', () => {
                    fs.unlink(outputFilePath, () => {});
                    resolve(null);
                })
                .save(outputFilePath);
        });
    });
});

// ----------------------------------------------
// プレイリストインポート、エクスポート機能IPC
// ----------------------------------------------

const { writeFile, readFile } = require('fs').promises;

// プレイリストエクスポート
ipcMain.handle('export-playlist', async (event, playlistData) => {
    const now = new Date();
    const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    const defaultPath = `vtrpon-playlistconfig-${timestamp}.json`;

    const { filePath } = await dialog.showSaveDialog({
        title: 'Export Playlist',
        defaultPath,
        filters: [{ name: 'JSON Files', extensions: ['json'] }],
    });

    if (filePath) {
        try {
            await writeFile(filePath, JSON.stringify(playlistData, null, 2), 'utf-8');
            console.log(`[main.js] Playlist exported to: ${filePath}`);
            return { success: true, path: filePath };
        } catch (error) {
            console.error('[main.js]Error exporting playlist:', error);
            return { success: false, error };
        }
    }
    return { success: false, error: 'User canceled save dialog' };
});

// プレイリストインポート
ipcMain.handle('import-playlist', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Import Playlist',
        properties: ['openFile'],
        filters: [{ name: 'JSON Files', extensions: ['json'] }],
    });

    if (canceled || filePaths.length === 0) {
        return { success: false, error: 'User canceled open dialog' };
    }
    try {
        const data = await readFile(filePaths[0], 'utf-8');
        const playlistData = JSON.parse(data);
        // データ構造チェック
        if (!playlistData || typeof playlistData !== 'object' || !Array.isArray(playlistData.playlists)) {
            console.error('Invalid playlist data structure:', playlistData);
            return { success: false, error: 'Invalid playlist data structure' };
        }
        // 欠落ファイルがあっても import 自体は成功させ、該当アイテムを mediaOffline=true にする
        const missingFiles = [];
        for (const playlist of playlistData.playlists) {
            if (!playlist || !Array.isArray(playlist.data)) continue;
            for (const file of playlist.data) {
                if (!file || typeof file !== 'object') continue;
                const hasPath = (typeof file.path === 'string' && file.path.length > 0);
                const isUVC = (hasPath && file.path.startsWith('UVC_DEVICE'));
                if (isUVC) {
                    file.mediaOffline = false;
                    continue;
                }
                let exists = false;
                if (hasPath) {
                    try {
                        exists = fs.existsSync(file.path);
                    } catch (e) {
                        exists = false;
                    }
                }
                if (!exists) {
                    file.mediaOffline = true;
                    missingFiles.push(file.path || file.name || 'Unknown file');
                } else {
                    file.mediaOffline = false;
                }
            }
        }
        console.log(`[main.js] Playlist imported from: ${filePaths[0]}`);
        return { success: true, data: playlistData, missingFiles };
    } catch (error) {
        console.error('Error importing playlist:', error);
        return { success: false, error: (error && error.message) ? error.message : 'Failed to read or parse JSON file' };
    }
});

// ファイル存在チェック
ipcMain.handle('check-file-exists', async (event, filePath) => {
    try {
        return fs.existsSync(filePath);
    } catch (error) {
        console.error(`Error checking file existence for ${filePath}:`, error);
        return false;
    }
});

// ---------------------------------------------
// 状態管理・通知IPC
// ---------------------------------------------

// プレイリストからリストエディットにファイルの情報を送る
ipcMain.handle('add-file-to-state', (event, file) => {
    playlistState.push(file);
    return playlistState;
});

// プレイリスト状態を状態管理に送る
ipcMain.handle('set-playlist-state', (event, newState) => {
    playlistState = newState;
    return playlistState;
});

// プレイリスト状態を状態管理から受け取る
ipcMain.handle('get-playlist-state', () => {
    return playlistState;
});

// リストエディットの状態を状態管理に送る
ipcMain.handle('set-edit-state', async (event, itemPath) => {
    statecontrol.setEditState(itemPath);
    return 'Edit state updated';
});

// リストエディットの状態を状態管理から受け取る
ipcMain.handle('get-edit-state', async () => {
    return statecontrol.getEditState();
});

// エディットエリア更新イベントを受け取る
ipcMain.on('update-edit-state', (event, itemData) => {
    console.log('[main.js] Edit state updated.');
    const windows = BrowserWindow.getAllWindows();
    windows.forEach(win => {
        win.webContents.send('update-edit-state', itemData);
    });
});

// エディットエリアの更新イベントを状態管理に送る
ipcMain.on('listedit-updated', () => {
    console.log('[main.js] Received listedit-updated event from Renderer.');
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('listedit-updated');
        console.log('[main.js] Forwarded listedit-updated event to mainWindow.');
    } else {
        console.log('[main.js] mainWindow is not available to forward the update.');
    }
});

// プレイリストからオンエアにアイテムIDを中継＋ATEM制御
ipcMain.on('on-air-item-id', async (event, itemId) => {
    const cfg = loadConfig().atem || { control: false, autoSwitch: false, ip: '', input: 1, delay: 0 };

    if (cfg.control && cfg.ip && cfg.delay < 0) {
        try {
            if (!global.atem) {
                global.atem = new Atem();
                await global.atem.connect(cfg.ip);
                console.log(`[main.js] Connected to ATEM at ${cfg.ip}`);
                await new Promise(r => setTimeout(r, 300));
            }
            ignoreAtemEvent = true;
            await reliableAtemSwitch(global.atem, cfg.input);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('info-message', 'atem.autoSwitchCommandSent');
            }
        } catch (err) {
            console.error('[main.js] ATEM switch error:', err);
        }
        await new Promise(r => setTimeout(r, Math.abs(cfg.delay)));
        BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('on-air-data', itemId);
        });
    } else {
        BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('on-air-data', itemId);
        });

        if (cfg.control && cfg.ip) {
            setTimeout(async () => {
                try {
                    if (!global.atem) {
                        global.atem = new Atem();
                        await global.atem.connect(cfg.ip);
                        console.log(`[main.js] Connected to ATEM at ${cfg.ip}`);
                        await new Promise(r => setTimeout(r, 300));
                    }
                    ignoreAtemEvent = true;
                    await reliableAtemSwitch(global.atem, cfg.input);
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('info-message', 'atem.autoSwitchCommandSent');
                    }
                } catch (err) {
                    console.error('[main.js] ATEM switch error:', err);
                }
            }, cfg.delay);
        }
    }
});

// プレイリストモード切り替え時の startMode 同期
ipcMain.on('sync-onair-startmode', (event, payload) => {
    try {
        BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('sync-onair-startmode', payload);
        });
        console.log('[main.js] Forwarded sync-onair-startmode:', payload);
    } catch (e) {
        console.error('[main.js] Error forwarding sync-onair-startmode:', e);
    }
});

// プレイリストモード切り替え時の endMode 同期
ipcMain.on('sync-onair-endmode', (event, payload) => {
    try {
        // payload: { reason: 'mode-change', mode: 'LIST' | 'REPEAT', editingItemId: string }
        BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('sync-onair-endmode', payload);
        });
        console.log('[main.js] Forwarded sync-onair-endmode:', payload);
    } catch (e) {
        console.error('[main.js] Error forwarding sync-onair-endmode:', e);
    }
});

// オンエアからフルスクリーンにアイテムIDを中継
ipcMain.on('send-video-to-fullscreen', (event, fullscreenData) => {
    console.info('[main.js]Received video data from onAir:', fullscreenData);

    BrowserWindow.getAllWindows().forEach(win => {
        if (win === fullscreenWindow) {
            win.webContents.send('load-video-from-main', fullscreenData);
            console.info('[main.js]Forwarded video data to fullscreen:', fullscreenData);
        }
    });
});

// オンエアからフルスクリーンに操作情報を中継
ipcMain.on('control-fullscreen', (event, commandData) => {
    if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
        fullscreenWindow.webContents.send('control-video', commandData);

        // set-volume はフェード処理中に高頻度で送られるためログ抑制
        if (!commandData || commandData.command !== 'set-volume') {
            console.log(`[main.js] Sent command to fullscreen: ${JSON.stringify(commandData)}`);
        }
    } else {
        console.warn('[main.js] Fullscreen window is not available to receive commands.');
    }
});

// オンエアからプレイリストにオフエア状態を中継
ipcMain.on('off-air-event', (event) => {
    console.log('[main.js] Received Off-Air event from On-Air.');
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('off-air-notify');
        console.log('[main.js] Off-Air event sent to window:', win.id);
    });
});

// オンエアからプレイリストにネクストモード要求を中継
ipcMain.on('next-mode-complete', (event, currentItemId) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;

    console.log(`[main.js] MAIN: NEXT mode complete event received for Item ID: ${currentItemId}`);
    mainWindow.webContents.send('next-mode-complete-broadcast', currentItemId);
});

// フルスクリーンからオンエアに音量情報を送る（モノラル）
ipcMain.on('fullscreen-audio-level', (event, dBFS) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('fullscreen-audio-level', dBFS);
    }
});

// フルスクリーンからオンエアに音量情報を送る（L/R）
ipcMain.on('fullscreen-audio-level-lr', (event, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('fullscreen-audio-level-lr', payload);
    }
});

// fullscreen からのスクリーンショット通知の受信・転送
ipcMain.on('notify-screenshot-saved', (event, savedPath) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('screenshot-saved', savedPath);
        console.log('[main.js] Forwarded screenshot-saved notification to mainWindow:', savedPath);
    }
});

// FILLKEYモード更新メッセージの受信・転送
ipcMain.on('fillkey-mode-update', (event, fillKeyMode) => {
    console.log(`[main.js] Received fillkey-mode-update: ${fillKeyMode}`);
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('fillkey-mode-update', fillKeyMode);
        console.log(`[main.js] Sent fillkey-mode-update to window: ${fillKeyMode}`);
    });
});

// clear-modes 通知の受信・転送
ipcMain.on('clear-modes', (event) => {
    console.log('[main.js] Received clear-modes notification.');
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('clear-modes');
        console.log('[main.js] Sent clear-modes notification to a window.');
    });
});

// -----------------------------------------------------
// ファイル変換機能IPC
// -----------------------------------------------------

// 透過mov to 透過webm
ipcMain.handle('check-mov-alpha', async (event, filePath) => {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) {
                console.error(`Error in ffprobe for ${filePath}:`, err);
                reject(err);
            } else {
                const videoStream = metadata.streams.find(stream => stream.codec_type === 'video');
                if (videoStream && videoStream.pix_fmt) {
                    resolve(videoStream.pix_fmt);
                } else {
                    resolve('');
                }
            }
        });
    });
});

ipcMain.handle('convert-mov-to-webm', async (event, payload) => {
    return new Promise((resolve, reject) => {
        const { inputPath, outputPath } = validateMovToWebmPayload(payload);
        ffmpeg(inputPath)
            .outputOptions([
                '-c:v', 'libvpx-vp9',
                '-pix_fmt', 'yuva420p',
                '-b:v', '2M',
                '-tile-columns', '4', 
                '-frame-parallel', '1', 
                '-row-mt', '1', 
                '-threads', '8'
            ])
            .on('end', () => {
                console.log(`[main.js] Conversion successful: ${outputPath}`);
                resolve(outputPath);
            })
            .on('error', (err) => {
                console.error(`[main.js] ffmpeg conversion error for ${inputPath}:`, err);
                reject(err);
            })
            .save(outputPath);
    });
});

// PPTX to MP4
const pptxConverterWinax = require('./pptxConverterWinax');

ipcMain.handle('convert-pptx-to-png-winax', async (event, pptxPath) => {
    const avail = pptxConverterWinax.available();
    console.log('[main.js] Debug: convert-pptx-to-png-winax available =', avail);

    if (!avail) {
        console.error('[main.js] PPTX conversion module (winax) is unavailable');
        throw new Error('The PPTX conversion module (winax) is unavailable. This VTR-PON2 build cannot import PowerPoint files.');
    }
    try {
        const outputFolder = await pptxConverterWinax.convertPPTXToPNG(pptxPath);
        console.log('[main.js] Conversion succeeded, outputFolder =', outputFolder);
        return outputFolder;
    } catch (error) {
        console.error('[main.js] PPTX to PNG conversion error:', error);
        throw error;
    }
});

ipcMain.handle('get-png-files', async (event, outputFolder) => {
    if (pptxConverterWinax.available() === false) {
        console.error("[main.js] get-png-files is only supported");
        throw new Error("Unsupported platform for PNG file retrieval.");
    }
    try {
        const files = await fs.promises.readdir(outputFolder);
        const pngFiles = files.filter(file => file.toLowerCase().endsWith('.png'))
                              .map(file => path.join(outputFolder, file));
        console.log("[main.js] Found PNG files:", pngFiles);
        return pngFiles;
    } catch (err) {
        console.error("[main.js] Error reading PNG files:", err);
        throw err;
    }
});

// FLACのPICTUREブロック削除
ipcMain.handle('getPlayableFlac', async (event, payload) => {
    const { fileURLToPath } = require('url');
    if (!payload || typeof payload !== 'object' || typeof payload.inputPath !== 'string') {
        throw new TypeError('FLAC conversion payload must contain inputPath');
    }
    let src = payload.inputPath.startsWith('file://') ? fileURLToPath(payload.inputPath) : payload.inputPath;
    validateMediaPath(src, 'inputPath');
    const dir  = path.dirname(src);
    const base = path.basename(src, '.flac');
    const out  = path.join(dir, `${base}_nopic.flac`);
    await removeFlacPicture(src, out);
    return out;
});
function removeFlacPicture(input, output) {
    return new Promise((resolve, reject) => {
        const args = buildFlacPictureRemovalArguments({ inputPath: input, outputPath: output });
        execFile('metaflac', args.metaflac, { windowsHide: true, encoding: 'utf8' }, (err) => {
            if (!err) return resolve();

            execFile(ffmpegPath, args.ffmpeg, { windowsHide: true, encoding: 'utf8' }, (err2, _s2, stderr2) => {
                if (err2) return reject(stderr2 || err2);
                resolve();
            });
        });
    });
}

// -----------------------------------------------------
// スクリーンショット機能IPC
// -----------------------------------------------------

// スクリーンショット保存
ipcMain.handle('saveScreenshot', async (event, arrayBuffer, fileName, videoPath) => {
    try {
        // ディレクトリ取得・フォルダ生成
        const filePath = saveScreenshotFile(arrayBuffer, fileName, videoPath, app.getPath('pictures'));
        // 保存先ファイルパス決定
        console.log(`[main.js] Screenshot saved at: ${filePath}`);
        return filePath;
    } catch (error) {
        console.error('[main.js] Failed to save screenshot:', error);
        throw error;
    }
});

// スクリーンショットボタン動作
ipcMain.on('request-capture-screenshot', (event) => {
    if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
        fullscreenWindow.webContents.send('capture-screenshot');
        console.log('[main.js] Screenshot requested from capture button.');
    } else {
        console.log('[main.js] Fullscreen window not available for screenshot capture.');
    }
});

// --------------------------------
// スクリーンキャプチャ機能IPC
// --------------------------------
ipcMain.handle('saveBlobToFile', async (event, arrayBuffer, fileName) => {
    try {
        const filePath = saveTemporaryCaptureFile(arrayBuffer, fileName, app.getPath('temp'));

        console.log(`[main.js] File saved at: ${filePath}`);
        return filePath;
    } catch (error) {
        console.error('[main.js]Failed to save file:', error);
        throw error;
    }
});

// -----------------------------
// DSK機能IPC
// -----------------------------
ipcMain.on('dsk-command', (event, dskCommandData) => {
    if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
        fullscreenWindow.webContents.send('dsk-control', dskCommandData);
        console.log(`[main.js] Sent DSK command to fullscreen: ${dskCommandData.command}`);
    } else {
        console.warn('[main.js] Fullscreen window is not available to receive DSK commands.');
    }
});

ipcMain.handle('get-media-duration', async (event, filePath) => {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) {
                reject(err);
            } else {
                resolve(metadata.format.duration);
            }
        });
    });
});

// ---------------------
// ATEM連携機能
// ---------------------

// ATEM 設定取得
ipcMain.handle('get-atem-config', (event) => {
    const config = loadConfig();
    const persisted = config.atem;
    // 永続化確認
    if (persisted && persisted.restoreOnStartup) {
        return persisted;
    }
    return {
        control:            false,
        autoSwitch:         false,
        ip:                  '',
        input:               1,
        delay:               0,
        restoreOnStartup:    false
    };
});

// ATEM 設定保存
ipcMain.on('set-atem-config', async (event, atemConfig) => {
    // 永続化確認
    const config = loadConfig();
    if (atemConfig.restoreOnStartup) {
        config.atem = atemConfig;
    } else {
        delete config.atem;
    }
    saveConfig(config);

    // VTR-PON→ATEM
    if (atemConfig.control && atemConfig.ip) {
        await prepareAtemControl(atemConfig.ip);
    } else {
        disableAtemControl();
    }

    // ATEM→VTR-PON
    if (atemConfig.autoSwitch && atemConfig.ip) {
        await startATEMMonitor(atemConfig.ip);
    } else {
        stopATEMMonitor();
    }
});

// ATEM 存在チェック
ipcMain.handle('check-atem-device', async (event, ip) => {
  const atem = new Atem();
  try {
    // 接続
    await atem.connect(ip);
    const info = await new Promise(resolve => {
      const timeout = setTimeout(() => {
        // タイムアウト
        resolve(atem.state.info || {});
      }, 1000);
      atem.once('info', data => {
        clearTimeout(timeout);
        resolve(data);
      });
    });

    // 切断
    atem.disconnect();
    return { found: true, info };
  } catch (error) {
    console.error('[main.js] ATEM connect error:', error);
    return { found: false, error: error.message };
  }
});

// VTR-PON→ATEM制御用インスタンス生成
async function prepareAtemControl(ip) {
    if (!global.atem) {
        global.atem = new Atem();
        try {
            await global.atem.connect(ip);
            console.log(`[main.js] ATEM Control connected to ${ip}`);
        } catch (err) {
            console.error('[main.js] ATEM Control connection error:', err);
        }
    }
}

// VTR-PON→ATEM制御用インスタンス破棄
function disableAtemControl() {
    if (global.atem) {
        global.atem.disconnect();
        delete global.atem;
        console.log('[main.js] ATEM Control disconnected');
    }
}

// ATEMモニタリング用インスタンス生成
async function startATEMMonitor(ip) {
    if (global.atemMonitor) return;
    global.atemMonitor = new Atem();
    try {
        await global.atemMonitor.connect(ip);
        console.log(`[main.js] ATEM Monitor connected to ${ip}`);
        global.atemMonitor.on('stateChanged', (state, paths) => {
            const changed = Array.isArray(paths) ? paths : [paths];
            if (!changed.includes('video.mixEffects.0.programInput')) return;
            if (ignoreAtemEvent) {
                ignoreAtemEvent = false;
                return;
            }
            const programOut = state.video.mixEffects[0].programInput;
            console.log(`[main.js][ATEM Monitor] Program switched to ${programOut}`);
            const latest = loadConfig().atem || {};
            if (latest.autoSwitch && programOut === latest.input
                && mainWindow && !mainWindow.isDestroyed()
            ) {
                mainWindow.webContents.send('shortcut-trigger', 'Shift+Enter');
                mainWindow.webContents.send('info-message', 'atem.autoOnAirTriggered');
                console.log('[main.js][ATEM Monitor] Auto OnAir triggered');
            }
        });
    } catch (err) {
        console.error('[main.js] ATEM Monitor connection error:', err);
    }
}

// ATEMモニタリング用インスタンス破棄
function stopATEMMonitor() {
    if (global.atemMonitor) {
        global.atemMonitor.disconnect();
        delete global.atemMonitor;
        console.log('[main.js] ATEM Monitor disconnected');
    }
}

// ATEM 切替ヘルパー
async function reliableAtemSwitch(atem, input) {
  const maxRetries = 5;
  const retryDelay = 100; // ms
  for (let i = 1; i <= maxRetries; i++) {
    try {
      await atem.changeProgramInput(input);
    } catch (e) {
      console.warn(`[main.js] changeProgramInput attempt ${i} failed:`, e);
    }
    await new Promise(r => setTimeout(r, retryDelay));
    const current = atem.state.video.mixEffects[0]?.programInput;
    if (current === input) {
      console.log(`[main.js] ATEM input confirmed as ${input} on attempt ${i}`);
      return;
    }
  }
  console.warn(`[main.js] ATEM switch to ${input} not confirmed after ${maxRetries} attempts`);
}

// ATEM 設定ウインドウ
function createAtemSettingsWindow() {
    if (!canOpenSettingsWindow('ATEM settings window')) {
        return;
    }

    if (atemSettingsWindow) {
        atemSettingsWindow.focus();
        return;
    }
    atemSettingsWindow = new BrowserWindow({
        width: 500,
        height: 570,
        title: 'ATEM Connection',
        parent: mainWindow,
        modal: true,
        frame: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });
    atemSettingsWindow.loadFile('atemsettings.html');
    atemSettingsWindow.setMenuBarVisibility(false);
    atemSettingsWindow.on('closed', () => {
        atemSettingsWindow = null;
    });
}

ipcMain.on('open-atem-settings', () => {
    if (!atemSettingsWindow) {
        createAtemSettingsWindow();
        return;
    }

    atemSettingsWindow.focus();
});

// --------------------------------
// ショートカットキー登録
// --------------------------------

function shouldEnableGlobalShortcuts() {
    return !isModalActive && !isScreenLocked;
}

function broadcastScreenLockState() {
    BrowserWindow.getAllWindows().forEach((win) => {
        win.webContents.send('screen-lock-state-change', { locked: isScreenLocked });
    });
}

function broadcastModalState() {
    BrowserWindow.getAllWindows().forEach((win) => {
        win.webContents.send('modal-state-change', { isActive: isModalActive });
    });
}

// ライブモード状態を全ウインドウへ通知する関数
function broadcastLiveModeState() {
    BrowserWindow.getAllWindows().forEach((win) => {
        win.webContents.send('live-mode-state-change', { enabled: isLiveMode });
    });
}

// モーダルとスクリーンロックの両方を見て再登録可否を決める。
function refreshShortcutRegistration() {
    globalShortcut.unregisterAll();

    if (shouldEnableGlobalShortcuts()) {
        registerShortcuts();
        console.log('[main.js] Global shortcuts registered');
        return;
    }

    console.log(`[main.js] Global shortcuts remain disabled (modal=${isModalActive}, locked=${isScreenLocked})`);
}

function setScreenLockState(locked) {
    const nextLocked = !!locked;
    if (isScreenLocked === nextLocked) {
        return;
    }

    isScreenLocked = nextLocked;
    console.log(`[main.js] Screen lock is now ${isScreenLocked ? 'ON' : 'OFF'}`);
    refreshShortcutRegistration();
    broadcastScreenLockState();
    rebuildMenu();
}

// ライブモード状態を更新する関数
function setLiveModeState(enabled) {
    const nextEnabled = !!enabled;
    if (isLiveMode === nextEnabled) {
        return;
    }

    isLiveMode = nextEnabled;
    console.log(`[main.js] Live mode is now ${isLiveMode ? 'ON' : 'OFF'}`);
    broadcastLiveModeState();
    rebuildMenu();

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('info-message', isLiveMode ? 'live-mode-enabled' : 'live-mode-disabled');
    }
}

function canOpenSettingsWindow(windowName) {
    if (!isScreenLocked) {
        return true;
    }

    console.log(`[main.js] Prevented opening ${windowName} while screen lock is active.`);
    return false;
}

// ショートカットを無効化・再登録
ipcMain.on('update-modal-state', (event, { isActive }) => {
    isModalActive = isActive;
    refreshShortcutRegistration();
    broadcastModalState();
});

// 現在のモーダル状態取得
ipcMain.handle('get-modal-state', () => {
    return { isActive: isModalActive };
});

ipcMain.on('set-screen-lock-state', (event, { locked }) => {
    setScreenLockState(locked);
});

ipcMain.handle('get-screen-lock-state', () => {
    return { locked: isScreenLocked };
});

ipcMain.on('set-live-mode-state', (event, { enabled }) => {
    setLiveModeState(enabled);
});

ipcMain.handle('get-live-mode-state', () => {
    return { enabled: isLiveMode };
});

ipcMain.handle('get-screen-lock-background-settings', () => {
    return getScreenLockBackgroundSettings();
});

ipcMain.handle('select-screen-lock-background-image', async () => {
    try {
        return await selectScreenLockBackgroundImage();
    } catch (error) {
        console.error('[main.js] Failed to select screen lock background media:', error);
        return {
            success: false,
            canceled: false,
            error: error.message || 'Failed to select screen lock background media',
            settings: getScreenLockBackgroundSettings()
        };
    }
});

ipcMain.handle('clear-screen-lock-background-image', () => {
    try {
        return clearScreenLockBackgroundImage();
    } catch (error) {
        console.error('[main.js] Failed to clear screen lock background media:', error);
        return {
            success: false,
            error: error.message || 'Failed to clear screen lock background media',
            settings: getScreenLockBackgroundSettings()
        };
    }
});

// グローバルショートカット登録
app.on('browser-window-focus', () => {
    refreshShortcutRegistration();
});

// ショートカット登録
function registerShortcuts() {

    // F10 - Debug Mode
    globalShortcut.register('F10', () => {
        isDebugMode = !isDebugMode;
        toggleDebugMode(isDebugMode);
        console.log(`[main.js] Debug mode is now ${isDebugMode ? 'ON' : 'OFF'}`);
    });

    // Control+Alt+L - Live Mode Toggle
    globalShortcut.register('Control+Alt+L', () => {
        setLiveModeState(!isLiveMode);
        console.log(`[main.js] Global shortcut Control+Alt+L triggered: Live mode is now ${isLiveMode ? 'ON' : 'OFF'}`);
    });

    // F11 - Fullscreen Toggle
    globalShortcut.register('F11', () => {
        if (mainWindow) {
            const isFullScreen = mainWindow.isFullScreen();
            mainWindow.setFullScreen(!isFullScreen);
            console.log(`[main.js] Main window fullscreen is now ${!isFullScreen}`);
        }
    });

   // Move Fullscreen Window (macOS: Option+W, Others: Alt+W)
    const moveFSShortcut = process.platform === 'darwin' ? 'Option+W' : 'Alt+W';
    globalShortcut.register(moveFSShortcut, () => {
        console.log(`[main.js] ${moveFSShortcut} pressed ? shortcut handler invoked`);
        moveFullscreenToNextDisplay();
        console.log(`[main.js] ${moveFSShortcut} triggered: Moved fullscreen window to next display.`);
    });

    // Shift＋S- Fullscreen Window Capture
    globalShortcut.register('Shift+S', () => {
        if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
            fullscreenWindow.webContents.send('capture-screenshot');
            console.log('[main.js] Global shortcut Shift+S triggered: Capture screenshot.');
        } else {
            console.log('[main.js] Fullscreen window not available for screenshot capture.');
        }
    });

    // Alt+Shift+O - On-Air OUT point
    globalShortcut.register('Alt+Shift+O', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('shortcut-trigger', 'out-point');
            console.log('[main.js] Global shortcut Alt+Shift+O triggered: OUT point');
        }
    });

    // Alt+Shift+I - On-Air IN point
    globalShortcut.register('Alt+Shift+I', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('shortcut-trigger', 'in-point');
            console.log('[main.js] Global shortcut Alt+Shift+I triggered: IN point');
        }
    });
}

// --------------------------------
// ショートカットキー処理
// --------------------------------

// win:フルスクリーンウインドウを次のディスプレイに移動
function moveFullscreenToNextDisplay() {
  if (!fullscreenWindow || fullscreenWindow.isDestroyed()) return;

  const displays = screen.getAllDisplays();
  const b = fullscreenWindow.getBounds();
  const currentDisplayIndex = displays.findIndex(d => d.bounds.x === b.x && d.bounds.y === b.y);
  const nextDisplay = displays[(currentDisplayIndex + 1) % displays.length];

  if (process.platform === 'darwin') {
    macEnterFakeFullscreen(fullscreenWindow, nextDisplay);
  } else {
    fullscreenWindow.setBounds({
      x: nextDisplay.bounds.x,
      y: nextDisplay.bounds.y,
      width: nextDisplay.bounds.width,
      height: nextDisplay.bounds.height
    });
    fullscreenWindow.setFullScreen(true);
  }
}

// mac:フルスクリーンウインドウを次のディスプレイに移動
function macEnterFakeFullscreen(win, display) {
  try {
    if (win.isFullScreen && win.isFullScreen()) {
      win.setFullScreen(false);
    }
    win.setBounds({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height
    }, false);
    if (win.isSimpleFullScreen && !win.isSimpleFullScreen()) {
      win.setSimpleFullScreen(true);
    }
    win.setAlwaysOnTop(true, 'screen-saver');

    win.show();
    win.focus();
  } catch (e) {
    console.warn('[main.js] macEnterFakeFullscreen failed:', e);
  }
}

function collapseFullscreenSafely() {
    if (!fullscreenWindow || fullscreenWindow.isDestroyed()) return;
    try {
        if (fullscreenWindow.isSimpleFullScreen && fullscreenWindow.isSimpleFullScreen()) {
            fullscreenWindow.setSimpleFullScreen(false);
        }
        if (fullscreenWindow.isFullScreen && fullscreenWindow.isFullScreen()) {
            fullscreenWindow.setFullScreen(false);
        }
        fullscreenWindow.setAlwaysOnTop(false);
        fullscreenWindow.hide();
        const primary = screen.getPrimaryDisplay();
        const wa = primary.workArea || primary.bounds;
        fullscreenWindow.setBounds({
            x: (wa.x || 0) + 50,
            y: (wa.y || 0) + 50,
            width: 640,
            height: 360
        }, false);
    } catch (e) {
        console.warn('[main.js] collapseFullscreenSafely failed:', e);
    }
}

function macRecreateFullscreenWindow(html = 'fullscreen.html') {
  try {
    if (fullscreenWindow && !fullscreenWindow.isDestroyed()) {
      fullscreenWindow.destroy();
    }
    const displays = screen.getAllDisplays();
    const target = displays.find(d => d.bounds.x !== 0 || d.bounds.y !== 0) || displays[0];
    fullscreenWindow = new BrowserWindow({
      fullscreen: false,
      frame: true,
      resizable: true,
      show: false,
      backgroundColor: '#000',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        additionalArguments: ['--vtrpon2-fullscreen-renderer'],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    fullscreenWindow.loadFile(html);
    fullscreenWindow.setMenuBarVisibility(false);
    macEnterFakeFullscreen(fullscreenWindow, target);
    fullscreenWindow.on('closed', () => { fullscreenWindow = null; });
  } catch (e) {
    console.error('[main.js] macRecreateFullscreenWindow failed:', e);
  }
}

// デバッグモード
function toggleDebugMode(isDebug) {
    if (isDebug) {
        mainWindow.webContents.openDevTools();
        fullscreenWindow?.webContents.openDevTools(); 
    } else {
        mainWindow.webContents.closeDevTools();
        fullscreenWindow?.webContents.closeDevTools();
    }
}

// ---------------------
// ローカルストレージ
// ---------------------

// ローカルストレージ初期化
function clearPlaylistStorage(window) {
    if (window) {
        window.webContents.executeJavaScript(`
            for (let i = 1; i <= 9; i++) {
                localStorage.removeItem('vtrpon_playlist_store_' + i);
            }
            console.log('[main.js] vtrpon Playlist stores have been cleared.');
        `).then(() => {
            console.log('[main.js] vtrpon Playlist storage cleared successfully.');
        }).catch(err => {
            console.error('[main.js] Error clearing vtrpon playlist storage:', err);
        });
    }
}

// プレイリスト保存ファイル削除
function removeOldPlaylistFile() {
    const playlistDataFile = path.join(app.getPath('userData'), 'playlist.json');
    if (fs.existsSync(playlistDataFile)) {
        fs.unlinkSync(playlistDataFile);
        console.log('[main.js] Old playlist data file has been removed.');
    }
}

// --------------------------------
// 終了処理
// --------------------------------

let splitPonAddonQuitPending = false;
const SPLITPON_ADDON_QUIT_DEADLINE_MS = 4_000;
app.on('before-quit', (event) => {
    sendSplitPonAudioEnabled(false);
    splitPonOperatorMonitorBridge.publish({ enabled: false });
    splitPonOperatorMonitorBridge.close();
    if (splitPonAddonQuitPending) return;
    const addonStatus = splitPonAddonController.getStatus();
    if (
        !addonStatus.hostRunning &&
        addonStatus.state !== 'starting'
    ) return;
    event.preventDefault();
    splitPonAddonQuitPending = true;
    splitPonAddonController.shutdown(
        SPLITPON_ADDON_QUIT_DEADLINE_MS
    )
        .catch((error) => {
            console.error('[main.js] SPLIT-PON Addon shutdown failed:', error);
        })
        .finally(() => {
            app.quit();
        });
});

// グローバルショートカットリリース
app.on('browser-window-blur', () => {
    globalShortcut.unregisterAll();
    globalShortcut.register('CommandOrControl+Q', () => {
        app.quit();
    });
});

app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
        powerSaveBlocker.stop(powerSaveBlockerId);
        console.log('[main.js] powerSaveBlocker stopped.');
    }
});

// 全てのウインドウが閉じられたときの処理
app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
