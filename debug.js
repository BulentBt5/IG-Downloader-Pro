// debug.js — Geliştirici Tanılama & Hata Ayıklama Konsolu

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
        if (typeof bytes !== 'number' || Number.isNaN(bytes)) return 'Bilinmiyor';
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
            empty.textContent = 'Bu filtreyle eşleşen olay kaydı yok.';
            logListEl.appendChild(empty);
            return;
        }

        const frag = document.createDocumentFragment();
        for (const entry of filtered) {
            const row = document.createElement('div');
            row.className = 'log-row';

            const head = document.createElement('div');
            head.className = 'log-row-head';

            const lvl = document.createElement('span');
            const lvlCode = entry.level || 'info';
            lvl.className = `log-lvl ${lvlCode}`;
            lvl.textContent = lvlCode === 'error' ? 'HATA' : (lvlCode === 'warn' ? 'UYARI' : 'BİLGİ');

            const time = document.createElement('span');
            time.className = 'log-time';
            const dt = new Date(entry.ts || Date.now());
            time.textContent = dt.toLocaleTimeString('tr-TR', { hour12: false });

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
        const ua = String(snap.app?.userAgent || '');
        const chromeMatch = ua.match(/Chrome\/([\d.]+)/);

        const speedRaw = snap.settings?.bulkSpeedProfile || 'balanced';
        const speedLabel = speedRaw === 'fast' ? 'Hızlı' : (speedRaw === 'safe' ? 'Güvenli' : 'Dengeli');
        renderKv(systemKv, [
            ['Sürüm', `v${snap.app?.version || '-'}`],
            ['Chrome', chromeMatch ? chromeMatch[1] : '-'],
            ['İndirme Modu', snap.settings?.downloadMode === 'direct_folder' ? 'Doğrudan Klasöre Yaz' : 'Standart Mod'],
            ['Hız Profili', speedLabel],
            ['Oto Yedekleme', snap.settings?.autoBackup ? 'Açık' : 'Kapalı']
        ]);

        const fStatus = snap.folderHealth?.status || 'inactive';
        const fCls = fStatus === 'granted' ? 'ok' : (fStatus === 'inactive' ? '' : 'err');
        renderKv(folderKv, [
            ['Klasör', snap.settings?.directFolderName || '-'],
            ['İzin Durumu', fStatus, fCls],
            ['Klasör Duraklatma', snap.folderHealth?.pausedForFolderIssue ? 'Aktif' : 'Yok', snap.folderHealth?.pausedForFolderIssue ? 'warn' : 'ok'],
            ['Yol Çakışması', snap.folderHealth?.filenameConflictState?.detected ? 'Algılandı' : 'Yok', snap.folderHealth?.filenameConflictState?.detected ? 'warn' : 'ok']
        ]);

        const lb = snap.storage?.lastBackupStats;
        renderKv(storageKv, [
            ['Storage Boyutu', formatBytes(snap.storage?.bytesInUse)],
            ['Profiller', Number(snap.storage?.usersCount || 0).toLocaleString('tr-TR')],
            ['Medya Kaydı', Number(snap.storage?.itemsCount || 0).toLocaleString('tr-TR')],
            ['Shortcode', Number(snap.storage?.shortcodesCount || 0).toLocaleString('tr-TR')],
            ['Son Yedek', lb ? `${lb.items} medya` : 'Yok']
        ]);

        const m = snap.metrics || {};
        renderKv(bulkKv, [
            ['Aktif Toplu İş', snap.bulk?.active ? `@${snap.bulk.username} (${snap.bulk.phase})` : 'Boşta', snap.bulk?.active ? 'warn' : 'ok'],
            ['Kuyruk', `${snap.bulk?.queueLength || 0} profil`],
            ['İndirme (Başarılı / Hata)', `${m.downloadsOk || 0} / ${m.downloadsErr || 0}`, (m.downloadsErr || 0) > 0 ? 'err' : 'ok'],
            ['Diskten Atlanan', String(m.diskSkipped || 0)],
            ['Klasör / Toplu Hata', `${m.folderErrors || 0} / ${m.bulkErrors || 0}`, ((m.folderErrors || 0) + (m.bulkErrors || 0)) > 0 ? 'err' : 'ok']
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
                if (!silent) showStatus('Tanılama verisi alınamadı!', true);
                if (typeof onDone === 'function') onDone();
                return;
            }
            renderSnapshot(res);
            if (!silent) showStatus('Tanılama verileri güncellendi.');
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
                showStatus('Maskelenmiş tanılama özeti panoya kopyalandı!');
            } catch (_) {
                showStatus('Panoya kopyalanamadı!', true);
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
            showStatus('Tam tanılama raporu indirildi!');
        });
    }

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'CLEAR_DIAGNOSTICS_LOGS' }, () => {
                loadSnapshot(true);
                showStatus('Loglar ve oturum metrikleri temizlendi.');
            });
        });
    }

    if (folderTestBtn) {
        folderTestBtn.addEventListener('click', () => {
            folderTestBtn.disabled = true;
            chrome.runtime.sendMessage({ action: 'RUN_DIAG_FOLDER_TEST' }, (res) => {
                folderTestBtn.disabled = false;
                if (chrome.runtime.lastError || !res || !res.success) {
                    showStatus('Klasör testi başarısız!', true);
                    return;
                }
                showStatus(`Klasör testi: ${res.health?.status} (${res.elapsedMs} ms)`, res.health?.status !== 'granted');
                loadSnapshot(true);
            });
        });
    }

    if (resetBulkBtn) {
        resetBulkBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'FORCE_RESET_BULK_STATE' }, () => {
                showStatus('Toplu indirme ve kuyruk durumu sıfırlandı.');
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
            showStatus('Lütfen bir @kullaniciadi girin.', true);
            return;
        }
        chrome.runtime.sendMessage({ action: 'INSPECT_PROFILE_RECORD', username: uname }, (res) => {
            if (chrome.runtime.lastError || !res || !res.success) {
                showStatus(res?.error || 'Kayıt okunamadı!', true);
                return;
            }
            if (inspectTitle) {
                inspectTitle.textContent = `@${res.username} · ${res.mediaCount} medya, ${res.shortcodesCount} shortcode`;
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
