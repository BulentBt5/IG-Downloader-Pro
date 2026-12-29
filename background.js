// background.js
import {
  inspectSavedFolder,
  writeResponseToDirectFolder,
  writeTextToDirectFolder,
  readTextFromDirectFolder,
  rotateDirectFolderBackups,
  hasMediaFileInDirectDir,
  noteMediaFileInDirectDirCache,
  scanDirectFolderMediaHistory,
  isDownloadPathMismatched
} from './shared/fs-storage.js';
import {
  DIAG_SESSION_KEY,
  MAX_DIAG_LOGS,
  createDiagEntry,
  appendDiagEntry
} from './shared/diagnostics.js';
import {
  UPDATE_CACHE_KEY,
  WHATS_NEW_KEY,
  SUPPORT_REMINDER_KEY,
  recordWhatsNew,
  checkForUpdates
} from './shared/updater.js';
import {
  LANGUAGE_STORAGE_KEY,
  resolveLanguage
} from './shared/i18n.js';

let bgUiLang = resolveLanguage('auto');
function bgT(en, tr) {
  return bgUiLang === 'tr' ? tr : en;
}
try {
  chrome.storage.local.get([LANGUAGE_STORAGE_KEY], (res) => {
    if (!chrome.runtime.lastError) {
      bgUiLang = resolveLanguage(res && res[LANGUAGE_STORAGE_KEY]);
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[LANGUAGE_STORAGE_KEY]) {
      bgUiLang = resolveLanguage(changes[LANGUAGE_STORAGE_KEY].newValue);
    }
  });
} catch (_) {}

const BACKUP_FILENAME = 'Instagram_Downloader/_ig_downloader_history.json';
const BACKUP_ARCHIVE_DIR = 'Instagram_Downloader/_backups';
const MAX_BACKUP_ARCHIVES = 5;
const AUTO_BACKUP_THRESHOLD = 25;
const UNSAVED_BACKUP_KEY = 'ig_dl_unsaved_backup_count';
const LAST_BACKUP_STATS_KEY = 'ig_dl_last_backup_stats';
const PROFILE_LAST_DOWNLOAD_KEY = 'ig_dl_profile_last_at';
const CHECKPOINTS_STORAGE_KEY = 'ig_dl_bulk_checkpoints';
const RECENT_COMPLETED_KEY = 'ig_dl_recent_completed';
const ACTIVE_BULK_SESSION_KEY = 'ig_dl_active_bulk_session';
const BULK_QUEUE_STORAGE_KEY = 'ig_dl_bulk_queue';
const MAX_RECENT_COMPLETED = 30;
const FOLDER_HEALTH_ALARM = 'ig_dl_folder_health_check';
const HISTORY_KEY_PREFIX = 'h:';
const FORBIDDEN_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NON_HISTORY_STORAGE_KEYS = new Set([
  'carouselMode',
  'theme',
  'autoBackup',
  'allowRedownload',
  'downloadMode',
  'directFolderName',
  'bulkSpeedProfile',
  'devModeEnabled',
  'sniffedVideos',
  UNSAVED_BACKUP_KEY,
  LAST_BACKUP_STATS_KEY,
  PROFILE_LAST_DOWNLOAD_KEY,
  CHECKPOINTS_STORAGE_KEY,
  RECENT_COMPLETED_KEY,
  ACTIVE_BULK_SESSION_KEY,
  BULK_QUEUE_STORAGE_KEY
]);

const NON_HISTORY_STORAGE_KEYS_LOWER = new Set(
  Array.from(NON_HISTORY_STORAGE_KEYS, (k) => String(k).toLowerCase())
);

function storageKeyForHistoryUser(username) {
  const lower = String(username || 'instagram_user').trim().toLowerCase();
  if (!lower || FORBIDDEN_OBJ_KEYS.has(lower) || NON_HISTORY_STORAGE_KEYS_LOWER.has(lower) || lower.startsWith('ig_dl_')) {
    return `${HISTORY_KEY_PREFIX}${lower || 'instagram_user'}`;
  }
  return lower;
}

function userFromHistoryStorageKey(key) {
  const raw = String(key || '');
  if (raw.startsWith(HISTORY_KEY_PREFIX)) {
    return raw.slice(HISTORY_KEY_PREFIX.length);
  }
  return raw;
}

function isExtensionPageSender(sender) {
  if (!sender) return false;
  if (sender.id && sender.id !== chrome.runtime.id) return false;
  const originPrefix = chrome.runtime.getURL('');
  const senderUrl = sender.url || (sender.tab && sender.tab.url) || '';
  return typeof senderUrl === 'string' && senderUrl.startsWith(originPrefix);
}

// =========================================================================
// DOĞRUDAN KLASÖRE YAZMA SAĞLIK KONTROLÜ, ÇAKIŞMA ALGILAMA & ROZET/BİLDİRİM
// =========================================================================

let directFolderState = {
  status: 'inactive', // 'inactive' | 'not_configured' | 'granted' | 'needs_permission' | 'missing_folder'
  folderName: null,
  checkedAt: 0
};
let pausedForFolderIssue = false;
let lastFolderNotifyAt = 0;

let filenameConflictState = {
  detected: false,
  expectedPath: null,
  actualPath: null,
  detectedAt: 0
};
let conflictNotifiedSession = false;

async function getDownloadModeSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['downloadMode', 'directFolderName'], (res) => {
      resolve({
        downloadMode: res && res.downloadMode === 'direct_folder' ? 'direct_folder' : 'standard',
        directFolderName: (res && res.directFolderName) || null
      });
    });
  });
}

let badgeBlinkTimer = null;
let badgeBlinkVisible = true;
let badgeBlinkTicks = 0;

function stopBadgeBlink() {
  if (badgeBlinkTimer) {
    clearInterval(badgeBlinkTimer);
    badgeBlinkTimer = null;
  }
  badgeBlinkVisible = true;
  badgeBlinkTicks = 0;
}

function updateExtensionBadge() {
  if (!chrome.action) return;
  const status = directFolderState.status;
  const folderName = directFolderState.folderName;
  const label = folderName ? `"${folderName}"` : bgT('target folder', 'hedef klasör');

  const folderIssue = status && status !== 'granted' && status !== 'inactive';

  if (folderIssue) {
    const badgeColor = '#dc2626';
    let title = bgT('IG Downloader Pro — Target folder warning', 'IG Downloader Pro — Hedef klasör uyarısı');
    if (status === 'missing_folder') {
      title = bgT(`IG Downloader Pro — ${label} not found (moved/deleted). Choose a new folder.`, `IG Downloader Pro — ${label} bulunamadı (taşınmış/silinmiş). Yeni klasör seçin.`);
    } else if (status === 'needs_permission') {
      title = bgT(`IG Downloader Pro — Write permission for ${label} needs renewal.`, `IG Downloader Pro — ${label} için yazma izni yenilenmeli.`);
    } else if (status === 'not_configured') {
      title = bgT('IG Downloader Pro — Direct Folder Write is enabled, target folder not selected.', 'IG Downloader Pro — Doğrudan Klasöre Yaz açık, hedef klasör seçilmedi.');
    }

    chrome.action.setBadgeBackgroundColor({ color: badgeColor });
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
    if (chrome.action.setTitle) {
      chrome.action.setTitle({ title });
    }

    // Sağ alt köşede Chrome yerel kırmızı rozeti (ikonun üstünü kapatmaz); yalnızca içindeki beyaz '!' Casio tarzı aç/kapa yapar
    if (!badgeBlinkTimer) {
      badgeBlinkVisible = true;
      badgeBlinkTicks = 0;
      chrome.action.setBadgeText({ text: '!' });
      badgeBlinkTimer = setInterval(() => {
        const stillIssue =
          directFolderState.status &&
          directFolderState.status !== 'granted' &&
          directFolderState.status !== 'inactive';
        if (!stillIssue) {
          stopBadgeBlink();
          chrome.action.setBadgeText({ text: '' });
          return;
        }
        badgeBlinkTicks++;
        if (badgeBlinkTicks >= 30) {
          stopBadgeBlink();
          if (chrome.action.setBadgeTextColor) {
            chrome.action.setBadgeTextColor({ color: '#ffffff' });
          }
          chrome.action.setBadgeText({ text: '!' });
          return;
        }
        badgeBlinkVisible = !badgeBlinkVisible;
        if (chrome.action.setBadgeTextColor) {
          chrome.action.setBadgeTextColor({ color: badgeBlinkVisible ? '#ffffff' : badgeColor });
        } else {
          chrome.action.setBadgeText({ text: badgeBlinkVisible ? '!' : ' ' });
        }
      }, 650);
    }
  } else {
    stopBadgeBlink();
    chrome.action.setBadgeText({ text: '' });
    if (chrome.action.setTitle) {
      chrome.action.setTitle({
        title: status === 'granted' && folderName
          ? bgT(`IG Downloader Pro — Active folder: ${folderName}`, `IG Downloader Pro — Aktif klasör: ${folderName}`)
          : 'IG Downloader Pro'
      });
    }
  }
}

