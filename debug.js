// debug.js — Developer Diagnostics & Debugging Console
import {
    LANGUAGE_STORAGE_KEY,
    resolveLanguage,
    t,
    applyI18nToDocument
} from './shared/i18n.js';

document.addEventListener('DOMContentLoaded', () => {
    const versionPill = document.getElementById('debug-version-pill');
    const statusEl = document.getElementById('debug-status');
    const systemKv = document.getElementById('diag-system-kv');
    const folderKv = document.getElementById('diag-folder-kv');
    const storageKv = document.getElementById('diag-storage-kv');
    const bulkKv = document.getElementById('diag-bulk-kv');
    const logCountEl = document.getElementById('diag-log-count');
    const logListEl = document.getElementById('diag-log-list');
    const logFiltersEl = document.getElementById('diag-log-filters');
    const logSearchInput = document.getElementById('diag-log-search');

    const refreshBtn = document.getElementById('diag-refresh-btn');
    const copyBtn = document.getElementById('diag-copy-btn');
    const exportBtn = document.getElementById('diag-export-btn');
    const clearBtn = document.getElementById('diag-clear-btn');
    const folderTestBtn = document.getElementById('diag-folder-test-btn');
    const resetBulkBtn = document.getElementById('diag-reset-bulk-btn');
    const backToSettingsBtn = document.getElementById('debug-back-to-settings');
    const profileInput = document.getElementById('diag-profile-input');
    const profileClearBtn = document.getElementById('diag-profile-clear-btn');
    const inspectBtn = document.getElementById('diag-inspect-btn');
    const inspectPanel = document.getElementById('diag-inspect-panel');
    const inspectTitle = document.getElementById('diag-inspect-title');
    const inspectCloseBtn = document.getElementById('diag-inspect-close-btn');
    const inspectOutput = document.getElementById('diag-inspect-output');

    let latestSnapshot = null;
    let activeFilter = 'all';
    let statusTimer = null;
    let currentLang = resolveLanguage('auto');

    function applyDebugLanguage(settingLang) {
        currentLang = resolveLanguage(settingLang);
        applyI18nToDocument(currentLang);
        document.title = t('docTitleDebug', {}, currentLang);
        if (latestSnapshot) renderSnapshot(latestSnapshot);
    }

    chrome.storage.local.get([LANGUAGE_STORAGE_KEY], (res) => {
        applyDebugLanguage((res && res[LANGUAGE_STORAGE_KEY]) || 'auto');
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[LANGUAGE_STORAGE_KEY]) {
            applyDebugLanguage(changes[LANGUAGE_STORAGE_KEY].newValue || 'auto');
        }
    });

    if (versionPill) {
        const m = chrome.runtime.getManifest();
        versionPill.textContent = `v${m.version}`;
    }

    function showStatus(msg, isErr = false) {
        if (!statusEl) return;
        statusEl.style.color = isErr ? 'var(--danger-color)' : 'var(--success-color)';
        statusEl.textContent = msg;
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 2800);
    }

    function renderKv(container, rows) {
        if (!container) return;
        container.innerHTML = '';
        for (const [k, v, cls] of rows) {
            const row = document.createElement('div');
            row.className = 'diag-kv';
            const kEl = document.createElement('span');
            kEl.className = 'diag-k';
            kEl.textContent = k;
            const vEl = document.createElement('span');
            vEl.className = `diag-v${cls ? ` ${cls}` : ''}`;
            vEl.textContent = String(v ?? '-');
            row.appendChild(kEl);
            row.appendChild(vEl);
            container.appendChild(row);
        }
    }

    function formatBytes(bytes) {
        if (typeof bytes !== 'number' || Number.isNaN(bytes)) return t('diagUnknown', {}, currentLang);
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function renderLogs() {
        if (!logListEl || !latestSnapshot) return;
        const allLogs = Array.isArray(latestSnapshot.logs) ? latestSnapshot.logs : [];
        const query = (logSearchInput ? logSearchInput.value : '').trim().toLowerCase();

        const filtered = allLogs.slice().reverse().filter((entry) => {
            if (activeFilter === 'error' && entry.level !== 'error') return false;
            if (activeFilter === 'warn' && entry.level !== 'warn') return false;
            if (['download', 'bulk', 'folder', 'backup'].includes(activeFilter) && entry.category !== activeFilter) {
                return false;
            }
            if (query) {
                const blob = `${entry.event} ${entry.category} ${entry.source} ${JSON.stringify(entry.details || '')}`.toLowerCase();
                if (!blob.includes(query)) return false;
            }
            return true;
        });

        if (logCountEl) logCountEl.textContent = String(filtered.length);
        logListEl.innerHTML = '';

        if (filtered.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'completed-empty';
            empty.textContent = t('diagNoLogs', {}, currentLang);
            logListEl.appendChild(empty);
            return;
        }

        const frag = document.createDocumentFragment();
        const timeLocale = currentLang === 'tr' ? 'tr-TR' : 'en-US';
        for (const entry of filtered) {
            const row = document.createElement('div');
            row.className = 'log-row';

            const head = document.createElement('div');
            head.className = 'log-row-head';

            const lvl = document.createElement('span');
            const lvlCode = entry.level || 'info';
            lvl.className = `log-lvl ${lvlCode}`;
            lvl.textContent = lvlCode === 'error'
                ? t('diagLvlError', {}, currentLang)
                : (lvlCode === 'warn' ? t('diagLvlWarn', {}, currentLang) : t('diagLvlInfo', {}, currentLang));

            const time = document.createElement('span');
            time.className = 'log-time';
            const dt = new Date(entry.ts || Date.now());
            time.textContent = dt.toLocaleTimeString(timeLocale, { hour12: false });

            const cat = document.createElement('span');
            cat.className = 'log-cat';
            cat.textContent = `[${entry.source || 'bg'}:${entry.category || 'general'}]`;

            const evt = document.createElement('span');
            evt.className = 'log-evt';
            evt.textContent = entry.event || '';

            head.appendChild(lvl);
            head.appendChild(time);
            head.appendChild(cat);
            head.appendChild(evt);
            row.appendChild(head);

            if (entry.details) {
                const det = document.createElement('div');
                det.className = 'log-details';
                det.textContent = typeof entry.details === 'string'
                    ? entry.details
                    : JSON.stringify(entry.details);
                row.appendChild(det);
            }
            frag.appendChild(row);
        }
        logListEl.appendChild(frag);
    }

    function renderSnapshot(snap) {
        latestSnapshot = snap;
        const numLocale = currentLang === 'tr' ? 'tr-TR' : 'en-US';
        const ua = String(snap.app?.userAgent || '');
        const chromeMatch = ua.match(/Chrome\/([\d.]+)/);

        const speedRaw = snap.settings?.bulkSpeedProfile || 'balanced';
        const speedLabel = speedRaw === 'fast'
            ? t('setSpeedFast', {}, currentLang)
            : (speedRaw === 'safe' ? t('setSpeedSafe', {}, currentLang) : t('setSpeedBalanced', {}, currentLang));
        renderKv(systemKv, [
            [t('diagKvVersion', {}, currentLang), `v${snap.app?.version || '-'}`],
            [t('diagKvChrome', {}, currentLang), chromeMatch ? chromeMatch[1] : '-'],
            [t('diagKvMode', {}, currentLang), snap.settings?.downloadMode === 'direct_folder' ? t('directModeLabel', {}, currentLang) : t('standardModeLabel', {}, currentLang)],
            [t('diagKvSpeed', {}, currentLang), speedLabel],
            [t('diagKvAutoBackup', {}, currentLang), snap.settings?.autoBackup ? t('diagOn', {}, currentLang) : t('diagOff', {}, currentLang)]
        ]);

        const fStatus = snap.folderHealth?.status || 'inactive';
        const fCls = fStatus === 'granted' ? 'ok' : (fStatus === 'inactive' ? '' : 'err');
        renderKv(folderKv, [
            [t('diagKvFolder', {}, currentLang), snap.settings?.directFolderName || '-'],
            [t('diagKvPermStatus', {}, currentLang), fStatus, fCls],
            [t('diagKvFolderPause', {}, currentLang), snap.folderHealth?.pausedForFolderIssue ? t('diagActive', {}, currentLang) : t('diagNone', {}, currentLang), snap.folderHealth?.pausedForFolderIssue ? 'warn' : 'ok'],
            [t('diagKvPathConflict', {}, currentLang), snap.folderHealth?.filenameConflictState?.detected ? t('diagDetected', {}, currentLang) : t('diagNone', {}, currentLang), snap.folderHealth?.filenameConflictState?.detected ? 'warn' : 'ok']
        ]);

        const lb = snap.storage?.lastBackupStats;
        renderKv(storageKv, [
            [t('diagKvStorageSize', {}, currentLang), formatBytes(snap.storage?.bytesInUse)],
            [t('diagKvProfiles', {}, currentLang), Number(snap.storage?.usersCount || 0).toLocaleString(numLocale)],
            [t('diagKvMediaRecords', {}, currentLang), Number(snap.storage?.itemsCount || 0).toLocaleString(numLocale)],
            [t('diagKvShortcodes', {}, currentLang), Number(snap.storage?.shortcodesCount || 0).toLocaleString(numLocale)],
            [t('diagKvLastBackup', {}, currentLang), lb ? t('diagMediaUnit', { n: lb.items }, currentLang) : t('diagNone', {}, currentLang)]
        ]);

        const m = snap.metrics || {};
        renderKv(bulkKv, [
            [t('diagKvActiveBulk', {}, currentLang), snap.bulk?.active ? `@${snap.bulk.username} (${snap.bulk.phase})` : t('diagIdle', {}, currentLang), snap.bulk?.active ? 'warn' : 'ok'],
            [t('diagKvQueue', {}, currentLang), t('diagProfilesUnit', { n: snap.bulk?.queueLength || 0 }, currentLang)],
            [t('diagKvDownloadsOkErr', {}, currentLang), `${m.downloadsOk || 0} / ${m.downloadsErr || 0}`, (m.downloadsErr || 0) > 0 ? 'err' : 'ok'],
            [t('diagKvDiskSkipped', {}, currentLang), String(m.diskSkipped || 0)],
            [t('diagKvFolderBulkErr', {}, currentLang), `${m.folderErrors || 0} / ${m.bulkErrors || 0}`, ((m.folderErrors || 0) + (m.bulkErrors || 0)) > 0 ? 'err' : 'ok']
        ]);

        renderLogs();
    }

    let hydrated = false;
    function revealDebugPage() {
        if (hydrated) return;
        hydrated = true;
        requestAnimationFrame(() => {
            document.body.classList.add('is-hydrated');
        });
    }
    const hydrateFallback = setTimeout(revealDebugPage, 350);

    function loadSnapshot(silent = false, onDone = null) {
        chrome.runtime.sendMessage({ action: 'GET_DIAGNOSTICS_SNAPSHOT' }, (res) => {
            if (chrome.runtime.lastError || !res || !res.success) {
                if (!silent) showStatus(t('diagToastFetchErr', {}, currentLang), true);
                if (typeof onDone === 'function') onDone();
                return;
            }
            renderSnapshot(res);
            if (!silent) showStatus(t('diagToastRefreshed', {}, currentLang));
            if (typeof onDone === 'function') onDone();
        });
    }

    if (refreshBtn) refreshBtn.addEventListener('click', () => loadSnapshot(false));

    if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
            if (!latestSnapshot) return;
            const summary = {
                generatedAt: latestSnapshot.generatedAt,
                app: latestSnapshot.app,
                settings: latestSnapshot.settings,
                folderHealth: latestSnapshot.folderHealth,
                storage: latestSnapshot.storage,
                bulk: latestSnapshot.bulk,
                metrics: latestSnapshot.metrics,
                recentErrors: (latestSnapshot.logs || []).filter((l) => l.level === 'error' || l.level === 'warn').slice(-20)
            };
            try {
                await navigator.clipboard.writeText(JSON.stringify(summary, null, 2));
                showStatus(t('diagToastSummaryCopied', {}, currentLang));
            } catch (_) {
                showStatus(t('clipboardCopyErr', {}, currentLang), true);
            }
        });
    }

    if (exportBtn) {
        exportBtn.addEventListener('click', () => {
            if (!latestSnapshot) return;
            const blob = new Blob([JSON.stringify(latestSnapshot, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const d = new Date();
            const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
            const a = document.createElement('a');
            a.href = url;
            a.download = `ig_downloader_diagnostics_${stamp}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 10000);
            showStatus(t('diagToastExported', {}, currentLang));
        });
    }

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'CLEAR_DIAGNOSTICS_LOGS' }, () => {
                loadSnapshot(true);
                showStatus(t('diagToastLogsCleared', {}, currentLang));
            });
        });
    }

    if (folderTestBtn) {
        folderTestBtn.addEventListener('click', () => {
            folderTestBtn.disabled = true;
            chrome.runtime.sendMessage({ action: 'RUN_DIAG_FOLDER_TEST' }, (res) => {
                folderTestBtn.disabled = false;
                if (chrome.runtime.lastError || !res || !res.success) {
                    showStatus(t('diagToastFolderTestErr', {}, currentLang), true);
                    return;
                }
                showStatus(t('diagToastFolderTestRes', { status: res.health?.status, ms: res.elapsedMs }, currentLang), res.health?.status !== 'granted');
                loadSnapshot(true);
            });
        });
    }

    if (resetBulkBtn) {
        resetBulkBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'FORCE_RESET_BULK_STATE' }, () => {
                showStatus(t('diagToastBulkReset', {}, currentLang));
                loadSnapshot(true);
            });
        });
    }

    if (backToSettingsBtn) {
        backToSettingsBtn.addEventListener('click', () => {
            window.location.href = chrome.runtime.getURL('settings.html');
        });
    }

    function syncProfileClearVisibility() {
        if (profileClearBtn && profileInput) {
            profileClearBtn.classList.toggle('hidden', !profileInput.value.trim());
        }
    }

    function closeInspectPanel() {
        if (inspectPanel) inspectPanel.classList.add('hidden');
        if (inspectOutput) inspectOutput.textContent = '';
    }

    function runProfileInspect() {
        const uname = profileInput ? profileInput.value.trim() : '';
        if (!uname) {
            showStatus(t('diagToastEnterUsername', {}, currentLang), true);
            return;
        }
        chrome.runtime.sendMessage({ action: 'INSPECT_PROFILE_RECORD', username: uname }, (res) => {
            if (chrome.runtime.lastError || !res || !res.success) {
                showStatus(res?.error || t('diagToastInspectErr', {}, currentLang), true);
                return;
            }
            if (inspectTitle) {
                inspectTitle.textContent = t('diagInspectTitleFmt', { user: res.username, media: res.mediaCount, shortcodes: res.shortcodesCount }, currentLang);
            }
            if (inspectOutput) {
                inspectOutput.textContent = JSON.stringify(res, null, 2);
            }
            if (inspectPanel) {
                inspectPanel.classList.remove('hidden');
            }
        });
    }

    if (inspectBtn) inspectBtn.addEventListener('click', runProfileInspect);
    if (inspectCloseBtn) inspectCloseBtn.addEventListener('click', closeInspectPanel);
    if (profileClearBtn) {
        profileClearBtn.addEventListener('click', () => {
            if (profileInput) {
                profileInput.value = '';
                profileInput.focus();
            }
            syncProfileClearVisibility();
        });
    }
    if (profileInput) {
        profileInput.addEventListener('input', syncProfileClearVisibility);
        profileInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') runProfileInspect();
            if (e.key === 'Escape') {
                profileInput.value = '';
                syncProfileClearVisibility();
            }
        });
    }

    if (logFiltersEl) {
        logFiltersEl.querySelectorAll('.log-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                activeFilter = chip.dataset.filter || 'all';
                logFiltersEl.querySelectorAll('.log-chip').forEach((c) => c.classList.toggle('active', c === chip));
                renderLogs();
            });
        });
    }

    if (logSearchInput) {
        logSearchInput.addEventListener('input', renderLogs);
    }

    loadSnapshot(true, () => {
        clearTimeout(hydrateFallback);
        revealDebugPage();
    });
    setInterval(() => {
        if (document.hidden) return;
        loadSnapshot(true);
    }, 4000);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            loadSnapshot(true);
        }
    });
});
