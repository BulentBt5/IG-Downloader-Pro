import {
    openDirectFileInNewTab,
    buildCopyableFolderPath
} from './shared/fs-storage.js';
import {
    GITHUB_REPO,
    SUPPORT_URL,
    isStoreManagedExtension,
    getCachedUpdateInfo,
    checkForUpdates,
    dismissUpdateVersion,
    getWhatsNewInfo,
    dismissWhatsNew,
    getSupportReminderInfo,
    recordSupportAction
} from './shared/updater.js';

document.addEventListener('DOMContentLoaded', () => {
    const statusMsg = document.getElementById('status-message');
    const carouselRadios = document.querySelectorAll('input[name="carouselMode"]');
    const activeBulkBanner = document.getElementById('active-bulk-banner');
    const bulkBannerTitle = document.getElementById('bulk-banner-title');
    const bulkBannerSub = document.getElementById('bulk-banner-sub');
    const bulkQueueRow = document.getElementById('bulk-queue-row');
    const bulkQueueChips = document.getElementById('bulk-queue-chips');
    const pauseBulkBtn = document.getElementById('pause-bulk-btn');
    const stopBulkBtn = document.getElementById('stop-bulk-btn');

    const openSettingsBtn = document.getElementById('open-settings-btn');
    const settingsHeaderDot = document.getElementById('settings-header-dot');
    const quickFolderBar = document.getElementById('quick-folder-bar');
    const quickFolderTitle = document.getElementById('quick-folder-title');
    const quickFolderSub = document.getElementById('quick-folder-sub');
    const quickFolderStatusIcon = document.getElementById('quick-folder-status-icon');
    const quickFolderStatusSvg = document.getElementById('quick-folder-status-svg');

    const folderAlertBanner = document.getElementById('folder-alert-banner');
    const folderAlertText = document.getElementById('folder-alert-text');
    const alertPrimaryBtn = document.getElementById('alert-primary-btn');
    const alertPrimaryLabel = document.getElementById('alert-primary-label');
    const conflictAlertBanner = document.getElementById('conflict-alert-banner');
    const conflictDismissBtn = document.getElementById('conflict-dismiss-btn');
    const conflictEnableDirectBtn = document.getElementById('conflict-enable-direct-btn');

    const completedSection = document.getElementById('completed-section');
    const completedCountEl = document.getElementById('completed-count');
    const completedEmptyEl = document.getElementById('completed-empty');
    const completedListEl = document.getElementById('completed-list');
    const clearCompletedBtn = document.getElementById('clear-completed-btn');

    const listTabCompleted = document.getElementById('list-tab-completed');
    const listTabProfiles = document.getElementById('list-tab-profiles');
    const listTabsGlider = document.getElementById('list-tabs-glider');
    const completedPane = document.getElementById('completed-pane');
    const profilesPane = document.getElementById('profiles-pane');
    const profilesCountEl = document.getElementById('profiles-count');
    const profilesToolbar = document.getElementById('profiles-toolbar');
    const profilesSearchInput = document.getElementById('profiles-search-input');
    const profilesSortBtn = document.getElementById('profiles-sort-btn');
    const profilesEmptyEl = document.getElementById('profiles-empty');
    const profilesListEl = document.getElementById('profiles-list');

    let currentBulkPaused = false;
    let statusTimer = null;
    let isSettingsTabActive = false;
    let lastDirectFolderState = null;
    let activeListTab = 'completed';
    let lastCompletedCount = 0;
    let lastCompletedRenderKey = '';
    let allProfiles = [];
    let lastProfilesRenderKey = '';
    let profilesSortMode = 'count'; // 'count' | 'recent' | 'az'

    const SETTINGS_PAGE_PREFIX = chrome.runtime.getURL('settings.html');

    function syncActiveTabContext() {
        if (!chrome.tabs || !chrome.tabs.query) return;
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (chrome.runtime.lastError) return;
            const activeTab = tabs && tabs[0];
            const nextVal = Boolean(activeTab && activeTab.url && activeTab.url.startsWith(SETTINGS_PAGE_PREFIX));
            if (nextVal !== isSettingsTabActive) {
                isSettingsTabActive = nextVal;
                if (lastDirectFolderState) renderDirectFolderUI(lastDirectFolderState);
            }
        });
    }

    if (chrome.tabs && chrome.tabs.onActivated) {
        chrome.tabs.onActivated.addListener(syncActiveTabContext);
    }
    if (chrome.tabs && chrome.tabs.onUpdated) {
        chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
            if (tab && tab.active && (changeInfo.url || changeInfo.status === 'complete')) {
                syncActiveTabContext();
            }
        });
    }

    function showStatus(text, isError = false, duration = 2600) {
        if (!statusMsg) return;
        statusMsg.style.color = isError ? 'var(--danger-color)' : 'var(--success-color)';
        statusMsg.textContent = text;
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(() => {
            statusMsg.textContent = '';
        }, duration);
    }

    function openSettingsPage() {
        chrome.runtime.sendMessage({ action: 'OPEN_SETTINGS_PAGE' }, () => {
            void chrome.runtime.lastError;
        });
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

    function loadAndApplyTheme(onDone) {
        chrome.storage.local.get(['theme', 'carouselMode'], (res) => {
            applyTheme((res && res.theme) || 'system');
            if (res && res.carouselMode) {
                const el = document.querySelector(`input[name="carouselMode"][value="${res.carouselMode}"]`);
                if (el) el.checked = true;
            }
            if (typeof onDone === 'function') onDone();
        });
    }

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        chrome.storage.local.get(['theme'], (res) => {
            if (!res.theme || res.theme === 'system') applyTheme('system');
        });
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.theme) {
            applyTheme(changes.theme.newValue || 'system');
        }
    });

    function refreshBulkBanner() {
        if (!activeBulkBanner) return;
        chrome.runtime.sendMessage({ action: 'GET_BULK_STATUS' }, (status) => {
            if (chrome.runtime.lastError || !status || !status.active) {
                activeBulkBanner.classList.add('hidden');
                currentBulkPaused = false;
                return;
            }
            activeBulkBanner.classList.remove('hidden');
            currentBulkPaused = Boolean(status.paused);
            if (bulkBannerTitle) {
                const targetTitle = status.mode === 'saved'
                    ? `${status.collectionName || 'Kayıtlılar'}`
                    : `@${status.username || 'profil'}`;
                bulkBannerTitle.textContent = `${targetTitle} · ${status.statusText || 'İndiriliyor...'}`;
            }
            if (bulkBannerSub) {
                bulkBannerSub.textContent = `İndirilen: ${status.downloadedCount} · Atlanan: ${status.skippedCount}${status.errorCount > 0 ? ' · Hata: ' + status.errorCount : ''}`;
            }
            if (pauseBulkBtn) {
                pauseBulkBtn.textContent = currentBulkPaused ? 'Devam Et' : 'Duraklat';
                pauseBulkBtn.classList.toggle('is-paused', currentBulkPaused);
            }
            if (bulkQueueRow && bulkQueueChips) {
                const queue = Array.isArray(status.queue) ? status.queue : [];
                bulkQueueRow.classList.toggle('hidden', queue.length === 0);
                bulkQueueChips.innerHTML = '';
                for (const item of queue) {
                    const chip = document.createElement('span');
                    chip.className = 'bulk-queue-chip';

                    const text = document.createElement('span');
                    text.className = 'bulk-queue-chip-text';
                    text.textContent = item.label || `@${item.username}`;
                    text.title = text.textContent;

                    const rmBtn = document.createElement('button');
                    rmBtn.type = 'button';
                    rmBtn.className = 'bulk-queue-remove';
                    rmBtn.textContent = '×';
                    rmBtn.title = 'Sıradan çıkar';
                    rmBtn.addEventListener('click', () => {
                        chrome.runtime.sendMessage({ action: 'REMOVE_FROM_BULK_QUEUE', checkpointKey: item.checkpointKey }, () => {
                            refreshBulkBanner();
                        });
                    });

                    chip.appendChild(text);
                    chip.appendChild(rmBtn);
                    bulkQueueChips.appendChild(chip);
                }
            }
        });
    }

    function renderDirectFolderUI(state) {
        if (!state) return;
        lastDirectFolderState = state;
        const isDirect = state.downloadMode === 'direct_folder';
        const folderState = state.directFolderState || { status: 'inactive', folderName: state.directFolderName || null };
        const conflict = state.filenameConflictState || { detected: false };

        const status = folderState.status || (isDirect ? 'not_configured' : 'inactive');
        const folderName = folderState.folderName || state.directFolderName || null;

        const showRenew = isDirect && status === 'needs_permission';
        const needsFolderPick = isDirect && (status === 'not_configured' || status === 'missing_folder');
        const isMissing = isDirect && status === 'missing_folder';
        const hasFolderIssue = isDirect && status !== 'granted';

        if (settingsHeaderDot) {
            settingsHeaderDot.classList.toggle('hidden', !hasFolderIssue);
            settingsHeaderDot.classList.toggle('is-danger', isMissing);
        }

        if (quickFolderBar) {
            quickFolderBar.classList.remove('state-ok', 'state-warn', 'state-danger');
            if (isDirect && status === 'granted') {
                quickFolderBar.classList.add('state-ok');
            } else if (isMissing) {
                quickFolderBar.classList.add('state-danger');
            } else if (hasFolderIssue) {
                quickFolderBar.classList.add('state-warn');
            }
        }
        if (quickFolderTitle) {
            quickFolderTitle.textContent = !isDirect
                ? 'İndirilenler / Instagram_Downloader'
                : (folderName || 'Seçilmedi');
        }
        if (quickFolderSub) {
            if (!isDirect) {
                quickFolderSub.textContent = 'Standart Mod';
            } else if (status === 'granted') {
                quickFolderSub.textContent = '✓ Doğrudan yazma aktif';
            } else if (status === 'needs_permission') {
                quickFolderSub.textContent = 'Yazma izni yenilenmeli';
            } else if (status === 'missing_folder') {
                quickFolderSub.textContent = 'Klasör bulunamadı';
            } else {
                quickFolderSub.textContent = 'Hedef klasör seçin';
            }
        }
        if (quickFolderStatusIcon && quickFolderStatusSvg) {
            quickFolderStatusIcon.classList.remove('is-ok', 'is-warn', 'is-danger');
            if (!isDirect || status === 'granted') {
                quickFolderStatusIcon.classList.add('is-ok');
                quickFolderStatusSvg.style.setProperty('--icon-url', "url('icons/lucide/check.svg')");
                quickFolderStatusIcon.title = isDirect ? 'Doğrudan Klasöre Yaz aktif ve hazır' : 'Standart Mod aktif';
            } else if (isMissing) {
                quickFolderStatusIcon.classList.add('is-danger');
                quickFolderStatusSvg.style.setProperty('--icon-url', "url('icons/lucide/alert-circle.svg')");
                quickFolderStatusIcon.title = 'Hedef klasör bulunamadı';
            } else {
                quickFolderStatusIcon.classList.add('is-warn');
                quickFolderStatusSvg.style.setProperty('--icon-url', "url('icons/lucide/alert-circle.svg')");
                quickFolderStatusIcon.title = status === 'needs_permission' ? 'Yazma izni yenilenmeli' : 'Hedef klasör seçilmedi';
            }
        }

        if (folderAlertBanner) {
            const showBannerInPanel = hasFolderIssue && !isSettingsTabActive;
            folderAlertBanner.classList.toggle('hidden', !showBannerInPanel);
            if (showBannerInPanel) {
                const label = folderName ? `"${folderName}"` : 'Hedef klasör';
                if (folderAlertText) {
                    if (status === 'missing_folder') {
                        folderAlertText.textContent = `${label} taşınmış, silinmiş veya erişilemiyor. Ayarlar'dan yeni klasör seçin.`;
                    } else if (status === 'needs_permission') {
                        folderAlertText.textContent = `${label} klasörüne yazma izni yenilenmeli. Ayarlar'da tek tıkla onaylayın.`;
                    } else {
                        folderAlertText.textContent = 'Doğrudan Klasöre Yaz modu açık. Önce Ayarlar\'dan hedef klasörü seçin.';
                    }
                }
                if (alertPrimaryBtn && alertPrimaryLabel) {
                    alertPrimaryBtn.classList.toggle('is-danger', isMissing);
                    alertPrimaryLabel.textContent = showRenew ? 'Ayarlar\'da İzni Yenile' : 'Ayarlar\'da Klasör Seç';
                    alertPrimaryLabel.classList.add('casio-blink');
                }
            }
        }

        if (conflictAlertBanner) {
            conflictAlertBanner.classList.toggle('hidden', !(!isDirect && Boolean(conflict.detected)));
        }
    }

    function refreshDirectFolderState(onDone) {
        chrome.runtime.sendMessage({ action: 'GET_DIRECT_FOLDER_STATE' }, (res) => {
            if (!chrome.runtime.lastError && res) {
                renderDirectFolderUI(res);
            }
            if (typeof onDone === 'function') onDone();
        });
    }

    function formatCompactCount(num) {
        const n = Math.max(0, Math.floor(Number(num) || 0));
        if (n < 1000) return String(n);
        if (n < 10000) {
            const k = Math.floor(n / 100) / 10;
            return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
        }
        if (n < 1000000) {
            return `${Math.floor(n / 1000)}K`;
        }
        const m = Math.floor(n / 100000) / 10;
        return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }

    function showConfirmModal(message, confirmLabel, onConfirm) {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);display:flex;justify-content:center;align-items:center;z-index:9999;padding:14px;';
        const box = document.createElement('div');
        box.style.cssText = 'background:var(--card-bg);padding:16px;border-radius:12px;width:100%;max-width:290px;text-align:center;color:var(--text-color);border:1px solid var(--border-color);box-shadow:0 12px 32px rgba(0,0,0,0.45);';

        const p = document.createElement('p');
        p.style.cssText = 'margin:0 0 14px;font-size:12px;line-height:1.5;color:var(--text-color);';
        p.textContent = message;

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;gap:8px;justify-content:center;';

        const yesBtn = document.createElement('button');
        yesBtn.type = 'button';
        yesBtn.textContent = confirmLabel || 'Evet, Sil';
        yesBtn.style.cssText = 'padding:7px 14px;background:#ef4444;color:#fff;border:none;border-radius:7px;cursor:pointer;font-size:12px;font-weight:600;';

        const noBtn = document.createElement('button');
        noBtn.type = 'button';
        noBtn.textContent = 'İptal';
        noBtn.style.cssText = 'padding:7px 14px;background:var(--hover-bg);color:var(--text-color);border:1px solid var(--border-color);border-radius:7px;cursor:pointer;font-size:12px;font-weight:600;';

        noBtn.addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.remove();
        });
        yesBtn.addEventListener('click', () => {
            overlay.remove();
            if (typeof onConfirm === 'function') onConfirm();
        });

        btnRow.appendChild(yesBtn);
        btnRow.appendChild(noBtn);
        box.appendChild(p);
        box.appendChild(btnRow);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
    }

    function updateClearCompletedVisibility() {
        if (!clearCompletedBtn) return;
        const isCompleted = activeListTab === 'completed';
        const hasItems = isCompleted ? lastCompletedCount > 0 : allProfiles.length > 0;
        clearCompletedBtn.classList.toggle('hidden', !hasItems);
        clearCompletedBtn.title = isCompleted
            ? 'Tamamlandı listesini temizle'
            : 'Tüm indirme geçmişini temizle';
    }

    let listTabsSlideTimer = null;
    let lastListTabsLeft = null;

    function syncListTabsGlider(animate = false) {
        if (!listTabsGlider) return;
        const activeBtn = activeListTab === 'profiles' ? listTabProfiles : listTabCompleted;
        const tabsContainer = listTabsGlider.parentElement;
        if (!activeBtn || !tabsContainer) return;

        const w = activeBtn.offsetWidth;
        const x = activeBtn.offsetLeft;
        const containerW = tabsContainer.clientWidth;
        if (!w || !containerW) return;
        const rightInset = Math.max(0, containerW - (x + w));

        if (!animate && tabsContainer.classList.contains('is-sliding')) {
            return;
        }

        listTabsGlider.classList.remove('slide-right', 'slide-left');
        if (animate && lastListTabsLeft !== null && x !== lastListTabsLeft) {
            listTabsGlider.classList.add(x > lastListTabsLeft ? 'slide-right' : 'slide-left');
            tabsContainer.classList.add('is-sliding');
            if (listTabsSlideTimer) clearTimeout(listTabsSlideTimer);
            listTabsSlideTimer = setTimeout(() => {
                tabsContainer.classList.remove('is-sliding');
            }, 470);
        }

        listTabsGlider.style.left = `${x}px`;
        listTabsGlider.style.right = `${rightInset}px`;
        lastListTabsLeft = x;

        if (!listTabsGlider.classList.contains('is-ready')) {
            listTabsGlider.classList.add('is-ready');
        }
    }

    function updateListScrollFade(listEl) {
        if (!listEl) return;
        const maxScroll = listEl.scrollHeight - listEl.clientHeight;
        if (maxScroll <= 2) {
            listEl.classList.remove('fade-top', 'fade-bottom');
            return;
        }
        listEl.classList.toggle('fade-top', listEl.scrollTop > 2);
        listEl.classList.toggle('fade-bottom', listEl.scrollTop < maxScroll - 2);
    }

    function switchListTab(tab) {
        activeListTab = tab === 'profiles' ? 'profiles' : 'completed';
        const isCompleted = activeListTab === 'completed';

        if (listTabCompleted) {
            listTabCompleted.classList.toggle('active', isCompleted);
            listTabCompleted.setAttribute('aria-selected', String(isCompleted));
        }
        if (listTabProfiles) {
            listTabProfiles.classList.toggle('active', !isCompleted);
            listTabProfiles.setAttribute('aria-selected', String(!isCompleted));
        }
        if (completedPane) completedPane.classList.toggle('hidden', !isCompleted);
        if (profilesPane) profilesPane.classList.toggle('hidden', isCompleted);

        syncListTabsGlider(true);
        updateClearCompletedVisibility();
        if (!isCompleted) {
            setTimeout(() => refreshProfilesList(), 470);
        }
        requestAnimationFrame(() => {
            updateListScrollFade(completedListEl);
            updateListScrollFade(profilesListEl);
        });
    }

    function renderCompletedList(items) {
        if (!completedSection || !completedListEl) return;
        const list = Array.isArray(items) ? items : [];
        const renderKey = list.map((it) => `${it.id || ''}:${it.filename || ''}`).join('|');
        if (renderKey === lastCompletedRenderKey && list.length === lastCompletedCount) return;
        lastCompletedRenderKey = renderKey;
        lastCompletedCount = list.length;
        if (completedCountEl) completedCountEl.textContent = String(list.length);
        if (completedEmptyEl) completedEmptyEl.classList.toggle('hidden', list.length > 0);
        updateClearCompletedVisibility();
        syncListTabsGlider(false);
        if (list.length === 0) {
            completedListEl.innerHTML = '';
            return;
        }

        completedListEl.innerHTML = '';
        for (const item of list) {
            const row = document.createElement('div');
            row.className = 'completed-item';

            const normPath = String(item.filename || '').replace(/\\/g, '/');
            const pathParts = normPath.split('/').filter(Boolean);
            const baseName = pathParts[pathParts.length - 1] || normPath || 'medya';
            const parentFolder = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : '';
            const isVideo = item.mediaType === 'video' || /\.(mp4|webm|mov)$/i.test(baseName);
            const typeLabel = isVideo ? 'Video' : 'Fotoğraf';

            let timeLabel = '';
            if (item.completedAt) {
                const dt = new Date(item.completedAt);
                if (!Number.isNaN(dt.getTime())) {
                    timeLabel = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
                }
            } else {
                const tm = baseName.match(/_\d{8}_(\d{2})(\d{2})_/);
                if (tm) timeLabel = `${tm[1]}:${tm[2]}`;
            }

            const folderLabel = /^(Posts|Reels|Stories)$/i.test(parentFolder)
                ? parentFolder
                : (normPath.includes('/Collections/') ? 'Koleksiyon' : '');

            const info = document.createElement('div');
            info.className = 'completed-item-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'completed-item-name';
            nameEl.textContent = `@${item.username || 'instagram'} · ${typeLabel}${timeLabel ? ` · ${timeLabel}` : ''}`;
            nameEl.title = item.filename || baseName;

            const metaEl = document.createElement('div');
            metaEl.className = 'completed-item-meta';
            const modeLabel = item.downloadMode === 'direct_folder' ? 'Doğrudan' : 'Standart';
            metaEl.textContent = folderLabel ? `${modeLabel} · ${folderLabel}` : modeLabel;
            metaEl.title = baseName;

            info.appendChild(nameEl);
            info.appendChild(metaEl);

            const actions = document.createElement('div');
            actions.className = 'completed-item-actions';

            const previewBtn = document.createElement('button');
            previewBtn.type = 'button';
            previewBtn.className = 'completed-action-btn';
            previewBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/external-link.svg')"></span>`;
            previewBtn.title = 'Yeni Sekmede Önizle';
            previewBtn.addEventListener('click', async () => {
                if (item.downloadMode === 'direct_folder') {
                    const r = await openDirectFileInNewTab(item.filename, { configuredDownloadFolder: 'Instagram_Downloader' });
                    if (!r.ok) {
                        if (r.status === 'needs_permission') {
                            showStatus('Önizleme için Ayarlar\'dan klasör iznini yenileyin.', true, 3000);
                        } else {
                            showStatus('Dosya klasörde bulunamadı.', true, 2600);
                        }
                    }
                } else if (typeof item.downloadId === 'number' && chrome.downloads) {
                    if (chrome.downloads.open) {
                        chrome.downloads.open(item.downloadId);
                    } else if (chrome.downloads.show) {
                        chrome.downloads.show(item.downloadId);
                    }
                } else {
                    showStatus('Bu dosya için önizleme kullanılamıyor.', true, 2400);
                }
            });

            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'completed-action-btn';
            copyBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/clipboard-copy.svg')"></span>`;
            copyBtn.title = 'Klasör Yolunu Kopyala';
            copyBtn.addEventListener('click', async () => {
                const copyPath = buildCopyableFolderPath(item.filename);
                try {
                    await navigator.clipboard.writeText(copyPath);
                    showStatus(`Klasör yolu kopyalandı: ${copyPath}`, false, 2800);
                } catch (_) {
                    showStatus('Panoya kopyalanamadı!', true, 2400);
                }
            });

            const deleteBtn = document.createElement('button');
            deleteBtn.type = 'button';
            deleteBtn.className = 'completed-action-btn completed-delete-btn';
            deleteBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/trash-2.svg')"></span>`;
            deleteBtn.title = 'Listeden Kaldır';
            deleteBtn.addEventListener('click', () => {
                chrome.runtime.sendMessage({ action: 'REMOVE_RECENT_COMPLETED_ITEM', id: item.id }, (res) => {
                    if (chrome.runtime.lastError || !res || !res.ok) return;
                    renderCompletedList(res.items || []);
                    showStatus('Öğe listeden kaldırıldı.', false, 2000);
                });
            });

            actions.appendChild(previewBtn);
            actions.appendChild(copyBtn);
            actions.appendChild(deleteBtn);
            row.appendChild(info);
            row.appendChild(actions);
            completedListEl.appendChild(row);
        }
        requestAnimationFrame(() => updateListScrollFade(completedListEl));
    }

    function refreshCompletedList(onDone) {
        chrome.runtime.sendMessage({ action: 'GET_RECENT_COMPLETED' }, (res) => {
            if (!chrome.runtime.lastError && res) {
                renderCompletedList(res.items || []);
            }
            if (typeof onDone === 'function') onDone();
        });
    }

    function updateProfilesSortButton() {
        if (!profilesSortBtn) return;
        if (profilesSortMode === 'recent') {
            profilesSortBtn.textContent = 'Son ↓';
            profilesSortBtn.title = 'Sıralama: En son indirilen üstte (değiştirmek için tıklayın)';
        } else if (profilesSortMode === 'az') {
            profilesSortBtn.textContent = 'A–Z';
            profilesSortBtn.title = 'Sıralama: Alfabetik A–Z (değiştirmek için tıklayın)';
        } else {
            profilesSortBtn.textContent = 'Sayı ↓';
            profilesSortBtn.title = 'Sıralama: En çok indirilen üstte (değiştirmek için tıklayın)';
        }
    }

    function renderProfilesList(force = false) {
        if (!profilesListEl) return;
        const rawQuery = profilesSearchInput ? profilesSearchInput.value : '';
        const query = rawQuery.trim().toLowerCase().replace(/^@+/, '');
        const baseFiltered = query
            ? allProfiles.filter((p) => String(p.username || '').toLowerCase().includes(query))
            : allProfiles.slice();

        const filtered = baseFiltered.sort((a, b) => {
            if (profilesSortMode === 'recent') {
                return ((Number(b.lastAt) || 0) - (Number(a.lastAt) || 0)) || (b.count - a.count) || a.username.localeCompare(b.username);
            }
            if (profilesSortMode === 'az') {
                return a.username.localeCompare(b.username);
            }
            return (b.count - a.count) || a.username.localeCompare(b.username);
        });

        const renderKey = `${profilesSortMode}|${query}|${filtered.map((p) => `${p.username}:${p.count}:${p.completed ? 1 : 0}:${p.lastAt || 0}`).join(',')}`;
        if (!force && renderKey === lastProfilesRenderKey) return;
        lastProfilesRenderKey = renderKey;

        if (profilesEmptyEl) {
            if (allProfiles.length === 0) {
                profilesEmptyEl.textContent = 'Henüz indirilmiş profil yok.';
                profilesEmptyEl.classList.remove('hidden');
            } else if (filtered.length === 0) {
                profilesEmptyEl.textContent = 'Aramayla eşleşen profil bulunamadı.';
                profilesEmptyEl.classList.remove('hidden');
            } else {
                profilesEmptyEl.classList.add('hidden');
            }
        }

        profilesListEl.innerHTML = '';
        const frag = document.createDocumentFragment();
        for (const profile of filtered) {
            const username = String(profile.username || '').trim();
            if (!username) continue;

            const row = document.createElement('div');
            row.className = 'completed-item';

            const info = document.createElement('div');
            info.className = 'completed-item-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'completed-item-name';
            nameEl.style.display = 'inline-flex';
            nameEl.style.alignItems = 'center';
            nameEl.textContent = `@${username}`;
            nameEl.title = profile.completed
                ? `@${username} · ${profile.count} dosya (tümü indirildi)`
                : `@${username} · ${profile.count} dosya`;

            if (profile.completed) {
                const checkIcon = document.createElement('span');
                checkIcon.className = 'lucide-icon lucide-xs profile-done-check';
                checkIcon.style.setProperty('--icon-url', "url('icons/lucide/check.svg')");
                checkIcon.title = 'Profil tamamen indirildi';
                nameEl.appendChild(checkIcon);
            }

            info.appendChild(nameEl);

            const actions = document.createElement('div');
            actions.className = 'completed-item-actions';

            const exactCount = Number(profile.count || 0);
            const countBadge = document.createElement('span');
            countBadge.className = 'profile-count-badge';
            countBadge.textContent = formatCompactCount(exactCount);
            countBadge.title = `${exactCount.toLocaleString('tr-TR')} dosya indirildi`;

            const openProfileBtn = document.createElement('button');
            openProfileBtn.type = 'button';
            openProfileBtn.className = 'completed-action-btn';
            openProfileBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/external-link.svg')"></span>`;
            openProfileBtn.title = 'Profili Instagram\'da Aç';
            openProfileBtn.addEventListener('click', () => {
                chrome.tabs.create({ url: `https://www.instagram.com/${encodeURIComponent(username)}/` });
            });

            const copyFolderBtn = document.createElement('button');
            copyFolderBtn.type = 'button';
            copyFolderBtn.className = 'completed-action-btn';
            copyFolderBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/clipboard-copy.svg')"></span>`;
            copyFolderBtn.title = 'Klasör Yolunu Kopyala';
            copyFolderBtn.addEventListener('click', async () => {
                const copyPath = buildCopyableFolderPath(`Instagram_Downloader/${username}/_`);
                try {
                    await navigator.clipboard.writeText(copyPath);
                    showStatus(`Klasör yolu kopyalandı: ${copyPath}`, false, 2800);
                } catch (_) {
                    showStatus('Panoya kopyalanamadı!', true, 2400);
                }
            });

            const deleteProfileBtn = document.createElement('button');
            deleteProfileBtn.type = 'button';
            deleteProfileBtn.className = 'completed-action-btn completed-delete-btn';
            deleteProfileBtn.innerHTML = `<span class="lucide-icon lucide-sm" style="--icon-url: url('icons/lucide/trash-2.svg')"></span>`;
            deleteProfileBtn.title = 'Profil Geçmişini Sil';
            deleteProfileBtn.addEventListener('click', () => {
                showConfirmModal(
                    `@${username} profilinin indirme geçmişi (${exactCount.toLocaleString('tr-TR')} dosya) silinsin mi? Bu profilde tekrar indirme yapıldığında medyalar yeniden indirilir.`,
                    'Evet, Sil',
                    () => {
                        chrome.runtime.sendMessage({ action: 'DELETE_PROFILE_HISTORY', username }, (res) => {
                            if (chrome.runtime.lastError || !res || !res.success) {
                                showStatus('Profil geçmişi silinemedi!', true, 2600);
                                return;
                            }
                            lastProfilesRenderKey = '';
                            refreshProfilesList();
                            showStatus(`@${username} geçmişi silindi.`, false, 2400);
                        });
                    }
                );
            });

            actions.appendChild(countBadge);
            actions.appendChild(openProfileBtn);
            actions.appendChild(copyFolderBtn);
            actions.appendChild(deleteProfileBtn);
            row.appendChild(info);
            row.appendChild(actions);
            frag.appendChild(row);
        }
        profilesListEl.appendChild(frag);
        requestAnimationFrame(() => updateListScrollFade(profilesListEl));
    }

    function refreshProfilesList(onDone) {
        chrome.runtime.sendMessage({ action: 'GET_DOWNLOADED_PROFILES' }, (res) => {
            if (!chrome.runtime.lastError && res && res.success) {
                allProfiles = Array.isArray(res.profiles) ? res.profiles : [];
                if (profilesCountEl) profilesCountEl.textContent = String(allProfiles.length);
                if (profilesToolbar) {
                    profilesToolbar.classList.toggle('hidden', allProfiles.length <= 1);
                }
                if (profilesSearchInput) {
                    profilesSearchInput.classList.toggle('hidden', allProfiles.length <= 6);
                    if (allProfiles.length === 0 && profilesSearchInput.value) {
                        profilesSearchInput.value = '';
                    }
                }
                updateProfilesSortButton();
                updateClearCompletedVisibility();
                syncListTabsGlider(false);
                renderProfilesList();
            }
            if (typeof onDone === 'function') onDone();
        });
    }

    // Başlangıç yüklemesi: Zero-CLS (sıfır zıplama) hidrasyon
    let panelHydrated = false;
    function revealSidePanel() {
        if (panelHydrated) return;
        panelHydrated = true;
        requestAnimationFrame(() => {
            syncListTabsGlider(false);
            updateListScrollFade(completedListEl);
            updateListScrollFade(profilesListEl);
            document.body.classList.add('is-hydrated');
        });
    }

    const panelHydrateFallback = setTimeout(revealSidePanel, 350);
    syncActiveTabContext();
    refreshBulkBanner();

    Promise.all([
        new Promise((resolve) => loadAndApplyTheme(resolve)),
        new Promise((resolve) => refreshDirectFolderState(resolve)),
        new Promise((resolve) => refreshCompletedList(resolve)),
        new Promise((resolve) => refreshProfilesList(resolve))
    ]).finally(() => {
        clearTimeout(panelHydrateFallback);
        revealSidePanel();
    });
    window.addEventListener('resize', () => {
        syncListTabsGlider(false);
        updateListScrollFade(completedListEl);
        updateListScrollFade(profilesListEl);
    });

    if (completedListEl) {
        completedListEl.addEventListener('scroll', () => updateListScrollFade(completedListEl), { passive: true });
    }
    if (profilesListEl) {
        profilesListEl.addEventListener('scroll', () => updateListScrollFade(profilesListEl), { passive: true });
    }

    function refreshAllPanelData() {
        refreshBulkBanner();
        refreshDirectFolderState();
        refreshCompletedList();
        refreshProfilesList();
    }

    setInterval(() => {
        if (document.hidden) return;
        refreshAllPanelData();
    }, 2500);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            syncActiveTabContext();
            refreshAllPanelData();
        }
    });

    // Olay dinleyicileri
    if (listTabCompleted) listTabCompleted.addEventListener('click', () => switchListTab('completed'));
    if (listTabProfiles) listTabProfiles.addEventListener('click', () => switchListTab('profiles'));
    if (profilesSearchInput) profilesSearchInput.addEventListener('input', () => renderProfilesList(true));
    if (profilesSortBtn) {
        profilesSortBtn.addEventListener('click', () => {
            profilesSortMode = profilesSortMode === 'count' ? 'recent' : (profilesSortMode === 'recent' ? 'az' : 'count');
            updateProfilesSortButton();
            renderProfilesList(true);
        });
    }
    if (openSettingsBtn) openSettingsBtn.addEventListener('click', openSettingsPage);
    if (alertPrimaryBtn) alertPrimaryBtn.addEventListener('click', openSettingsPage);
    if (conflictEnableDirectBtn) conflictEnableDirectBtn.addEventListener('click', openSettingsPage);

    if (conflictDismissBtn) {
        conflictDismissBtn.addEventListener('click', () => {
            chrome.runtime.sendMessage({ action: 'DISMISS_CONFLICT_HINT' }, () => {
                if (conflictAlertBanner) conflictAlertBanner.classList.add('hidden');
            });
        });
    }

    if (pauseBulkBtn) {
        pauseBulkBtn.addEventListener('click', () => {
            pauseBulkBtn.disabled = true;
            const action = currentBulkPaused ? 'RESUME_PROFILE_BULK_DOWNLOAD' : 'PAUSE_PROFILE_BULK_DOWNLOAD';
            chrome.runtime.sendMessage({ action }, () => {
                pauseBulkBtn.disabled = false;
                showStatus(currentBulkPaused ? 'Devam ediliyor...' : 'Duraklatıldı (kaldığı yer kaydedildi)!', false, 2200);
                setTimeout(refreshBulkBanner, 250);
            });
        });
    }

    if (stopBulkBtn) {
        stopBulkBtn.addEventListener('click', () => {
            stopBulkBtn.disabled = true;
            chrome.runtime.sendMessage({ action: 'STOP_PROFILE_BULK_DOWNLOAD' }, () => {
                stopBulkBtn.disabled = false;
                showStatus('Arka plan indirmesi iptal edildi!', false, 2200);
                setTimeout(refreshBulkBanner, 400);
            });
        });
    }

    carouselRadios.forEach((radio) => {
        radio.addEventListener('change', (e) => {
            chrome.storage.local.set({ carouselMode: e.target.value });
            showStatus('Ayar kaydedildi!', false, 2000);
        });
    });

    if (clearCompletedBtn) {
        clearCompletedBtn.addEventListener('click', () => {
            if (activeListTab === 'profiles') {
                showConfirmModal(
                    "Tüm indirme geçmişi silinecek. 'Tümünü İndir' dendiğinde daha önce indirilenler de en baştan indirilecek. Onaylıyor musunuz?",
                    'Evet, Sil',
                    () => {
                        chrome.runtime.sendMessage({ action: 'CLEAR_ALL_HISTORY' }, (res) => {
                            if (chrome.runtime.lastError || !res || !res.success) {
                                showStatus('Geçmiş temizlenemedi!', true, 2600);
                                return;
                            }
                            lastProfilesRenderKey = '';
                            refreshProfilesList();
                            showStatus('Tüm indirme geçmişi temizlendi!', false, 2600);
                        });
                    }
                );
                return;
            }
            chrome.runtime.sendMessage({ action: 'CLEAR_RECENT_COMPLETED' }, () => {
                renderCompletedList([]);
                showStatus('Tamamlandı listesi temizlendi!', false, 2000);
            });
        });
    }

    // Kılavuz & Hakkında Modalları
    const guideBtn = document.getElementById('guide-btn');
    const guideModal = document.getElementById('guide-modal');
    const closeGuide = document.getElementById('close-guide');
    const guideOpenFsBtn = document.getElementById('guide-open-fs-btn');
    const aboutBtn = document.getElementById('about-btn');
    const aboutModal = document.getElementById('about-modal');
    const closeAbout = document.getElementById('close-about');
    const versionSpan = document.getElementById('app-version');

    if (guideOpenFsBtn) {
        guideOpenFsBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: 'chrome://settings/content/filesystem' });
        });
    }

    if (versionSpan) {
        const manifest = chrome.runtime.getManifest();
        versionSpan.textContent = manifest.version;
    }

    if (guideBtn && guideModal && closeGuide) {
        guideBtn.addEventListener('click', () => {
            if (aboutModal) aboutModal.classList.add('hidden');
            guideModal.classList.remove('hidden');
        });
        closeGuide.addEventListener('click', () => guideModal.classList.add('hidden'));
        guideModal.addEventListener('click', (e) => {
            if (e.target === guideModal) guideModal.classList.add('hidden');
        });
    }

    if (aboutBtn && aboutModal && closeAbout) {
        aboutBtn.addEventListener('click', () => {
            if (guideModal) guideModal.classList.add('hidden');
            aboutModal.classList.remove('hidden');
        });
        closeAbout.addEventListener('click', () => aboutModal.classList.add('hidden'));
        aboutModal.addEventListener('click', (e) => {
            if (e.target === aboutModal) aboutModal.classList.add('hidden');
        });
    }

    // Güncelleme, Sürüm Notları & Buy Me a Coffee Destek Banner'ları
    const updateAlertBanner = document.getElementById('update-alert-banner');
    const updateAlertText = document.getElementById('update-alert-text');
    const updateDismissBtn = document.getElementById('update-dismiss-btn');
    const updateDownloadBtn = document.getElementById('update-download-btn');

    const whatsnewBanner = document.getElementById('whatsnew-banner');
    const whatsnewText = document.getElementById('whatsnew-text');
    const whatsnewDismissBtn = document.getElementById('whatsnew-dismiss-btn');
    const whatsnewNotesBtn = document.getElementById('whatsnew-notes-btn');

    const supportBanner = document.getElementById('support-milestone-banner');
    const supportText = document.getElementById('support-milestone-text');
    const supportDismissBtn = document.getElementById('support-dismiss-btn');
    const supportCtaBtn = document.getElementById('support-cta-btn');

    const aboutSupportBtn = document.getElementById('about-support-btn');
    const aboutCheckUpdateBtn = document.getElementById('about-check-update-btn');
    const aboutGithubBtn = document.getElementById('about-github-btn');
    const aboutUpdateStatus = document.getElementById('about-update-status');

    let latestUpdateInfo = null;
    let activeSupportMilestone = 0;

    function renderUpdateBanner(info) {
        latestUpdateInfo = info;
        if (!updateAlertBanner) return;
        if (!info || info.storeManaged || !info.hasUpdate || !info.latestVersion) {
            updateAlertBanner.classList.add('hidden');
            return;
        }
        if (updateAlertText) {
            updateAlertText.innerHTML = `Yeni sürüm hazır: <b>v${info.latestVersion}</b> (mevcut: v${info.currentVersion})`;
        }
        updateAlertBanner.classList.remove('hidden');
    }

    async function initUpdateAndSupportUI() {
        // 1. Güncelleme kontrolü (Chrome Web Store dışı kurulumlarda)
        try {
            if (isStoreManagedExtension()) {
                if (aboutCheckUpdateBtn) aboutCheckUpdateBtn.classList.add('hidden');
                if (aboutUpdateStatus) {
                    aboutUpdateStatus.textContent = 'Chrome Web Store ile otomatik güncellenir.';
                }
            } else {
                const cached = await getCachedUpdateInfo();
                renderUpdateBanner(cached);
                checkForUpdates({ force: false }).then(renderUpdateBanner).catch(() => {});
            }
        } catch (_) {}

        // 2. Güncelleme sonrası "Yeni sürüme güncellendi" bildirimi
        try {
            const wn = await getWhatsNewInfo();
            if (wn && whatsnewBanner) {
                if (whatsnewText) {
                    whatsnewText.innerHTML = `IG Downloader Pro <b>v${wn.version}</b> sürümüne güncellendi!`;
                }
                whatsnewBanner.classList.remove('hidden');
            }
        } catch (_) {}

        // 3. Nazik Buy Me a Coffee kilometre taşı hatırlatıcısı (100, 500, 1500, ...)
        try {
            chrome.runtime.sendMessage({ action: 'GET_HISTORY_STATS' }, async (res) => {
                if (chrome.runtime.lastError || !res || !res.success) return;
                const total = Number(res.itemsCount) || 0;
                const reminder = await getSupportReminderInfo(total);
                if (!reminder || !reminder.needed || !supportBanner) return;
                activeSupportMilestone = reminder.milestone;
                if (supportText) {
                    supportText.innerHTML = `<b>${total.toLocaleString('tr-TR')}</b> medya indirdiniz! IG Downloader Pro tamamen ücretsizdir. Geliştirmeye bir kahve ile destek olmak ister misiniz?`;
                }
                supportBanner.classList.remove('hidden');
            });
        } catch (_) {}
    }

    if (updateDismissBtn) {
        updateDismissBtn.addEventListener('click', async () => {
            if (latestUpdateInfo && latestUpdateInfo.latestVersion) {
                await dismissUpdateVersion(latestUpdateInfo.latestVersion);
            }
            if (updateAlertBanner) updateAlertBanner.classList.add('hidden');
        });
    }

    if (updateDownloadBtn) {
        updateDownloadBtn.addEventListener('click', () => {
            const targetUrl = (latestUpdateInfo && (latestUpdateInfo.downloadUrl || latestUpdateInfo.releaseUrl))
                || `https://github.com/${GITHUB_REPO}/releases/latest`;
            chrome.tabs.create({ url: targetUrl });
        });
    }

    if (whatsnewDismissBtn) {
        whatsnewDismissBtn.addEventListener('click', async () => {
            await dismissWhatsNew();
            if (whatsnewBanner) whatsnewBanner.classList.add('hidden');
        });
    }

    if (whatsnewNotesBtn) {
        whatsnewNotesBtn.addEventListener('click', async () => {
            await dismissWhatsNew();
            if (whatsnewBanner) whatsnewBanner.classList.add('hidden');
            chrome.tabs.create({ url: `https://github.com/${GITHUB_REPO}/releases/latest` });
        });
    }

    if (supportDismissBtn) {
        supportDismissBtn.addEventListener('click', async () => {
            await recordSupportAction('dismiss', activeSupportMilestone);
            if (supportBanner) supportBanner.classList.add('hidden');
        });
    }

    if (supportCtaBtn) {
        supportCtaBtn.addEventListener('click', async () => {
            await recordSupportAction('click', activeSupportMilestone);
            if (supportBanner) supportBanner.classList.add('hidden');
            chrome.tabs.create({ url: SUPPORT_URL });
        });
    }

    if (aboutSupportBtn) {
        aboutSupportBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: SUPPORT_URL });
        });
    }

    if (aboutGithubBtn) {
        aboutGithubBtn.addEventListener('click', () => {
            chrome.tabs.create({ url: `https://github.com/${GITHUB_REPO}` });
        });
    }

    if (aboutCheckUpdateBtn) {
        aboutCheckUpdateBtn.addEventListener('click', async () => {
            if (isStoreManagedExtension()) return;
            aboutCheckUpdateBtn.disabled = true;
            if (aboutUpdateStatus) aboutUpdateStatus.textContent = 'Kontrol ediliyor...';
            const info = await checkForUpdates({ force: true });
            aboutCheckUpdateBtn.disabled = false;
            renderUpdateBanner(info);
            if (aboutUpdateStatus) {
                if (info.error) {
                    aboutUpdateStatus.textContent = `Kontrol başarısız: ${info.error}`;
                } else if (info.isNewer) {
                    aboutUpdateStatus.textContent = `Yeni sürüm bulundu: v${info.latestVersion}!`;
                } else {
                    aboutUpdateStatus.textContent = `En güncel sürümü kullanıyorsunuz (v${info.currentVersion}).`;
                }
            }
        });
    }

    initUpdateAndSupportUI();

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (guideModal) guideModal.classList.add('hidden');
            if (aboutModal) aboutModal.classList.add('hidden');
        }
    });
});