function notifyDirectFolderIssue(status, folderName) {
  if (!chrome.notifications || !chrome.notifications.create) return;
  const now = Date.now();
  if (now - lastFolderNotifyAt < 25000) return;
  lastFolderNotifyAt = now;

  const label = folderName ? `"${folderName}"` : bgT('target folder', 'hedef klasör');
  let title;
  let message;

  if (status === 'missing_folder') {
    title = bgT('IG Downloader Pro — Target Folder Not Found', 'IG Downloader Pro — Hedef Klasör Bulunamadı');
    message = bgT(
      `${label} was moved, deleted, or is unavailable. Queue is paused to avoid saving to the wrong folder. Click to choose a new folder.`,
      `${label} taşınmış, silinmiş veya erişilemiyor. Yanlış yere indirme yapmamak için kuyruk duraklatıldı. Yeni klasör seçmek için tıklayın.`
    );
  } else if (status === 'needs_permission') {
    title = bgT('IG Downloader Pro — Folder Permission Needed', 'IG Downloader Pro — Klasör İzni Gerekiyor');
    message = bgT(
      `Write permission for ${label} needs renewal. Downloads are paused; click to approve in one click.`,
      `${label} klasörüne yazma izni yenilenmeli. İndirmeler duraklatıldı; tek tıkla izin vermek için tıklayın.`
    );
  } else {
    title = bgT('IG Downloader Pro — Target Folder Not Selected', 'IG Downloader Pro — Hedef Klasör Seçilmedi');
    message = bgT(
      'Direct Folder Write is enabled, but no target folder is selected. Click to choose a folder.',
      'Doğrudan Klasöre Yaz modu açık ancak hedef klasör seçili değil. Klasör seçmek için tıklayın.'
    );
  }

  chrome.notifications.create(`ig_dl_folder_issue_${now}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
    priority: 2,
    requireInteraction: true
  }, () => {
    if (chrome.runtime.lastError) {
      console.warn('[IG Downloader] Bildirim gösterilemedi:', chrome.runtime.lastError.message);
    }
  });
}

async function checkDirectFolderHealth({ notify = false } = {}) {
  const cfg = await getDownloadModeSettings();
  if (cfg.downloadMode !== 'direct_folder') {
    directFolderState = {
      status: 'inactive',
      folderName: cfg.directFolderName || null,
      checkedAt: Date.now()
    };
    pausedForFolderIssue = false;
    updateExtensionBadge();
    return directFolderState;
  }

  const res = await inspectSavedFolder({ verifyExists: true });
  directFolderState = {
    status: res.status,
    folderName: res.folderName || cfg.directFolderName || null,
    checkedAt: Date.now()
  };

  if (res.status === 'granted') {
    pausedForFolderIssue = false;
    filenameConflictState = { detected: false, expectedPath: null, actualPath: null, detectedAt: 0 };
    if (res.folderName && res.folderName !== cfg.directFolderName) {
      chrome.storage.local.set({ directFolderName: res.folderName });
    }
  } else if (notify) {
    notifyDirectFolderIssue(res.status, directFolderState.folderName);
  }

  updateExtensionBadge();
  return directFolderState;
}

const storageLocks = new Map();

async function withStorageLock(lockName, task) {
  const prev = storageLocks.get(lockName) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  storageLocks.set(lockName, chained);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (storageLocks.get(lockName) === chained) {
      storageLocks.delete(lockName);
    }
  }
}

async function handleFolderUnavailable(status, targetTabId = null) {
  const cfg = await getDownloadModeSettings();
  directFolderState = {
    status,
    folderName: directFolderState.folderName || cfg.directFolderName || null,
    checkedAt: Date.now()
  };
  pausedForFolderIssue = true;
  updateExtensionBadge();
  notifyDirectFolderIssue(status, directFolderState.folderName);

  if (bulkJob.active && !bulkJob.paused) {
    await pauseBackgroundProfileDownload();
    bulkJob.statusText = status === 'missing_folder'
      ? bgT('Paused — Target folder not found', 'Duraklatıldı — Hedef klasör bulunamadı')
      : bgT('Paused — Folder permission needs renewal', 'Duraklatıldı — Klasör izni yenilenmeli');
    broadcastBulkStatus();
  }

  // Yalnızca tetikleyen sekmeye (veya aktif Instagram sekmesine) tıklanabilir uyarı toast'ı gönder;
  // arka plandaki diğer sekmeleri gereksiz yere kirletme.
  try {
    if (typeof targetTabId === 'number' && targetTabId >= 0) {
      chrome.tabs.sendMessage(targetTabId, { action: 'FOLDER_PERMISSION_ISSUE', status }, () => {
        void chrome.runtime.lastError;
      });
    } else {
      chrome.tabs.query({ url: '*://*.instagram.com/*', active: true }, (tabs) => {
        if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
        for (const tab of tabs) {
          chrome.tabs.sendMessage(tab.id, { action: 'FOLDER_PERMISSION_ISSUE', status }, () => {
            void chrome.runtime.lastError;
          });
        }
      });
    }
  } catch (_) {}
}

async function checkStandardModePathConflict(downloadId, expectedRelativePath) {
  try {
    if (!chrome.downloads || !chrome.downloads.search || !expectedRelativePath) return;
    const cfg = await getDownloadModeSettings();
    if (cfg.downloadMode === 'direct_folder') return;

    const items = await new Promise((resolve) => chrome.downloads.search({ id: downloadId }, resolve));
    const dlInfo = items && items[0];
    if (!dlInfo || !dlInfo.filename) return;

    if (isDownloadPathMismatched(expectedRelativePath, dlInfo.filename)) {
      filenameConflictState = {
        detected: true,
        expectedPath: expectedRelativePath,
        actualPath: dlInfo.filename,
        detectedAt: Date.now()
      };
      if (!conflictNotifiedSession && chrome.notifications && chrome.notifications.create) {
        conflictNotifiedSession = true;
        chrome.notifications.create(`ig_dl_conflict_hint_${Date.now()}`, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: bgT('IG Downloader Pro — Folder Conflict Detected', 'IG Downloader Pro — Klasör Çakışması Algılandı'),
          message: bgT('Another extension overrode IG Downloader\'s folder path. Click to enable "Direct Folder Write" for conflict-free downloads.', 'Başka bir eklenti IG Downloader klasör yolunu ezdi. Çakışmasız indirme için "Doğrudan Klasöre Yaz" modunu açmak üzere tıklayın.'),
          priority: 2
        });
      }
    }
  } catch (_) {}
}

async function recordRecentCompleted(entry) {
  return withStorageLock('recent_completed', () => new Promise((resolve) => {
    chrome.storage.local.get([RECENT_COMPLETED_KEY], (res) => {
      const list = Array.isArray(res && res[RECENT_COMPLETED_KEY]) ? res[RECENT_COMPLETED_KEY] : [];
      const next = [
        {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          username: entry.username || 'instagram_user',
          filename: entry.filename || '',
          downloadMode: entry.downloadMode || 'standard',
          downloadId: typeof entry.downloadId === 'number' ? entry.downloadId : null,
          mediaType: entry.mediaType || 'image',
          completedAt: Date.now()
        },
        ...list
      ].slice(0, MAX_RECENT_COMPLETED);
      chrome.storage.local.set({ [RECENT_COMPLETED_KEY]: next }, () => resolve());
    });
  }));
}

async function openSettingsTab() {
  const baseUrl = chrome.runtime.getURL('settings.html');
  try {
    const tabs = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (tabs && tabs.length > 0) {
      await chrome.tabs.update(tabs[0].id, { active: true });
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: baseUrl });
    }
  } catch (_) {}
}

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    const idStr = String(notificationId || '');
    if (idStr.startsWith('ig_dl_folder_issue_') || idStr.startsWith('ig_dl_conflict_hint_')) {
      try { chrome.notifications.clear(notificationId); } catch (_) {}
      openSettingsTab();
    }
  });
}

// Eklenti ikonuna tek tıkla doğrudan Chrome Yan Paneli (Side Panel) açılsın
function configureSidePanelBehavior() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}
configureSidePanelBehavior();

async function openDebugTab() {
  const baseUrl = chrome.runtime.getURL('debug.html');
  try {
    const tabs = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (tabs && tabs.length > 0) {
      await chrome.tabs.update(tabs[0].id, { active: true });
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: baseUrl });
    }
  } catch (_) {}
}

// =========================================================================
// MERKEZİ TANILAMA & HATA AYIKLAMA (RING BUFFER + MASKELİ LOGLAR)
// =========================================================================
let diagLogs = [];
let diagPersistTimer = null;
const diagMetrics = {
  startedAt: Date.now(),
  downloadsOk: 0,
  downloadsErr: 0,
  diskSkipped: 0,
  folderErrors: 0,
  rateLimits: 0,
  bulkStarted: 0,
  bulkCompleted: 0,
  bulkErrors: 0,
  backupsSaved: 0
};

function persistDiagLogsDebounced() {
  if (!chrome.storage || !chrome.storage.session) return;
  if (diagPersistTimer) return;
  diagPersistTimer = setTimeout(() => {
    diagPersistTimer = null;
    try {
      chrome.storage.session.set({ [DIAG_SESSION_KEY]: diagLogs.slice(-MAX_DIAG_LOGS) }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }, 400);
}

async function restoreDiagLogs() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const res = await new Promise((resolve) => {
      chrome.storage.session.get([DIAG_SESSION_KEY], (r) => {
        if (chrome.runtime.lastError) resolve({});
        else resolve(r || {});
      });
    });
    if (Array.isArray(res[DIAG_SESSION_KEY]) && res[DIAG_SESSION_KEY].length > 0) {
      diagLogs = [...res[DIAG_SESSION_KEY], ...diagLogs].slice(-MAX_DIAG_LOGS);
    }
  } catch (_) {}
}

function logDiag(level, category, event, details = null, source = 'bg') {
  try {
    const entry = createDiagEntry({ level, category, event, details, source });
    appendDiagEntry(diagLogs, entry, MAX_DIAG_LOGS);
    persistDiagLogsDebounced();
  } catch (_) {}
}

self.addEventListener('error', (ev) => {
  logDiag('error', 'runtime', 'uncaught_error', {
    message: ev?.message || 'Unknown error',
    filename: ev?.filename || '',
    lineno: ev?.lineno || 0
  });
});

self.addEventListener('unhandledrejection', (ev) => {
  logDiag('error', 'runtime', 'unhandled_rejection', {
    reason: ev?.reason instanceof Error ? ev.reason.message : String(ev?.reason || '')
  });
});

async function getDiagnosticsSnapshot() {
  const manifest = chrome.runtime.getManifest();
  const modeCfg = await getDownloadModeSettings();
  const stats = await getHistoryStats();
  const bytesInUse = await new Promise((resolve) => {
    if (chrome.storage.local.getBytesInUse) {
      chrome.storage.local.getBytesInUse(null, (b) => {
        resolve(chrome.runtime.lastError ? null : b);
      });
    } else {
      resolve(null);
    }
  });
  const extraSettings = await new Promise((resolve) => {
    chrome.storage.local.get(['theme', 'carouselMode', 'autoBackup', 'allowRedownload', 'bulkSpeedProfile', LAST_BACKUP_STATS_KEY], resolve);
  });

  return {
    success: true,
    generatedAt: new Date().toISOString(),
    app: {
      name: manifest.name,
      version: manifest.version,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
    },
    settings: {
      downloadMode: modeCfg.downloadMode,
      directFolderName: directFolderState.folderName || modeCfg.directFolderName || null,
      theme: extraSettings.theme || 'system',
      carouselMode: extraSettings.carouselMode || 'all',
      autoBackup: extraSettings.autoBackup !== false,
      allowRedownload: Boolean(extraSettings.allowRedownload),
      bulkSpeedProfile: extraSettings.bulkSpeedProfile || 'balanced'
    },
    folderHealth: {
      ...directFolderState,
      pausedForFolderIssue,
      filenameConflictState
    },
    storage: {
      bytesInUse,
      usersCount: stats.usersCount,
      itemsCount: stats.itemsCount,
      shortcodesCount: stats.shortcodesCount,
      lastBackupStats: extraSettings[LAST_BACKUP_STATS_KEY] || null
    },
    bulk: getPublicBulkStatus(),
    metrics: { ...diagMetrics },
    logs: diagLogs.slice(-MAX_DIAG_LOGS)
  };
}

async function runDiagFolderTest() {
  const t0 = performance.now();
  const health = await checkDirectFolderHealth({ notify: false });
  const elapsedMs = Math.round(performance.now() - t0);
  logDiag(health.status === 'granted' ? 'info' : 'warn', 'folder', 'diag_folder_test', {
    status: health.status,
    folderName: health.folderName,
    elapsedMs
  });
  return { success: true, health, elapsedMs };
}

async function forceResetBulkState() {
  bulkJobRunSeq++;
  bulkStartLock = false;
  bulkJob.runId = bulkJobRunSeq;
  bulkJob.active = false;
  bulkJob.paused = false;
  bulkJob.abortRequested = false;
  bulkJob.phase = 'idle';
  bulkJob.statusText = bgT('Reset', 'Sıfırlandı');
  bulkJob.stopReason = null;
  bulkQueue = [];
  pausedForFolderIssue = false;
  resetDomBulkMirror();
  persistBulkQueue();
  clearActiveBulkSession();
  stopBulkKeepAlive();
  broadcastBulkStatus();
  logDiag('warn', 'bulk', 'force_reset_bulk_state', { reason: 'manual_diag_reset' });
  return { success: true, status: getPublicBulkStatus() };
}

async function inspectProfileRecord(rawUsername) {
  const target = String(rawUsername || '').trim().replace(/^@+/, '').toLowerCase();
  if (!target) return { success: false, error: bgT('Enter a username.', 'Kullanıcı adı girin.') };

  return new Promise((resolve) => {
    const safeKey = storageKeyForHistoryUser(target);
    const scKey = `ig_dl_history_shortcodes_${target}`;
    const keys = Array.from(new Set([safeKey, target, scKey, CHECKPOINTS_STORAGE_KEY, PROFILE_LAST_DOWNLOAD_KEY]));
    chrome.storage.local.get(keys, (res) => {
      const mapA = (!NON_HISTORY_STORAGE_KEYS.has(safeKey) && res[safeKey] && typeof res[safeKey] === 'object') ? res[safeKey] : {};
      const mapB = (safeKey !== target && !NON_HISTORY_STORAGE_KEYS.has(target) && res[target] && typeof res[target] === 'object') ? res[target] : {};
      const mergedKeys = new Set([...Object.keys(mapA), ...Object.keys(mapB)]);
      const shortcodes = Array.isArray(res[scKey]) ? res[scKey] : [];
      const cps = (res[CHECKPOINTS_STORAGE_KEY] && typeof res[CHECKPOINTS_STORAGE_KEY] === 'object') ? res[CHECKPOINTS_STORAGE_KEY] : {};
      const lastMap = (res[PROFILE_LAST_DOWNLOAD_KEY] && typeof res[PROFILE_LAST_DOWNLOAD_KEY] === 'object') ? res[PROFILE_LAST_DOWNLOAD_KEY] : {};

      const matchingCheckpoints = {};
      for (const [k, v] of Object.entries(cps)) {
        if (k.toLowerCase() === target || k.toLowerCase().startsWith(`${target}__`) || k.toLowerCase().includes(`:${target}:`)) {
          matchingCheckpoints[k] = v;
        }
      }

      resolve({
        success: true,
        username: target,
        storageKey: safeKey,
        mediaCount: mergedKeys.size,
        sampleMediaKeys: Array.from(mergedKeys).slice(0, 8),
        shortcodesCount: shortcodes.length,
        lastDownloadedAt: lastMap[target] ? new Date(lastMap[target]).toISOString() : null,
        checkpoints: matchingCheckpoints
      });
    });
  });
}

// Service Worker ilk yüklendiğinde klasör durumunu, kuyruğu ve tanılama loglarını sessizce senkronize et
checkDirectFolderHealth({ notify: false }).catch(() => {});
restoreBulkQueue().catch(() => {});
restoreDiagLogs().catch(() => {});

const PRIVILEGED_EXTENSION_ACTIONS = new Set([
  'CLEAR_ALL_HISTORY',
  'DELETE_PROFILE_HISTORY',
  'IMPORT_HISTORY',
  'EXPORT_HISTORY',
  'SCAN_FOLDER_TO_HISTORY',
  'CLEAR_RECENT_COMPLETED',
  'REMOVE_RECENT_COMPLETED_ITEM',
  'DIRECT_FOLDER_UPDATED',
  'DISMISS_CONFLICT_HINT',
  'REMOVE_FROM_BULK_QUEUE',
  'GET_DIAGNOSTICS_SNAPSHOT',
  'CLEAR_DIAGNOSTICS_LOGS',
  'RUN_DIAG_FOLDER_TEST',
  'FORCE_RESET_BULK_STATE',
  'INSPECT_PROFILE_RECORD',
  'OPEN_DEBUG_PAGE'
]);

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || request.target === 'offscreen') return;

  if (PRIVILEGED_EXTENSION_ACTIONS.has(request.action) && !isExtensionPageSender(sender)) {
    console.warn(`[IG Downloader] Yetkisiz kaynak engellendi (${request.action})`);
    sendResponse({ success: false, ok: false, error: bgT('Unauthorized request source.', 'Yetkisiz istek kaynağı.') });
    return false;
  }

  if (request.action === 'OFFSCREEN_KEEPALIVE_PING') {
    sendResponse({ alive: true, active: Boolean(bulkJob.active) });
    return false;
  }

  if (request.action === 'downloadMedia') {
    handleDownload(request.data, sender?.tab?.id ?? null).then(sendResponse);
    return true;
  }
  if (request.action === 'CLEAR_HISTORY') {
    clearUserHistory(request.username).then(sendResponse);
    return true;
  }
  if (request.action === 'CLEAR_ALL_HISTORY') {
    clearAllHistory().then(sendResponse);
    return true;
  }
  if (request.action === 'GET_LATEST_SNIFFED_VIDEO') {
    const tabId = sender?.tab?.id;
    const tabList = (typeof tabId === 'number' && tabId >= 0) ? sniffedVideosByTab.get(tabId) : null;
    if (tabList && tabList.length > 0) {
      sendResponse({ url: tabList[tabList.length - 1] });
      return false;
    }
    sendResponse({ url: null });
    return false;
  }
  if (request.action === 'GET_HISTORY_SHORTCODES') {
    const rawUser = String(request.username || '');
    const lowerUser = rawUser.toLowerCase();
    const rawKey = `ig_dl_history_shortcodes_${rawUser}`;
    const lowerKey = `ig_dl_history_shortcodes_${lowerUser}`;
    const keys = rawKey === lowerKey ? [lowerKey] : [lowerKey, rawKey];
    chrome.storage.local.get(keys, (result) => {
      const merged = new Set([
        ...(Array.isArray(result[lowerKey]) ? result[lowerKey] : []),
        ...(Array.isArray(result[rawKey]) ? result[rawKey] : [])
      ]);
      sendResponse({ shortcodes: Array.from(merged) });
    });
    return true;
  }
  if (request.action === 'EXPORT_HISTORY') {
    exportHistoryToJsonFile({ silent: false, forceShrink: Boolean(request.forceShrink) }).then(sendResponse);
    return true;
  }
  if (request.action === 'TRIGGER_AUTO_BACKUP') {
    maybeTriggerAutoBackup({ forceIfUnsaved: true }).then(sendResponse);
    return true;
  }
  if (request.action === 'IMPORT_HISTORY') {
    importHistoryFromJson(request.payload).then(sendResponse);
    return true;
  }
  if (request.action === 'GET_HISTORY_STATS') {
    getHistoryStats().then(sendResponse);
    return true;
  }
  if (request.action === 'GET_DOWNLOADED_PROFILES') {
    getDownloadedProfilesList().then(sendResponse);
    return true;
  }
  if (request.action === 'DELETE_PROFILE_HISTORY') {
    deleteProfileHistory(request.username).then(sendResponse);
    return true;
  }
  if (request.action === 'SCAN_FOLDER_TO_HISTORY') {
    scanDirectFolderIntoHistory().then(sendResponse);
    return true;
  }
  if (request.action === 'REMOVE_FROM_BULK_QUEUE') {
    const key = String(request.checkpointKey || '');
    if (key) {
      bulkQueue = bulkQueue.filter((q) => q.checkpointKey !== key);
      persistBulkQueue();
      broadcastBulkStatus();
    }
    sendResponse({ ok: true, status: getPublicBulkStatus() });
    return true;
  }
  if (request.action === 'START_PROFILE_BULK_DOWNLOAD') {
    startBackgroundProfileDownload(request, sender?.tab?.id || null).then(sendResponse);
    return true;
  }
  if (request.action === 'PAUSE_PROFILE_BULK_DOWNLOAD') {
    pauseBackgroundProfileDownload().then(sendResponse);
    return true;
  }
  if (request.action === 'RESUME_PROFILE_BULK_DOWNLOAD') {
    resumeBackgroundProfileDownload().then(sendResponse);
    return true;
  }
  if (request.action === 'STOP_PROFILE_BULK_DOWNLOAD') {
    stopBackgroundProfileDownload().then(sendResponse);
    return true;
  }
  if (request.action === 'REPORT_DOM_BULK_STATUS') {
    const tabId = sender?.tab?.id ?? null;
    if (request.active) {
      domBulkMirror = {
        active: true,
        paused: Boolean(request.paused),
        tabId,
        mode: request.mode === 'saved' ? 'saved' : 'profile',
        username: request.username || null,
        collectionName: request.collectionName || null,
        checkpointKey: request.checkpointKey || null,
        phase: request.paused ? 'paused' : (request.phase || 'posts'),
        statusText: request.statusText || bgT('Downloading...', 'İndiriliyor...'),
        downloadedCount: Math.max(0, Number(request.downloadedCount) || 0),
        skippedCount: Math.max(0, Number(request.skippedCount) || 0),
        errorCount: Math.max(0, Number(request.errorCount) || 0),
        updatedAt: Date.now()
      };
    } else if (!domBulkMirror.tabId || domBulkMirror.tabId === tabId || tabId === null) {
      resetDomBulkMirror();
    }
    notifySidePanelBulkRefresh();
    sendResponse({ ok: true, status: getPublicBulkStatus() });
    return false;
  }
  if (request.action === 'GET_BULK_STATUS') {
    const cpKey = request.checkpointKey || request.username;
    if (cpKey) {
      getProfileCheckpoint(cpKey).then((checkpoint) => {
        sendResponse({ ...getPublicBulkStatus(), checkpoint });
      });
      return true;
    }
    sendResponse(getPublicBulkStatus());
    return true;
  }
  if (request.action === 'GET_DIRECT_FOLDER_STATE') {
    getDownloadModeSettings().then(async (cfg) => {
      if (cfg.downloadMode === 'direct_folder' && Date.now() - (directFolderState.checkedAt || 0) > 3000) {
        await checkDirectFolderHealth({ notify: false });
      }
      sendResponse({
        downloadMode: cfg.downloadMode,
        directFolderName: directFolderState.folderName || cfg.directFolderName,
        directFolderState,
        filenameConflictState,
        pausedForFolderIssue
      });
    });
    return true;
  }
  if (request.action === 'CHECK_DIRECT_FOLDER') {
    checkDirectFolderHealth({ notify: Boolean(request.notify) }).then(async (health) => {
      const cfg = await getDownloadModeSettings();
      sendResponse({
        downloadMode: cfg.downloadMode,
        directFolderName: health.folderName || cfg.directFolderName,
        directFolderState: health,
        filenameConflictState,
        pausedForFolderIssue
      });
    });
    return true;
  }
  if (request.action === 'DIRECT_FOLDER_UPDATED') {
    (async () => {
      const patch = {};
      if (request.downloadMode) patch.downloadMode = request.downloadMode;
      if (typeof request.directFolderName === 'string') patch.directFolderName = request.directFolderName;
      if (Object.keys(patch).length > 0) {
        await new Promise((resolve) => chrome.storage.local.set(patch, resolve));
      }
      const wasPausedForFolder = pausedForFolderIssue;
      const health = await checkDirectFolderHealth({ notify: false });
      if (health.status === 'granted' && (request.autoResume || wasPausedForFolder)) {
        pausedForFolderIssue = false;
        if (bulkJob.active && bulkJob.paused) {
          await resumeBackgroundProfileDownload();
        }
      }
      const cfg = await getDownloadModeSettings();
      sendResponse({
        downloadMode: cfg.downloadMode,
        directFolderName: health.folderName || cfg.directFolderName,
        directFolderState: health,
        filenameConflictState,
        pausedForFolderIssue
      });
    })();
    return true;
  }
  if (request.action === 'DISMISS_CONFLICT_HINT') {
    filenameConflictState = { detected: false, expectedPath: null, actualPath: null, detectedAt: 0 };
    sendResponse({ ok: true });
    return true;
  }
  if (request.action === 'GET_RECENT_COMPLETED') {
    chrome.storage.local.get([RECENT_COMPLETED_KEY], (res) => {
      sendResponse({ items: Array.isArray(res && res[RECENT_COMPLETED_KEY]) ? res[RECENT_COMPLETED_KEY] : [] });
    });
    return true;
  }
  if (request.action === 'CLEAR_RECENT_COMPLETED') {
    withStorageLock('recent_completed', () => new Promise((resolve) => {
      chrome.storage.local.set({ [RECENT_COMPLETED_KEY]: [] }, () => resolve({ ok: true }));
    })).then(sendResponse);
    return true;
  }
  if (request.action === 'REMOVE_RECENT_COMPLETED_ITEM') {
    const targetId = String(request.id || '');
    withStorageLock('recent_completed', () => new Promise((resolve) => {
      chrome.storage.local.get([RECENT_COMPLETED_KEY], (res) => {
        const list = Array.isArray(res && res[RECENT_COMPLETED_KEY]) ? res[RECENT_COMPLETED_KEY] : [];
        const next = targetId ? list.filter((item) => String(item && item.id || '') !== targetId) : list;
        chrome.storage.local.set({ [RECENT_COMPLETED_KEY]: next }, () => {
          resolve({ ok: true, items: next });
        });
      });
    })).then(sendResponse);
    return true;
  }
  if (request.action === 'OPEN_FOLDER_SETUP' || request.action === 'OPEN_SETTINGS_PAGE') {
    openSettingsTab().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (request.action === 'OPEN_DEBUG_PAGE') {
    openDebugTab().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (request.action === 'GET_DIAGNOSTICS_SNAPSHOT') {
    getDiagnosticsSnapshot().then(sendResponse);
    return true;
  }
  if (request.action === 'CLEAR_DIAGNOSTICS_LOGS') {
    diagLogs = [];
    Object.assign(diagMetrics, {
      startedAt: Date.now(),
      downloadsOk: 0,
      downloadsErr: 0,
      diskSkipped: 0,
      folderErrors: 0,
      rateLimits: 0,
      bulkStarted: 0,
      bulkCompleted: 0,
      bulkErrors: 0,
      backupsSaved: 0
    });
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove([DIAG_SESSION_KEY], () => { void chrome.runtime.lastError; });
    }
    sendResponse({ success: true });
    return true;
  }
  if (request.action === 'RUN_DIAG_FOLDER_TEST') {
    runDiagFolderTest().then(sendResponse);
    return true;
  }
  if (request.action === 'FORCE_RESET_BULK_STATE') {
    forceResetBulkState().then(sendResponse);
    return true;
  }
  if (request.action === 'INSPECT_PROFILE_RECORD') {
    inspectProfileRecord(request.username).then(sendResponse);
    return true;
  }
  if (request.action === 'LOG_DIAG_EVENT') {
    logDiag(request.level || 'info', request.category || 'content', request.event || 'client_event', request.details || null, 'content');
    sendResponse({ ok: true });
    return false;
  }
});

// Tarayıcı açılışından ~30 sn sonra ve ardından her 5 dakikada bir klasör sağlık kontrolü yap
chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
  try {
    if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(FOLDER_HEALTH_ALARM, { delayInMinutes: 0.5, periodInMinutes: 5 });
    }
  } catch (_) {}
});

// Eklenti yüklendiğinde veya güncellendiğinde açık Instagram sekmelerine bildirim göster
chrome.runtime.onInstalled.addListener((details) => {
  configureSidePanelBehavior();
  try {
    if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(FOLDER_HEALTH_ALARM, { delayInMinutes: 0.5, periodInMinutes: 5 });
    }
  } catch (_) {}
  if (details.reason === 'update' && details.previousVersion) {
    recordWhatsNew(details.previousVersion).catch(() => {});
  }
  checkForUpdates({ force: false }).catch(() => {});
  if (details.reason === 'install' || details.reason === 'update') {
    const extVersion = (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '';
    chrome.tabs.query({ url: '*://*.instagram.com/*' }, (tabs) => {
      for (const tab of tabs) {
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [bgUiLang, extVersion],
          func: (lang, version) => {
            if (document.getElementById('ig-dl-update-banner')) return;
            const isTr = lang === 'tr';

            const styleId = 'ig-dl-update-banner-style';
            let styleEl = document.getElementById(styleId);
            if (!styleEl) {
              styleEl = document.createElement('style');
              styleEl.id = styleId;
              styleEl.textContent = `
                @keyframes igDlBannerIn {
                  from { opacity: 0; transform: translate(-50%, -16px) scale(0.96); }
                  to { opacity: 1; transform: translate(-50%, 0) scale(1); }
                }
                @keyframes igDlBannerOut {
                  from { opacity: 1; transform: translate(-50%, 0) scale(1); }
                  to { opacity: 0; transform: translate(-50%, -12px) scale(0.97); }
                }
                @keyframes igDlBannerTimer {
                  from { transform: scaleX(1); }
                  to { transform: scaleX(0); }
                }
                @keyframes igDlBtnSpin {
                  to { transform: rotate(360deg); }
                }
                #ig-dl-update-banner {
                  position: fixed;
                  top: 20px;
                  left: 50%;
                  transform: translateX(-50%);
                  z-index: 2147483647;
                  display: flex;
                  align-items: center;
                  gap: 12px;
                  min-width: 340px;
                  max-width: min(460px, calc(100vw - 32px));
                  padding: 12px 12px 12px 14px;
                  border-radius: 16px;
                  background: rgba(24, 24, 28, 0.88);
                  backdrop-filter: blur(18px) saturate(180%);
                  -webkit-backdrop-filter: blur(18px) saturate(180%);
                  border: 1px solid rgba(255, 255, 255, 0.13);
                  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.28);
                  color: #ffffff;
                  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                  overflow: hidden;
                  box-sizing: border-box;
                  animation: igDlBannerIn 0.34s cubic-bezier(0.16, 1, 0.3, 1) forwards;
                }
                #ig-dl-update-banner.ig-dl-closing {
                  animation: igDlBannerOut 0.22s ease-in forwards;
                  pointer-events: none;
                }
                #ig-dl-update-banner * {
                  box-sizing: border-box;
                }
                .ig-dl-ub-icon {
                  width: 36px;
                  height: 36px;
                  border-radius: 10px;
                  flex-shrink: 0;
                  display: flex;
                  align-items: center;
                  justify-content: center;
                  background: linear-gradient(135deg, #0095f6 0%, #6366f1 55%, #ec4899 100%);
                  color: #ffffff;
                  box-shadow: 0 4px 12px rgba(0, 149, 246, 0.32);
                }
                .ig-dl-ub-body {
                  flex: 1;
                  min-width: 0;
                  display: flex;
                  flex-direction: column;
                  gap: 2px;
                }
                .ig-dl-ub-title-row {
                  display: flex;
                  align-items: baseline;
                  gap: 5px;
                  flex-wrap: wrap;
                }
                .ig-dl-ub-title {
                  font-size: 13.5px;
                  font-weight: 600;
                  line-height: 1.25;
                  letter-spacing: -0.01em;
                  color: #ffffff;
                }
                .ig-dl-ub-ver {
                  font-size: 12.5px;
                  font-weight: 500;
                  line-height: 1.25;
                  color: rgba(255, 255, 255, 0.55);
                }
                .ig-dl-ub-sub {
                  font-size: 12px;
                  line-height: 1.3;
                  color: rgba(255, 255, 255, 0.66);
                }
                .ig-dl-ub-actions {
                  display: flex;
                  align-items: center;
                  gap: 6px;
                  flex-shrink: 0;
                }
                #ig-dl-reload-btn {
                  display: inline-flex;
                  align-items: center;
                  gap: 6px;
                  padding: 7px 13px;
                  border-radius: 10px;
                  border: none;
                  background: #0095f6;
                  color: #ffffff;
                  font-family: inherit;
                  font-size: 12.5px;
                  font-weight: 600;
                  line-height: 1;
                  cursor: pointer;
                  transition: background-color 0.15s ease, transform 0.12s ease, box-shadow 0.15s ease;
                  box-shadow: 0 2px 10px rgba(0, 149, 246, 0.35);
                }
                #ig-dl-reload-btn:hover {
                  background: #1877f2;
                  box-shadow: 0 4px 14px rgba(0, 149, 246, 0.45);
                }
                #ig-dl-reload-btn:active {
                  transform: scale(0.95);
                }
                #ig-dl-reload-btn.is-reloading svg {
                  animation: igDlBtnSpin 0.65s linear infinite;
                }
                #ig-dl-update-close {
                  width: 22px;
                  height: 22px;
                  border-radius: 6px;
                  border: none;
                  background: transparent;
                  color: rgba(255, 255, 255, 0.55);
                  display: inline-flex;
                  align-items: center;
                  justify-content: center;
                  cursor: pointer;
                  padding: 0;
                  transition: color 0.15s ease, transform 0.12s ease;
                }
                #ig-dl-update-close:hover {
                  background: transparent;
                  color: #ed4956;
                }
                #ig-dl-update-close:active {
                  transform: scale(0.9);
                }
                .ig-dl-ub-progress {
                  position: absolute;
                  left: 0;
                  right: 0;
                  bottom: 0;
                  height: 2px;
                  background: linear-gradient(90deg, #0095f6, #6366f1, #ec4899);
                  transform-origin: left;
                  animation: igDlBannerTimer 15s linear forwards;
                }
                #ig-dl-update-banner:hover .ig-dl-ub-progress {
                  animation-play-state: paused;
                }
              `;
              document.head.appendChild(styleEl);
            }

            const div = document.createElement('div');
            div.id = 'ig-dl-update-banner';
            div.setAttribute('role', 'status');
            div.setAttribute('aria-live', 'polite');

            const safeVer = version ? `<span class="ig-dl-ub-ver">(v${String(version).replace(/[^0-9a-zA-Z._-]/g, '')})</span>` : '';
            const titleText = isTr ? 'IG Downloader Pro güncellendi' : 'IG Downloader Pro updated';
            const subText = isTr ? 'Devam etmek için sayfayı yenileyin' : 'Refresh the page to continue';
            const btnText = isTr ? 'Yenile' : 'Refresh';
            const closeLabel = isTr ? 'Kapat' : 'Dismiss';

            div.innerHTML = `
              <div class="ig-dl-ub-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                  <polyline points="7 10 12 15 17 10"></polyline>
                  <line x1="12" y1="15" x2="12" y2="3"></line>
                </svg>
              </div>
              <div class="ig-dl-ub-body">
                <div class="ig-dl-ub-title-row">
                  <span class="ig-dl-ub-title">${titleText}</span>
                  ${safeVer}
                </div>
                <div class="ig-dl-ub-sub">${subText}</div>
              </div>
              <div class="ig-dl-ub-actions">
                <button type="button" id="ig-dl-reload-btn">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36"></path>
                    <polyline points="21 3 21 9 15 9"></polyline>
                  </svg>
                  <span>${btnText}</span>
                </button>
                <button type="button" id="ig-dl-update-close" title="${closeLabel}" aria-label="${closeLabel}">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                  </svg>
                </button>
              </div>
              <div class="ig-dl-ub-progress"></div>
            `;
            document.body.appendChild(div);

            let remainingMs = 15000;
            let timerStartedAt = Date.now();
            let dismissTimer = null;

            const dismissBanner = () => {
              if (!div || div.classList.contains('ig-dl-closing')) return;
              if (dismissTimer) clearTimeout(dismissTimer);
              div.classList.add('ig-dl-closing');
              setTimeout(() => {
                if (div.parentElement) div.remove();
                if (styleEl && styleEl.parentElement) styleEl.remove();
              }, 220);
            };

            const startTimer = () => {
              timerStartedAt = Date.now();
              dismissTimer = setTimeout(dismissBanner, remainingMs);
            };

            div.addEventListener('mouseenter', () => {
              if (dismissTimer) {
                clearTimeout(dismissTimer);
                dismissTimer = null;
                remainingMs = Math.max(500, remainingMs - (Date.now() - timerStartedAt));
              }
            });

            div.addEventListener('mouseleave', () => {
              if (!div.classList.contains('ig-dl-closing')) {
                startTimer();
              }
            });

            const reloadBtn = div.querySelector('#ig-dl-reload-btn');
            if (reloadBtn) {
              reloadBtn.addEventListener('click', (e) => {
                e.preventDefault();
                reloadBtn.classList.add('is-reloading');
                window.location.reload();
              });
            }

            const closeBtn = div.querySelector('#ig-dl-update-close');
            if (closeBtn) {
              closeBtn.addEventListener('click', (e) => {
                e.preventDefault();
                dismissBanner();
              });
            }

            startTimer();
          }
        }).catch(() => {});
      }
    });
  }
});

// Ağa giden video akışlarını sekme bazında izle (sekmeler arası video karışmasını önler)
const sniffedVideosByTab = new Map(); // tabId -> string[] (son 5 URL)

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    sniffedVideosByTab.delete(tabId);
    if (domBulkMirror.active && domBulkMirror.tabId === tabId) {
      resetDomBulkMirror();
      notifySidePanelBulkRefresh();
    }
  });
}

chrome.webRequest.onHeadersReceived.addListener(
  function (details) {
    // Yalnızca Instagram sekmelerinden başlatılan istekleri dinle (Facebook/Threads ve eklenti içi offscreen fetch'leri hariç tut)
    const initiator = details.initiator || details.documentUrl || '';
    if (!initiator.includes('instagram.com')) return;
    if (typeof details.tabId !== 'number' || details.tabId < 0) return;

    const url = details.url;
    let isVideo = false;

    if (details.responseHeaders) {
      for (const header of details.responseHeaders) {
        if (header.name.toLowerCase() === 'content-type' && header.value.toLowerCase().includes('video')) {
          isVideo = true;
          break;
        }
      }
    }

    if (isVideo || url.includes('.mp4')) {
      let cleanUrl = url.replace(/([?&])bytestart=\d+/g, '').replace(/([?&])byteend=\d+/g, '');
      cleanUrl = cleanUrl.replace(/[?&]$/, '').replace(/\?&/, '?');

      let videos = sniffedVideosByTab.get(details.tabId);
      if (!videos) {
        if (sniffedVideosByTab.size >= 50) {
          const oldestTab = sniffedVideosByTab.keys().next().value;
          if (oldestTab !== undefined) sniffedVideosByTab.delete(oldestTab);
        }
        videos = [];
        sniffedVideosByTab.set(details.tabId, videos);
      }
      if (!videos.includes(cleanUrl)) {
        videos.push(cleanUrl);
        if (videos.length > 5) videos.shift();
      }
    }
  },
  { urls: ['*://*.cdninstagram.com/*', '*://*.fbcdn.net/*'] },
  ['responseHeaders']
);

// =========================================================================
// DOSYA ADI, MIME TÜRÜ & GERÇEK TAMAMLANMA TAKİBİ
// =========================================================================

const downloadWaiters = new Map(); // downloadId -> { resolve, timer, abortedReason }

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const RETRYABLE_DOWNLOAD_ERRORS = new Set([
  'SERVER_FORBIDDEN',
  'SERVER_BAD_CONTENT',
  'SERVER_FAILED',
  'SERVER_UNAUTHORIZED',
  'SERVER_UNREACHABLE',
  'SERVER_NO_RANGE',
  'NETWORK_FAILED',
  'NETWORK_TIMEOUT',
  'NETWORK_DISCONNECTED',
  'SERVER_RETURNED_HTML'
]);

function sanitizePathSegment(str, fallback = 'unknown', allowSpaces = false) {
  let clean = String(str || '').normalize('NFC');
  // Windows yasaklı dosya/klasör karakterlerini temizle
  clean = clean.replace(/[<>:"/\\|?*\x00-\x1F]/g, allowSpaces ? ' ' : '_');
  if (!allowSpaces) {
    clean = clean.replace(/[^a-zA-Z0-9_.-]/g, '_');
  }
  // Çoklu boşlukları teke indir ve baş/son boşluk ile noktaları kaldır (Windows son noktayı reddeder)
  clean = clean.replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!clean || WINDOWS_RESERVED_NAMES.test(clean)) {
    return fallback;
  }
  return clean.slice(0, 80);
}

function guessExtensionFromUrl(url, type) {
  if (type === 'video' || /\.mp4(?:$|\?)/i.test(url)) return 'mp4';
  if (/dst-webp|\.webp(?:$|\?)/i.test(url)) return 'webp';
  if (/dst-heic|\.heic(?:$|\?)/i.test(url)) return 'heic';
  if (/dst-png|\.png(?:$|\?)/i.test(url)) return 'png';
  if (/dst-avif|\.avif(?:$|\?)/i.test(url)) return 'avif';
  return 'jpg';
}

function extensionFromMime(mime) {
  if (!mime || typeof mime !== 'string') return null;
  const m = mime.toLowerCase().split(';')[0].trim();
  if (m === 'text/html' || m === 'application/json' || m === 'text/plain' || m === 'application/xhtml+xml') {
    return 'INVALID_HTML';
  }
  if (m === 'video/mp4') return 'mp4';
  if (m === 'video/webm') return 'webm';
  if (m === 'video/quicktime') return 'mov';
  if (m === 'image/webp') return 'webp';
  if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
  if (m === 'image/png') return 'png';
  if (m === 'image/heic' || m === 'image/heif') return 'heic';
  if (m === 'image/avif') return 'avif';
  if (m === 'image/gif') return 'gif';
  return null;
}

function replaceFileExtension(filepath, newExt) {
  return filepath.replace(/\.[a-z0-9]{2,5}$/i, `.${newExt}`);
}

// =========================================================================
// OFFSCREEN BLOB İNDİRME YARDIMCISI (IDM DEVREYE GİRME KORUMASI)
// =========================================================================

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
let creatingOffscreenPromise = null;

async function ensureOffscreenDocument() {
  if (!chrome.offscreen || !chrome.offscreen.createDocument) {
    return false;
  }

  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  if (chrome.runtime.getContexts) {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existingContexts.length > 0) return true;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return true;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason ? chrome.offscreen.Reason.BLOBS : 'BLOBS'],
    justification: 'Create blob URLs and handle File System Access API writes to prevent external download manager conflicts.'
  });

  try {
    await creatingOffscreenPromise;
    return true;
  } catch (err) {
    // Eşzamanlı başka bir çağrı zaten oluşturmuş olabilir
    if (String(err && err.message || '').includes('Only a single offscreen document')) {
      return true;
    }
    console.warn('[IG Downloader] Offscreen document oluşturulamadı:', err);
    return false;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function fetchToBlobViaOffscreen(url) {
  const ready = await ensureOffscreenDocument();
  if (!ready) {
    return { success: false, error: 'OFFSCREEN_UNAVAILABLE', canFallback: true, retryable: true };
  }

  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { target: 'offscreen', action: 'FETCH_TO_BLOB_URL', url },
      (response) => {
        if (chrome.runtime.lastError || !response) {
          resolve({
            success: false,
            error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'OFFSCREEN_NO_RESPONSE',
            canFallback: true,
            retryable: true
          });
          return;
        }
        resolve(response);
      }
    );
  });
}

function revokeBlobViaOffscreen(blobUrl) {
  if (!blobUrl || !blobUrl.startsWith('blob:')) return;
  try {
    chrome.runtime.sendMessage(
      { target: 'offscreen', action: 'REVOKE_BLOB_URL', blobUrl },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (_) {}
}

// Not: chrome.downloads.onDeterminingFilename kasıtlı olarak KAYDEDİLMEDİ.
// Chromium'da bu olayı dinleyen her eklenti diğer indirme eklentileriyle (ör. XVault)
// dosya adı çakışmasına girer. %100 izole klasör/dosya adı kontrolü için
// Doğrudan Klasöre Yaz (File System Access API — shared/fs-storage.js) kullanılır.

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || typeof delta.id !== 'number') return;
  const waiter = downloadWaiters.get(delta.id);
  if (!waiter) return;

  if (delta.state && delta.state.current === 'complete') {
    clearTimeout(waiter.timer);
    downloadWaiters.delete(delta.id);

    if (waiter.abortedReason) {
      waiter.resolve({ success: false, error: waiter.abortedReason, retryable: true });
    } else {
      waiter.resolve({ success: true });
    }
  } else if (delta.state && delta.state.current === 'interrupted') {
    clearTimeout(waiter.timer);
    downloadWaiters.delete(delta.id);

    const errCode = waiter.abortedReason || (delta.error && delta.error.current) || 'INTERRUPTED';
    const retryable = RETRYABLE_DOWNLOAD_ERRORS.has(errCode);
    waiter.resolve({ success: false, error: errCode, retryable });
  }
});

function waitForDownloadCompletion(downloadId, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      downloadWaiters.delete(downloadId);
      // Çok büyük videolarda zaman aşımı olursa mevcut durumu kontrol et
      chrome.downloads.search({ id: downloadId }, (items) => {
        const it = items && items[0];
        if (it && it.state === 'complete') {
          resolve({ success: true });
        } else if (it && it.state === 'in_progress') {
          // Hala aktif olarak iniyor, başarılı say
          resolve({ success: true });
        } else {
          resolve({ success: false, error: (it && it.error) || 'TIMEOUT', retryable: true });
        }
      });
    }, timeoutMs);

    downloadWaiters.set(downloadId, { resolve, timer, abortedReason: null });

    // Çok hızlı biten küçük görsellerde onChanged kaçmış olabilir diye anlık durum kontrolü yap
    chrome.downloads.search({ id: downloadId }, (items) => {
      const it = items && items[0];
      if (!it) return;
      if (it.state === 'complete') {
        const w = downloadWaiters.get(downloadId);
        if (w) {
          clearTimeout(w.timer);
          downloadWaiters.delete(downloadId);
          resolve(w.abortedReason ? { success: false, error: w.abortedReason, retryable: true } : { success: true });
        }
      } else if (it.state === 'interrupted') {
        const w = downloadWaiters.get(downloadId);
        if (w) {
          clearTimeout(w.timer);
          downloadWaiters.delete(downloadId);
          const errCode = w.abortedReason || it.error || 'INTERRUPTED';
          resolve({ success: false, error: errCode, retryable: RETRYABLE_DOWNLOAD_ERRORS.has(errCode) });
        }
      }
    });
  });
}

function canonicalMediaId(id) {
  if (id === null || id === undefined) return '';
  return String(id).split('_')[0];
}

const inFlightDownloads = new Map(); // dedupeKey -> Promise<result>

async function handleDownload(data, targetTabId = null) {
  const { url, username, mediaId, index, type, isReel, isStory, collectionName, savedByUsername, shortcode, forceDownload } = data || {};

  if (!url || !username || !mediaId) {
    return { success: false, error: 'Eksik parametre', retryable: false };
  }

  const canonicalId = canonicalMediaId(mediaId);
  const normIndex = (index !== undefined && index !== null) ? index : 0;
  const historyOwner = savedByUsername || username;
  const inFlightKey = `${String(historyOwner || '').toLowerCase()}:${canonicalId || mediaId}:${normIndex}`;

  if (!forceDownload && inFlightDownloads.has(inFlightKey)) {
    try {
      const prevRes = await inFlightDownloads.get(inFlightKey);
      if (prevRes && prevRes.success) {
        return { success: true, skipped: true, mediaId: canonicalId || mediaId };
      }
      return prevRes || { success: false, error: 'CONCURRENT_FAILED', retryable: true };
    } catch (_) {
      return { success: false, error: 'CONCURRENT_FAILED', retryable: true };
    }
  }

  const runPromise = executeHandleDownload(data, targetTabId);
  if (!forceDownload) {
    inFlightDownloads.set(inFlightKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (!forceDownload && inFlightDownloads.get(inFlightKey) === runPromise) {
      inFlightDownloads.delete(inFlightKey);
    }
  }
}

async function executeHandleDownload(data, targetTabId = null) {
  const { url, username, mediaId, index, type, isReel, isStory, collectionName, savedByUsername, shortcode, forceDownload } = data || {};

  const safeUsername = sanitizePathSegment(username, 'instagram_user', false);
  const canonicalId = canonicalMediaId(mediaId);
  const safeMediaId = sanitizePathSegment(canonicalId || mediaId, Date.now().toString(), false);
  const extension = guessExtensionFromUrl(url, type);
  const normIndex = (index !== undefined && index !== null) ? index : 0;

  const d = new Date();
  const dateStr = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

  let filename = '';
  if (collectionName && savedByUsername) {
    const safeSavedBy = sanitizePathSegment(savedByUsername, 'instagram_user', false);
    const safeCollectionName = sanitizePathSegment(collectionName, 'Collection', true);
    filename = `Instagram_Downloader/${safeSavedBy}/Collections/${safeCollectionName}/${safeSavedBy}-${safeUsername}_${dateStr}_${safeMediaId}_${normIndex}.${extension}`;
  } else {
    const subFolder = isStory ? 'Stories' : (isReel ? 'Reels' : 'Posts');
    filename = `Instagram_Downloader/${safeUsername}/${subFolder}/${safeUsername}_${dateStr}_${safeMediaId}_${normIndex}.${extension}`;
  }

  // Geçmiş kontrolü (forceDownload=true ise kullanıcı "Tekrar İndir" demiştir, atlama)
  const historyOwner = savedByUsername || username;
  if (!forceDownload) {
    const isDownloaded = await checkHistory(historyOwner, mediaId, normIndex);
    if (isDownloaded) {
      console.log(`[IG Downloader] Zaten indirilmiş, atlanıyor: ${filename}`);
      return { success: true, skipped: true, mediaId: canonicalId || mediaId };
    }
  }

  // İndirme modu kontrolü: Doğrudan Klasöre Yaz (File System Access API) vs Standart Mod
  const modeCfg = await getDownloadModeSettings();

  if (modeCfg.downloadMode === 'direct_folder') {
    // Her indirme öncesinde klasör sağlık kontrolü: klasör silinmiş/taşınmış veya izin düşmüşse
    // yanlış yere indirmeden kuyruğu duraklat ve kullanıcıyı uyar!
    const health = await checkDirectFolderHealth({ notify: false });
    if (health.status !== 'granted') {
      await handleFolderUnavailable(health.status, targetTabId);
      return {
        success: false,
        pausedForFolder: true,
        folderStatus: health.status,
        error: 'FOLDER_UNAVAILABLE',
        retryable: false,
        mediaId: canonicalId || mediaId
      };
    }

    // Disk Varlık Kontrolü: Tarayıcı geçmişi silinmiş olsa bile hedef klasörde bu medya zaten varsa
    // tekrar indirip kopya oluşturma; geçmişi sessizce onar ve "Zaten mevcut" olarak atla.
    const lastSlashIdx = filename.lastIndexOf('/');
    const targetDirPath = lastSlashIdx > 0 ? filename.slice(0, lastSlashIdx) : 'Instagram_Downloader';
    if (!forceDownload) {
      const existsOnDisk = await hasMediaFileInDirectDir(targetDirPath, safeMediaId, normIndex, {
        configuredDownloadFolder: 'Instagram_Downloader'
      });
      if (existsOnDisk) {
        diagMetrics.diskSkipped++;
        await saveToHistory(historyOwner, mediaId, normIndex, shortcode);
        logDiag('info', 'download', 'disk_exists_repaired', { user: safeUsername, mediaId: safeMediaId, index: normIndex });
        console.log(`[IG Downloader] Diskte zaten mevcut (geçmiş onarıldı), atlanıyor: ${targetDirPath} (${safeMediaId}_${normIndex})`);
        return { success: true, skipped: true, fromDisk: true, mediaId: canonicalId || mediaId };
      }
    }

    const fetchController = new AbortController();
    const fetchTimeout = setTimeout(() => fetchController.abort(), 60000);
    try {
      const response = await fetch(url, { credentials: 'include', signal: fetchController.signal });
      if (!response.ok) {
        const errCode = response.status === 403 ? 'SERVER_FORBIDDEN'
          : response.status === 401 ? 'SERVER_UNAUTHORIZED'
          : response.status === 404 ? 'SERVER_BAD_CONTENT'
          : response.status >= 500 ? 'SERVER_FAILED'
          : `HTTP_${response.status}`;
        return { success: false, error: errCode, retryable: true, mediaId: canonicalId || mediaId };
      }

      const contentType = response.headers.get('content-type') || '';
      const mimeExt = extensionFromMime(contentType);
      if (mimeExt === 'INVALID_HTML') {
        return { success: false, error: 'SERVER_RETURNED_HTML', retryable: true, mediaId: canonicalId || mediaId };
      }
      if (mimeExt) {
        filename = replaceFileExtension(filename, mimeExt);
      }

      const written = await writeResponseToDirectFolder(filename, response, {
        conflictAction: 'overwrite',
        configuredDownloadFolder: 'Instagram_Downloader',
        signal: fetchController.signal
      });

      const finalWrittenPath = (written && written.writtenPath) || filename;
      noteMediaFileInDirectDirCache(targetDirPath, safeMediaId, normIndex, {
        folderName: (written && written.folderName) || health.folderName || '',
        configuredDownloadFolder: 'Instagram_Downloader'
      });
      await saveToHistory(historyOwner, mediaId, normIndex, shortcode);
      await recordRecentCompleted({
        username: safeUsername,
        filename: finalWrittenPath,
        downloadMode: 'direct_folder',
        downloadId: null,
        mediaType: type || (extension === 'mp4' ? 'video' : 'image')
      });
      recordDownloadForAutoBackup();
      diagMetrics.downloadsOk++;
      console.log(`[IG Downloader] Doğrudan klasöre yazıldı: ${finalWrittenPath}`);
      return { success: true, skipped: false, mediaId: canonicalId || mediaId };
    } catch (err) {
      if (err && err.folderErrorCode) {
        diagMetrics.folderErrors++;
        logDiag('error', 'folder', 'direct_write_folder_error', { code: err.folderErrorCode, user: safeUsername });
        await handleFolderUnavailable(err.folderErrorCode, targetTabId);
        return {
          success: false,
          pausedForFolder: true,
          folderStatus: err.folderErrorCode,
          error: 'FOLDER_UNAVAILABLE',
          retryable: false,
          mediaId: canonicalId || mediaId
        };
      }
      const isTimeout = err && err.name === 'AbortError';
      const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const errMsg = isTimeout
        ? 'NETWORK_TIMEOUT'
        : (isOffline ? 'NETWORK_DISCONNECTED' : (err && err.message ? err.message : 'NETWORK_FAILED'));
      diagMetrics.downloadsErr++;
      logDiag('error', 'download', 'direct_download_error', { user: safeUsername, error: errMsg });
      console.error(`[IG Downloader] Doğrudan klasör yazma hatası: ${errMsg}`);
      return { success: false, error: errMsg, retryable: true, mediaId: canonicalId || mediaId };
    } finally {
      clearTimeout(fetchTimeout);
    }
  }

  // Standart Mod: HTTP/HTTPS medyalarını önce Offscreen Document üzerinden blob: URL'ye dönüştür.
  // Böylece IDM gibi harici indirme yöneticileri .mp4/.webm videolarını devralıp iptal edemez
  // ve onDeterminingFilename olmadan gerçek MIME uzantısı belirlenir.
  let downloadUrl = url;
  let createdBlobUrl = null;

  if (/^https?:\/\//i.test(url)) {
    const blobRes = await fetchToBlobViaOffscreen(url);
    if (blobRes && blobRes.success && blobRes.blobUrl) {
      downloadUrl = blobRes.blobUrl;
      createdBlobUrl = blobRes.blobUrl;
      const mimeExt = extensionFromMime(blobRes.mime);
      if (mimeExt && mimeExt !== 'INVALID_HTML') {
        filename = replaceFileExtension(filename, mimeExt);
      }
    } else if (blobRes && blobRes.canFallback === false) {
      console.warn(`[IG Downloader] Medya indirilemedi (${blobRes.error}): ${filename}`);
      return {
        success: false,
        error: blobRes.error || 'SERVER_FAILED',
        retryable: Boolean(blobRes.retryable),
        mediaId: canonicalId || mediaId
      };
    }
  }

  try {
    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download({
        url: downloadUrl,
        filename: filename,
        conflictAction: 'overwrite'
      }, (id) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (typeof id !== 'number') {
          reject(new Error('İndirme başlatılamadı'));
        } else {
          resolve(id);
        }
      });
    });

    // Gerçek tamamlanma sonucunu bekle (403/süresi dolmuş URL'leri asla başarılı sayma!)
    const outcome = await waitForDownloadCompletion(downloadId);

    if (!outcome.success) {
      console.warn(`[IG Downloader] İndirme tamamlanamadı (${outcome.error}): ${filename}`);
      return {
        success: false,
        error: outcome.error,
        retryable: Boolean(outcome.retryable),
        mediaId: canonicalId || mediaId
      };
    }

    // Standart Mod'da başka bir eklentinin klasör yolunu ezip ezmediğini kontrol et
    await checkStandardModePathConflict(downloadId, filename);

    await saveToHistory(historyOwner, mediaId, normIndex, shortcode);
    await recordRecentCompleted({
      username: safeUsername,
      filename,
      downloadMode: 'standard',
      downloadId,
      mediaType: type || (extension === 'mp4' ? 'video' : 'image')
    });
    // Otomatik yedekleme sayacını artır (engellemeden arka planda çalışır)
    recordDownloadForAutoBackup();
    diagMetrics.downloadsOk++;
    console.log(`[IG Downloader] İndirme tamamlandı: ${filename} (ID: ${downloadId})`);
    return { success: true, skipped: false, mediaId: canonicalId || mediaId };
  } catch (error) {
    diagMetrics.downloadsErr++;
    logDiag('error', 'download', 'standard_download_error', { user: safeUsername, error: error.message });
    console.error(`[IG Downloader] İndirme hatası: ${error.message}`);
    return { success: false, error: error.message, retryable: true };
  } finally {
    if (createdBlobUrl) {
      revokeBlobViaOffscreen(createdBlobUrl);
    }
  }
}

async function checkHistory(username, mediaId, index) {
  return new Promise((resolve) => {
    const rawUser = String(username || '');
    const lowerUser = rawUser.toLowerCase();
    const safeKey = storageKeyForHistoryUser(lowerUser);
    const keys = Array.from(new Set([safeKey, lowerUser, rawUser].filter(Boolean)));
    chrome.storage.local.get(keys, (result) => {
      const normIndex = (index !== undefined && index !== null) ? index : 0;
      const canonId = canonicalMediaId(mediaId);
      const canonKey = `${canonId}_${normIndex}`;
      const rawKey = `${mediaId}_${normIndex}`;

      for (const k of keys) {
        if (NON_HISTORY_STORAGE_KEYS.has(k)) continue;
        const history = result[k];
        if (!history || typeof history !== 'object' || Array.isArray(history)) continue;
        // Geriye dönük uyumluluk: hem büyük/küçük harfli eski anahtarlar hem index'siz eski kayıtlar tanınır
        const legacyMatch = normIndex === 0 && Boolean(history[canonId] || history[String(mediaId)]);
        if (history[canonKey] || history[rawKey] || legacyMatch) {
          resolve(true);
          return;
        }
      }
      resolve(false);
    });
  });
}

async function saveToHistory(username, mediaId, index, shortcode) {
  return withStorageLock('history', () => new Promise((resolve) => {
    const lowerUser = String(username || 'instagram_user').toLowerCase();
    const historyKey = storageKeyForHistoryUser(lowerUser);
    const shortcodeKey = `ig_dl_history_shortcodes_${lowerUser}`;
    chrome.storage.local.get([historyKey, shortcodeKey, PROFILE_LAST_DOWNLOAD_KEY], (result) => {
      const history = (result[historyKey] && typeof result[historyKey] === 'object' && !Array.isArray(result[historyKey]))
        ? { ...result[historyKey] }
        : {};
      const normIndex = (index !== undefined && index !== null) ? index : 0;
      const canonKey = `${canonicalMediaId(mediaId) || mediaId}_${normIndex}`;
      history[canonKey] = true;

      const shortcodes = Array.isArray(result[shortcodeKey]) ? [...result[shortcodeKey]] : [];
      if (shortcode && !shortcodes.includes(shortcode)) {
        shortcodes.push(shortcode);
      }

      const lastMap = (result[PROFILE_LAST_DOWNLOAD_KEY] && typeof result[PROFILE_LAST_DOWNLOAD_KEY] === 'object')
        ? { ...result[PROFILE_LAST_DOWNLOAD_KEY] }
        : {};
      lastMap[lowerUser] = Date.now();

      chrome.storage.local.set({
        [historyKey]: history,
        [shortcodeKey]: shortcodes,
        [PROFILE_LAST_DOWNLOAD_KEY]: lastMap
      }, () => {
        resolve();
      });
    });
  }));
}

// =========================================================================
// JSON GEÇMİŞ YEDEKLEME, OTOMATİK YEDEKLEME VE GERİ YÜKLEME
// =========================================================================

let isExportingBackup = false;

function extractHistorySnapshot(allItems) {
  const history = {};
  const shortcodes = {};
  let itemsCount = 0;
  let shortcodesCount = 0;

  for (const [key, value] of Object.entries(allItems || {})) {
    if (NON_HISTORY_STORAGE_KEYS.has(key)) continue;

    if (key.startsWith('ig_dl_history_shortcodes_')) {
      const user = key.slice('ig_dl_history_shortcodes_'.length);
      if (user && Array.isArray(value) && value.length > 0) {
        const cleanCodes = [...new Set(value.filter((c) => typeof c === 'string' && c.length > 0))];
        if (cleanCodes.length > 0) {
          shortcodes[user] = cleanCodes;
          shortcodesCount += cleanCodes.length;
        }
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const uname = userFromHistoryStorageKey(key);
      if (!uname || FORBIDDEN_OBJ_KEYS.has(uname)) continue;
      const cleanMap = history[uname] ? { ...history[uname] } : {};
      for (const [entryKey, flag] of Object.entries(value)) {
        if (flag && !FORBIDDEN_OBJ_KEYS.has(entryKey) && !cleanMap[entryKey]) {
          cleanMap[entryKey] = true;
          itemsCount++;
        }
      }
      if (Object.keys(cleanMap).length > 0) {
        history[uname] = cleanMap;
      }
    }
  }

  const checkpoints = (allItems && allItems[CHECKPOINTS_STORAGE_KEY] && typeof allItems[CHECKPOINTS_STORAGE_KEY] === 'object')
    ? allItems[CHECKPOINTS_STORAGE_KEY]
    : {};

  const usersSet = new Set([...Object.keys(history), ...Object.keys(shortcodes)]);
  return {
    app: 'IG Downloader Pro',
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    stats: {
      users: usersSet.size,
      items: itemsCount,
      shortcodes: shortcodesCount
    },
    history,
    shortcodes,
    checkpoints
  };
}

function getHistoryStats() {
  return new Promise((resolve) => {
    chrome.storage.local.get(null, (allItems) => {
      const snap = extractHistorySnapshot(allItems);
      resolve({
        success: true,
        usersCount: snap.stats.users,
        itemsCount: snap.stats.items,
        shortcodesCount: snap.stats.shortcodes
      });
    });
  });
}

function getDownloadedProfilesList() {
  return new Promise((resolve) => {
    chrome.storage.local.get(null, (allItems) => {
      const snap = extractHistorySnapshot(allItems);
      const countByUser = new Map();

      for (const [uname, map] of Object.entries(snap.history || {})) {
        const key = String(uname || '').toLowerCase();
        if (!key) continue;
        const c = map && typeof map === 'object' ? Object.keys(map).length : 0;
        countByUser.set(key, (countByUser.get(key) || 0) + c);
      }
      for (const [uname, codes] of Object.entries(snap.shortcodes || {})) {
        const key = String(uname || '').toLowerCase();
        if (!key || countByUser.has(key)) continue;
        countByUser.set(key, Array.isArray(codes) ? codes.length : 0);
      }

      const cps = snap.checkpoints || {};
      const lastMap = (allItems && allItems[PROFILE_LAST_DOWNLOAD_KEY] && typeof allItems[PROFILE_LAST_DOWNLOAD_KEY] === 'object')
        ? allItems[PROFILE_LAST_DOWNLOAD_KEY]
        : {};
      const profiles = Array.from(countByUser.entries())
        .filter(([, count]) => count > 0)
        .map(([username, count]) => ({
          username,
          count,
          completed: Boolean(cps[username] && cps[username].completed === true),
          lastAt: Number(lastMap[username] || (cps[username] && cps[username].updatedAt) || 0)
        }))
        .sort((a, b) => (b.count - a.count) || a.username.localeCompare(b.username));

      resolve({
        success: true,
        profiles,
        totalProfiles: profiles.length
      });
    });
  });
}

async function scanDirectFolderIntoHistory() {
  const modeCfg = await getDownloadModeSettings();
  if (modeCfg.downloadMode !== 'direct_folder') {
    return { success: false, error: bgT('Folder scan only works in Direct Folder Write mode.', 'Klasör tarama yalnızca Doğrudan Klasöre Yaz modunda çalışır.') };
  }

  const scanRes = await scanDirectFolderMediaHistory({ configuredDownloadFolder: 'Instagram_Downloader' });
  if (!scanRes || !scanRes.ok) {
    return { success: false, error: (scanRes && scanRes.error) || bgT('Could not scan folder.', 'Klasör taranamadı.') };
  }

  const scannedUsers = scanRes.users || {};
  const userKeys = Object.keys(scannedUsers);
  if (userKeys.length === 0) {
    return { success: true, addedProfiles: 0, addedItems: 0, scannedProfiles: 0, scannedFiles: 0 };
  }

  return withStorageLock('history', () => new Promise((resolve) => {
    const safeKeys = Array.from(new Set(userKeys.map((u) => storageKeyForHistoryUser(u))));
    chrome.storage.local.get(safeKeys, (existing) => {
      const updates = {};
      let addedProfiles = 0;
      let addedItems = 0;

      for (const uname of userKeys) {
        const safeKey = storageKeyForHistoryUser(uname);
        const prevMap = (existing && existing[safeKey] && typeof existing[safeKey] === 'object' && !Array.isArray(existing[safeKey]))
          ? { ...existing[safeKey] }
          : {};
        const hadBefore = Object.keys(prevMap).length > 0;
        let userAdded = 0;

        for (const mediaKey of scannedUsers[uname]) {
          if (!prevMap[mediaKey]) {
            prevMap[mediaKey] = true;
            userAdded++;
          }
        }

        if (userAdded > 0) {
          updates[safeKey] = prevMap;
          addedItems += userAdded;
          if (!hadBefore) addedProfiles++;
        }
      }

      if (Object.keys(updates).length === 0) {
        resolve({
          success: true,
          addedProfiles: 0,
          addedItems: 0,
          scannedProfiles: scanRes.totalProfiles,
          scannedFiles: scanRes.totalFiles
        });
        return;
      }

      chrome.storage.local.set(updates, () => {
        resolve({
          success: true,
          addedProfiles,
          addedItems,
          scannedProfiles: scanRes.totalProfiles,
          scannedFiles: scanRes.totalFiles
        });
      });
    });
  }));
}

function deleteProfileHistory(username) {
  return withStorageLock('history', () => new Promise((resolve) => {
    const target = String(username || '').trim().toLowerCase();
    if (!target) {
      resolve({ success: false, error: bgT('Invalid username.', 'Geçersiz kullanıcı adı.') });
      return;
    }

    chrome.storage.local.get(null, (allItems) => {
      const keysToRemove = [];
      for (const key of Object.keys(allItems || {})) {
        if (NON_HISTORY_STORAGE_KEYS.has(key)) continue;
        const lower = key.toLowerCase();
        if (lower === target || lower === `${HISTORY_KEY_PREFIX}${target}` || lower === `ig_dl_history_shortcodes_${target}`) {
          keysToRemove.push(key);
        }
      }

      const cps = (allItems && allItems[CHECKPOINTS_STORAGE_KEY] && typeof allItems[CHECKPOINTS_STORAGE_KEY] === 'object')
        ? { ...allItems[CHECKPOINTS_STORAGE_KEY] }
        : null;

      let checkpointsChanged = false;
      if (cps) {
        for (const cpKey of Object.keys(cps)) {
          const lowerCp = cpKey.toLowerCase();
          if (lowerCp === target || lowerCp.startsWith(`${target}__`) || lowerCp.startsWith(`saved:${target}:`)) {
            delete cps[cpKey];
            checkpointsChanged = true;
          }
        }
      }

      const lastMap = (allItems && allItems[PROFILE_LAST_DOWNLOAD_KEY] && typeof allItems[PROFILE_LAST_DOWNLOAD_KEY] === 'object')
        ? { ...allItems[PROFILE_LAST_DOWNLOAD_KEY] }
        : null;
      let lastMapChanged = false;
      if (lastMap && Object.prototype.hasOwnProperty.call(lastMap, target)) {
        delete lastMap[target];
        lastMapChanged = true;
      }

      const finalize = () => {
        const patch = {};
        if (checkpointsChanged && cps) patch[CHECKPOINTS_STORAGE_KEY] = cps;
        if (lastMapChanged && lastMap) patch[PROFILE_LAST_DOWNLOAD_KEY] = lastMap;
        if (Object.keys(patch).length > 0) {
          chrome.storage.local.set(patch, () => {
            resolve({ success: true, username: target });
          });
        } else {
          resolve({ success: true, username: target });
        }
      };

      if (keysToRemove.length > 0) {
        chrome.storage.local.remove(keysToRemove, finalize);
      } else {
        finalize();
      }
    });
  }));
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function formatBackupTimestamp(dateObj = new Date()) {
  const d = dateObj instanceof Date ? dateObj : new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

function getDayStamp(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function parseBackupStatsFromJson(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.stats && typeof parsed.stats === 'object') {
      return {
        items: Number(parsed.stats.items) || 0,
        shortcodes: Number(parsed.stats.shortcodes) || 0,
        users: Number(parsed.stats.users) || 0
      };
    }
    const items = Object.values(parsed.history || {}).reduce((acc, m) => acc + (m && typeof m === 'object' ? Object.keys(m).length : 0), 0);
    const shortcodes = Object.values(parsed.shortcodes || {}).reduce((acc, a) => acc + (Array.isArray(a) ? a.length : 0), 0);
    const users = new Set([...Object.keys(parsed.history || {}), ...Object.keys(parsed.shortcodes || {})]).size;
    return { items, shortcodes, users };
  } catch {
    return null;
  }
}

async function exportHistoryToJsonFile({ silent = false, allowEmpty = false, forceShrink = false } = {}) {
  if (isExportingBackup) {
    return { success: false, error: 'Yedekleme zaten devam ediyor' };
  }
  isExportingBackup = true;

  try {
    const allItems = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
    const snapshot = extractHistorySnapshot(allItems);

    if (silent && !allowEmpty && snapshot.stats.items === 0 && snapshot.stats.shortcodes === 0) {
      return { success: true, skipped: true, stats: snapshot.stats };
    }

    const modeCfg = await getDownloadModeSettings();
    const storedLastStats = (allItems && allItems[LAST_BACKUP_STATS_KEY] && typeof allItems[LAST_BACKUP_STATS_KEY] === 'object')
      ? allItems[LAST_BACKUP_STATS_KEY]
      : null;

    let prevText = null;
    let prevLastModified = 0;
    let prevStats = storedLastStats
      ? {
          items: Number(storedLastStats.items) || 0,
          shortcodes: Number(storedLastStats.shortcodes) || 0,
          users: Number(storedLastStats.users) || 0
        }
      : { items: 0, shortcodes: 0, users: 0 };

    if (modeCfg.downloadMode === 'direct_folder') {
      const existing = await readTextFromDirectFolder(BACKUP_FILENAME, {
        configuredDownloadFolder: 'Instagram_Downloader'
      });
      if (existing && existing.ok && existing.text) {
        prevText = existing.text;
        prevLastModified = existing.lastModified || 0;
        const diskStats = parseBackupStatsFromJson(existing.text);
        if (diskStats) {
          prevStats = diskStats;
        }
      }
    }

    const oldTotal = (prevStats.items || 0) + (prevStats.shortcodes || 0);
    const newTotal = (snapshot.stats.items || 0) + (snapshot.stats.shortcodes || 0);
    const isShrinking = oldTotal > 0 && newTotal < oldTotal;

    if (isShrinking) {
      if (silent) {
        console.warn(`[IG Downloader] Otomatik yedekleme atlandı (küçülme koruması: mevcut ${prevStats.items} -> yeni ${snapshot.stats.items}).`);
        return {
          success: true,
          skipped: true,
          reason: 'shrink_protected',
          oldItems: prevStats.items,
          newItems: snapshot.stats.items,
          stats: snapshot.stats
        };
      }
      if (!forceShrink) {
        return {
          success: false,
          needsConfirm: true,
          oldItems: prevStats.items,
          newItems: snapshot.stats.items,
          oldUsers: prevStats.users,
          newUsers: snapshot.stats.users,
          hasDirectArchive: modeCfg.downloadMode === 'direct_folder' && Boolean(prevText)
        };
      }
    }

    const jsonText = JSON.stringify(snapshot);
    const nextStatsRecord = {
      items: snapshot.stats.items,
      shortcodes: snapshot.stats.shortcodes,
      users: snapshot.stats.users,
      savedAt: Date.now()
    };

    if (modeCfg.downloadMode === 'direct_folder') {
      try {
        let archivedBackupName = null;
        if (prevText) {
          const shouldArchive = isShrinking
            || (prevLastModified > 0 && getDayStamp(prevLastModified) !== getDayStamp(Date.now()))
            || ((snapshot.stats.items - prevStats.items) >= 100);
          if (shouldArchive) {
            const archiveStamp = formatBackupTimestamp(prevLastModified ? new Date(prevLastModified) : new Date());
            const archiveRelPath = `${BACKUP_ARCHIVE_DIR}/_ig_downloader_history_${archiveStamp}.json`;
            try {
              await writeTextToDirectFolder(archiveRelPath, prevText, {
                conflictAction: 'overwrite',
                configuredDownloadFolder: 'Instagram_Downloader'
              });
              await rotateDirectFolderBackups(BACKUP_ARCHIVE_DIR, {
                maxFiles: MAX_BACKUP_ARCHIVES,
                configuredDownloadFolder: 'Instagram_Downloader'
              });
              archivedBackupName = archiveRelPath;
            } catch (archiveErr) {
              console.warn('[IG Downloader] Tarihli yedek arşivi oluşturulamadı:', archiveErr?.message || archiveErr);
            }
          }
        }

        const res = await writeTextToDirectFolder(BACKUP_FILENAME, jsonText, {
          conflictAction: 'overwrite',
          configuredDownloadFolder: 'Instagram_Downloader'
        });
        await new Promise((resolve) => chrome.storage.local.set({
          [UNSAVED_BACKUP_KEY]: 0,
          [LAST_BACKUP_STATS_KEY]: nextStatsRecord
        }, resolve));
        const writtenName = (res && res.writtenPath) || BACKUP_FILENAME;
        diagMetrics.backupsSaved++;
        logDiag('info', 'backup', 'backup_saved_direct', { items: snapshot.stats.items, users: snapshot.stats.users, archived: Boolean(archivedBackupName) });
        console.log(`[IG Downloader] Geçmiş yedeği doğrudan klasöre kaydedildi: ${writtenName} (${snapshot.stats.items} medya)`);
        return { success: true, filename: writtenName, archivedBackupName, stats: snapshot.stats };
      } catch (err) {
        if (err && err.folderErrorCode) {
          directFolderState = {
            status: err.folderErrorCode,
            folderName: directFolderState.folderName || modeCfg.directFolderName || null,
            checkedAt: Date.now()
          };
          updateExtensionBadge();
          notifyDirectFolderIssue(err.folderErrorCode, directFolderState.folderName);
          return { success: false, error: bgT('Target folder is unavailable or permission needs renewal', 'Hedef klasör erişilemiyor veya izin yenilenmeli') };
        }
        throw err;
      }
    }

    const dataUrl = `data:application/json;base64,${utf8ToBase64(jsonText)}`;

    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download({
        url: dataUrl,
        filename: BACKUP_FILENAME,
        conflictAction: 'overwrite',
        saveAs: false
      }, (id) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (typeof id !== 'number') {
          reject(new Error('Yedek dosyası oluşturulamadı'));
        } else {
          resolve(id);
        }
      });
    });

    const outcome = await waitForDownloadCompletion(downloadId, 20000);

    if (!outcome.success) {
      return { success: false, error: outcome.error || bgT('Could not write backup', 'Yedek yazılamadı') };
    }

    // Otomatik yedeklemede Chrome'un İndirilenler geçmiş çubuğunu kirletmemek için yalnızca listeden gizle (diskteki dosya korunur)
    if (silent && chrome.downloads.erase) {
      chrome.downloads.erase({ id: downloadId }, () => {});
    }

    await new Promise((resolve) => chrome.storage.local.set({
      [UNSAVED_BACKUP_KEY]: 0,
      [LAST_BACKUP_STATS_KEY]: nextStatsRecord
    }, resolve));
    console.log(`[IG Downloader] Geçmiş yedeği kaydedildi: ${BACKUP_FILENAME} (${snapshot.stats.items} medya)`);
    return { success: true, filename: BACKUP_FILENAME, stats: snapshot.stats };
  } catch (err) {
    console.error('[IG Downloader] Yedekleme hatası:', err);
    return { success: false, error: err.message };
  } finally {
    isExportingBackup = false;
  }
}

function recordDownloadForAutoBackup() {
  withStorageLock('auto_backup_counter', () => new Promise((resolve) => {
    chrome.storage.local.get(['autoBackup', UNSAVED_BACKUP_KEY], (res) => {
      const enabled = res.autoBackup !== false; // Varsayılan: AÇIK
      const nextCount = (Number(res[UNSAVED_BACKUP_KEY]) || 0) + 1;
      chrome.storage.local.set({ [UNSAVED_BACKUP_KEY]: nextCount }, () => {
        resolve({ enabled, nextCount });
      });
    });
  })).then(({ enabled, nextCount }) => {
    if (enabled && nextCount >= AUTO_BACKUP_THRESHOLD) {
      exportHistoryToJsonFile({ silent: true });
    }
  }).catch(() => {});
}

async function maybeTriggerAutoBackup({ forceIfUnsaved = false } = {}) {
  const res = await new Promise((resolve) => chrome.storage.local.get(['autoBackup', UNSAVED_BACKUP_KEY], resolve));
  const enabled = res.autoBackup !== false;
  if (!enabled) return { success: true, skipped: true };

  const unsaved = Number(res[UNSAVED_BACKUP_KEY]) || 0;
  if (!forceIfUnsaved && unsaved < AUTO_BACKUP_THRESHOLD) {
    return { success: true, skipped: true };
  }
  if (unsaved === 0) {
    return { success: true, skipped: true };
  }
  return exportHistoryToJsonFile({ silent: true });
}

async function importHistoryFromJson(payload) {
  try {
    if (!payload || typeof payload !== 'object') {
      return { success: false, error: bgT('Invalid JSON file', 'Geçersiz JSON dosyası') };
    }

    const incomingHistory = payload.history;
    const incomingShortcodes = payload.shortcodes;

    if (
      (!incomingHistory || typeof incomingHistory !== 'object' || Array.isArray(incomingHistory)) &&
      (!incomingShortcodes || typeof incomingShortcodes !== 'object' || Array.isArray(incomingShortcodes))
    ) {
      return { success: false, error: bgT('This file is not a valid IG Downloader backup', 'Bu dosya geçerli bir IG Downloader yedeği değil') };
    }

    const existing = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
    const updates = {};
    let itemsAdded = 0;

    if (incomingHistory && typeof incomingHistory === 'object') {
      for (const [username, entries] of Object.entries(incomingHistory)) {
        const cleanUser = userFromHistoryStorageKey(username).trim();
        const normUser = cleanUser.toLowerCase();
        if (!normUser || FORBIDDEN_OBJ_KEYS.has(normUser) || normUser.startsWith('ig_dl_history_shortcodes_')) continue;
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;

        const targetKey = storageKeyForHistoryUser(normUser);
        const existingBase = {
          ...(existing[targetKey] && typeof existing[targetKey] === 'object' ? existing[targetKey] : {}),
          ...(existing[normUser] && !NON_HISTORY_STORAGE_KEYS.has(normUser) && typeof existing[normUser] === 'object' ? existing[normUser] : {}),
          ...(existing[username] && !NON_HISTORY_STORAGE_KEYS.has(username) && typeof existing[username] === 'object' ? existing[username] : {}),
          ...(updates[targetKey] || {})
        };
        for (const [mediaKey, flag] of Object.entries(entries)) {
          if (flag && !FORBIDDEN_OBJ_KEYS.has(mediaKey) && !existingBase[mediaKey]) {
            existingBase[mediaKey] = true;
            itemsAdded++;
          }
        }
        updates[targetKey] = existingBase;
      }
    }

    if (incomingShortcodes && typeof incomingShortcodes === 'object') {
      for (const [username, codes] of Object.entries(incomingShortcodes)) {
        if (!username || !Array.isArray(codes)) continue;
        const normUser = username.toLowerCase();
        const scKey = `ig_dl_history_shortcodes_${normUser}`;
        const rawKey = `ig_dl_history_shortcodes_${username}`;
        const prevCodes = [
          ...(Array.isArray(existing[scKey]) ? existing[scKey] : []),
          ...(Array.isArray(existing[rawKey]) ? existing[rawKey] : []),
          ...(Array.isArray(updates[scKey]) ? updates[scKey] : [])
        ];
        const codeSet = new Set(prevCodes);
        for (const code of codes) {
          if (typeof code === 'string' && code.length > 0) codeSet.add(code);
        }
        updates[scKey] = Array.from(codeSet);
      }
    }

    // Yedekteki profil devam imleçlerini (checkpoints) mevcutlarla birleştir (daha güncel olan kazanır)
    const incomingCheckpoints = payload.checkpoints;
    if (incomingCheckpoints && typeof incomingCheckpoints === 'object' && !Array.isArray(incomingCheckpoints)) {
      const prevCps = (existing[CHECKPOINTS_STORAGE_KEY] && typeof existing[CHECKPOINTS_STORAGE_KEY] === 'object')
        ? { ...existing[CHECKPOINTS_STORAGE_KEY] }
        : {};
      for (const [uname, cp] of Object.entries(incomingCheckpoints)) {
        if (!uname || !cp || typeof cp !== 'object') continue;
        const key = uname.toLowerCase();
        const cur = prevCps[key];
        if (!cur || (Number(cp.updatedAt) || 0) >= (Number(cur.updatedAt) || 0)) {
          prevCps[key] = cp;
        }
      }
      updates[CHECKPOINTS_STORAGE_KEY] = prevCps;
    }

    if (Object.keys(updates).length > 0) {
      await new Promise((resolve) => chrome.storage.local.set(updates, resolve));
    }

    const stats = await getHistoryStats();
    return {
      success: true,
      itemsAdded,
      usersCount: stats.usersCount,
      totalItems: stats.itemsCount
    };
  } catch (err) {
    console.error('[IG Downloader] İçe aktarma hatası:', err);
    return { success: false, error: err.message };
  }
}


// =========================================================================
// ARKA PLAN PROFİL TOPLU İNDİRİCİ & ANTI-BOT / HIZ SINIRI KORUMA KALKANI
// Başka sekmeye geçilse veya Chrome simge durumuna alınsa bile kesintisiz çalışır
// =========================================================================

const BULK_KEEPALIVE_ALARM = 'ig_dl_bulk_keepalive';
const BULK_MAX_CONSECUTIVE_SKIPS = 12;

let bulkJobRunSeq = 0;
let bulkStartLock = false;

let bulkJob = {
  runId: 0,
  active: false,
  abortRequested: false,
  username: null,
  userId: null,
  tabId: null,
  phase: 'idle', // 'starting' | 'posts' | 'reels' | 'break' | 'cooldown' | 'done' | 'stopped' | 'error'
  statusText: '',
  downloadedCount: 0,
  skippedCount: 0,
  errorCount: 0,
  pagesFetched: 0,
  consecutiveSkips: 0,
  rateLimitHits: 0,
  downloadedSinceBreak: 0,
  nextBreakAt: 45,
  stopReason: null,
  startedAt: 0
};

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm) return;
    if (alarm.name === BULK_KEEPALIVE_ALARM) {
      if (!bulkJob.active) {
        // Service Worker beklenmedik şekilde yeniden başladıysa yarım kalan aktif oturumu kaldığı yerden otomatik kurtar!
        tryRecoverInterruptedBulkSession().then((recovered) => {
          if (!recovered && !bulkJob.active) {
            chrome.alarms.clear(BULK_KEEPALIVE_ALARM, () => {});
          }
        }).catch(() => {
          chrome.alarms.clear(BULK_KEEPALIVE_ALARM, () => {});
        });
      }
    } else if (alarm.name === FOLDER_HEALTH_ALARM) {
      checkDirectFolderHealth({ notify: true }).catch(() => {});
    }
  });
}

function saveActiveBulkSession(sessionData) {
  if (!sessionData) return;
  chrome.storage.local.set({
    [ACTIVE_BULK_SESSION_KEY]: {
      ...sessionData,
      updatedAt: Date.now()
    }
  });
}

function clearActiveBulkSession() {
  chrome.storage.local.remove([ACTIVE_BULK_SESSION_KEY]);
}

async function tryRecoverInterruptedBulkSession() {
  if (bulkJob.active) return false;
  const res = await new Promise((resolve) => chrome.storage.local.get([ACTIVE_BULK_SESSION_KEY], resolve));
  const saved = res && res[ACTIVE_BULK_SESSION_KEY];
  if (!saved || saved.paused) return false;
  // 4 saatten eski oturumu otomatik başlatma (kullanıcı muhtemelen PC'yi kapatmıştı)
  if (Date.now() - (Number(saved.updatedAt) || 0) > 4 * 60 * 60 * 1000) {
    clearActiveBulkSession();
    return false;
  }
  console.log(`[IG Downloader] Service Worker yeniden başladı — @${saved.username} indirmesi kaldığı yerden otomatik kurtarılıyor...`);
  const started = await startBackgroundProfileDownload(saved, saved.tabId || null);
  return Boolean(started && started.started);
}

function startBulkKeepAlive() {
  try {
    if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(BULK_KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    }
  } catch (_) {}
  // Offscreen Document 20 sn kalp atışı: Chrome MV3 Service Worker'ı simge durumundayken bile asla uykuya almaz!
  ensureOffscreenDocument().then((ready) => {
    if (!ready) return;
    chrome.runtime.sendMessage({ target: 'offscreen', action: 'START_KEEPALIVE' }, () => {
      void chrome.runtime.lastError;
    });
  }).catch(() => {});
}

function stopBulkKeepAlive() {
  try {
    if (chrome.alarms && chrome.alarms.clear) {
      chrome.alarms.clear(BULK_KEEPALIVE_ALARM, () => {});
    }
  } catch (_) {}
  try {
    chrome.runtime.sendMessage({ target: 'offscreen', action: 'STOP_KEEPALIVE' }, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
}

let bulkQueue = [];

function persistBulkQueue() {
  try {
    chrome.storage.local.set({ [BULK_QUEUE_STORAGE_KEY]: bulkQueue });
  } catch (_) {}
}

async function restoreBulkQueue() {
  try {
    const res = await new Promise((resolve) => chrome.storage.local.get([BULK_QUEUE_STORAGE_KEY], resolve));
    const saved = res && res[BULK_QUEUE_STORAGE_KEY];
    if (Array.isArray(saved) && saved.length > 0 && bulkQueue.length === 0) {
      bulkQueue = saved.filter((q) => q && q.request && q.checkpointKey);
      broadcastBulkStatus();
    }
  } catch (_) {}
}

async function getBulkSpeedMultiplier() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['bulkSpeedProfile'], (res) => {
      const profile = res && res.bulkSpeedProfile;
      if (profile === 'fast') resolve(0.55);
      else if (profile === 'safe') resolve(1.75);
      else resolve(1.0);
    });
  });
}

async function scaledHumanDelay(minMs, maxMs, runId = bulkJob.runId) {
  const mult = await getBulkSpeedMultiplier();
  return humanDelay(Math.round(minMs * mult), Math.round(maxMs * mult), runId);
}

function notifyBulkJobCompleted({ label, downloadedCount, skippedCount, errorCount, nextLabel }) {
  try {
    if (!chrome.notifications || !chrome.notifications.create) return;
    const parts = [];
    if (downloadedCount > 0) parts.push(bgT(`${downloadedCount} new downloaded`, `${downloadedCount} yeni indirildi`));
    if (skippedCount > 0) parts.push(bgT(`${skippedCount} already exist`, `${skippedCount} zaten mevcut`));
    if (errorCount > 0) parts.push(bgT(`${errorCount} errors`, `${errorCount} hata`));
    const summary = parts.length > 0 ? parts.join(' · ') : bgT('No new posts found', 'Yeni gönderi bulunmadı');
    const nextHint = nextLabel ? bgT(`\nStarting next: ${nextLabel}`, `\nSıradaki başlatılıyor: ${nextLabel}`) : '';
    chrome.notifications.create(`ig_dl_bulk_done_${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: bgT(`IG Downloader Pro · ${label} completed`, `IG Downloader Pro · ${label} tamamlandı`),
      message: `${summary}${nextHint}`,
      priority: 1
    }, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
}

