import {
    isDirectoryPickerSupported,
    pickAndSaveFolder,
    requestSavedFolderPermission
} from './shared/fs-storage.js';
import {
    GITHUB_REPO,
    SUPPORT_URL,
    WEBSITE_URL,
    UPDATE_CACHE_KEY,
    WHATS_NEW_KEY,
    SUPPORT_REMINDER_KEY,
    isStoreManagedExtension,
    getCachedUpdateInfo,
    checkForUpdates
} from './shared/updater.js';
import {
    LANGUAGE_STORAGE_KEY,
    resolveLanguage,
    t,
    applyI18nToDocument
} from './shared/i18n.js';

document.addEventListener('DOMContentLoaded', () => {
    const versionPill = document.getElementById('settings-version-pill');
    const statusMsg = document.getElementById('status-message');
    const themeRadios = document.querySelectorAll('input[name="themeMode"]');
    const downloadModeRadios = document.querySelectorAll('input[name="downloadMode"]');
    const speedProfileRadios = document.querySelectorAll('input[name="bulkSpeedProfile"]');
    const autoBackupToggle = document.getElementById('auto-backup-toggle');
    const allowRedownloadToggle = document.getElementById('allow-redownload-toggle');
    const exportHistoryBtn = document.getElementById('export-history-btn');
    const importHistoryBtn = document.getElementById('import-history-btn');
    const importHistoryFile = document.getElementById('import-history-file');
    const scanFolderHistoryBtn = document.getElementById('scan-folder-history-btn');
    const scanFolderResultEl = document.getElementById('scan-folder-result');
    const scanFolderResultTextEl = document.getElementById('scan-folder-result-text');
    const scanBackupNowBtn = document.getElementById('scan-backup-now-btn');
    const historyStatsBadge = document.getElementById('history-stats-badge');
    const clearBtn = document.getElementById('clear-history-btn');
    const openDownloadsBtn = document.getElementById('open-downloads-btn');

    const folderAlertBanner = document.getElementById('folder-alert-banner');
    const folderAlertText = document.getElementById('folder-alert-text');
    const alertPrimaryBtn = document.getElementById('alert-primary-btn');
    const alertPrimaryLabel = document.getElementById('alert-primary-label');
    const conflictAlertBanner = document.getElementById('conflict-alert-banner');
    const conflictDismissBtn = document.getElementById('conflict-dismiss-btn');
    const conflictEnableDirectBtn = document.getElementById('conflict-enable-direct-btn');
    const standardFolderBox = document.getElementById('standard-folder-box');
    const directFolderBox = document.getElementById('direct-folder-box');
    const directFolderNameEl = document.getElementById('direct-folder-name');
    const directFolderHintEl = document.getElementById('direct-folder-hint');
    const pickDirectFolderBtn = document.getElementById('pick-direct-folder-btn');
    const settingsOpenFsBtn = document.getElementById('settings-open-fs-btn');

    const PRESERVED_SETTINGS_KEYS = new Set([
        'carouselMode',
        'theme',
        LANGUAGE_STORAGE_KEY,
        'autoBackup',
        'allowRedownload',
        'downloadMode',
        'directFolderName',
        'bulkSpeedProfile',
        'devModeEnabled',
        'ig_dl_last_backup_stats',
        'ig_dl_bulk_queue',
        'ig_dl_profile_last_at',
        UPDATE_CACHE_KEY,
        WHATS_NEW_KEY,
        SUPPORT_REMINDER_KEY
    ]);

    let statusTimer = null;
    let currentDirectFolderState = { status: 'inactive', folderName: null };

    if (versionPill) {
        const manifest = chrome.runtime.getManifest();
        versionPill.textContent = `v${manifest.version}`;
    }

    function showStatus(text, isError = false, duration = 2800) {
        if (!statusMsg) return;
        statusMsg.style.color = isError ? '#fda4af' : '#6ee7b7';
        statusMsg.textContent = text;
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(() => {
            statusMsg.textContent = '';
        }, duration);
    }

    function getSelectedTheme() {
        const checked = document.querySelector('input[name="themeMode"]:checked');
        return checked ? checked.value : 'system';
    }

    const languageRadios = document.querySelectorAll('input[name="languageMode"]');
    const languageSegmentsEl = document.getElementById('language-segments');
    const themeSegmentsEl = document.getElementById('theme-segments');
    const downloadModeSegmentsEl = document.getElementById('download-mode-segments');
    const speedProfileSegmentsEl = document.getElementById('speed-profile-segments');
    let currentLang = resolveLanguage('auto');

    function syncAllSegmentGliders(animate = false) {
        document.querySelectorAll('.segmented-control').forEach((container) => {
            syncSegmentGlider(container, animate);
        });
    }

    let lastDirectFolderPayload = null;

    function applySettingsLanguage(settingLang) {
        currentLang = resolveLanguage(settingLang);
        applyI18nToDocument(currentLang);
        document.title = t('docTitleSettings', {}, currentLang);
        refreshHistoryStats();
        if (lastDirectFolderPayload) renderDirectFolderUI(lastDirectFolderPayload);
        if (settingsLatestUpdate) renderSettingsUpdateState(settingsLatestUpdate);
        requestAnimationFrame(() => {
            syncAllSegmentGliders(false);
        });
    }

    chrome.storage.local.get([LANGUAGE_STORAGE_KEY], (res) => {
        const savedLang = (res && res[LANGUAGE_STORAGE_KEY]) || 'auto';
        const langRadio = document.querySelector(`input[name="languageMode"][value="${savedLang}"]`);
        if (langRadio) langRadio.checked = true;
        applySettingsLanguage(savedLang);
    });

    languageRadios.forEach((radio) => {
        radio.addEventListener('change', (e) => {
            const val = e.target.value || 'auto';
            syncSegmentGlider(languageSegmentsEl, true);
            chrome.storage.local.set({ [LANGUAGE_STORAGE_KEY]: val });
            applySettingsLanguage(val);
            showStatus(t('statusSaved', {}, currentLang), false, 2000);
        });
    });

    function syncSegmentGlider(container, animate = true) {
        if (!container) return;
        const glider = container.querySelector('.segment-glider');
        const checked = container.querySelector('input[type="radio"]:checked');
        if (!glider || !checked) return;
        const segment = checked.closest('.segment');
        if (!segment) return;

        if (!animate && container.classList.contains('is-sliding')) {
            return;
        }

        const left = segment.offsetLeft;
        const width = segment.offsetWidth;
        const containerW = container.clientWidth;
        if (!width || !containerW) return;
        const rightInset = Math.max(0, containerW - (left + width));

        glider.classList.remove('slide-right', 'slide-left');
        if (animate && typeof container._lastGliderLeft === 'number' && left !== container._lastGliderLeft) {
            glider.classList.add(left > container._lastGliderLeft ? 'slide-right' : 'slide-left');
            container.classList.add('is-sliding');
            if (container._slideTimer) clearTimeout(container._slideTimer);
            container._slideTimer = setTimeout(() => {
                container.classList.remove('is-sliding');
            }, 470);
        }

        glider.style.left = `${left}px`;
        glider.style.right = `${rightInset}px`;
        container._lastGliderLeft = left;
        glider.classList.add('is-ready');
    }

    function applyTheme(theme) {
        try {
            localStorage.setItem('ig_dl_theme', theme || 'system');
        } catch (_) {}
        const isDark = theme === 'dark' || (
            theme !== 'light' &&
            window.matchMedia &&
            window.matchMedia('(prefers-color-scheme: dark)').matches
        );
        document.documentElement.classList.toggle('dark', isDark);
        document.documentElement.classList.toggle('light', !isDark);
        document.body.classList.toggle('dark', isDark);
    }

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (getSelectedTheme() === 'system') applyTheme('system');
    });

    function refreshHistoryStats() {
        if (!historyStatsBadge) return;
        chrome.runtime.sendMessage({ action: 'GET_HISTORY_STATS' }, (res) => {
            if (chrome.runtime.lastError || !res || !res.success) {
                historyStatsBadge.textContent = t('setStatsFormat', { users: 0, items: 0 }, currentLang);
                return;
            }
            historyStatsBadge.textContent = t('setStatsFormat', { users: res.usersCount, items: res.itemsCount }, currentLang);
        });
    }

    function renderDirectFolderUI(state) {
        if (!state) return;
        lastDirectFolderPayload = state;
        const mode = state.downloadMode === 'direct_folder' ? 'direct_folder' : 'standard';
        currentDirectFolderState = state.directFolderState || { status: 'inactive', folderName: state.directFolderName || null };
        const conflict = state.filenameConflictState || { detected: false };

        const modeRadio = document.querySelector(`input[name="downloadMode"][value="${mode}"]`);
        if (modeRadio) modeRadio.checked = true;
        syncSegmentGlider(downloadModeSegmentsEl, Boolean(downloadModeSegmentsEl?.querySelector('.segment-glider.is-ready')));

        const isDirect = mode === 'direct_folder';
        if (standardFolderBox) standardFolderBox.classList.toggle('hidden', isDirect);
        if (directFolderBox) directFolderBox.classList.toggle('hidden', !isDirect);

        const status = currentDirectFolderState.status || (isDirect ? 'not_configured' : 'inactive');
        const folderName = currentDirectFolderState.folderName || state.directFolderName || null;

        if (directFolderNameEl) {
            directFolderNameEl.textContent = folderName || t('setDirectNotSelected', {}, currentLang);
        }
        if (directFolderHintEl) {
            if (status === 'granted') {
                directFolderHintEl.textContent = t('directWriteActiveLong', {}, currentLang);
            } else if (status === 'needs_permission') {
                directFolderHintEl.textContent = t('folderRenewTip', {}, currentLang);
            } else if (status === 'missing_folder') {
                directFolderHintEl.textContent = t('folderMovedHint', {}, currentLang);
            } else {
                directFolderHintEl.textContent = t('setDirectPickHint', {}, currentLang);
            }
        }

        const showRenew = isDirect && status === 'needs_permission';
        const needsFolderPick = isDirect && (status === 'not_configured' || status === 'missing_folder');
        const isMissing = isDirect && status === 'missing_folder';
        const hasFolderIssue = isDirect && status !== 'granted';

        if (pickDirectFolderBtn) {
            pickDirectFolderBtn.classList.toggle('is-highlight', needsFolderPick);
        }

        if (folderAlertBanner) {
            folderAlertBanner.classList.toggle('hidden', !hasFolderIssue);
            if (hasFolderIssue) {
                const label = folderName ? `"${folderName}"` : t('targetFolderFallback', {}, currentLang);
                if (folderAlertText) {
                    if (status === 'missing_folder') {
                        folderAlertText.textContent = t('folderMissingSettings', { label }, currentLang);
                    } else if (status === 'needs_permission') {
                        folderAlertText.textContent = t('folderRenewSettings', { label }, currentLang);
                    } else {
                        folderAlertText.textContent = t('folderUnconfiguredSettings', {}, currentLang);
                    }
                }
                if (alertPrimaryBtn && alertPrimaryLabel) {
                    alertPrimaryBtn.classList.toggle('is-danger', isMissing);
                    alertPrimaryLabel.textContent = showRenew ? t('btnRenewPermission', {}, currentLang) : t('folderAlertPickBtn', {}, currentLang);
                    alertPrimaryLabel.classList.add('casio-blink');
                }
            }
        }

        if (conflictAlertBanner) {
            conflictAlertBanner.classList.toggle('hidden', !(!isDirect && Boolean(conflict.detected)));
        }
    }

    function refreshDirectFolderState() {
        chrome.runtime.sendMessage({ action: 'GET_DIRECT_FOLDER_STATE' }, (res) => {
            if (chrome.runtime.lastError || !res) return;
            renderDirectFolderUI(res);
        });
    }

    async function handlePickFolderClick() {
        if (!isDirectoryPickerSupported()) {
            showStatus(t('toastPickerUnsupported', {}, currentLang), true, 3000);
            return;
        }
        const res = await pickAndSaveFolder();
        if (res.aborted) return;
        if (!res.ok) {
            showStatus(res.error || t('toastFolderPickErr', {}, currentLang), true, 3200);
            return;
        }
        chrome.runtime.sendMessage({
            action: 'DIRECT_FOLDER_UPDATED',
            downloadMode: 'direct_folder',
            directFolderName: res.folderName || '',
            autoResume: true
        }, (updated) => {
            if (!chrome.runtime.lastError && updated) {
                renderDirectFolderUI(updated);
            }
            showStatus(t('toastFolderSaved', { folder: res.folderName }, currentLang), false, 3000);
        });
    }

    async function handleRenewPermissionClick() {
        const res = await requestSavedFolderPermission();
        if (!res.ok) {
            if (res.status === 'missing_folder') {
                showStatus(t('toastFolderMissingPickNew', {}, currentLang), true, 3200);
            } else {
                showStatus(t('toastFolderPermDenied', {}, currentLang), true, 2600);
            }
            refreshDirectFolderState();
            return;
        }
        chrome.runtime.sendMessage({
            action: 'DIRECT_FOLDER_UPDATED',
            downloadMode: 'direct_folder',
            directFolderName: res.folderName || '',
            autoResume: true
        }, (updated) => {
            if (!chrome.runtime.lastError && updated) {
                renderDirectFolderUI(updated);
            }
            showStatus(t('toastFolderPermRenewed', {}, currentLang), false, 2800);
        });
    }

    // İlk açılışta Zero-CLS (sıfır zıplama) hidrasyon: tüm ayarlar, klasör durumu ve
    // istatistikler hazır olduktan sonra 3 glider'ı anlık oturtup sayfayı pürüzsüzce göster
    let hydrated = false;
    function revealSettingsPage() {
        if (hydrated) return;
        hydrated = true;
        requestAnimationFrame(() => {
            syncAllSegmentGliders(false);
            document.body.classList.add('is-hydrated');
        });
    }

    const hydrateFallbackTimer = setTimeout(revealSettingsPage, 350);

    const loadStoragePromise = new Promise((resolve) => {
        chrome.storage.local.get(['theme', 'autoBackup', 'allowRedownload', 'bulkSpeedProfile', 'devModeEnabled'], (result) => {
            if (result && result.theme) {
                const el = document.querySelector(`input[name="themeMode"][value="${result.theme}"]`);
                if (el) el.checked = true;
            }
            if (result && result.bulkSpeedProfile) {
                const sp = document.querySelector(`input[name="bulkSpeedProfile"][value="${result.bulkSpeedProfile}"]`);
                if (sp) sp.checked = true;
            }
            if (autoBackupToggle) autoBackupToggle.checked = !result || result.autoBackup !== false;
            if (allowRedownloadToggle) allowRedownloadToggle.checked = Boolean(result && result.allowRedownload === true);
            applyTheme(getSelectedTheme());
            resolve();
        });
    });

    const loadDirectFolderPromise = new Promise((resolve) => {
        chrome.runtime.sendMessage({ action: 'GET_DIRECT_FOLDER_STATE' }, (res) => {
            if (!chrome.runtime.lastError && res) {
                renderDirectFolderUI(res);
            }
            resolve();
        });
    });

    const loadHistoryStatsPromise = new Promise((resolve) => {
        if (!historyStatsBadge) {
            resolve();
            return;
        }
        chrome.runtime.sendMessage({ action: 'GET_HISTORY_STATS' }, (res) => {
            if (!chrome.runtime.lastError && res && res.success) {
                historyStatsBadge.textContent = `${res.usersCount} profil · ${res.itemsCount} medya`;
            }
            resolve();
        });
    });

    Promise.all([loadStoragePromise, loadDirectFolderPromise, loadHistoryStatsPromise]).finally(() => {
        clearTimeout(hydrateFallbackTimer);
        revealSettingsPage();
    });

    window.addEventListener('resize', () => {
        syncAllSegmentGliders(false);
    });

    setInterval(() => {
        if (document.hidden) return;
        refreshHistoryStats();
        refreshDirectFolderState();
    }, 3000);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            refreshHistoryStats();
            refreshDirectFolderState();
        }
    });

    // Olay dinleyicileri
    downloadModeRadios.forEach((radio) => {
        radio.addEventListener('change', (e) => {
            syncSegmentGlider(downloadModeSegmentsEl, true);
            const mode = e.target.value === 'direct_folder' ? 'direct_folder' : 'standard';
            chrome.runtime.sendMessage({ action: 'DIRECT_FOLDER_UPDATED', downloadMode: mode }, (res) => {
                if (!chrome.runtime.lastError && res) renderDirectFolderUI(res);
                showStatus(
                    mode === 'direct_folder'
                        ? t('toastModeDirectSelected', {}, currentLang)
                        : t('toastModeStandardSelected', {}, currentLang),
                    false,
                    2200
                );
            });
        });
    });

    if (pickDirectFolderBtn) pickDirectFolderBtn.addEventListener('click', handlePickFolderClick);
    if (alertPrimaryBtn) {
        alertPrimaryBtn.addEventListener('click', () => {
            if (currentDirectFolderState.status === 'needs_permission') {
                handleRenewPermissionClick();
            } else {
                handlePickFolderClick();
            }
        });
    }

    if (settingsOpenFsBtn) {
        settingsOpenFsBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: 'chrome://settings/content/filesystem' });
        });
    }

    if (conflictDismissBtn) {
        conflictDismissBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'DISMISS_CONFLICT_HINT' }, () => {
                if (conflictAlertBanner) conflictAlertBanner.classList.add('hidden');
            });
        });
    }

    if (conflictEnableDirectBtn) {
        conflictEnableDirectBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'DIRECT_FOLDER_UPDATED', downloadMode: 'direct_folder' }, (res) => {
                if (!chrome.runtime.lastError && res) renderDirectFolderUI(res);
                handlePickFolderClick();
            });
        });
    }

    if (openDownloadsBtn) {
        openDownloadsBtn.addEventListener('click', () => {
            if (chrome.downloads && chrome.downloads.showDefaultFolder) {
                chrome.downloads.showDefaultFolder();
            }
        });
    }

    themeRadios.forEach((radio) => {
        radio.addEventListener('change', (e) => {
            syncSegmentGlider(themeSegmentsEl, true);
            chrome.storage.local.set({ theme: e.target.value });
            applyTheme(e.target.value);
            showStatus(t('toastThemeApplied', {}, currentLang), false, 2000);
        });
    });

    speedProfileRadios.forEach((radio) => {
        radio.addEventListener('change', (e) => {
            syncSegmentGlider(speedProfileSegmentsEl, true);
            const val = e.target.value;
            chrome.storage.local.set({ bulkSpeedProfile: val });
            const label = val === 'fast'
                ? t('setSpeedFast', {}, currentLang)
                : (val === 'safe' ? t('setSpeedSafe', {}, currentLang) : t('setSpeedBalanced', {}, currentLang));
            showStatus(t('toastSpeedChanged', { label }, currentLang), false, 2200);
        });
    });

    if (scanFolderHistoryBtn) {
        scanFolderHistoryBtn.addEventListener('click', () => {
            const labelSpan = scanFolderHistoryBtn.querySelector('span:last-child');
            const origText = labelSpan ? labelSpan.textContent : '';
            scanFolderHistoryBtn.disabled = true;
            scanFolderHistoryBtn.classList.add('is-scanning');
            if (labelSpan) labelSpan.textContent = t('scanningFolderBtn', {}, currentLang);
            if (scanFolderResultEl) scanFolderResultEl.classList.add('hidden');
            chrome.runtime.sendMessage({ action: 'SCAN_FOLDER_TO_HISTORY' }, (res) => {
                scanFolderHistoryBtn.disabled = false;
                scanFolderHistoryBtn.classList.remove('is-scanning');
                if (labelSpan) labelSpan.textContent = origText;
                if (chrome.runtime.lastError || !res || !res.success) {
                    showStatus(res?.error || chrome.runtime.lastError?.message || t('scanFolderErr', {}, currentLang), true, 3600);
                    return;
                }
                if (res.addedItems > 0) {
                    showStatus(t('scanSyncedToast', { items: res.addedItems, profiles: res.addedProfiles }, currentLang), false, 3600);
                    if (scanFolderResultEl && scanFolderResultTextEl) {
                        scanFolderResultTextEl.textContent = t('scanSyncedBanner', { items: res.addedItems, profiles: res.addedProfiles, files: res.scannedFiles }, currentLang);
                        if (scanBackupNowBtn) scanBackupNowBtn.classList.remove('hidden');
                        scanFolderResultEl.classList.remove('hidden');
                    }
                } else {
                    showStatus(t('scanAlreadySyncedToast', { files: res.scannedFiles }, currentLang), false, 3200);
                    if (scanFolderResultEl && scanFolderResultTextEl) {
                        scanFolderResultTextEl.textContent = t('scanAlreadySyncedBanner', { files: res.scannedFiles }, currentLang);
                        if (scanBackupNowBtn) scanBackupNowBtn.classList.add('hidden');
                        scanFolderResultEl.classList.remove('hidden');
                    }
                }
                refreshHistoryStats();
            });
        });
    }

    if (scanBackupNowBtn) {
        scanBackupNowBtn.addEventListener('click', () => {
            runManualExport(false);
            if (scanFolderResultEl) scanFolderResultEl.classList.add('hidden');
        });
    }

    // 5-tık ile doğrudan Geliştirici & Tanılama Konsolunu aç
    let versionTapCount = 0;
    let versionTapResetTimer = null;
    if (versionPill) {
        versionPill.addEventListener('click', () => {
            versionTapCount++;
            if (versionTapResetTimer) clearTimeout(versionTapResetTimer);
            versionTapResetTimer = setTimeout(() => { versionTapCount = 0; }, 1600);

            if (versionTapCount >= 5) {
                versionTapCount = 0;
                window.location.href = chrome.runtime.getURL('debug.html');
            } else if (versionTapCount >= 2) {
                const left = 5 - versionTapCount;
                showStatus(t('devStepsLeft', { n: left }, currentLang), false, 1600);
            }
        });
    }

    if (autoBackupToggle) {
        autoBackupToggle.addEventListener('change', (e) => {
            chrome.storage.local.set({ autoBackup: e.target.checked });
            showStatus(e.target.checked ? t('toastAutoBackupOn', {}, currentLang) : t('toastAutoBackupOff', {}, currentLang), false, 2000);
        });
    }

    if (allowRedownloadToggle) {
        allowRedownloadToggle.addEventListener('change', (e) => {
            chrome.storage.local.set({ allowRedownload: e.target.checked });
            showStatus(e.target.checked ? t('toastRedownloadOn', {}, currentLang) : t('toastRedownloadOff', {}, currentLang), false, 2000);
        });
    }

    function runManualExport(forceShrink = false) {
        if (!exportHistoryBtn) return;
        exportHistoryBtn.disabled = true;
        chrome.runtime.sendMessage({ action: 'EXPORT_HISTORY', forceShrink }, (res) => {
            exportHistoryBtn.disabled = false;
            if (chrome.runtime.lastError || !res) {
                showStatus(t('toastBackupErr', { err: chrome.runtime.lastError?.message || t('unknownError', {}, currentLang) }, currentLang), true, 3500);
                return;
            }
            if (res.needsConfirm) {
                const numLocale = currentLang === 'tr' ? 'tr-TR' : 'en-US';
                const oldItems = Number(res.oldItems || 0).toLocaleString(numLocale);
                const newItems = Number(res.newItems || 0).toLocaleString(numLocale);
                const archiveHint = res.hasDirectArchive
                    ? t('backupArchiveHintYes', {}, currentLang)
                    : t('backupArchiveHintNo', {}, currentLang);

                const overlay = document.createElement('div');
                overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;justify-content:center;align-items:center;z-index:9999;padding:16px;';
                const modalBox = document.createElement('div');
                modalBox.style.cssText = 'background:var(--card-bg);padding:20px;border-radius:12px;width:340px;max-width:92%;text-align:center;color:var(--text-color);border:1px solid var(--border-color);';

                const p = document.createElement('p');
                p.style.cssText = 'margin:0 0 16px;font-size:13px;line-height:1.5;';
                p.textContent = t('backupOverwriteConfirm', { old: oldItems, now: newItems, hint: archiveHint }, currentLang);

                const btnRow = document.createElement('div');
                btnRow.style.cssText = 'display:flex;gap:10px;justify-content:center;';

                const yesBtn = document.createElement('button');
                yesBtn.type = 'button';
                yesBtn.textContent = t('setExportBtn', {}, currentLang);
                yesBtn.style.cssText = 'padding:8px 16px;background:var(--brand-color);color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:600;';

                const noBtn = document.createElement('button');
                noBtn.type = 'button';
                noBtn.textContent = t('btnCancel', {}, currentLang);
                noBtn.style.cssText = 'padding:8px 16px;background:#555;color:#fff;border:none;border-radius:6px;cursor:pointer;';

                noBtn.addEventListener('click', () => overlay.remove());
                overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
                yesBtn.addEventListener('click', () => {
                    overlay.remove();
                    runManualExport(true);
                });

                btnRow.appendChild(yesBtn);
                btnRow.appendChild(noBtn);
                modalBox.appendChild(p);
                modalBox.appendChild(btnRow);
                overlay.appendChild(modalBox);
                document.body.appendChild(overlay);
                return;
            }
            if (!res.success) {
                showStatus(t('toastBackupErr', { err: res.error || t('unknownError', {}, currentLang) }, currentLang), true, 3500);
                return;
            }
            const count = res.stats?.items ?? 0;
            const archiveSuffix = res.archivedBackupName ? t('backupArchivedSuffix', {}, currentLang) : '';
            showStatus(t('backupSavedToast', { count, suffix: archiveSuffix }, currentLang), false, 3400);
        });
    }

    if (exportHistoryBtn) {
        exportHistoryBtn.addEventListener('click', () => runManualExport(false));
    }

    if (importHistoryBtn && importHistoryFile) {
        importHistoryBtn.addEventListener('click', () => {
            importHistoryFile.value = '';
            importHistoryFile.click();
        });
        importHistoryFile.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            importHistoryBtn.disabled = true;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const parsed = JSON.parse(String(reader.result || ''));
                    chrome.runtime.sendMessage({ action: 'IMPORT_HISTORY', payload: parsed }, (res) => {
                        importHistoryBtn.disabled = false;
                        if (chrome.runtime.lastError || !res || !res.success) {
                            showStatus(t('importErrToast', { err: res?.error || chrome.runtime.lastError?.message || t('invalidFile', {}, currentLang) }, currentLang), true, 3500);
                            return;
                        }
                        showStatus(t('importSuccessToast', { added: res.itemsAdded, total: res.totalItems }, currentLang), false, 3500);
                        refreshHistoryStats();
                    });
                } catch (_) {
                    importHistoryBtn.disabled = false;
                    showStatus(t('invalidJsonToast', {}, currentLang), true, 3500);
                }
            };
            reader.onerror = () => {
                importHistoryBtn.disabled = false;
                showStatus(t('fileReadErrToast', {}, currentLang), true, 3500);
            };
            reader.readAsText(file, 'utf-8');
        });
    }

    const settingsUpdateBadge = document.getElementById('settings-update-badge');
    const settingsUpdateDesc = document.getElementById('settings-update-desc');
    const settingsCheckUpdateBtn = document.getElementById('settings-check-update-btn');
    const settingsGithubBtn = document.getElementById('settings-github-btn');
    const settingsWebsiteBtn = document.getElementById('settings-website-btn');
    const settingsSupportLink = document.getElementById('settings-support-link');
    let settingsLatestUpdate = null;

    function renderSettingsUpdateState(info) {
        settingsLatestUpdate = info;
        if (!settingsUpdateBadge) return;
        if (info && info.storeManaged) {
            settingsUpdateBadge.textContent = t('setUpdateBadgeStore', {}, currentLang);
            if (settingsCheckUpdateBtn) settingsCheckUpdateBtn.classList.add('hidden');
            return;
        }
        if (info && info.isNewer && info.latestVersion) {
            settingsUpdateBadge.textContent = t('setUpdateBadgeNew', { v: info.latestVersion }, currentLang);
            if (settingsUpdateDesc) {
                settingsUpdateDesc.textContent = t('setUpdatesNewDesc', { v: info.latestVersion }, currentLang);
            }
            return;
        }
        settingsUpdateBadge.textContent = t('setUpdateBadgeUpToDate', { v: chrome.runtime.getManifest().version }, currentLang);
    }

    if (isStoreManagedExtension()) {
        renderSettingsUpdateState({ storeManaged: true });
    } else {
        getCachedUpdateInfo().then(renderSettingsUpdateState).catch(() => {});
    }

    if (settingsCheckUpdateBtn) {
        settingsCheckUpdateBtn.addEventListener('click', async () => {
            if (isStoreManagedExtension()) return;
            settingsCheckUpdateBtn.disabled = true;
            if (settingsUpdateBadge) settingsUpdateBadge.textContent = t('setUpdateBadgeChecking', {}, currentLang);
            const info = await checkForUpdates({ force: true });
            settingsCheckUpdateBtn.disabled = false;
            renderSettingsUpdateState(info);
            if (info.error) {
                showStatus(t('aboutCheckFailed', { err: info.error }, currentLang), true, 3000);
            } else if (info.isNewer && info.latestVersion) {
                showStatus(t('aboutUpdateFound', { v: info.latestVersion }, currentLang), false, 3500);
                chrome.tabs.create({ url: info.downloadUrl || info.releaseUrl || `https://github.com/${GITHUB_REPO}/releases/latest` });
            } else {
                showStatus(t('aboutUpToDate', { v: info.currentVersion }, currentLang), false, 2600);
            }
        });
    }

    if (settingsGithubBtn) {
        settingsGithubBtn.addEventListener('click', () => {
            const url = (settingsLatestUpdate && settingsLatestUpdate.isNewer && settingsLatestUpdate.releaseUrl)
                ? settingsLatestUpdate.releaseUrl
                : `https://github.com/${GITHUB_REPO}`;
            chrome.tabs.create({ url });
        });
    }

    if (settingsWebsiteBtn) {
        settingsWebsiteBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: WEBSITE_URL });
        });
    }

    if (settingsSupportLink) {
        settingsSupportLink.addEventListener('click', (e) => {
            e.preventDefault();
            chrome.tabs.create({ url: SUPPORT_URL });
        });
    }

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            const customConfirm = document.createElement('div');
            customConfirm.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;justify-content:center;align-items:center;z-index:9999;';
            const modalBox = document.createElement('div');
            modalBox.style.cssText = 'background:var(--card-bg);padding:20px;border-radius:12px;width:320px;max-width:90%;text-align:center;color:var(--text-color);border:1px solid var(--border-color);';
            modalBox.innerHTML = `
                <p style="margin-bottom:18px;font-size:13px;line-height:1.5;">${t('confirmClearHistorySettings', {}, currentLang)}</p>
                <div style="display:flex;gap:10px;justify-content:center;">
                    <button id="custom-confirm-yes" style="padding:8px 16px;background:#ff4d4d;color:white;border:none;border-radius:6px;cursor:pointer;font-weight:600;">${t('btnYesDelete', {}, currentLang)}</button>
                    <button id="custom-confirm-no" style="padding:8px 16px;background:#555;color:white;border:none;border-radius:6px;cursor:pointer;">${t('btnCancel', {}, currentLang)}</button>
                </div>
            `;
            customConfirm.appendChild(modalBox);
            document.body.appendChild(customConfirm);

            document.getElementById('custom-confirm-no').addEventListener('click', () => customConfirm.remove());
            document.getElementById('custom-confirm-yes').addEventListener('click', () => {
                customConfirm.remove();
                chrome.runtime.sendMessage({ action: 'CLEAR_ALL_HISTORY' }, (res) => {
                    if (chrome.runtime.lastError || !res || !res.success) {
                        chrome.storage.local.get(null, (allItems) => {
                            const keysToRemove = Object.keys(allItems).filter((k) => !PRESERVED_SETTINGS_KEYS.has(k));
                            chrome.storage.local.remove(keysToRemove, () => {
                                showStatus(t('toastHistoryClearedSettings', {}, currentLang), false, 3000);
                                refreshHistoryStats();
                            });
                        });
                        return;
                    }
                    showStatus(t('toastHistoryClearedSettings', {}, currentLang), false, 3000);
                    refreshHistoryStats();
                });
            });
        });
    }
});