let domBulkMirror = {
  active: false,
  paused: false,
  tabId: null,
  mode: 'profile',
  username: null,
  collectionName: null,
  checkpointKey: null,
  phase: 'idle',
  statusText: '',
  downloadedCount: 0,
  skippedCount: 0,
  errorCount: 0,
  updatedAt: 0
};

function resetDomBulkMirror() {
  domBulkMirror = {
    active: false,
    paused: false,
    tabId: null,
    mode: 'profile',
    username: null,
    collectionName: null,
    checkpointKey: null,
    phase: 'idle',
    statusText: '',
    downloadedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    updatedAt: 0
  };
}

function notifySidePanelBulkRefresh(statusSnapshot = null) {
  try {
    chrome.runtime.sendMessage(
      { action: 'PANEL_BULK_REFRESH', status: statusSnapshot || getPublicBulkStatus() },
      () => { void chrome.runtime.lastError; }
    );
  } catch (_) {}
}

function getPublicBulkStatus() {
  const mappedQueue = bulkQueue.map((q) => ({
    username: q.ownerUsername,
    label: q.label,
    checkpointKey: q.checkpointKey
  }));

  if (!bulkJob.active && domBulkMirror.active) {
    return {
      active: true,
      source: 'dom',
      paused: Boolean(domBulkMirror.paused),
      mode: domBulkMirror.mode || 'profile',
      username: domBulkMirror.username,
      collectionName: domBulkMirror.collectionName || null,
      checkpointKey: domBulkMirror.checkpointKey || null,
      tabId: domBulkMirror.tabId || null,
      phase: domBulkMirror.paused ? 'paused' : (domBulkMirror.phase || 'posts'),
      statusText: domBulkMirror.statusText,
      downloadedCount: domBulkMirror.downloadedCount || 0,
      skippedCount: domBulkMirror.skippedCount || 0,
      errorCount: domBulkMirror.errorCount || 0,
      pagesFetched: 0,
      stopReason: null,
      queue: mappedQueue,
      queueLength: bulkQueue.length
    };
  }

  return {
    active: bulkJob.active,
    source: 'bg',
    paused: Boolean(bulkJob.paused),
    mode: bulkJob.mode || 'profile',
    username: bulkJob.username,
    collectionName: bulkJob.collectionName || null,
    checkpointKey: bulkJob.checkpointKey || null,
    tabId: bulkJob.tabId || null,
    phase: bulkJob.phase,
    statusText: bulkJob.statusText,
    downloadedCount: bulkJob.downloadedCount,
    skippedCount: bulkJob.skippedCount,
    errorCount: bulkJob.errorCount,
    pagesFetched: bulkJob.pagesFetched,
    stopReason: bulkJob.stopReason,
    queue: mappedQueue,
    queueLength: bulkQueue.length
  };
}

function broadcastBulkStatus() {
  const snapshot = getPublicBulkStatus();
  notifySidePanelBulkRefresh(snapshot);
  // Açık Instagram sekmelerine canlı durum gönder
  try {
    chrome.tabs.query({ url: '*://*.instagram.com/*' }, (tabs) => {
      if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, { action: 'BULK_STATUS_UPDATE', status: snapshot }, () => {
          void chrome.runtime.lastError;
        });
      }
    });
  } catch (_) {}
}

async function clearUserHistory(rawUsername) {
  const lowerUser = String(rawUsername || '').trim().toLowerCase();
  if (!lowerUser) return { success: false, error: bgT('Username is missing', 'Kullanıcı adı eksik') };

  // Bu profil için aktif veya duraklatılmış bir arka plan / DOM indirmesi varsa önce iptal et
  if (
    (bulkJob.active &&
      ((bulkJob.username && bulkJob.username.toLowerCase() === lowerUser) ||
        (bulkJob.savedByUsername && bulkJob.savedByUsername.toLowerCase() === lowerUser))) ||
    (domBulkMirror.active && domBulkMirror.username && domBulkMirror.username.toLowerCase() === lowerUser)
  ) {
    await stopBackgroundProfileDownload();
  }

  // Büyük/küçük harf farkı ve h: öneki dahil bu profile ait tüm kayıtları temizle
  const removedKeys = await withStorageLock('history', async () => {
    const allItems = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
    const targetShortcodeKey = `ig_dl_history_shortcodes_${lowerUser}`;
    const prefixedKey = `${HISTORY_KEY_PREFIX}${lowerUser}`;
    const keysToRemove = Object.keys(allItems || {}).filter((k) => {
      if (NON_HISTORY_STORAGE_KEYS.has(k)) return false;
      const lk = k.toLowerCase();
      return lk === lowerUser || lk === prefixedKey || lk === targetShortcodeKey;
    });

    if (keysToRemove.length > 0) {
      await new Promise((resolve) => chrome.storage.local.remove(keysToRemove, resolve));
    }

    const lastMap = (allItems && allItems[PROFILE_LAST_DOWNLOAD_KEY] && typeof allItems[PROFILE_LAST_DOWNLOAD_KEY] === 'object')
      ? { ...allItems[PROFILE_LAST_DOWNLOAD_KEY] }
      : null;
    if (lastMap && Object.prototype.hasOwnProperty.call(lastMap, lowerUser)) {
      delete lastMap[lowerUser];
      await new Promise((resolve) => chrome.storage.local.set({ [PROFILE_LAST_DOWNLOAD_KEY]: lastMap }, resolve));
    }
    return keysToRemove.length;
  });
  await clearProfileCheckpoint(lowerUser);

  // Otomatik JSON yedekleme açıksa diskteki _ig_downloader_history.json dosyasını da senkronize et
  const cfg = await new Promise((resolve) => chrome.storage.local.get(['autoBackup'], resolve));
  if (cfg && cfg.autoBackup !== false) {
    exportHistoryToJsonFile({ silent: true, allowEmpty: true });
  }

  return { success: true, removedKeys };
}

async function clearAllHistory() {
  // Aktif bir arka plan veya DOM toplu indirmesi varsa önce güvenli şekilde durdur
  if (bulkJob.active || domBulkMirror.active) {
    await stopBackgroundProfileDownload();
  }

  const preservedSettingsKeys = new Set([
    'carouselMode',
    'theme',
    'language',
    'autoBackup',
    'allowRedownload',
    'downloadMode',
    'directFolderName',
    'bulkSpeedProfile',
    'devModeEnabled',
    UPDATE_CACHE_KEY,
    WHATS_NEW_KEY,
    SUPPORT_REMINDER_KEY
  ]);
  const removedKeys = await withStorageLock('history', async () => {
    const allItems = await new Promise((resolve) => chrome.storage.local.get(null, resolve));
    const keysToRemove = Object.keys(allItems || {}).filter((k) => !preservedSettingsKeys.has(k));

    if (keysToRemove.length > 0) {
      await new Promise((resolve) => chrome.storage.local.remove(keysToRemove, resolve));
    }
    return keysToRemove.length;
  });

  // Otomatik JSON yedekleme açıksa diskteki _ig_downloader_history.json dosyasını da sıfırla
  const cfg = await new Promise((resolve) => chrome.storage.local.get(['autoBackup'], resolve));
  if (cfg && cfg.autoBackup !== false) {
    exportHistoryToJsonFile({ silent: true, allowEmpty: true });
  }

  return { success: true, removedKeys };
}

// İnsansı üçgensel (pseudo-Gaussian) rastgele bekleme; durdurma isteğinde anında kesilir, duraklatmada donar
async function humanDelay(minMs, maxMs, runId = bulkJob.runId) {
  const rand = (Math.random() + Math.random()) / 2;
  const totalMs = Math.round(minMs + rand * (maxMs - minMs));
  const stepMs = 300;
  let elapsed = 0;
  while (elapsed < totalMs) {
    if (bulkJob.runId !== runId || bulkJob.abortRequested || !bulkJob.active) return false;
    if (bulkJob.paused) {
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    const slice = Math.min(stepMs, totalMs - elapsed);
    await new Promise((r) => setTimeout(r, slice));
    elapsed += slice;
  }
  return bulkJob.runId === runId && !bulkJob.abortRequested && bulkJob.active;
}

function randomInt(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

function buildBgInstagramHeaders(sessionMeta, csrfToken, extra = {}) {
  const headers = {
    'x-ig-app-id': (sessionMeta && sessionMeta.appId) || '936619743392459',
    'x-asbd-id': (sessionMeta && sessionMeta.asbdId) || '129477',
    'x-requested-with': 'XMLHttpRequest',
    ...extra
  };
  if (csrfToken) headers['x-csrftoken'] = csrfToken;
  if (sessionMeta && sessionMeta.lsd) headers['x-fb-lsd'] = sessionMeta.lsd;
  if (sessionMeta && sessionMeta.claim) headers['x-ig-www-claim'] = sessionMeta.claim;
  return headers;
}

function classifyInstagramApiResponse(status, text, parsedJson) {
  const lower = String(text || '').toLowerCase();
  const msg = String(parsedJson?.message || parsedJson?.feedback_message || parsedJson?.error_type || '').toLowerCase();
  const combined = `${lower.slice(0, 600)} ${msg}`;

  if (
    parsedJson?.require_login === true ||
    combined.includes('checkpoint_required') ||
    combined.includes('challenge_required') ||
    combined.includes('feedback_required') ||
    combined.includes('sentry_block') ||
    combined.includes('login_required') ||
    status === 401
  ) {
    return { kind: 'HARD_STOP', reason: bgT('Instagram security/session warning detected', 'Instagram güvenlik/oturum uyarısı algılandı') };
  }

  if (
    status === 429 ||
    combined.includes('please wait a few minutes') ||
    combined.includes('rate limit') ||
    combined.includes('too many requests')
  ) {
    return { kind: 'RATE_LIMIT', reason: bgT('Instagram rate limit (429)', 'Instagram hız sınırı (429)') };
  }

  if (status >= 400 || !parsedJson) {
    return { kind: 'ERROR', reason: `HTTP ${status || 'ERR'}` };
  }

  return { kind: 'OK', reason: null };
}

function parseAndClassifyRawFetch(status, text) {
  let trimmed = (text || '').trim();
  if (trimmed.startsWith('for (;;);')) trimmed = trimmed.slice(9).trim();

  let json = null;
  if (trimmed && !trimmed.startsWith('<')) {
    try {
      json = JSON.parse(trimmed);
    } catch (_) {
      // NDJSON satırı varsa ilk data nesnesini dene
      const lines = trimmed.split(/\r?\n/);
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const obj = JSON.parse(t);
          if (obj?.data || obj?.items || obj?.user) { json = obj; break; }
        } catch (__) {}
      }
    }
  }

  const classification = classifyInstagramApiResponse(status, trimmed, json);
  return { status, json, classification };
}

function tryFetchViaInstagramTab(tabId, url, options, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof tabId !== 'number' || tabId < 0 || typeof url !== 'string' || !url.startsWith('https://www.instagram.com/')) {
      return resolve(null);
    }
    let settled = false;
    const guard = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, Math.max(5000, timeoutMs + 1500));

    try {
      chrome.tabs.sendMessage(
        tabId,
        {
          action: 'IG_TAB_FETCH_JSON',
          url,
          method: (options && options.method) || 'GET',
          headers: (options && options.headers) || {},
          body: options && options.body != null ? String(options.body) : null,
          timeoutMs
        },
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          if (chrome.runtime.lastError || !res || !res.proxied) {
            resolve(null);
            return;
          }
          resolve(res);
        }
      );
    } catch (_) {
      if (!settled) {
        settled = true;
        clearTimeout(guard);
        resolve(null);
      }
    }
  });
}

async function fetchJsonSafely(url, options, timeoutMs = 35000, preferTabId = null) {
  const targetTabId = typeof preferTabId === 'number'
    ? preferTabId
    : (bulkJob && bulkJob.active && typeof bulkJob.tabId === 'number' ? bulkJob.tabId : null);

  if (typeof targetTabId === 'number' && targetTabId >= 0) {
    const proxied = await tryFetchViaInstagramTab(targetTabId, url, options, timeoutMs);
    if (proxied) {
      if (proxied.status === 0) {
        return {
          status: 0,
          json: null,
          classification: { kind: 'ERROR', reason: proxied.error || 'NETWORK_FAILED' }
        };
      }
      return parseAndClassifyRawFetch(proxied.status, proxied.text);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'include', ...options, signal: controller.signal });
    const status = res.status;
    const text = await res.text();
    return parseAndClassifyRawFetch(status, text);
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError';
    return {
      status: 0,
      json: null,
      classification: { kind: 'ERROR', reason: isTimeout ? 'NETWORK_TIMEOUT' : (err && err.message ? err.message : 'NETWORK_FAILED') }
    };
  } finally {
    clearTimeout(timer);
  }
}

function isCroppedCdnUrlBg(url) {
  if (!url || typeof url !== 'string') return false;
  return /\/c\d+\.\d+\.\d+\.\d+a?\//i.test(url) || /[/_](?:s|p)(?:150|240|320|480|640)x(?:150|240|320|480|640)[/_]/i.test(url);
}

function pickBestImageBg(node) {
  const candidates = [];
  if (node?.image_versions2 && Array.isArray(node.image_versions2.candidates)) {
    for (const c of node.image_versions2.candidates) {
      if (c && c.url) candidates.push({ url: c.url, width: Number(c.width) || 0, height: Number(c.height) || 0 });
    }
  }
  if (Array.isArray(node?.display_resources)) {
    for (const r of node.display_resources) {
      if (r && r.src) candidates.push({ url: r.src, width: Number(r.config_width) || 0, height: Number(r.config_height) || 0 });
    }
  }
  if (node?.display_url) {
    candidates.push({
      url: node.display_url,
      width: Number(node.dimensions?.width || node.original_width) || 0,
      height: Number(node.dimensions?.height || node.original_height) || 0
    });
  }
  if (candidates.length === 0) return null;

  const origW = Number(node.original_width || node.dimensions?.width) || 0;
  const origH = Number(node.original_height || node.dimensions?.height) || 0;
  const origRatio = origW > 0 && origH > 0 ? origW / origH : 0;

  candidates.sort((a, b) => {
    const aC = isCroppedCdnUrlBg(a.url) ? 1 : 0;
    const bC = isCroppedCdnUrlBg(b.url) ? 1 : 0;
    if (aC !== bC) return aC - bC;
    if (origRatio > 0) {
      const aR = a.width > 0 && a.height > 0 ? a.width / a.height : 0;
      const bR = b.width > 0 && b.height > 0 ? b.width / b.height : 0;
      const aM = aR > 0 && Math.abs(aR - origRatio) / origRatio < 0.03 ? 1 : 0;
      const bM = bR > 0 && Math.abs(bR - origRatio) / origRatio < 0.03 ? 1 : 0;
      if (aM !== bM) return bM - aM;
    }
    return (b.width * b.height) - (a.width * a.height);
  });
  return candidates[0].url;
}

function pickBestVideoBg(node) {
  if (Array.isArray(node?.video_versions) && node.video_versions.length > 0) {
    const valid = node.video_versions.filter((v) => v && v.url);
    if (valid.length > 0) {
      const withDims = valid.filter((v) => Number(v.width) > 0 && Number(v.height) > 0);
      const pool = withDims.length > 0 ? withDims : valid;
      pool.sort((a, b) => {
        const diff = (Number(b.width || 0) * Number(b.height || 0)) - (Number(a.width || 0) * Number(a.height || 0));
        if (diff !== 0) return diff;
        return (b.type === 101 ? 1 : 0) - (a.type === 101 ? 1 : 0);
      });
      return pool[0].url;
    }
  }
  if (node?.video_url) return node.video_url;
  return null;
}

function parseBgMediaNode(rawNode, fallbackUsername, forceReel = false) {
  const media = rawNode?.media && typeof rawNode.media === 'object' ? rawNode.media : rawNode;
  if (!media || typeof media !== 'object') return [];

  const username = media.user?.username || media.owner?.username || fallbackUsername || 'instagram_user';
  const parentShortcode = media.code || media.shortcode || null;
  const parentMediaId = canonicalMediaId(media.id || media.pk) || parentShortcode;
  const parentIsReel = Boolean(forceReel || media.product_type === 'clips' || media.clips_metadata);

  function parseOne(node, idx, inheritedReel) {
    const isReel = Boolean(inheritedReel || node.product_type === 'clips' || node.clips_metadata);
    const isVideo = Boolean(
      node.is_video ||
      node.media_type === 2 ||
      (Array.isArray(node.video_versions) && node.video_versions.length > 0) ||
      node.video_url ||
      isReel
    );
    const vidUrl = isVideo ? pickBestVideoBg(node) : null;
    const imgUrl = pickBestImageBg(node);
    const url = vidUrl || imgUrl;
    if (!url) return null;

    return {
      url,
      type: vidUrl ? 'video' : (isVideo ? 'video' : 'image'),
      needsVideoFetch: Boolean(isVideo && !vidUrl),
      isReel,
      isStory: false,
      username,
      mediaId: canonicalMediaId(node.id || node.pk) || parentMediaId,
      shortcode: parentShortcode,
      index: idx
    };
  }

  const children = Array.isArray(media.carousel_media) && media.carousel_media.length > 0
    ? media.carousel_media
    : (Array.isArray(media.edge_sidecar_to_children?.edges) && media.edge_sidecar_to_children.edges.length > 0
      ? media.edge_sidecar_to_children.edges.map((e) => e && e.node).filter(Boolean)
      : null);

  if (children) {
    return children.map((c, idx) => parseOne(c, idx, false)).filter(Boolean);
  }
  const single = parseOne(media, 0, parentIsReel);
  return single ? [single] : [];
}

async function resolveProfileMetaBg(username, sessionMeta, csrfToken) {
  const lower = String(username || '').toLowerCase();
  const cachedUid = (sessionMeta?.profileUsers && sessionMeta.profileUsers[lower]) || null;
  const res = await fetchJsonSafely(
    `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
    { method: 'GET', headers: buildBgInstagramHeaders(sessionMeta, csrfToken) },
    20000
  );
  if (res.classification.kind === 'OK' && res.json?.data?.user) {
    const u = res.json.data.user;
    const mediaCount = Number(u.edge_owner_to_timeline_media?.count);
    const isPrivateUnfollowed = Boolean(u.is_private === true && u.followed_by_viewer === false);
    return {
      userId: u.id ? String(u.id) : cachedUid,
      expectedPostsCount: Number.isFinite(mediaCount) && mediaCount >= 0 ? mediaCount : 0,
      isPrivateUnfollowed
    };
  }
  return { userId: cachedUid, expectedPostsCount: 0, isPrivateUnfollowed: false };
}

async function resolveProfileUserIdBg(username, sessionMeta, csrfToken) {
  const lower = String(username || '').toLowerCase();
  if (sessionMeta?.profileUsers && sessionMeta.profileUsers[lower]) {
    return sessionMeta.profileUsers[lower];
  }
  const meta = await resolveProfileMetaBg(username, sessionMeta, csrfToken);
  return meta.userId;
}

async function fetchProfilePostsPageBg(username, cursor, sessionMeta, csrfToken, preferredSource = null) {
  const allowRest = !preferredSource || preferredSource === 'rest';
  const allowGraphql = !preferredSource || preferredSource === 'graphql';
  let lastClassification = { kind: 'ERROR', reason: bgT('Could not fetch page', 'Sayfa alınamadı') };

  if (allowRest) {
    // Katman 1: REST /api/v1/feed/user/{username}/username/?count=12 (tam video_versions & carousel içerir!)
    const restUrl = `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(username)}/username/?count=12${cursor ? `&max_id=${encodeURIComponent(cursor)}` : ''}`;
    const restRes = await fetchJsonSafely(restUrl, {
      method: 'GET',
      headers: buildBgInstagramHeaders(sessionMeta, csrfToken)
    });
    lastClassification = restRes.classification;

    if (restRes.classification.kind === 'HARD_STOP' || restRes.classification.kind === 'RATE_LIMIT') {
      return { classification: restRes.classification, rawNodes: [], hasMore: false, nextCursor: null, source: 'rest' };
    }

    if (restRes.classification.kind === 'OK' && Array.isArray(restRes.json?.items)) {
      const firstUserPk = restRes.json.items[0]?.user?.pk || restRes.json.items[0]?.user?.id || null;
      return {
        classification: restRes.classification,
        rawNodes: restRes.json.items,
        hasMore: Boolean(restRes.json.next_max_id && restRes.json.more_available !== false),
        nextCursor: restRes.json.next_max_id || null,
        discoveredUserId: firstUserPk ? String(firstUserPk) : null,
        source: 'rest'
      };
    }

    // Katman 2: Sayısal userId ile REST /api/v1/feed/user/{userId}/?count=12
    const uid = bulkJob.userId || await resolveProfileUserIdBg(username, sessionMeta, csrfToken);
    if (uid) {
      const uidUrl = `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(uid)}/?count=12${cursor ? `&max_id=${encodeURIComponent(cursor)}` : ''}`;
      const uidRes = await fetchJsonSafely(uidUrl, {
        method: 'GET',
        headers: buildBgInstagramHeaders(sessionMeta, csrfToken)
      });
      lastClassification = uidRes.classification;
      if (uidRes.classification.kind === 'HARD_STOP' || uidRes.classification.kind === 'RATE_LIMIT') {
        return { classification: uidRes.classification, rawNodes: [], hasMore: false, nextCursor: null, source: 'rest' };
      }
      if (uidRes.classification.kind === 'OK' && Array.isArray(uidRes.json?.items)) {
        return {
          classification: uidRes.classification,
          rawNodes: uidRes.json.items,
          hasMore: Boolean(uidRes.json.next_max_id && uidRes.json.more_available !== false),
          nextCursor: uidRes.json.next_max_id || null,
          discoveredUserId: String(uid),
          source: 'rest'
        };
      }
    }
  }

  // Katman 3: Canlı yakalanan PolarisProfilePosts GraphQL doc_id yedeği (yalnızca cursor yoksa veya GraphQL cursor ise!)
  if (allowGraphql && (!cursor || preferredSource === 'graphql')) {
    const gqlDocIds = Array.isArray(sessionMeta?.profilePostsDocIds) ? sessionMeta.profilePostsDocIds : [];
    const gqlEndpoints = ['https://www.instagram.com/graphql/query', 'https://www.instagram.com/api/graphql'];
    for (const docId of gqlDocIds) {
      const vars = JSON.stringify({
        username,
        data: { count: 12, include_reel_media_seen_timestamp: false, include_relationship_info: false, latest_besties_reel_media: false, latest_reel_media: false },
        ...(cursor ? { after: cursor } : {})
      });
      const body = new URLSearchParams();
      body.set('variables', vars);
      body.set('doc_id', docId);
      if (sessionMeta?.lsd) body.set('lsd', sessionMeta.lsd);
      if (sessionMeta?.fbDtsg) body.set('fb_dtsg', sessionMeta.fbDtsg);

      for (const endpoint of gqlEndpoints) {
        const gqlRes = await fetchJsonSafely(endpoint, {
          method: 'POST',
          headers: buildBgInstagramHeaders(sessionMeta, csrfToken, { 'content-type': 'application/x-www-form-urlencoded' }),
          body: body.toString()
        });

        if (gqlRes.classification.kind === 'HARD_STOP' || gqlRes.classification.kind === 'RATE_LIMIT') {
          return { classification: gqlRes.classification, rawNodes: [], hasMore: false, nextCursor: null, source: 'graphql' };
        }

        const conn = gqlRes.json?.data?.xdt_api__v1__feed__user_timeline_graphql_connection;
        if (conn && Array.isArray(conn.edges)) {
          const nodes = conn.edges.map((e) => e && e.node).filter(Boolean);
          const firstUserPk = nodes[0]?.user?.pk || nodes[0]?.user?.id || null;
          return {
            classification: { kind: 'OK', reason: null },
            rawNodes: nodes,
            hasMore: Boolean(conn.page_info?.has_next_page && conn.page_info?.end_cursor),
            nextCursor: conn.page_info?.end_cursor || null,
            discoveredUserId: firstUserPk ? String(firstUserPk) : null,
            source: 'graphql'
          };
        }

        if (gqlRes.status !== 404) break;
      }
    }
  }

  return { classification: lastClassification, rawNodes: [], hasMore: false, nextCursor: null, source: preferredSource || 'rest' };
}

async function fetchProfileReelsPageBg(userId, cursor, sessionMeta, csrfToken) {
  if (!userId) {
    return { classification: { kind: 'ERROR', reason: 'userId yok' }, rawNodes: [], hasMore: false, nextCursor: null };
  }

  const body = new URLSearchParams();
  body.set('target_user_id', String(userId));
  body.set('page_size', '12');
  body.set('include_feed_video', 'true');
  if (cursor) body.set('max_id', String(cursor));

  const res = await fetchJsonSafely('https://www.instagram.com/api/v1/clips/user/', {
    method: 'POST',
    headers: buildBgInstagramHeaders(sessionMeta, csrfToken, { 'content-type': 'application/x-www-form-urlencoded' }),
    body: body.toString()
  });

  if (res.classification.kind === 'HARD_STOP' || res.classification.kind === 'RATE_LIMIT') {
    return { classification: res.classification, rawNodes: [], hasMore: false, nextCursor: null };
  }

  if (res.classification.kind === 'OK' && Array.isArray(res.json?.items)) {
    const paging = res.json.paging_info || {};
    return {
      classification: res.classification,
      rawNodes: res.json.items,
      hasMore: Boolean(paging.max_id && paging.more_available !== false),
      nextCursor: paging.max_id || null
    };
  }

  return { classification: res.classification, rawNodes: [], hasMore: false, nextCursor: null };
}

async function fetchSingleVideoInfoBg(mediaId, sessionMeta, csrfToken) {
  if (!mediaId || !/^\d+$/.test(String(mediaId))) return null;
  const res = await fetchJsonSafely(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
    method: 'GET',
    headers: buildBgInstagramHeaders(sessionMeta, csrfToken)
  });
  if (res.classification.kind === 'OK' && Array.isArray(res.json?.items) && res.json.items[0]) {
    return pickBestVideoBg(res.json.items[0]);
  }
  return null;
}

async function fetchSavedCollectionPageBg(collectionId, cursor, sessionMeta, csrfToken) {
  const query = cursor ? `?max_id=${encodeURIComponent(cursor)}` : '';
  const urls = collectionId
    ? [
        `https://www.instagram.com/api/v1/feed/collection/${encodeURIComponent(collectionId)}/posts/${query}`,
        `https://www.instagram.com/api/v1/feed/collection/${encodeURIComponent(collectionId)}/${query}`
      ]
    : [
        `https://www.instagram.com/api/v1/feed/saved/posts/${query}`
      ];

  let lastRes = null;
  for (const url of urls) {
    const res = await fetchJsonSafely(url, {
      method: 'GET',
      headers: buildBgInstagramHeaders(sessionMeta, csrfToken)
    });
    lastRes = res;

    if (res.classification.kind === 'HARD_STOP' || res.classification.kind === 'RATE_LIMIT') {
      return { classification: res.classification, rawNodes: [], hasMore: false, nextCursor: null, networkOffline: false };
    }
    if (res.status === 0) {
      return { classification: res.classification, rawNodes: [], hasMore: false, nextCursor: null, networkOffline: true };
    }
    if (res.classification.kind === 'OK' && Array.isArray(res.json?.items)) {
      return {
        classification: res.classification,
        rawNodes: res.json.items,
        hasMore: Boolean(res.json.next_max_id && res.json.more_available !== false),
        nextCursor: res.json.next_max_id || null,
        networkOffline: false
      };
    }
    // 404 dışında bir hata aldıysak alternatif URL denemeye gerek yok
    if (res.status !== 404) break;
  }

  return {
    classification: lastRes ? lastRes.classification : { kind: 'ERROR', reason: 'Bilinmeyen hata' },
    rawNodes: [],
    hasMore: false,
    nextCursor: null,
    networkOffline: Boolean(lastRes && lastRes.status === 0)
  };
}

function isNetworkErrorCode(code) {
  if (!code) return false;
  const s = String(code).toUpperCase();
  return (
    s.includes('NETWORK_DISCONNECTED') ||
    s.includes('NETWORK_FAILED') ||
    s.includes('NETWORK_TIMEOUT') ||
    s.includes('ERR_INTERNET_DISCONNECTED') ||
    s.includes('ERR_NETWORK_IO_SUSPENDED') ||
    s.includes('FAILED TO FETCH')
  );
}

async function waitUntilOnlineBg(previousPhase, runId = bulkJob.runId) {
  if (bulkJob.runId !== runId) return false;
  bulkJob.phase = 'offline';
  bulkJob.statusText = bgT('Internet disconnected — waiting for connection...', 'İnternet kesildi — bağlantı bekleniyor...');
  broadcastBulkStatus();

  // Tarayıcı çevrimdışı bildiriyorsa tekrar çevrimiçi olmasını bekle
  let ticks = 0;
  while (bulkJob.runId === runId && bulkJob.active && !bulkJob.abortRequested) {
    const online = (typeof navigator === 'undefined') ? true : (navigator.onLine !== false);
    if (online && ticks > 0) {
      // Bağlantı geri geldi — Wi-Fi/DNS oturması için 3 sn bekle
      const ok = await humanDelay(2500, 3500, runId);
      if (!ok) return false;
      bulkJob.phase = previousPhase;
      bulkJob.statusText = bgT('Connection restored, resuming...', 'Bağlantı geri geldi, devam ediliyor...');
      broadcastBulkStatus();
      return true;
    }
    ticks++;
    const waited = await humanDelay(4000, 5000, runId);
    if (!waited) return false;
  }
  return false;
}

function getProfileCheckpoint(cpKey) {
  return new Promise((resolve) => {
    if (!cpKey) return resolve(null);
    const key = String(cpKey).toLowerCase();
    chrome.storage.local.get([CHECKPOINTS_STORAGE_KEY], (res) => {
      const map = (res && res[CHECKPOINTS_STORAGE_KEY]) || {};
      resolve(map[key] || null);
    });
  });
}

function saveProfileCheckpoint(cpKey, cpData) {
  return withStorageLock('checkpoints', () => new Promise((resolve) => {
    if (!cpKey) return resolve();
    const key = String(cpKey).toLowerCase();
    chrome.storage.local.get([CHECKPOINTS_STORAGE_KEY, UNSAVED_BACKUP_KEY], (res) => {
      const map = (res && res[CHECKPOINTS_STORAGE_KEY] && typeof res[CHECKPOINTS_STORAGE_KEY] === 'object')
        ? { ...res[CHECKPOINTS_STORAGE_KEY] }
        : {};
      map[key] = {
        ...cpData,
        updatedAt: Date.now()
      };
      // Checkpoint değiştiğinde en az 1 kaydedilmemiş değişiklik işaretle ki otomatik JSON yedeği güncellensin
      const unsaved = Math.max(1, Number(res && res[UNSAVED_BACKUP_KEY]) || 0);
      chrome.storage.local.set({ [CHECKPOINTS_STORAGE_KEY]: map, [UNSAVED_BACKUP_KEY]: unsaved }, () => resolve());
    });
  }));
}

function clearProfileCheckpoint(username) {
  return withStorageLock('checkpoints', () => new Promise((resolve) => {
    if (!username) return resolve();
    const key = String(username).toLowerCase();
    const savedPrefix = `saved:${key}:`;
    chrome.storage.local.get([CHECKPOINTS_STORAGE_KEY], (res) => {
      const map = (res && res[CHECKPOINTS_STORAGE_KEY] && typeof res[CHECKPOINTS_STORAGE_KEY] === 'object')
        ? { ...res[CHECKPOINTS_STORAGE_KEY] }
        : {};
      let changed = false;
      for (const existingKey of Object.keys(map)) {
        if (existingKey === key || existingKey.startsWith(savedPrefix)) {
          delete map[existingKey];
          changed = true;
        }
      }
      if (changed) {
        chrome.storage.local.set({ [CHECKPOINTS_STORAGE_KEY]: map }, () => resolve());
      } else {
        resolve();
      }
    });
  }));
}

async function startBackgroundProfileDownload(request, tabId) {
  const { username, sessionMeta, csrfToken, startTab, mode, collectionId, collectionName, savedByUsername } = request || {};
  const isSavedMode = mode === 'saved';
  const ownerUsername = savedByUsername || username;
  if (!ownerUsername) return { started: false, error: bgT('Username is missing', 'Kullanıcı adı eksik') };

  const checkpointKey = isSavedMode
    ? `saved:${ownerUsername.toLowerCase()}:${collectionId || 'all-posts'}`
    : ownerUsername.toLowerCase();
  const displayLabel = isSavedMode
    ? `${collectionName || bgT('Saved', 'Kaydedilenler')} (@${ownerUsername})`
    : `@${ownerUsername}`;

  if (domBulkMirror.active && (domBulkMirror.tabId === tabId || domBulkMirror.checkpointKey === checkpointKey)) {
    resetDomBulkMirror();
  }

  if (bulkJob.active || bulkStartLock) {
    if (bulkJob.checkpointKey === checkpointKey) {
      return { started: false, alreadyRunning: true, status: getPublicBulkStatus() };
    }
    const existingIdx = bulkQueue.findIndex((q) => q.checkpointKey === checkpointKey);
    if (existingIdx !== -1) {
      return {
        started: false,
        alreadyQueued: true,
        queuePosition: existingIdx + 1,
        queueLength: bulkQueue.length,
        status: getPublicBulkStatus()
      };
    }
    bulkQueue.push({
      request,
      tabId,
      ownerUsername,
      checkpointKey,
      label: displayLabel
    });
    persistBulkQueue();
    broadcastBulkStatus();
    return {
      started: false,
      queued: true,
      queuePosition: bulkQueue.length,
      queueLength: bulkQueue.length,
      status: getPublicBulkStatus()
    };
  }

  bulkStartLock = true;
  let savedCheckpoint = null;
  try {
    savedCheckpoint = await getProfileCheckpoint(checkpointKey);
  } catch (_) {
    bulkStartLock = false;
    return { started: false, fallbackToDom: true };
  }

  // İlk sayfayı hemen doğrula: API erişilemezse content.js otomatik olarak DOM moduna düşsün!
  bulkJobRunSeq++;
  const myRunId = bulkJobRunSeq;
  bulkJob = {
    runId: myRunId,
    active: true,
    paused: false,
    abortRequested: false,
    previousPhaseBeforePause: null,
    currentCursorForPause: null,
    currentTabForPause: null,
    currentPagesDoneForPause: 0,
    resumeSafeCursor: (savedCheckpoint && !savedCheckpoint.completed && savedCheckpoint.cursor) ? savedCheckpoint.cursor : null,
    resumeSafeTab: (savedCheckpoint && !savedCheckpoint.completed && savedCheckpoint.cursor) ? (savedCheckpoint.tab || null) : null,
    resumeSafePagesDone: (savedCheckpoint && !savedCheckpoint.completed && savedCheckpoint.cursor) ? (Number(savedCheckpoint.pagesDone) || 0) : 0,
    mode: isSavedMode ? 'saved' : 'profile',
    username: ownerUsername,
    savedByUsername: isSavedMode ? ownerUsername : null,
    collectionId: isSavedMode ? (collectionId || null) : null,
    collectionName: isSavedMode ? (collectionName || 'All_Posts') : null,
    checkpointKey,
    userId: (!isSavedMode && sessionMeta?.profileUsers && sessionMeta.profileUsers[ownerUsername.toLowerCase()]) || savedCheckpoint?.userId || null,
    tabId,
    phase: 'starting',
    statusText: (savedCheckpoint && !savedCheckpoint.completed && savedCheckpoint.cursor)
      ? bgT('Checking for new posts...', 'Yeni gönderiler kontrol ediliyor...')
      : bgT('Connecting...', 'Bağlanıyor...'),
    downloadedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    pagesFetched: 0,
    consecutiveSkips: 0,
    rateLimitHits: 0,
    downloadedSinceBreak: 0,
    nextBreakAt: randomInt(40, 55),
    stopReason: null,
    startedAt: Date.now()
  };
  bulkStartLock = false;

  startBulkKeepAlive();
  diagMetrics.bulkStarted++;
  logDiag('info', 'bulk', 'bulk_started', { label: displayLabel, mode: isSavedMode ? 'saved' : 'profile', hasCheckpoint: Boolean(savedCheckpoint) });
  broadcastBulkStatus();

  const initialTab = isSavedMode ? 'saved' : (startTab === 'reels' ? 'reels' : 'posts');
  let firstPageResult = null;

  if (isSavedMode) {
    firstPageResult = await fetchSavedCollectionPageBg(bulkJob.collectionId, null, sessionMeta, csrfToken);
  } else if (initialTab === 'posts') {
    firstPageResult = await fetchProfilePostsPageBg(ownerUsername, null, sessionMeta, csrfToken);
    if (firstPageResult.discoveredUserId && !bulkJob.userId) {
      bulkJob.userId = firstPageResult.discoveredUserId;
    }
  } else {
    if (!bulkJob.userId) {
      bulkJob.userId = await resolveProfileUserIdBg(ownerUsername, sessionMeta, csrfToken);
    }
    firstPageResult = await fetchProfileReelsPageBg(bulkJob.userId, null, sessionMeta, csrfToken);
  }

  if (firstPageResult.classification.kind === 'HARD_STOP') {
    bulkJob.active = false;
    bulkJob.phase = 'error';
    bulkJob.stopReason = firstPageResult.classification.reason;
    bulkJob.statusText = bgT('Stopped due to security warning', 'Güvenlik uyarısı nedeniyle durduruldu');
    stopBulkKeepAlive();
    clearActiveBulkSession();
    broadcastBulkStatus();
    return { started: false, hardStop: true, error: bulkJob.stopReason };
  }

  if (firstPageResult.classification.kind !== 'OK' && firstPageResult.rawNodes.length === 0) {
    // İlk sayfada API yanıt vermediyse mevcut DOM kaydırma moduna sorunsuz düş;
    // Yan Paneldeki Duraklat/İptal kartının kaybolmaması için DOM yansımasını anında hazırla
    bulkJob.active = false;
    bulkJob.paused = false;
    bulkJob.phase = 'idle';
    bulkJob.statusText = '';
    stopBulkKeepAlive();
    domBulkMirror = {
      active: true,
      paused: false,
      tabId,
      mode: isSavedMode ? 'saved' : 'profile',
      username: ownerUsername,
      collectionName: isSavedMode ? (collectionName || 'All_Posts') : null,
      checkpointKey,
      phase: 'starting',
      statusText: bgT('Scanning...', 'Taranıyor...'),
      downloadedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      updatedAt: Date.now()
    };
    notifySidePanelBulkRefresh();
    return { started: false, fallbackToDom: true };
  }

  let expectedPostsCount = Number(request?.expectedPostsCount || savedCheckpoint?.expectedPostsCount) || 0;
  let isPrivateUnfollowed = false;
  if (!isSavedMode) {
    const profileMeta = await resolveProfileMetaBg(ownerUsername, sessionMeta, csrfToken);
    if (profileMeta.userId && !bulkJob.userId) bulkJob.userId = profileMeta.userId;
    if (profileMeta.expectedPostsCount > 0) expectedPostsCount = profileMeta.expectedPostsCount;
    isPrivateUnfollowed = Boolean(profileMeta.isPrivateUnfollowed);
  }
  if (isPrivateUnfollowed && firstPageResult.rawNodes.length === 0) {
    bulkJob.active = false;
    bulkJob.phase = 'done';
    bulkJob.stopReason = bgT('This account is private — you must follow it to download', 'Bu hesap gizli — indirilebilmesi için takip etmelisiniz');
    bulkJob.statusText = bgT('Private account (not following)', 'Gizli hesap (takip edilmiyor)');
    stopBulkKeepAlive();
    clearActiveBulkSession();
    broadcastBulkStatus();
    return { started: false, error: bulkJob.stopReason };
  }
  bulkJob.expectedPostsCount = expectedPostsCount;
  bulkJob.activeSessionPayload = {
    mode: isSavedMode ? 'saved' : 'profile',
    username: ownerUsername,
    savedByUsername: isSavedMode ? ownerUsername : null,
    collectionId: isSavedMode ? (collectionId || null) : null,
    collectionName: isSavedMode ? (collectionName || 'All_Posts') : null,
    startTab,
    sessionMeta,
    csrfToken,
    expectedPostsCount,
    tabId,
    paused: false
  };
  saveActiveBulkSession(bulkJob.activeSessionPayload);

  // İlk sayfa sorgulanırken başka bir işlem sıfırladıysa veya iptal edildiyse döngüyü başlatma
  if (bulkJob.runId !== myRunId || bulkJob.abortRequested || !bulkJob.active) {
    return { started: false, error: bgT('Canceled', 'İptal edildi') };
  }

  // Arka plan döngüsünü asenkron başlat (message response hemen döner)
  runBackgroundProfileLoop(initialTab, firstPageResult, sessionMeta, csrfToken, savedCheckpoint, myRunId);
  return { started: true, status: getPublicBulkStatus() };
}

function getCheckpointToPersist() {
  if (bulkJob.resumeSafeCursor && bulkJob.resumeSafeTab) {
    return {
      tab: bulkJob.resumeSafeTab,
      cursor: bulkJob.resumeSafeCursor,
      pagesDone: bulkJob.resumeSafePagesDone || 0
    };
  }
  if (bulkJob.currentCursorForPause && bulkJob.currentTabForPause) {
    return {
      tab: bulkJob.currentTabForPause,
      cursor: bulkJob.currentCursorForPause,
      pagesDone: bulkJob.currentPagesDoneForPause || 0
    };
  }
  return null;
}

async function pauseBackgroundProfileDownload() {
  if (!bulkJob.active && domBulkMirror.active) {
    domBulkMirror.paused = true;
    domBulkMirror.phase = 'paused';
    domBulkMirror.statusText = bgT('Paused — checkpoint saved', 'Duraklatıldı — kaldığı yer kaydedildi');
    domBulkMirror.updatedAt = Date.now();
    if (typeof domBulkMirror.tabId === 'number' && domBulkMirror.tabId >= 0) {
      try {
        chrome.tabs.sendMessage(domBulkMirror.tabId, { action: 'DOM_BULK_CONTROL', command: 'pause' }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    notifySidePanelBulkRefresh();
    return { paused: true, status: getPublicBulkStatus() };
  }
  if (!bulkJob.active || bulkJob.abortRequested) {
    return { paused: false, status: getPublicBulkStatus() };
  }
  if (!bulkJob.paused) {
    bulkJob.paused = true;
    bulkJob.previousPhaseBeforePause = bulkJob.phase;
    bulkJob.phase = 'paused';
    bulkJob.statusText = bgT('Paused — checkpoint saved', 'Duraklatıldı — kaldığı yer kaydedildi');
    // PC kapatma / uyku modu için o anki sayfa imlecini ve JSON yedeğini hemen diske yaz!
    const cp = getCheckpointToPersist();
    if (bulkJob.checkpointKey && cp) {
      await saveProfileCheckpoint(bulkJob.checkpointKey, {
        completed: false,
        tab: cp.tab,
        cursor: cp.cursor,
        userId: bulkJob.userId,
        pagesDone: cp.pagesDone
      });
    }
    if (bulkJob.activeSessionPayload) {
      bulkJob.activeSessionPayload.paused = true;
      saveActiveBulkSession(bulkJob.activeSessionPayload);
    }
    maybeTriggerAutoBackup({ forceIfUnsaved: true });
    broadcastBulkStatus();
  }
  return { paused: true, status: getPublicBulkStatus() };
}

async function resumeBackgroundProfileDownload() {
  if (!bulkJob.active && domBulkMirror.active) {
    domBulkMirror.paused = false;
    domBulkMirror.phase = 'posts';
    domBulkMirror.statusText = bgT('Resuming...', 'Devam ediliyor...');
    domBulkMirror.updatedAt = Date.now();
    if (typeof domBulkMirror.tabId === 'number' && domBulkMirror.tabId >= 0) {
      try {
        chrome.tabs.sendMessage(domBulkMirror.tabId, { action: 'DOM_BULK_CONTROL', command: 'resume' }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    notifySidePanelBulkRefresh();
    return { resumed: true, status: getPublicBulkStatus() };
  }
  if (!bulkJob.active || bulkJob.abortRequested) {
    return { resumed: false, status: getPublicBulkStatus() };
  }
  if (bulkJob.paused) {
    bulkJob.paused = false;
    bulkJob.phase = bulkJob.previousPhaseBeforePause || (bulkJob.mode === 'saved' ? 'saved' : 'posts');
    bulkJob.statusText = bgT('Resuming...', 'Devam ediliyor...');
    if (bulkJob.activeSessionPayload) {
      bulkJob.activeSessionPayload.paused = false;
      saveActiveBulkSession(bulkJob.activeSessionPayload);
    }
    broadcastBulkStatus();
  }
  return { resumed: true, status: getPublicBulkStatus() };
}

async function stopBackgroundProfileDownload() {
  bulkQueue = [];
  persistBulkQueue();
  if (!bulkJob.active && domBulkMirror.active) {
    const targetTabId = domBulkMirror.tabId;
    resetDomBulkMirror();
    if (typeof targetTabId === 'number' && targetTabId >= 0) {
      try {
        chrome.tabs.sendMessage(targetTabId, { action: 'DOM_BULK_CONTROL', command: 'stop' }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    broadcastBulkStatus();
    return { stopped: true, status: getPublicBulkStatus() };
  }
  if (!bulkJob.active) {
    broadcastBulkStatus();
    return { stopped: true, status: getPublicBulkStatus() };
  }
  bulkJob.abortRequested = true;
  bulkJob.paused = false;
  bulkJob.statusText = bgT('Canceling...', 'İptal ediliyor...');
  broadcastBulkStatus();
  return { stopped: true, status: getPublicBulkStatus() };
}

async function waitIfPausedBg(currentTab, runId = bulkJob.runId) {
  while (bulkJob.runId === runId && bulkJob.paused && bulkJob.active && !bulkJob.abortRequested) {
    await new Promise((r) => setTimeout(r, 300));
  }
  if (bulkJob.runId !== runId || !bulkJob.active || bulkJob.abortRequested) return false;
  if (bulkJob.phase === 'paused') {
    bulkJob.phase = currentTab;
  }
  return true;
}

async function runBackgroundProfileLoop(initialTab, firstPageResult, sessionMeta, csrfToken, savedCheckpoint = null, runId = bulkJob.runId) {
  const seenMediaIds = new Set();
  const isSavedMode = bulkJob.mode === 'saved';
  const tabsToProcess = isSavedMode ? ['saved'] : (initialTab === 'reels' ? ['reels'] : ['posts', 'reels']);

  const isCompletedBefore = Boolean(savedCheckpoint && savedCheckpoint.completed === true);
  const hasIncompleteCheckpoint = Boolean(savedCheckpoint && savedCheckpoint.completed === false && savedCheckpoint.cursor);
  // Erken durma (MAX_SKIPS=12) YALNIZCA bu profil/koleksiyon daha önce tamamen indirildiyse aktif olur.
  // Böylece kullanıcı profilin üstündeki 12+ gönderiyi önceden elle tek tek indirmiş olsa bile,
  // ilk kez "Tümünü İndir" dediğinde o gönderileri atlayıp profilin geri kalanını eksiksiz indirir!
  const allowEarlySkipStop = isCompletedBefore;

  let totalPagesDone = hasIncompleteCheckpoint ? (Number(savedCheckpoint.pagesDone) || 0) : 0;
  let reachedHistoryLimitAny = false;
  let hardStopped = false;
  let hadApiError = false;

  try {
    for (const tab of tabsToProcess) {
      if (bulkJob.runId !== runId || bulkJob.abortRequested || hardStopped) break;

      if (tab === 'reels' && !bulkJob.userId) {
        bulkJob.userId = await resolveProfileUserIdBg(bulkJob.username, sessionMeta, csrfToken);
        if (!bulkJob.userId) continue;
      }

      if (!(await waitIfPausedBg(tab, runId))) break;
      bulkJob.phase = tab;
      bulkJob.consecutiveSkips = 0; // Her sekme kendi ardışık atlama sayacını tutar
      bulkJob.statusText = isCompletedBefore
        ? (tab === 'saved'
          ? bgT('Checking new saved posts...', 'Yeni kayıtlılar kontrol ediliyor...')
          : (tab === 'reels' ? bgT('Checking new Reels...', 'Yeni Reels kontrol ediliyor...') : bgT('Checking new posts...', 'Yeni gönderiler kontrol ediliyor...')))
        : (tab === 'saved'
          ? bgT('Scanning saved posts...', 'Kayıtlı gönderiler taranıyor...')
          : (tab === 'reels' ? bgT('Scanning Reels...', 'Reels taranıyor...') : bgT('Scanning posts...', 'Gönderiler taranıyor...')));
      broadcastBulkStatus();

      let cursor = null;
      let cursorSource = null;
      let pageNum = 0;
      let hasMore = true;
      let tabReachedHistoryLimit = false;
      let consecutiveNetworkErrors = 0;
      let consecutiveTransientErrors = 0;
      let consecutiveEmptyPages = 0;
      let prematureEndRetries = 0;
      let scannedPostsInTab = 0;

      // Eğer önceki çalışma Reels aşamasında yarım kaldıysa, Posts'ta yalnızca 1. sayfayı (yeni gönderiler) kontrol edip Reels imlecine geç
      const postsOnlyTopCheck = Boolean(!isSavedMode && hasIncompleteCheckpoint && savedCheckpoint.tab === 'reels' && tab === 'posts');
      let pendingJumpCursor = (hasIncompleteCheckpoint && savedCheckpoint.tab === tab) ? savedCheckpoint.cursor : null;
      let fallbackCursorAfterPage1 = null;
      let justJumpedToCheckpoint = false;

      while (hasMore && bulkJob.runId === runId && !bulkJob.abortRequested && !tabReachedHistoryLimit && !hardStopped) {
        if (!(await waitIfPausedBg(tab, runId))) break;

        bulkJob.currentTabForPause = tab;
        bulkJob.currentCursorForPause = cursor;
        bulkJob.currentPagesDoneForPause = totalPagesDone;

        let pageResult;
        if (tab === initialTab && pageNum === 0 && firstPageResult) {
          pageResult = firstPageResult;
          firstPageResult = null;
        } else {
          // Sayfa geçişlerinde insansı bekleme (3.2 - 6.5 sn)
          const ok = await scaledHumanDelay(3200, 6500, runId);
          if (!ok) break;
          if (!(await waitIfPausedBg(tab, runId))) break;

          if (justJumpedToCheckpoint) {
            bulkJob.statusText = bgT(`Resuming from checkpoint (Page ${totalPagesDone + 1})...`, `Kaldığı yerden devam ediliyor (Sayfa ${totalPagesDone + 1})...`);
            broadcastBulkStatus();
          }

          if (tab === 'saved') {
            pageResult = await fetchSavedCollectionPageBg(bulkJob.collectionId, cursor, sessionMeta, csrfToken);
          } else if (tab === 'posts') {
            pageResult = await fetchProfilePostsPageBg(bulkJob.username, cursor, sessionMeta, csrfToken, cursorSource);
          } else {
            pageResult = await fetchProfileReelsPageBg(bulkJob.userId, cursor, sessionMeta, csrfToken);
          }
        }

        if (!(await waitIfPausedBg(tab))) break;

        // İnternet kesintisi / PC uyku koruması: hata saymadan bağlantının dönmesini bekle ve aynı sayfayı tekrar dene
        const isPageNetworkDrop = Boolean(
          pageResult.networkOffline ||
          (pageResult.classification.kind === 'ERROR' && (isNetworkErrorCode(pageResult.classification.reason) || (typeof navigator !== 'undefined' && navigator.onLine === false)))
        );
        if (isPageNetworkDrop) {
          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors <= 5) {
            const recovered = await waitUntilOnlineBg(tab);
            if (!recovered) break;
            continue;
          }
          hadApiError = true;
          break;
        }
        consecutiveNetworkErrors = 0;

        // Hız sınırı (429) veya güvenlik uyarısı kalkanı
        if (pageResult.classification.kind === 'HARD_STOP') {
          hardStopped = true;
          bulkJob.stopReason = pageResult.classification.reason;
          break;
        }

        if (pageResult.classification.kind === 'RATE_LIMIT') {
          bulkJob.rateLimitHits++;
          if (bulkJob.rateLimitHits > 2) {
            hardStopped = true;
            bulkJob.stopReason = bgT('Instagram rate limit exceeded; stopped for account safety', 'Instagram hız sınırı aşıldı; hesap güvenliği için durduruldu');
            break;
          }
          const cooldownSec = bulkJob.rateLimitHits === 1 ? randomInt(60, 75) : randomInt(120, 145);
          bulkJob.phase = 'cooldown';
          bulkJob.statusText = bgT(`Rate-limit protection: waiting ${cooldownSec}s...`, `Hız sınırı koruması: ${cooldownSec} sn bekleniyor...`);
          broadcastBulkStatus();
          const waited = await humanDelay(cooldownSec * 1000, (cooldownSec + 3) * 1000);
          if (!waited) break;
          bulkJob.phase = tab;
          continue;
        }

        // Eski kayıtlı imlecin süresi dolduysa, 2. sayfadan tarayarak güvenli şekilde devam et!
        if (justJumpedToCheckpoint && (pageResult.classification.kind !== 'OK' || (pageResult.rawNodes || []).length === 0)) {
          justJumpedToCheckpoint = false;
          bulkJob.resumeSafeCursor = null;
          if (fallbackCursorAfterPage1) {
            console.warn('[IG Downloader] Kayıtlı imleç geçersiz, 2. sayfadan atlayarak devam ediliyor.');
            cursor = fallbackCursorAfterPage1;
            fallbackCursorAfterPage1 = null;
            bulkJob.statusText = bgT('Refreshing old cursor, resuming...', 'Eski imleç yenileniyor, devam ediliyor...');
            broadcastBulkStatus();
            continue;
          }
          hadApiError = true;
          break;
        }
        if (justJumpedToCheckpoint) {
          // Kaldığımız sayfaya başarıyla ulaştık; artık ilerleme normal currentCursorForPause ile takip edilecek
          bulkJob.resumeSafeCursor = null;
          bulkJob.resumeSafeTab = null;
        }
        justJumpedToCheckpoint = false;

        if (pageResult.classification.kind !== 'OK') {
          // Geçici HTTP 500/400 dalgalanmalarında hemen pes etmek yerine 2 kez daha dene
          consecutiveTransientErrors++;
          if (consecutiveTransientErrors <= 2) {
            console.warn(`[IG Downloader] Sayfa API hatası (${pageResult.classification.reason}), yeniden deneniyor (${consecutiveTransientErrors}/2)...`);
            const okRetry = await humanDelay(3000 * consecutiveTransientErrors, 4500 * consecutiveTransientErrors);
            if (!okRetry) break;
            continue;
          }
          console.warn(`[IG Downloader] Sayfa API hatası nedeniyle sekme durdu (${tab}): ${pageResult.classification.reason}`);
          hadApiError = true;
          break;
        }
        consecutiveTransientErrors = 0;

        bulkJob.rateLimitHits = 0;
        bulkJob.pagesFetched++;
        pageNum++;
        if (pageResult.discoveredUserId && !bulkJob.userId) {
          bulkJob.userId = pageResult.discoveredUserId;
        }
        // 1. sayfa ortasında duraklatma/iptal olursa bile 2. sayfa imlecini koru (devam ederken 1. sayfa zaten tekrar taranır)
        if (!bulkJob.currentCursorForPause && pageResult.hasMore && pageResult.nextCursor) {
          bulkJob.currentCursorForPause = pageResult.nextCursor;
        }

        if (pageResult.source && !cursorSource) {
          cursorSource = pageResult.source;
        }
        const rawNodes = pageResult.rawNodes || [];
        if (rawNodes.length === 0) {
          // Instagram bazen büyük profillerde geçici olarak boş sayfa + cursor yok dönebilir!
          // Beklenen gönderi sayısının çok gerisindeysek erken "tamamlandı" demeden aynı cursor'ı 3 kez yeniden dene!
          const estScanned = scannedPostsInTab + (totalPagesDone * 12);
          const clearlyPremature = Boolean(
            tab === 'posts' &&
            bulkJob.expectedPostsCount > 24 &&
            estScanned < bulkJob.expectedPostsCount * 0.85
          );
          if (clearlyPremature && prematureEndRetries < 3) {
            prematureEndRetries++;
            const waitSec = prematureEndRetries * 5;
            console.warn(`[IG Downloader] Erken boş sayfa algılandı (${estScanned}/${bulkJob.expectedPostsCount}), ${waitSec} sn sonra yeniden deneniyor (${prematureEndRetries}/3)...`);
            bulkJob.statusText = bgT(`Instagram returned empty page — retrying (${prematureEndRetries}/3)...`, `Instagram boş sayfa döndürdü — yeniden deneniyor (${prematureEndRetries}/3)...`);
            broadcastBulkStatus();
            const okWait = await humanDelay(waitSec * 1000, (waitSec + 2) * 1000);
            if (!okWait) break;
            continue;
          }
          if (pageResult.hasMore && pageResult.nextCursor && pageResult.nextCursor !== cursor && consecutiveEmptyPages < 3) {
            consecutiveEmptyPages++;
            cursor = pageResult.nextCursor;
            continue;
          }
          if (clearlyPremature || consecutiveEmptyPages >= 3) {
            // Asla sahte 'completed: true' yazma — kaldığı imleci koru!
            hadApiError = true;
            bulkJob.stopReason = bgT('Instagram temporarily returned an incomplete page; checkpoint saved, click again to resume.', 'Instagram geçici olarak eksik sayfa döndürdü; kaldığı yer kaydedildi, tekrar tıklayarak devam edebilirsiniz.');
          }
          break;
        }
        consecutiveEmptyPages = 0;
        prematureEndRetries = 0;
        scannedPostsInTab += rawNodes.length;

        for (const rawNode of rawNodes) {
          if (bulkJob.runId !== runId || bulkJob.abortRequested || tabReachedHistoryLimit || hardStopped) break;

          const items = parseBgMediaNode(rawNode, isSavedMode ? 'instagram_user' : bulkJob.username, tab === 'reels');
          let nodeDownloadedAny = false;
          let nodeSkippedAny = false;
          let nodeFailedAny = false;

          for (const item of items) {
            if (bulkJob.runId !== runId || bulkJob.abortRequested || tabReachedHistoryLimit || hardStopped) break;
            if (!(await waitIfPausedBg(tab, runId))) break;

            if (isSavedMode) {
              item.collectionName = bulkJob.collectionName;
              item.savedByUsername = bulkJob.savedByUsername;
            }

            const dedupeKey = `${item.mediaId}_${item.index}`;
            if (seenMediaIds.has(dedupeKey)) continue;
            seenMediaIds.add(dedupeKey);

            // Eksik video linki varsa tekil API'den tamamla
            if (item.needsVideoFetch && item.mediaId) {
              const videoUrl = await fetchSingleVideoInfoBg(item.mediaId, sessionMeta, csrfToken);
              if (videoUrl) {
                item.url = videoUrl;
                item.needsVideoFetch = false;
              }
              // Video bilgisi çekilirken Duraklat'a basıldıysa yeni indirme başlatmadan hemen dur!
              if (!(await waitIfPausedBg(tab))) break;
            }

            if (!bulkJob.paused) {
              bulkJob.statusText = tab === 'saved'
                ? bgT('Downloading collection...', 'Koleksiyon indiriliyor...')
                : (tab === 'reels' ? bgT('Downloading Reels...', 'Reels indiriliyor...') : bgT('Downloading in background...', 'Arka planda indiriliyor...'));
              broadcastBulkStatus();
            }

            let dlRes = await handleDownload(item, bulkJob.tabId);

            // Doğrudan Klasöre Yaz modunda klasör izni düştüyse veya klasör bulunamadıysa kuyruk duraklatılmıştır;
            // kullanıcı izni yenileyip devam ettiğinde aynı öğeyi kaybetmeden tekrar dene!
            while (dlRes && dlRes.pausedForFolder && bulkJob.runId === runId && !bulkJob.abortRequested) {
              const resumed = await waitIfPausedBg(tab, runId);
              if (!resumed) break;
              dlRes = await handleDownload(item, bulkJob.tabId);
            }
            if (bulkJob.runId !== runId || bulkJob.abortRequested || !bulkJob.active) break;

            // İndirme anında internet kesildiyse (NETWORK_DISCONNECTED / PC uyku) bekle ve aynı dosyayı tekrar dene
            let netRetry = 0;
            while (
              dlRes &&
              dlRes.success === false &&
              (isNetworkErrorCode(dlRes.error) || (typeof navigator !== 'undefined' && navigator.onLine === false)) &&
              netRetry < 3 &&
              bulkJob.runId === runId &&
              !bulkJob.abortRequested
            ) {
              netRetry++;
              const recovered = await waitUntilOnlineBg(tab, runId);
              if (!recovered) break;
              if (!(await waitIfPausedBg(tab, runId))) break;
              dlRes = await handleDownload(item, bulkJob.tabId);
            }
            if (bulkJob.runId !== runId || bulkJob.abortRequested || !bulkJob.active) break;

            if (dlRes && dlRes.skipped) {
              bulkJob.skippedCount++;
              nodeSkippedAny = true;
            } else if (dlRes && dlRes.success) {
              bulkJob.downloadedCount++;
              bulkJob.downloadedSinceBreak++;
              nodeDownloadedAny = true;
              if (bulkJob.paused) {
                bulkJob.phase = 'paused';
                bulkJob.statusText = bgT('Paused — checkpoint saved', 'Duraklatıldı — kaldığı yer kaydedildi');
              }
              broadcastBulkStatus();

              if (!(await waitIfPausedBg(tab, runId))) break;

              // Periyodik insansı mola (her 40-55 yeni dosyada bir 15-28 sn nefes al)
              if (bulkJob.downloadedSinceBreak >= bulkJob.nextBreakAt) {
                bulkJob.downloadedSinceBreak = 0;
                bulkJob.nextBreakAt = randomInt(40, 55);
                const breakSec = randomInt(15, 28);
                bulkJob.phase = 'break';
                bulkJob.statusText = bgT(`Account safety break (${breakSec}s)...`, `Hesap güvenliği molası (${breakSec} sn)...`);
                broadcastBulkStatus();
                const okBreak = await humanDelay(breakSec * 1000, (breakSec + 2) * 1000);
                if (!okBreak) break;
                if (!(await waitIfPausedBg(tab))) break;
                bulkJob.phase = tab;
              } else {
                // Dosyalar arası insansı rastgele gecikme (0.9 - 2.1 sn)
                const okDelay = await scaledHumanDelay(900, 2100);
                if (!okDelay) break;
              }
            } else {
              bulkJob.errorCount++;
              nodeFailedAny = true;
              if (bulkJob.paused) {
                bulkJob.phase = 'paused';
                bulkJob.statusText = bgT('Paused — checkpoint saved', 'Duraklatıldı — kaldığı yer kaydedildi');
              }
              broadcastBulkStatus();
              if (!(await waitIfPausedBg(tab, runId))) break;
              const okErr = await humanDelay(1000, 1800);
              if (!okErr) break;
            }
          }

          // Ardışık atlama sayacını slayt yerine GÖNDERİ (post) bazında say:
          // - Sabitlenmiş 15 slaytlı tek bir eski carousel sadece 1 atlama sayılır, altındaki yeni gönderiler kaçmaz.
          // - Yarım indirilmiş bir carousel'in kalan slaytları inerse sayaç sıfırlanır.
          if (nodeDownloadedAny) {
            bulkJob.consecutiveSkips = 0;
          } else if (nodeSkippedAny && !nodeFailedAny && !bulkJob.abortRequested && !hardStopped) {
            bulkJob.consecutiveSkips++;
            if (allowEarlySkipStop && bulkJob.consecutiveSkips >= BULK_MAX_CONSECUTIVE_SKIPS) {
              tabReachedHistoryLimit = true;
              reachedHistoryLimitAny = true;
              bulkJob.stopReason = bgT('Reached previously downloaded posts', 'Geçmişte indirilenlere ulaşıldı');
              break;
            }
          }
        }

        if (bulkJob.abortRequested || hardStopped || tabReachedHistoryLimit) break;

        // 1. sayfadaki yeni gönderi kontrolü bittiyse:
        if (postsOnlyTopCheck && pageNum === 1) {
          // Posts daha önce bitmişti, doğrudan Reels imlecine geç!
          break;
        }

        if (pendingJumpCursor && pageNum === 1) {
          // Arada eklenen yeni gönderileri indirdik; şimdi doğrudan kaldığımız imlece atla!
          fallbackCursorAfterPage1 = (pageResult.hasMore && pageResult.nextCursor) ? pageResult.nextCursor : null;
          cursor = pendingJumpCursor;
          pendingJumpCursor = null;
          justJumpedToCheckpoint = true;
          hasMore = true;
          continue;
        }

        // Erken bitiş koruması: 1000+ gönderili profilde Instagram aniden nextCursor keserse (hasMore=false)
        // ve henüz beklenen toplam gönderinin %85'ine bile ulaşmadıysak, aynı sayfayı 2 kez daha dene;
        // yine de imleç gelmezse ASLA 'completed: true' işaretleme!
        const nextHasMore = Boolean(pageResult.hasMore && pageResult.nextCursor && pageResult.nextCursor !== cursor);
        if (!nextHasMore && tab === 'posts' && bulkJob.expectedPostsCount > 24 && !isCompletedBefore) {
          const estTotal = scannedPostsInTab + (totalPagesDone * 12);
          if (estTotal < bulkJob.expectedPostsCount * 0.85) {
            if (prematureEndRetries < 2) {
              prematureEndRetries++;
              const waitSec = prematureEndRetries * 6;
              console.warn(`[IG Downloader] Erken sayfa sonu algılandı (${estTotal}/${bulkJob.expectedPostsCount}), ${waitSec} sn sonra aynı imleç tekrar sorgulanıyor (${prematureEndRetries}/2)...`);
              bulkJob.statusText = bgT(`Waiting for next page (${prematureEndRetries}/2)...`, `Sonraki sayfa bekleniyor (${prematureEndRetries}/2)...`);
              broadcastBulkStatus();
              const okRetryEnd = await humanDelay(waitSec * 1000, (waitSec + 2) * 1000);
              if (!okRetryEnd) break;
              continue;
            }
            hadApiError = true;
            bulkJob.stopReason = bgT(`Instagram ended pagination early (~${estTotal}/${bulkJob.expectedPostsCount}); checkpoint saved, click again to resume.`, `Instagram sayfa sonunu erken kesti (~${estTotal}/${bulkJob.expectedPostsCount}); kaldığı yer kaydedildi, tekrar tıklayarak devam edebilirsiniz.`);
            break;
          }
        }

        hasMore = nextHasMore;
        cursor = pageResult.nextCursor;

        // Her tamamlanan sayfada ilerleme imlecini (Checkpoint) kalıcı olarak kaydet!
        if (!isCompletedBefore) {
          totalPagesDone++;
          if (hasMore && cursor) {
            await saveProfileCheckpoint(bulkJob.checkpointKey, {
              completed: false,
              tab,
              cursor,
              userId: bulkJob.userId,
              pagesDone: totalPagesDone,
              expectedPostsCount: bulkJob.expectedPostsCount || 0
            });
          }
        }
      }
      if (hadApiError) break;
    }
  } catch (err) {
    console.error('[IG Downloader] Arka plan toplu indirme hatası:', err);
    bulkJob.stopReason = err.message;
    hadApiError = true;
  } finally {
    // Eğer bu döngü durdurulup/sıfırlanıp yerine yeni bir iş başlatıldıysa yeni işin durumuna ASLA dokunma!
    if (bulkJob.runId !== runId) {
      return;
    }
    const wasAborted = bulkJob.abortRequested;
    bulkJob.active = false;
    bulkJob.paused = false;
    bulkJob.abortRequested = false;

    if (hardStopped) {
      bulkJob.phase = 'error';
      bulkJob.statusText = bulkJob.stopReason || bgT('Stopped for account safety', 'Güvenlik nedeniyle durduruldu');
    } else if (wasAborted) {
      // İptal edildiğinde de o ana kadarki sayfa imlecini kaydet ki isterse kaldığı yerden devam edebilsin
      const cp = getCheckpointToPersist();
      if (!isCompletedBefore && bulkJob.checkpointKey && cp) {
        await saveProfileCheckpoint(bulkJob.checkpointKey, {
          completed: false,
          tab: cp.tab,
          cursor: cp.cursor,
          userId: bulkJob.userId,
          pagesDone: cp.pagesDone
        });
      }
      bulkJob.phase = 'stopped';
      bulkJob.statusText = bgT(`Canceled (Downloaded: ${bulkJob.downloadedCount})`, `İptal edildi (İndirilen: ${bulkJob.downloadedCount})`);
    } else if (hadApiError) {
      diagMetrics.bulkErrors++;
      logDiag('error', 'bulk', 'bulk_api_error', { user: bulkJob.username, reason: bulkJob.stopReason, downloaded: bulkJob.downloadedCount });
      // API hatası nedeniyle yarıda kaldıysa asla 'Tamamlandı' (yeşil tik) gösterme ve kaldığı imleci koru!
      const cp = getCheckpointToPersist();
      if (!isCompletedBefore && bulkJob.checkpointKey && cp) {
        await saveProfileCheckpoint(bulkJob.checkpointKey, {
          completed: false,
          tab: cp.tab,
          cursor: cp.cursor,
          userId: bulkJob.userId,
          pagesDone: cp.pagesDone
        });
      }
      bulkJob.phase = 'error';
      bulkJob.stopReason = bulkJob.stopReason || bgT('Instagram page data was temporarily unavailable; checkpoint saved, click again to resume.', 'Instagram sayfa verisi geçici olarak alınamadı; kaldığı yer kaydedildi, tekrar tıklayarak devam edebilirsiniz.');
      bulkJob.statusText = bgT(`Connection/API error — checkpoint saved (Downloaded: ${bulkJob.downloadedCount})`, `Bağlantı/API hatası — kaldığı yer kaydedildi (İndirilen: ${bulkJob.downloadedCount})`);
    } else {
      // Profil/koleksiyon tüm sekmeleriyle eksiksiz bittiyse tamamlandı olarak işaretle!
      await saveProfileCheckpoint(bulkJob.checkpointKey, {
        completed: true,
        tab: null,
        cursor: null,
        userId: bulkJob.userId,
        pagesDone: totalPagesDone
      });
      bulkJob.phase = 'done';
      if (bulkJob.downloadedCount === 0 && bulkJob.skippedCount === 0 && bulkJob.errorCount === 0) {
        bulkJob.statusText = bgT('No posts to download on this profile', 'Bu profilde indirilecek gönderi yok');
      } else {
        bulkJob.statusText = reachedHistoryLimitAny
          ? bgT(`New posts completed (New: ${bulkJob.downloadedCount})`, `Güncel gönderiler tamamlandı (Yeni: ${bulkJob.downloadedCount})`)
          : bgT(`Completed (Downloaded: ${bulkJob.downloadedCount}, Errors: ${bulkJob.errorCount})`, `Tamamlandı (İndirilen: ${bulkJob.downloadedCount}, Hata: ${bulkJob.errorCount})`);
      }
    }

    stopBulkKeepAlive();
    clearActiveBulkSession();

    const finishedCleanly = !hardStopped && !wasAborted && !hadApiError;
    const nextQueuedItem = (finishedCleanly && !pausedForFolderIssue && bulkQueue.length > 0)
      ? bulkQueue[0]
      : null;

    if (finishedCleanly) {
      diagMetrics.bulkCompleted++;
      logDiag('info', 'bulk', 'bulk_completed', { user: bulkJob.username, downloaded: bulkJob.downloadedCount, skipped: bulkJob.skippedCount, errors: bulkJob.errorCount });
      const doneLabel = bulkJob.mode === 'saved'
        ? (bulkJob.collectionName || bgT('Saved', 'Kaydedilenler'))
        : `@${bulkJob.username}`;
      notifyBulkJobCompleted({
        label: doneLabel,
        downloadedCount: bulkJob.downloadedCount,
        skippedCount: bulkJob.skippedCount,
        errorCount: bulkJob.errorCount,
        nextLabel: nextQueuedItem ? nextQueuedItem.label : null
      });
    }

    broadcastBulkStatus();
    // İş bitiminde veya durdurulduğunda JSON yedeğini (checkpoint dahil) sessizce güncelle
    maybeTriggerAutoBackup({ forceIfUnsaved: true });

    if (nextQueuedItem) {
      const next = bulkQueue.shift();
      persistBulkQueue();
      setTimeout(() => {
        if (!bulkJob.active && next) {
          startBackgroundProfileDownload(next.request, next.tabId).catch((e) => {
            console.error('[IG Downloader] Kuyruktaki profil başlatılamadı:', e);
          });
        }
      }, 1500);
    }
  }
}
