// content.js
// İzole dünyada (Isolated World) çalışır.
// inject.js manifest.json üzerinden MAIN world'de document_start anında otomatik enjekte edilir.

const mediaCache = new Map(); // groupId (shortcode veya mediaId) -> MediaItem[]
const mediaIdToGroup = new Map(); // canonicalMediaId -> groupId
const storyByPkCache = new Map(); // canonicalStoryPk -> MediaItem
const storyReelCache = new Map(); // username (lowercase) veya storyReelId -> MediaItem[]
const MAX_CACHE_GROUPS = 500;

const igSessionMeta = {
    appId: '936619743392459',
    asbdId: '129477',
    lsd: null,
    fbDtsg: null,
    claim: null,
    postDocIds: [],
    profilePostsDocIds: [],
    profileReelsDocIds: [],
    profileUsers: {}
};

const KNOWN_POST_DOC_IDS = [
    '8845758582119845',
    '10015901848480474',
    '24368985919464652'
];

const EXCLUDED_PATH_SEGMENTS = new Set([
    'p', 'reel', 'reels', 'tv', 'explore', 'stories', 'your_activity',
    'direct', 'accounts', 'audio', 'locations', 'saved', 'tagged',
    'followers', 'following', 'liked_by', 'c', 'about', 'legal', 'api', 'graphql'
]);

const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// =========================================================================
// YARDIMCI FONKSİYONLAR
// =========================================================================

function canonicalMediaId(id) {
    if (id === null || id === undefined) return null;
    return String(id).split('_')[0];
}

const EXCLUDED_SHORTCODE_SEGMENTS = new Set([
    'audio', 'videos', 'effects', 'camera', 'create', 'popular', 'explore',
    'reels', 'reel', 'posts', 'stories', 'saved', 'tagged', 'comments',
    'liked_by', 'followers', 'following', 'direct', 'accounts', 'locations'
]);

function extractShortcodeFromUrl(urlOrPath) {
    if (!urlOrPath || typeof urlOrPath !== 'string') return null;
    // /reels/audio/12345 gibi ses/efekt linklerini gönderi kısa kodu sanma!
    if (/\/(?:reels?|p|tv)\/(?:audio|effects|camera|create|videos)(?:\/|$|\?)/i.test(urlOrPath)) {
        return null;
    }
    const match = urlOrPath.match(/(?:^|\/)(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{7,16})(?:\/|$|\?)/);
    if (!match) return null;
    const candidate = match[1];
    if (EXCLUDED_SHORTCODE_SEGMENTS.has(candidate.toLowerCase())) return null;
    return candidate;
}

function shortcodeToMediaId(shortcode) {
    if (!shortcode || typeof shortcode !== 'string') return null;
    // Standart Instagram shortcode uzunluğu genelde 6-15 karakterdir
    if (shortcode.length < 5 || shortcode.length > 16) return null;
    try {
        let id = 0n;
        for (let i = 0; i < shortcode.length; i++) {
            const idx = SHORTCODE_ALPHABET.indexOf(shortcode[i]);
            if (idx === -1) return null;
            id = id * 64n + BigInt(idx);
        }
        return id > 0n ? id.toString() : null;
    } catch (_) {
        return null;
    }
}

function getCdnUrlExpiryMs(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const u = new URL(url);
        const oe = u.searchParams.get('oe');
        if (oe && /^[0-9a-fA-F]+$/.test(oe)) {
            return parseInt(oe, 16) * 1000;
        }
    } catch (_) {}
    return null;
}

function isCdnUrlExpired(url) {
    const exp = getCdnUrlExpiryMs(url);
    if (!exp) return false;
    // Süresinin dolmasına 60 saniyeden az kaldıysa yenile
    return Date.now() >= (exp - 60000);
}

function isCroppedCdnUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\/c\d+\.\d+\.\d+\.\d+a?\//i.test(url) || /[/_](?:s|p)(?:150|240|320|480|640)x(?:150|240|320|480|640)[/_]/i.test(url);
}

function isValidUsername(name) {
    return Boolean(name && typeof name === 'string' && name !== 'unknown' && name !== 'instagram_user');
}

function getCsrfToken() {
    const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
}

function getLsdToken() {
    if (igSessionMeta.lsd) return igSessionMeta.lsd;
    const input = document.querySelector('input[name="lsd"]');
    if (input && input.value) {
        igSessionMeta.lsd = input.value;
        return input.value;
    }
    return '';
}

function simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash).toString(16);
}

function extractFilenameStem(url) {
    if (!url || typeof url !== 'string') return '';
    try {
        if (url.startsWith('blob:')) return url;
        const u = new URL(url);
        const parts = u.pathname.split('/').filter(Boolean);
        const last = parts[parts.length - 1] || '';
        // Uzantıyı (.jpg / .webp / .heic / .mp4) atarak temel dosya gövdesini karşılaştır
        return last.replace(/\.[a-z0-9]{2,5}$/i, '');
    } catch (_) {
        return url;
    }
}

// =========================================================================
// AKILLI ÖNBELLEK BİRLEŞTİRME (Yinelenen / düşük kaliteli kayıtları engeller)
// =========================================================================

function shouldUpgradeMediaItem(prev, next) {
    if (!prev) return true;
    if (!next) return false;

    // Gerçek video URL'si her zaman needsVideoFetch (kapak) kaydını yener
    const prevReadyVideo = prev.type === 'video' && !prev.needsVideoFetch && Boolean(prev.url);
    const nextReadyVideo = next.type === 'video' && !next.needsVideoFetch && Boolean(next.url);
    if (nextReadyVideo && !prevReadyVideo) return true;
    if (prevReadyVideo && !nextReadyVideo) return false;

    // Süresi dolmuş URL'yi yenisiyle değiştir
    if (prev.url && isCdnUrlExpired(prev.url) && next.url && !isCdnUrlExpired(next.url)) {
        return true;
    }

    // Kırpılmamış görsel, kırpılmış küçük resmi yener
    const prevCropped = isCroppedCdnUrl(prev.url);
    const nextCropped = isCroppedCdnUrl(next.url);
    if (prevCropped && !nextCropped && next.url) return true;
    if (!prevCropped && nextCropped) return false;

    // Daha yüksek çözünürlük kazanır
    const prevArea = (Number(prev.width) || 0) * (Number(prev.height) || 0);
    const nextArea = (Number(next.width) || 0) * (Number(next.height) || 0);
    if (nextArea > prevArea) return true;
    if (prevArea > nextArea) return false;

    // Eşit kalitede daha taze imzalı CDN URL'sini al
    const prevExp = getCdnUrlExpiryMs(prev.url) || 0;
    const nextExp = getCdnUrlExpiryMs(next.url) || 0;
    if (nextExp > prevExp) return true;

    return false;
}

function upsertMediaCache(items) {
    if (!Array.isArray(items) || items.length === 0) return;

    for (const raw of items) {
        if (!raw) continue;
        const normMediaId = canonicalMediaId(raw.mediaId);
        const shortcode = raw.shortcode || null;
        const groupId = shortcode || normMediaId;
        if (!groupId) continue;

        const item = {
            ...raw,
            mediaId: normMediaId || groupId,
            shortcode: shortcode,
            index: Number.isFinite(raw.index) ? raw.index : 0
        };

        if (normMediaId && shortcode) {
            if (!mediaIdToGroup.has(normMediaId) && mediaIdToGroup.size >= MAX_CACHE_GROUPS * 3) {
                const oldestMapKey = mediaIdToGroup.keys().next().value;
                if (oldestMapKey !== undefined) mediaIdToGroup.delete(oldestMapKey);
            }
            mediaIdToGroup.set(normMediaId, shortcode);
        }

        // Hikaye / Highlight önbellek indekslemesi
        if (item.isStory) {
            const pkKey = canonicalMediaId(item.storyPk || item.mediaId);
            if (pkKey) {
                const prevStory = storyByPkCache.get(pkKey);
                if (!prevStory || shouldUpgradeMediaItem(prevStory, item)) {
                    storyByPkCache.set(pkKey, {
                        ...prevStory,
                        ...item,
                        coverUrl: item.coverUrl || prevStory?.coverUrl || null,
                        username: isValidUsername(item.username) ? item.username : (prevStory?.username || 'unknown')
                    });
                }
                while (storyByPkCache.size > 400) {
                    const oldestPk = storyByPkCache.keys().next().value;
                    storyByPkCache.delete(oldestPk);
                }
            }

            const reelKeys = [];
            if (item.storyReelId) reelKeys.push(String(item.storyReelId));
            if (isValidUsername(item.username)) reelKeys.push(item.username.toLowerCase());
            for (const rk of reelKeys) {
                if (!storyReelCache.has(rk)) {
                    while (storyReelCache.size > 150) {
                        const oldestRk = storyReelCache.keys().next().value;
                        storyReelCache.delete(oldestRk);
                    }
                    storyReelCache.set(rk, []);
                }
                const reelList = storyReelCache.get(rk);
                const sIdx = reelList.findIndex((s) => canonicalMediaId(s.storyPk || s.mediaId) === pkKey);
                if (sIdx === -1) {
                    reelList.push(item);
                } else if (shouldUpgradeMediaItem(reelList[sIdx], item)) {
                    reelList[sIdx] = {
                        ...reelList[sIdx],
                        ...item,
                        coverUrl: item.coverUrl || reelList[sIdx].coverUrl || null,
                        username: isValidUsername(item.username) ? item.username : reelList[sIdx].username
                    };
                }
            }
        }

        if (!mediaCache.has(groupId)) {
            while (mediaCache.size >= MAX_CACHE_GROUPS) {
                const oldestKey = mediaCache.keys().next().value;
                mediaCache.delete(oldestKey);
            }
            mediaCache.set(groupId, []);
        }

        const list = mediaCache.get(groupId);
        const existingIdx = list.findIndex((e) => e.index === item.index);

        if (existingIdx === -1) {
            list.push(item);
            list.sort((a, b) => a.index - b.index);
        } else {
            const prev = list[existingIdx];
            if (shouldUpgradeMediaItem(prev, item)) {
                list[existingIdx] = {
                    ...prev,
                    ...item,
                    coverUrl: item.coverUrl || prev.coverUrl || null,
                    username: isValidUsername(item.username) ? item.username : prev.username,
                    isReel: Boolean(prev.isReel || item.isReel),
                    shortcode: item.shortcode || prev.shortcode
                };
            } else {
                // Mevcut URL daha iyi olsa bile eksik meta alanlarını tamamla
                if (!prev.coverUrl && item.coverUrl) prev.coverUrl = item.coverUrl;
                if (!isValidUsername(prev.username) && isValidUsername(item.username)) prev.username = item.username;
                if (item.isReel) prev.isReel = true;
                if (!prev.shortcode && item.shortcode) prev.shortcode = item.shortcode;
            }
        }
    }
}

function getCachedItemsForShortcode(shortcode) {
    if (!shortcode) return null;
    if (mediaCache.has(shortcode)) {
        return mediaCache.get(shortcode);
    }
    const mediaId = shortcodeToMediaId(shortcode);
    if (mediaId) {
        const mapped = mediaIdToGroup.get(mediaId);
        if (mapped && mediaCache.has(mapped)) return mediaCache.get(mapped);
        if (mediaCache.has(mediaId)) return mediaCache.get(mediaId);
    }
    for (const items of mediaCache.values()) {
        if (items.some((i) => i.shortcode === shortcode)) {
            return items;
        }
    }
    return null;
}

// =========================================================================
// ÖZEL MODAL FONKSİYONLARI
// =========================================================================

function createModal(message, isConfirm = false) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'ig-dl-modal-overlay';

        const box = document.createElement('div');
        box.className = 'ig-dl-modal-box';

        const content = document.createElement('div');
        content.className = 'ig-dl-modal-content';
        content.style.whiteSpace = 'pre-line';
        content.textContent = String(message || '');

        const actions = document.createElement('div');
        actions.className = 'ig-dl-modal-actions';

        function closeAndResolve(result) {
            overlay.classList.remove('ig-dl-modal-show');
            setTimeout(() => {
                if (overlay.parentElement) {
                    overlay.parentElement.removeChild(overlay);
                }
                resolve(result);
            }, 200);
        }

        if (isConfirm) {
            const noBtn = document.createElement('button');
            noBtn.className = 'ig-dl-modal-btn ig-dl-modal-btn-cancel';
            noBtn.textContent = 'İptal';
            noBtn.onclick = () => closeAndResolve(false);

            const yesBtn = document.createElement('button');
            yesBtn.className = 'ig-dl-modal-btn ig-dl-modal-btn-danger';
            yesBtn.textContent = 'Evet, Temizle';
            yesBtn.onclick = () => closeAndResolve(true);

            actions.appendChild(yesBtn);
            actions.appendChild(noBtn);
        } else {
            const okBtn = document.createElement('button');
            okBtn.className = 'ig-dl-modal-btn';
            okBtn.textContent = 'Tamam';
            okBtn.onclick = () => closeAndResolve(true);
            actions.appendChild(okBtn);
        }

        box.appendChild(content);
        box.appendChild(actions);
        overlay.appendChild(box);
        document.body.appendChild(overlay);

        requestAnimationFrame(() => {
            overlay.classList.add('ig-dl-modal-show');
        });
    });
}

async function showCustomAlert(message) {
    return createModal(message, false);
}

function showCustomConfirm(message) {
    return createModal(message, true);
}

// =========================================================================
// MAIN WORLD (inject.js) MESAJ DİNLEYİCİSİ
// =========================================================================

window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;

    if (event.data.type === 'IG_SESSION_META' && event.data.payload) {
        const p = event.data.payload;
        if (p.appId) igSessionMeta.appId = p.appId;
        if (p.asbdId) igSessionMeta.asbdId = p.asbdId;
        if (p.lsd) igSessionMeta.lsd = p.lsd;
        if (p.fbDtsg) igSessionMeta.fbDtsg = p.fbDtsg;
        if (p.claim) igSessionMeta.claim = p.claim;
        if (Array.isArray(p.postDocIds) && p.postDocIds.length > 0) {
            igSessionMeta.postDocIds = p.postDocIds;
        }
        if (Array.isArray(p.profilePostsDocIds) && p.profilePostsDocIds.length > 0) {
            igSessionMeta.profilePostsDocIds = p.profilePostsDocIds;
        }
        if (Array.isArray(p.profileReelsDocIds) && p.profileReelsDocIds.length > 0) {
            igSessionMeta.profileReelsDocIds = p.profileReelsDocIds;
        }
        if (p.profileUsers && typeof p.profileUsers === 'object') {
            Object.assign(igSessionMeta.profileUsers, p.profileUsers);
        }
        return;
    }

    if (event.data.type === 'IG_MEDIA_INTERCEPTED' && Array.isArray(event.data.payload)) {
        upsertMediaCache(event.data.payload);
    }
});

// =========================================================================
// ARKA PLAN TOPLU İNDİRME SENKRONİZASYONU (background.js <-> content.js)
// =========================================================================

let bgBulkState = {
    active: false,
    starting: false,
    paused: false,
    pendingPause: false,
    username: null,
    checkpointKey: null
};
let bulkCancelGeneration = 0;

function isBgBulkTargetingCurrentPage(statusObj = bgBulkState) {
    if (!statusObj) return false;
    const ctx = getCurrentBulkContext();
    return Boolean(
        (ctx.checkpointKey && statusObj.checkpointKey && ctx.checkpointKey === statusObj.checkpointKey) ||
        (!ctx.isSaved && currentProfileUsername && statusObj.username && currentProfileUsername.toLowerCase() === statusObj.username.toLowerCase())
    );
}

function ensureFloatingControls() {
    let bar = document.getElementById('ig-dl-floating-controls');
    if (bar) return bar;

    bar = document.createElement('div');
    bar.id = 'ig-dl-floating-controls';
    bar.className = 'ig-dl-floating-controls';

    const pauseBtn = document.createElement('button');
    pauseBtn.id = 'ig-dl-pause-btn';
    pauseBtn.type = 'button';
    pauseBtn.className = 'ig-dl-float-btn ig-dl-float-pause';
    pauseBtn.title = 'Duraklat (kaldığı yer kaydedilir)';
    pauseBtn.innerHTML = `
        <svg class="icon-pause" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>
        <svg class="icon-play" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
    `;
    pauseBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!checkExtensionAlive()) return;
        togglePauseBulkDownload();
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'ig-dl-cancel-btn';
    cancelBtn.type = 'button';
    cancelBtn.className = 'ig-dl-float-btn ig-dl-float-cancel';
    cancelBtn.title = 'İndirmeyi iptal et';
    cancelBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
    cancelBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cancelAllBulkDownloads();
    });

    bar.appendChild(pauseBtn);
    bar.appendChild(cancelBtn);
    document.body.appendChild(bar);
    return bar;
}

function syncFloatingControls(visible, isPaused = false) {
    const bar = visible ? ensureFloatingControls() : document.getElementById('ig-dl-floating-controls');
    const label = document.getElementById('ig-download-status-label');
    if (bar) {
        if (visible) {
            bar.classList.add('visible');
            bar.dataset.paused = isPaused ? 'true' : 'false';
            const pauseBtn = bar.querySelector('#ig-dl-pause-btn');
            if (pauseBtn) {
                pauseBtn.title = isPaused ? 'Kaldığı yerden devam et' : 'Duraklat (kaldığı yer kaydedilir)';
            }
        } else {
            bar.classList.remove('visible');
            bar.dataset.paused = 'false';
        }
    }
    if (label) {
        label.classList.toggle('has-controls', Boolean(visible));
    }
}

function clearPendingDownloadQueue() {
    while (downloadQueue.length > 0) {
        const queued = downloadQueue.shift();
        if (queued && typeof queued.onComplete === 'function') {
            try { queued.onComplete(false); } catch (_) {}
        }
    }
}

function togglePauseBulkDownload() {
    if (bgBulkState.starting && !bgBulkState.active) {
        bgBulkState.pendingPause = !bgBulkState.pendingPause;
        syncFloatingControls(true, bgBulkState.pendingPause);
        const btn = document.getElementById('ig-download-all-btn');
        if (btn) btn.dataset.paused = bgBulkState.pendingPause ? 'true' : 'false';
        updateStatusLabel(
            bgBulkState.pendingPause ? 'Duraklatılıyor...' : 'Arka plan indirmesi başlatılıyor...',
            bgBulkState.pendingPause ? 'paused' : 'loading'
        );
        return;
    }

    if (bgBulkState.active) {
        const nextPaused = !bgBulkState.paused;
        // Kullanıcıya anında görsel geri bildirim ver (IPC yanıtını beklemeden)
        bgBulkState.paused = nextPaused;
        syncFloatingControls(true, nextPaused);
        const btn = document.getElementById('ig-download-all-btn');
        if (btn) btn.dataset.paused = nextPaused ? 'true' : 'false';
        updateStatusLabel(
            nextPaused ? 'Duraklatıldı — kaldığı yer kaydedildi' : 'Devam ediliyor...',
            nextPaused ? 'paused' : 'loading'
        );

        const action = nextPaused ? 'PAUSE_PROFILE_BULK_DOWNLOAD' : 'RESUME_PROFILE_BULK_DOWNLOAD';
        chrome.runtime.sendMessage({ action }, (res) => {
            if (!chrome.runtime.lastError && res && res.status) {
                applyBackgroundBulkStatus(res.status);
            }
        });
        return;
    }

    if (autoDownloadState.active) {
        autoDownloadState.paused = !autoDownloadState.paused;
        syncFloatingControls(true, autoDownloadState.paused);
        const btn = document.getElementById('ig-download-all-btn');
        if (btn) btn.dataset.paused = autoDownloadState.paused ? 'true' : 'false';
        if (autoDownloadState.paused) {
            updateStatusLabel(getStatusString('Duraklatıldı — kaldığı yer kaydedildi'), 'paused');
            try { chrome.runtime.sendMessage({ action: 'TRIGGER_AUTO_BACKUP' }, () => { void chrome.runtime.lastError; }); } catch (_) {}
        } else {
            updateStatusLabel(getStatusString('Devam ediliyor...'), 'loading');
        }
    }
}

function cancelAllBulkDownloads() {
    bulkCancelGeneration++;
    const wasBgActive = bgBulkState.active || bgBulkState.starting;
    const wasDomActive = autoDownloadState.active;

    bgBulkState.starting = false;
    bgBulkState.active = false;
    bgBulkState.paused = false;
    bgBulkState.pendingPause = false;
    bgBulkState.checkpointKey = null;

    // 1. Kuyrukta bekleyen tüm tekil/DOM dosyalarını anında temizle
    clearPendingDownloadQueue();

    // 2. Arka plan motorunu anında iptal et
    try {
        chrome.runtime.sendMessage({ action: 'STOP_PROFILE_BULK_DOWNLOAD' }, () => { void chrome.runtime.lastError; });
    } catch (_) {}

    // 3. DOM otomatik indirmesini anında durdur
    if (wasDomActive) {
        stopAutoDownload(false);
    } else if (wasBgActive) {
        const btn = document.getElementById('ig-download-all-btn');
        if (btn) {
            btn.dataset.state = 'idle';
            btn.title = 'Tümünü İndir';
            btn.classList.remove('sticky-mode');
        }
        updateStatusLabel('İndirme iptal edildi', 'normal');
    }

    syncFloatingControls(false, false);
}

function getCurrentBulkContext() {
    const parts = window.location.pathname.split('/').filter(Boolean);
    if (parts.length >= 3 && parts[1] === 'saved') {
        const savedBy = parts[0];
        if (parts[2] === 'all-posts') {
            return {
                isSaved: true,
                savedByUsername: savedBy,
                collectionId: null,
                collectionName: currentCollectionName || 'All_Posts',
                checkpointKey: `saved:${savedBy.toLowerCase()}:all-posts`
            };
        }
        if (parts.length >= 4 && /^\d+$/.test(parts[3])) {
            return {
                isSaved: true,
                savedByUsername: savedBy,
                collectionId: parts[3],
                collectionName: currentCollectionName || parts[2],
                checkpointKey: `saved:${savedBy.toLowerCase()}:${parts[3]}`
            };
        }
    }
    return {
        isSaved: false,
        savedByUsername: null,
        collectionId: null,
        collectionName: null,
        checkpointKey: currentProfileUsername ? currentProfileUsername.toLowerCase() : null
    };
}

function applyBackgroundBulkStatus(status) {
    if (!status) return;
    bgBulkState.active = Boolean(status.active);
    bgBulkState.paused = Boolean(status.paused);
    if (!status.active) bgBulkState.starting = false;
    bgBulkState.username = status.username || null;
    bgBulkState.checkpointKey = status.checkpointKey || null;

    const btn = document.getElementById('ig-download-all-btn');
    const ctx = getCurrentBulkContext();
    const isSameTarget = isBgBulkTargetingCurrentPage(status);

    if (status.active) {
        if (isSameTarget) {
            const countStr = `(İndirilen: ${status.downloadedCount}, Atlanan: ${status.skippedCount}${status.errorCount > 0 ? ', Hata: ' + status.errorCount : ''})`;
            if (btn) {
                btn.dataset.state = 'active';
                btn.dataset.paused = status.paused ? 'true' : 'false';
                btn.title = status.paused ? 'Duraklatıldı (İptal etmek için tıkla)' : 'Arka plan indirmesini iptal etmek için tıkla';
                btn.classList.remove('sticky-mode');
            }
            syncFloatingControls(true, Boolean(status.paused));
            updateStatusLabel(
                `${status.statusText || 'Arka planda indiriliyor...'} ${countStr}`,
                status.paused ? 'paused' : 'loading'
            );
        } else {
            // Başka bir sekmede/profilde toplu indirme çalışırken bu sekmenin arayüzünü kirletme
            if (!autoDownloadState.active && !bgBulkState.starting) {
                syncFloatingControls(false, false);
                if (btn && btn.dataset.state === 'active') {
                    btn.dataset.state = 'idle';
                    btn.dataset.paused = 'false';
                }
                if (btn && ctx.checkpointKey && Array.isArray(status.queue)) {
                    const qIdx = status.queue.findIndex((q) => q && q.checkpointKey === ctx.checkpointKey);
                    if (qIdx !== -1) {
                        btn.title = `İndirme kuyruğunda (Sıra #${qIdx + 1})`;
                    }
                }
            }
        }
    } else if (status.phase === 'done' || status.phase === 'stopped' || status.phase === 'error') {
        if (!autoDownloadState.active) {
            syncFloatingControls(false, false);
        }
        if (btn && isSameTarget) {
            btn.dataset.paused = 'false';
            if (status.phase === 'done') {
                btn.dataset.state = 'success';
                setTimeout(() => {
                    if (btn && !isBgBulkTargetingCurrentPage() && !autoDownloadState.active) {
                        btn.dataset.state = 'idle';
                        btn.title = 'Yeni gönderileri kontrol et ve indir';
                        btn.classList.remove('sticky-mode');
                    }
                }, 4000);
            } else {
                btn.dataset.state = 'idle';
                btn.title = 'Tümünü İndir';
                btn.classList.remove('sticky-mode');
            }
        }
        if (isSameTarget) {
            updateStatusLabel(status.statusText || 'Tamamlandı', 'normal');
            if (status.phase === 'error' && status.stopReason) {
                const isSecurityStop = /güvenlik|hız sınırı|oturum/i.test(status.stopReason);
                showCustomAlert(
                    isSecurityStop
                        ? `Hesap güvenliği koruması devreye girdi:\n${status.stopReason}`
                        : `Toplu indirme geçici olarak durdu:\n${status.stopReason}`
                );
            }
            if (status.phase === 'done' && sessionStorage.getItem('ig_dl_return_to_collections') === 'true') {
                sessionStorage.removeItem('ig_dl_return_to_collections');
                setTimeout(() => { window.history.back(); }, 2800);
            }
        }
    }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.action === 'BULK_STATUS_UPDATE' && msg.status) {
            applyBackgroundBulkStatus(msg.status);
        } else if (msg && msg.action === 'FOLDER_PERMISSION_ISSUE') {
            showFolderIssueToast(msg.status);
        }
    });
}

function startBackgroundBulkDownload(btn) {
    const ctx = getCurrentBulkContext();
    const targetUser = ctx.isSaved ? ctx.savedByUsername : currentProfileUsername;
    if (!targetUser) {
        startAutoDownload();
        return;
    }

    const myGen = bulkCancelGeneration;
    bgBulkState.starting = true;
    bgBulkState.paused = false;
    bgBulkState.pendingPause = false;

    btn.dataset.state = 'active';
    btn.title = 'İptal etmek için tıkla';
    btn.classList.remove('sticky-mode');
    syncFloatingControls(true, false);
    updateStatusLabel('Arka plan indirmesi başlatılıyor...', 'loading');

    const startTab = window.location.pathname.includes('/reels/') ? 'reels' : 'posts';
    const payload = {
        action: 'START_PROFILE_BULK_DOWNLOAD',
        mode: ctx.isSaved ? 'saved' : 'profile',
        username: targetUser,
        savedByUsername: ctx.isSaved ? ctx.savedByUsername : null,
        collectionId: ctx.isSaved ? ctx.collectionId : null,
        collectionName: ctx.isSaved ? ctx.collectionName : null,
        sessionMeta: {
            ...igSessionMeta,
            lsd: getLsdToken()
        },
        csrfToken: getCsrfToken(),
        startTab
    };

    chrome.runtime.sendMessage(payload, (res) => {
        bgBulkState.starting = false;
        // Kullanıcı başlatma aşamasında İptal'e bastıysa yanıtı yoksay ve background'ı durdur
        if (myGen !== bulkCancelGeneration) {
            if (res && res.started) {
                chrome.runtime.sendMessage({ action: 'STOP_PROFILE_BULK_DOWNLOAD' }, () => { void chrome.runtime.lastError; });
            }
            return;
        }
        if (chrome.runtime.lastError || !res) {
            startAutoDownload();
            return;
        }
        if (res.started) {
            bgBulkState.active = true;
            bgBulkState.username = targetUser;
            bgBulkState.checkpointKey = ctx.checkpointKey;
            if (bgBulkState.pendingPause) {
                bgBulkState.pendingPause = false;
                chrome.runtime.sendMessage({ action: 'PAUSE_PROFILE_BULK_DOWNLOAD' }, (pRes) => {
                    if (!chrome.runtime.lastError && pRes && pRes.status) {
                        applyBackgroundBulkStatus(pRes.status);
                    }
                });
            } else if (res.status) {
                applyBackgroundBulkStatus(res.status);
            }
            return;
        }
        if (res.queued || res.alreadyQueued) {
            if (res.status) applyBackgroundBulkStatus(res.status);
            const activeLabel = res.status && res.status.mode === 'saved'
                ? `"${res.status.collectionName}" koleksiyonu`
                : `@${(res.status && res.status.username) || 'profil'}`;
            const targetLabel = ctx.isSaved ? `"${ctx.collectionName || 'Kaydedilenler'}"` : `@${targetUser}`;
            const msg = res.alreadyQueued
                ? `${targetLabel} zaten indirme kuyruğunda (Sıra #${res.queuePosition}). ${activeLabel} bitince otomatik başlayacak.`
                : `${targetLabel} indirme kuyruğuna eklendi (Sıra #${res.queuePosition}). ${activeLabel} tamamlanınca otomatik başlayacak.`;
            btn.dataset.state = 'idle';
            btn.dataset.paused = 'false';
            btn.title = `İndirme kuyruğunda (Sıra #${res.queuePosition})`;
            syncFloatingControls(false, false);
            updateStatusLabel('');
            showCustomAlert(msg);
            return;
        }
        if (res.alreadyRunning && res.status) {
            applyBackgroundBulkStatus(res.status);
            const activeLabel = res.status.mode === 'saved'
                ? `"${res.status.collectionName}" koleksiyonu`
                : `@${res.status.username} profili`;
            showCustomAlert(`${activeLabel} şu an arka planda indiriliyor. Önce mevcut indirmeyi durdurabilir veya bitmesini bekleyebilirsiniz.`);
            if (res.status.checkpointKey !== ctx.checkpointKey) {
                btn.dataset.state = 'idle';
                btn.title = 'Tümünü İndir';
            }
            return;
        }
        if (res.hardStop) {
            btn.dataset.state = 'idle';
            btn.title = 'Tümünü İndir';
            syncFloatingControls(false, false);
            updateStatusLabel('');
            showCustomAlert(`Hesap güvenliği koruması:\n${res.error || 'Instagram güvenlik uyarısı algılandı.'}`);
            return;
        }
        if (res.fallbackToDom) {
            // API yanıt vermezse eski DOM kaydırma moduna sorunsuz geç
            startAutoDownload();
            return;
        }
        btn.dataset.state = 'idle';
        btn.title = 'Tümünü İndir';
        syncFloatingControls(false, false);
        updateStatusLabel(res.error || 'Başlatılamadı', 'normal');
    });
}

// =========================================================================
// DURUM & İKONLAR
// =========================================================================

let currentProfileUsername = null;
let currentCollectionName = null;
let lastObservedPath = window.location.pathname;
let consecutiveSkips = 0;
const MAX_SKIPS = 12;

function checkExtensionAlive() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id || !chrome.storage) {
        showCustomAlert("IG Downloader Pro güncellendi!\nEklentinin çalışmaya devam edebilmesi için lütfen sayfayı yenileyin (F5).");
        return false;
    }
    return true;
}

const ICONS = {
    download: `<svg aria-label="İndir" class="ig-dl-icon-svg" fill="none" height="24" viewBox="0 0 24 24" width="24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v14M5 9l7 7 7-7M3 21h18"/></svg>`,
    spinner: `<svg aria-label="Yükleniyor" class="ig-dl-native-spinner" viewBox="0 0 100 100" width="24" height="24"><g transform="translate(50 50)"><g transform="rotate(0)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.08"/></g><g transform="rotate(30)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.16"/></g><g transform="rotate(60)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.25"/></g><g transform="rotate(90)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.33"/></g><g transform="rotate(120)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.41"/></g><g transform="rotate(150)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.5"/></g><g transform="rotate(180)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.58"/></g><g transform="rotate(210)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.66"/></g><g transform="rotate(240)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.75"/></g><g transform="rotate(270)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.83"/></g><g transform="rotate(300)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="0.91"/></g><g transform="rotate(330)"><rect x="-4" y="-42" width="8" height="24" rx="4" ry="4" fill="currentColor" opacity="1"/></g></g></svg>`,
    success: `<svg aria-label="Başarılı" class="ig-dl-success-svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`,
    error: `<svg aria-label="Hata" class="ig-dl-error-svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#ed4956" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`
};

function getPostUsername(postContainer, fallbackItemUsername = null) {
    if (isValidUsername(fallbackItemUsername)) {
        return fallbackItemUsername;
    }

    if (postContainer) {
        // Önce header içindeki kullanıcı adı linkine bak (etiketlenen veya yorum yapanları karıştırmaz)
        const headerScope = postContainer.querySelector('header') || postContainer;
        const headerLinks = headerScope.querySelectorAll('a[href]');
        for (const link of headerLinks) {
            const href = link.getAttribute('href');
            if (!href) continue;
            const match = href.match(/^(?:https?:\/\/(?:www\.)?instagram\.com)?\/([A-Za-z0-9_.]+)\/?$/);
            if (match && !EXCLUDED_PATH_SEGMENTS.has(match[1].toLowerCase())) {
                return match[1];
            }
        }

        const allLinks = postContainer.querySelectorAll('a[href]');
        for (const link of allLinks) {
            const href = link.getAttribute('href');
            if (!href) continue;
            const match = href.match(/^(?:https?:\/\/(?:www\.)?instagram\.com)?\/([A-Za-z0-9_.]+)\/?/);
            if (match && !EXCLUDED_PATH_SEGMENTS.has(match[1].toLowerCase())) {
                return match[1];
            }
        }
    }

    if (currentProfileUsername && !currentCollectionName) {
        return currentProfileUsername;
    }

    return 'instagram_user';
}

function getVisibleMediaUrl(postContainer) {
    const mediaElements = postContainer.querySelectorAll('img[src], video[src], video[poster]');
    let visibleMedia = null;
    let minDistance = Infinity;

    const postRect = postContainer.getBoundingClientRect();
    const postMidX = postRect.left + postRect.width / 2;

    for (const el of mediaElements) {
        if (el.closest('header')) continue;

        let src = el.currentSrc || el.src;
        if (el.tagName === 'VIDEO' && el.getAttribute('poster')) {
            src = el.getAttribute('poster');
        }
        if (!src || src.includes('profile_pic') || src.includes('s150x150') || src.startsWith('blob:') || src.startsWith('data:')) {
            continue;
        }

        const rect = el.getBoundingClientRect();
        if (rect.width > 80 && rect.height > 80) {
            // Görünür alanın dışındaki carousel slaytlarını ele
            if (rect.right < postRect.left + 10 || rect.left > postRect.right - 10) continue;

            const elMidX = rect.left + rect.width / 2;
            const distance = Math.abs(elMidX - postMidX);
            if (distance < minDistance) {
                minDistance = distance;
                visibleMedia = src;
            }
        }
    }
    return visibleMedia;
}

function getActiveCarouselDotIndex(postContainer, totalItems) {
    if (!postContainer || totalItems <= 1) return -1;
    // Instagram carousel noktalarını (dots) bulmaya çalış
    const candidates = postContainer.querySelectorAll('div');
    for (const container of candidates) {
        if (container.children.length === totalItems) {
            const children = Array.from(container.children);
            const allSmallDots = children.every((ch) => {
                const r = ch.getBoundingClientRect();
                return r.width >= 4 && r.width <= 12 && r.height >= 4 && r.height <= 12;
            });
            if (!allSmallDots) continue;

            // Aktif nokta genelde farklı arka plan rengi veya opaklığa (1 vs 0.4) sahiptir
            const styles = children.map((ch) => {
                const cs = window.getComputedStyle(ch);
                return `${cs.backgroundColor}|${cs.opacity}`;
            });
            const counts = {};
            styles.forEach((s) => { counts[s] = (counts[s] || 0) + 1; });
            const uniqueIdx = styles.findIndex((s) => counts[s] === 1);
            if (uniqueIdx !== -1) return uniqueIdx;
        }
    }
    return -1;
}

function pickVisibleCarouselItem(postContainer, items) {
    if (!items || items.length <= 1) return items;

    const visibleUrl = getVisibleMediaUrl(postContainer);
    if (visibleUrl) {
        const visibleStem = extractFilenameStem(visibleUrl);
        if (visibleStem) {
            const exactMatch = items.find((i) => {
                const urlMatch = i.url && extractFilenameStem(i.url) === visibleStem;
                const coverMatch = i.coverUrl && extractFilenameStem(i.coverUrl) === visibleStem;
                return urlMatch || coverMatch;
            });
            if (exactMatch) return [exactMatch];
        }
    }

    const dotIdx = getActiveCarouselDotIndex(postContainer, items.length);
    if (dotIdx >= 0 && dotIdx < items.length) {
        return [items[dotIdx]];
    }

    return [items[0]];
}

// =========================================================================
// 3 KATMANLI MODERN INSTAGRAM MEDYA ÇEKİCİ (REST -> POST GraphQL -> HTML SSR)
// =========================================================================

const inFlightPostFetches = new Map();
let lastApiCallTimestamp = 0;

async function waitApiThrottle(minGapMs = 350) {
    const now = Date.now();
    const wait = Math.max(0, (lastApiCallTimestamp + minGapMs) - now);
    if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
    }
    lastApiCallTimestamp = Date.now();
}

function buildInstagramHeaders(extra = {}) {
    const headers = {
        'x-ig-app-id': igSessionMeta.appId || '936619743392459',
        'x-requested-with': 'XMLHttpRequest',
        'x-asbd-id': igSessionMeta.asbdId || '129477',
        ...extra
    };
    const csrf = getCsrfToken();
    if (csrf) headers['x-csrftoken'] = csrf;
    const lsd = getLsdToken();
    if (lsd) headers['x-fb-lsd'] = lsd;
    if (igSessionMeta.claim) headers['x-ig-www-claim'] = igSessionMeta.claim;
    return headers;
}

function pickBestImageFromNode(node) {
    const candidates = [];
    if (node.image_versions2 && Array.isArray(node.image_versions2.candidates)) {
        for (const c of node.image_versions2.candidates) {
            if (c && c.url) candidates.push({ url: c.url, width: Number(c.width) || 0, height: Number(c.height) || 0 });
        }
    }
    if (Array.isArray(node.display_resources)) {
        for (const r of node.display_resources) {
            if (r && r.src) candidates.push({ url: r.src, width: Number(r.config_width) || 0, height: Number(r.config_height) || 0 });
        }
    }
    if (node.display_url) {
        candidates.push({
            url: node.display_url,
            width: Number(node.dimensions?.width || node.original_width) || 0,
            height: Number(node.dimensions?.height || node.original_height) || 0
        });
    }
    if (candidates.length === 0) return { url: null, width: 0, height: 0 };

    const origW = Number(node.original_width || node.dimensions?.width) || 0;
    const origH = Number(node.original_height || node.dimensions?.height) || 0;
    const origRatio = origW > 0 && origH > 0 ? origW / origH : 0;

    candidates.sort((a, b) => {
        const aCropped = isCroppedCdnUrl(a.url) ? 1 : 0;
        const bCropped = isCroppedCdnUrl(b.url) ? 1 : 0;
        if (aCropped !== bCropped) return aCropped - bCropped;

        if (origRatio > 0) {
            const aRatio = a.width > 0 && a.height > 0 ? a.width / a.height : 0;
            const bRatio = b.width > 0 && b.height > 0 ? b.width / b.height : 0;
            const aMatch = aRatio > 0 && Math.abs(aRatio - origRatio) / origRatio < 0.03 ? 1 : 0;
            const bMatch = bRatio > 0 && Math.abs(bRatio - origRatio) / origRatio < 0.03 ? 1 : 0;
            if (aMatch !== bMatch) return bMatch - aMatch;
        }
        return (b.width * b.height) - (a.width * a.height);
    });
    return candidates[0];
}

function pickBestVideoFromNode(node) {
    if (Array.isArray(node.video_versions) && node.video_versions.length > 0) {
        const valid = node.video_versions.filter((v) => v && v.url);
        if (valid.length > 0) {
            const withDims = valid.filter((v) => Number(v.width) > 0 && Number(v.height) > 0);
            const pool = withDims.length > 0 ? withDims : valid;
            pool.sort((a, b) => {
                const areaDiff = (Number(b.width || 0) * Number(b.height || 0)) - (Number(a.width || 0) * Number(a.height || 0));
                if (areaDiff !== 0) return areaDiff;
                return (b.type === 101 ? 1 : 0) - (a.type === 101 ? 1 : 0);
            });
            return { url: pool[0].url, width: Number(pool[0].width) || 0, height: Number(pool[0].height) || 0 };
        }
    }
    if (node.video_url) {
        return {
            url: node.video_url,
            width: Number(node.dimensions?.width || node.original_width) || 0,
            height: Number(node.dimensions?.height || node.original_height) || 0
        };
    }
    return { url: null, width: 0, height: 0 };
}

function parseAnyMediaObject(media, fallbackShortcode = null) {
    if (!media || typeof media !== 'object') return [];

    const username = media.user?.username || media.owner?.username || 'instagram_user';
    const parentShortcode = media.code || media.shortcode || fallbackShortcode;
    const parentMediaId = canonicalMediaId(media.id || media.pk) || parentShortcode;
    const parentIsReel = Boolean(media.product_type === 'clips' || media.clips_metadata);

    function parseChild(node, index, inheritedReel) {
        const isReel = Boolean(inheritedReel || node.product_type === 'clips' || node.clips_metadata);
        const isVideo = Boolean(
            node.is_video ||
            node.media_type === 2 ||
            (Array.isArray(node.video_versions) && node.video_versions.length > 0) ||
            node.video_url ||
            isReel
        );
        const bestImg = pickBestImageFromNode(node);
        const bestVid = pickBestVideoFromNode(node);

        let url = null;
        let width = 0;
        let height = 0;
        let type = 'image';
        let needsVideoFetch = false;
        const coverUrl = bestImg.url || null;

        if (isVideo) {
            type = 'video';
            if (bestVid.url) {
                url = bestVid.url;
                width = bestVid.width || bestImg.width;
                height = bestVid.height || bestImg.height;
            } else {
                needsVideoFetch = true;
                url = coverUrl;
                width = bestImg.width;
                height = bestImg.height;
            }
        } else if (bestImg.url) {
            url = bestImg.url;
            width = bestImg.width;
            height = bestImg.height;
        }

        if (!url) return null;

        return {
            url,
            coverUrl,
            width,
            height,
            type,
            needsVideoFetch,
            isReel,
            username,
            mediaId: canonicalMediaId(node.id || node.pk) || parentMediaId,
            shortcode: parentShortcode,
            index,
            timestamp: Date.now()
        };
    }

    const items = [];
    const children = Array.isArray(media.carousel_media) && media.carousel_media.length > 0
        ? media.carousel_media
        : (Array.isArray(media.edge_sidecar_to_children?.edges) && media.edge_sidecar_to_children.edges.length > 0
            ? media.edge_sidecar_to_children.edges.map((e) => e && e.node).filter(Boolean)
            : null);

    if (children) {
        children.forEach((child, idx) => {
            const parsed = parseChild(child, idx, false);
            if (parsed) items.push(parsed);
        });
    } else {
        const parsed = parseChild(media, 0, parentIsReel);
        if (parsed) items.push(parsed);
    }

    return items;
}

async function safeReadJsonResponse(res) {
    if (!res || !res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return null;

    let text = await res.text();
    if (!text) return null;
    text = text.trim();
    if (text.startsWith('for (;;);')) text = text.slice(9).trim();
    if (text.startsWith('<')) return null;

    try {
        return JSON.parse(text);
    } catch (_) {
        // NDJSON satırlarından ilk geçerli data bloğunu bul
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
                const obj = JSON.parse(t);
                if (obj?.data) return obj;
            } catch (__) {}
        }
        return null;
    }
}

// Katman 1: REST /api/v1/media/{mediaId}/info/ (doc_id değişiminden etkilenmez!)
async function fetchViaRestMediaInfo(shortcode) {
    const mediaId = shortcodeToMediaId(shortcode);
    if (!mediaId) return [];

    try {
        await waitApiThrottle();
        const res = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
            method: 'GET',
            credentials: 'include',
            headers: buildInstagramHeaders()
        });
        const data = await safeReadJsonResponse(res);
        if (data && Array.isArray(data.items) && data.items.length > 0) {
            return parseAnyMediaObject(data.items[0], shortcode);
        }
    } catch (e) {
        console.warn('[IG Downloader] REST media info denemesi başarısız:', shortcode, e.message);
    }
    return [];
}

// Katman 2: Modern POST /graphql/query (canlı yakalanan lsd + doc_id ile)
async function fetchViaPostGraphQL(shortcode) {
    const docIds = [...new Set([...igSessionMeta.postDocIds, ...KNOWN_POST_DOC_IDS])];
    const variables = JSON.stringify({
        shortcode: shortcode,
        fetch_tagged_user_count: null,
        hoisted_comment_id: null,
        hoisted_reply_id: null,
        fetch_comment_count: 0,
        parent_comment_count: 0,
        child_comment_count: 0,
        fetch_like_count: 0,
        has_threaded_comments: false
    });

    for (const docId of docIds) {
        try {
            await waitApiThrottle();
            const body = new URLSearchParams();
            body.set('variables', variables);
            body.set('doc_id', docId);
            const lsd = getLsdToken();
            if (lsd) body.set('lsd', lsd);
            if (igSessionMeta.fbDtsg) body.set('fb_dtsg', igSessionMeta.fbDtsg);

            const res = await fetch('https://www.instagram.com/graphql/query', {
                method: 'POST',
                credentials: 'include',
                headers: buildInstagramHeaders({
                    'content-type': 'application/x-www-form-urlencoded'
                }),
                body: body.toString()
            });

            const data = await safeReadJsonResponse(res);
            if (!data || !data.data) continue;

            const mediaNode =
                data.data.xdt_shortcode_media ||
                data.data.shortcode_media ||
                data.data.xdt_api__v1__media__shortcode__web_info?.items?.[0] ||
                null;

            if (mediaNode) {
                const items = parseAnyMediaObject(mediaNode, shortcode);
                if (items.length > 0 && items.some((i) => !i.needsVideoFetch)) {
                    return items;
                }
            }
        } catch (e) {
            console.warn(`[IG Downloader] POST GraphQL (doc_id=${docId}) hatası:`, e.message);
        }
    }
    return [];
}

// Katman 3: Gönderi HTML sayfasındaki gömülü <script type="application/json"> JSON'ı çöz
function findMediaByShortcodeInJson(obj, targetShortcode, visited = new WeakSet(), depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 20 || visited.has(obj)) return null;
    visited.add(obj);

    if (!Array.isArray(obj)) {
        const code = obj.code || obj.shortcode;
        const hasMedia = Boolean(
            obj.image_versions2 || obj.video_versions || obj.display_url ||
            obj.display_resources || obj.carousel_media || obj.edge_sidecar_to_children || obj.video_url
        );
        if (code === targetShortcode && hasMedia) {
            return obj;
        }
        for (const key of Object.keys(obj)) {
            if (key === 'comments' || key === 'preview_comments' || key === 'extensions') continue;
            const res = findMediaByShortcodeInJson(obj[key], targetShortcode, visited, depth + 1);
            if (res) return res;
        }
    } else {
        for (let i = 0; i < obj.length; i++) {
            const res = findMediaByShortcodeInJson(obj[i], targetShortcode, visited, depth + 1);
            if (res) return res;
        }
    }
    return null;
}

async function fetchViaPageHtml(shortcode, postType = 'p') {
    const pathPrefix = postType === 'reel' ? 'reel' : 'p';
    try {
        await waitApiThrottle();
        const res = await fetch(`https://www.instagram.com/${pathPrefix}/${shortcode}/`, {
            method: 'GET',
            credentials: 'include'
        });
        if (!res.ok) return [];
        const html = await res.text();
        if (!html || !html.includes(shortcode)) return [];

        const doc = new DOMParser().parseFromString(html, 'text/html');
        const scripts = doc.querySelectorAll('script[type="application/json"]');
        for (const s of scripts) {
            const txt = s.textContent;
            if (!txt || !txt.includes(shortcode)) continue;
            try {
                const parsed = JSON.parse(txt);
                const foundNode = findMediaByShortcodeInJson(parsed, shortcode);
                if (foundNode) {
                    const items = parseAnyMediaObject(foundNode, shortcode);
                    if (items.length > 0) return items;
                }
            } catch (_) {}
        }
    } catch (e) {
        console.warn('[IG Downloader] HTML SSR fallback hatası:', shortcode, e.message);
    }
    return [];
}

async function fetchPostMedia(shortcode, postType = 'p') {
    if (!shortcode) return [];

    if (inFlightPostFetches.has(shortcode)) {
        return inFlightPostFetches.get(shortcode);
    }

    const promise = (async () => {
        // 1. Önce REST /api/v1/media/{id}/info/ (en stabil, doc_id bağımsız)
        let items = await fetchViaRestMediaInfo(shortcode);

        // 2. REST çalışmazsa veya video URL eksikse modern POST GraphQL
        if (items.length === 0 || items.some((i) => i.needsVideoFetch)) {
            const gqlItems = await fetchViaPostGraphQL(shortcode);
            if (gqlItems.length > 0) {
                items = gqlItems;
            }
        }

        // 3. Hala eksikse sayfanın gömülü SSR JSON'ını çek
        if (items.length === 0 || items.some((i) => i.needsVideoFetch)) {
            const htmlItems = await fetchViaPageHtml(shortcode, postType);
            if (htmlItems.length > 0) {
                items = htmlItems;
            }
        }

        // Hala video URL bulunamadıysa en azından kapak görselini fallback olarak hazırla
        for (const it of items) {
            if (!it.url && it.coverUrl) {
                it.url = it.coverUrl;
                it.type = 'image';
                it.needsVideoFetch = false;
            }
        }

        if (items.length > 0) {
            upsertMediaCache(items);
            return getCachedItemsForShortcode(shortcode) || items;
        }
        return [];
    })().finally(() => {
        inFlightPostFetches.delete(shortcode);
    });

    inFlightPostFetches.set(shortcode, promise);
    return promise;
}

// =========================================================================
// DOM GÖZLEMCİSİ & BUTON ENJEKSİYONU
// =========================================================================

const observer = new MutationObserver(handleDOMMutations);
observer.observe(document.documentElement, { childList: true, subtree: true });

let mutationTimeout = null;
function handleDOMMutations() {
    if (mutationTimeout) clearTimeout(mutationTimeout);
    mutationTimeout = setTimeout(() => {
        processDOMMutations();
    }, 250);
}

function processDOMMutations() {
    const pathname = window.location.pathname;
    const pathChanged = pathname !== lastObservedPath;
    if (pathChanged) {
        lastObservedPath = pathname;
        // SPA sayfa geçişinde yeni gömülü scriptler varsa tarat
        window.dispatchEvent(new CustomEvent('IG_DL_RESCAN_SSR'));
    }

    const pathParts = pathname.split('/').filter(Boolean);

    const isSavedOverviewPage =
        pathParts.length >= 2 &&
        pathParts[1] === 'saved' &&
        (pathParts.length === 2 || (pathParts.length === 3 && pathParts[2] === 'all-posts'));
    const isInsideCollectionPage = pathParts.length >= 4 && pathParts[1] === 'saved';
    const isAllPostsSavedPage = pathParts.length === 3 && pathParts[1] === 'saved' && pathParts[2] === 'all-posts';

    const isProfilePage =
        pathParts.length === 1 &&
        !EXCLUDED_PATH_SEGMENTS.has(pathParts[0].toLowerCase());
    const isProfileReelsPage =
        pathParts.length === 2 &&
        pathParts[1] === 'reels' &&
        !EXCLUDED_PATH_SEGMENTS.has(pathParts[0].toLowerCase());

    // Profil veya kayıtlı koleksiyon sayfasından çıkıldıysa eski kullanıcı adını temizle!
    if (!isProfilePage && !isProfileReelsPage && !isSavedOverviewPage && !isInsideCollectionPage && !isAllPostsSavedPage) {
        currentProfileUsername = null;
        currentCollectionName = null;
    } else if (!isSavedOverviewPage && !isInsideCollectionPage && !isAllPostsSavedPage) {
        currentCollectionName = null;
    }

    if (pathChanged) {
        const nextOwnerKey = (isProfilePage || isProfileReelsPage)
            ? pathParts[0].toLowerCase()
            : (isInsideCollectionPage
                ? `saved:${pathParts[0].toLowerCase()}:${pathParts[3]}`
                : (isAllPostsSavedPage ? `saved:${pathParts[0].toLowerCase()}:all-posts` : null));

        // DOM fallback otomatik indirmesi çalışırken kullanıcı başka bir profil/sayfaya geçtiyse güvenle durdur
        if (autoDownloadState.active && autoDownloadState.ownerKey && nextOwnerKey !== autoDownloadState.ownerKey) {
            stopAutoDownload(false);
        }

        // Eski profile ait #ig-download-all-btn DOM'da kaldıysa temizle ki yeni profil için taze enjekte edilsin
        const existingAllBtn = document.getElementById('ig-download-all-btn');
        if (existingAllBtn && (existingAllBtn.dataset.ownerKey || '') !== (nextOwnerKey || '')) {
            const oldWrap = existingAllBtn.closest('[data-ig-dl-profile-wrapper="1"]') || existingAllBtn.parentElement;
            if (oldWrap) oldWrap.remove();
            else existingAllBtn.remove();
        }

        // Başka bir profile/sayfaya geçildiyse önceki profilin yüzen duraklat/iptal çubuğunu gizle
        if (!autoDownloadState.active && (!bgBulkState.active || (bgBulkState.checkpointKey && bgBulkState.checkpointKey !== nextOwnerKey))) {
            syncFloatingControls(false, false);
            const label = document.getElementById('ig-download-status-label');
            if (label && (label.classList.contains('loading') || label.classList.contains('paused')) && !isProcessingQueue) {
                updateStatusLabel('');
            }
        }
    }

    // A. Profil Sayfası Kontrolü
    if (isProfilePage || isProfileReelsPage) {
        currentProfileUsername = pathParts[0];
        const headingElements = document.querySelectorAll('header h2, header h1, main h2, main h1, header span');
        for (const heading of headingElements) {
            const text = (heading.textContent || '').trim();
            if (text.toLowerCase() === pathParts[0].toLowerCase()) {
                let headerContainer = heading.closest('section') || heading.closest('header') || heading.parentElement?.parentElement;
                if (headerContainer && !document.getElementById('ig-download-all-btn')) {
                    currentCollectionName = null;
                    injectProfileButton(headerContainer, heading);
                }
                break;
            }
        }
    }

    // A2. Koleksiyon (Saved) Sayfası Kontrolü
    if (isInsideCollectionPage || isAllPostsSavedPage) {
        currentProfileUsername = pathParts[0];

        let headerEl = document.querySelector('main h1, main h2, section h1, section h2');
        if (!headerEl) {
            const targetName = isInsideCollectionPage ? pathParts[2].replace(/-/g, ' ').toLowerCase() : 'all posts';
            const allNodes = document.querySelectorAll('main span, main div, section span, section div');
            for (const node of allNodes) {
                const text = (node.textContent || '').trim().toLowerCase();
                if (text === targetName || text === 'tüm gönderiler' || text === currentCollectionName?.toLowerCase()) {
                    headerEl = node;
                    break;
                }
            }
        }

        if (headerEl) {
            currentCollectionName = headerEl.textContent.trim() || (isInsideCollectionPage ? pathParts[2] : 'All_Posts');
            let headerContainer = headerEl.closest('div');
            while (headerContainer && headerContainer.tagName !== 'BODY') {
                const compStyle = window.getComputedStyle(headerContainer);
                if (compStyle.display === 'flex' && headerContainer.offsetHeight > 20) break;
                headerContainer = headerContainer.parentElement;
            }

            if (headerContainer && !document.getElementById('ig-download-all-btn')) {
                injectProfileButton(headerContainer, headerEl);
            }

            if (sessionStorage.getItem('ig_dl_auto_collection') === 'true') {
                const btn = document.getElementById('ig-download-all-btn');
                if (btn && btn.offsetParent !== null && btn.dataset.state !== 'active') {
                    sessionStorage.removeItem('ig_dl_auto_collection');
                    sessionStorage.setItem('ig_dl_return_to_collections', 'true');
                    setTimeout(() => btn.click(), 500);
                }
            }
        } else {
            currentCollectionName = isInsideCollectionPage ? pathParts[2] : 'All_Posts';
        }
    }

    if (isSavedOverviewPage) {
        const collectionLinks = document.querySelectorAll('a[href*="/saved/"]');
        collectionLinks.forEach((link) => {
            if (link.href.includes('/all-posts/') || link.href.match(/\/saved\/[^/]+\/\d+\/?$/)) {
                if (!link.querySelector('.ig-dl-collection-btn')) {
                    injectCollectionOverviewButton(link);
                }
            }
        });
    }

    // B. Ana Sayfa Feed, Post Modalı, Reels ve Hikaye (Story/Highlight) Eylem Çubuğu Kontrolü
    const isStoriesPage = pathParts[0] === 'stories';

    // Profil başlığı (<header>) veya #ig-download-all-btn yanına yanlışlıkla sızmış tekil buton varsa temizle
    if (!isStoriesPage) {
        const profileAllBtn = document.getElementById('ig-download-all-btn');
        if (profileAllBtn) {
            const profileHeaderScope = profileAllBtn.closest('header') || profileAllBtn.closest('section');
            if (profileHeaderScope) {
                profileHeaderScope.querySelectorAll('.ig-dl-feed-btn-container').forEach((stray) => {
                    if (!stray.closest('article') && !stray.closest('div[role="dialog"]')) {
                        stray.remove();
                    }
                });
            }
        }
    }

    const ACTION_LABELS = new Set([
        'paylaş', 'share post', 'gönder', 'share', 'direct',
        'yorum yap', 'comment', 'yorum'
    ]);
    if (isStoriesPage) {
        // Hikayelerde paylaşım kapalıysa yalnızca Beğen butonu bulunabilir
        ACTION_LABELS.add('beğen');
        ACTION_LABELS.add('like');
        ACTION_LABELS.add('beğenmekten vazgeç');
        ACTION_LABELS.add('unlike');
    }

    const allSvgs = document.querySelectorAll('svg[aria-label]');
    const isReelsViewerPage = pathParts[0] === 'reels';
    let injectedStoryBtn = isStoriesPage && Boolean(
        Array.from(document.querySelectorAll('.ig-dl-feed-btn-container')).some((el) => !el.closest('header') && el.offsetParent !== null)
    );

    allSvgs.forEach((icon) => {
        const label = (icon.getAttribute('aria-label') || '').trim().toLowerCase();
        if (!ACTION_LABELS.has(label)) return;

        // Sol navigasyon menüsünü (Direct vb.) veya profil üst başlığını (<header>) her zaman atla
        if (icon.closest('nav') || icon.closest('header')) return;

        // Profil / koleksiyon sayfalarında yalnızca gerçek gönderi (<article>) veya modal (dialog) içine ekle
        const insideArticleOrModal = Boolean(icon.closest('article') || icon.closest('div[role="dialog"]'));
        if (!isStoriesPage && !isReelsViewerPage && !insideArticleOrModal) {
            if (isProfilePage || isProfileReelsPage || isInsideCollectionPage || isAllPostsSavedPage || isSavedOverviewPage) {
                return;
            }
        }

        const actionBtn = icon.closest('button') || icon.closest('div[role="button"]') || icon.closest('span');
        if (!actionBtn) return;

        let child = actionBtn;
        let parent = child.parentElement;

        while (parent && parent.tagName !== 'BODY') {
            const style = window.getComputedStyle(parent);
            if (style.display === 'flex') {
                const isRow = style.flexDirection === 'row' || style.flexDirection === '';
                const isColOnReels = isReelsViewerPage && style.flexDirection === 'column' && parent.children.length >= 3;
                if (isRow || isColOnReels) break;
            }
            child = parent;
            parent = parent.parentElement;
        }

        if (
            parent &&
            parent.tagName !== 'BODY' &&
            !parent.closest('header') &&
            !parent.querySelector('.ig-dl-feed-btn-container') &&
            !parent.querySelector('#ig-download-all-btn')
        ) {
            let postContainer = parent.closest('article') || parent.closest('div[role="dialog"]');
            if (!postContainer && isStoriesPage) {
                postContainer = parent.closest('section') || document.querySelector('main') || document.body;
            } else if (!postContainer) {
                postContainer = parent.parentElement;
                while (postContainer && postContainer.tagName !== 'MAIN' && postContainer.tagName !== 'BODY') {
                    if (postContainer.querySelector('img, video')) break;
                    postContainer = postContainer.parentElement;
                }
            }

            if (postContainer) {
                injectFeedButton(parent, child, postContainer);
                if (isStoriesPage) injectedStoryBtn = true;
            }
        }
    });

    // Kendi hikayemiz veya paylaş/beğen çubuğu olmayan Highlight'larda üst sağ kontrol çubuğuna ekle
    // (Arka plandaki profil <header> üç nokta "Seçenekler" butonunu ASLA seçme!)
    if (isStoriesPage && !injectedStoryBtn) {
        const STORY_TOP_LABELS = new Set(['duraklat', 'pause', 'oynat', 'play', 'sesi kapat', 'mute', 'sesi aç', 'unmute', 'menü', 'menu', 'seçenekler', 'options', 'more', 'daha fazla']);
        for (const icon of allSvgs) {
            const label = (icon.getAttribute('aria-label') || '').trim().toLowerCase();
            if (!STORY_TOP_LABELS.has(label)) continue;
            if (icon.closest('header') || icon.closest('nav')) continue;

            const actionBtn = icon.closest('button') || icon.closest('div[role="button"]');
            if (!actionBtn || actionBtn.offsetParent === null) continue;

            const rect = actionBtn.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;

            let parent = actionBtn.parentElement;
            while (parent && parent.tagName !== 'BODY') {
                const style = window.getComputedStyle(parent);
                if (style.display === 'flex' && (style.flexDirection === 'row' || style.flexDirection === '')) break;
                parent = parent.parentElement;
            }
            if (
                parent &&
                parent.tagName !== 'BODY' &&
                !parent.closest('header') &&
                !parent.querySelector('#ig-download-all-btn') &&
                !parent.querySelector('.ig-dl-feed-btn-container')
            ) {
                const storyContainer = parent.closest('section') || document.querySelector('main') || document.body;
                // Gerçekten hikaye medya kapsayıcısında olduğundan emin ol (profil başlığı değil)
                if (storyContainer.querySelector('#ig-download-all-btn')) continue;
                injectFeedButton(parent, actionBtn, storyContainer);
                break;
            }
        }
    }

    // C. Profil Izgara (Grid) ve Koleksiyon Gönderileri Kontrolü
    const gridLinks = document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"]');
    const isGridPage = isProfilePage || isProfileReelsPage || isInsideCollectionPage || isAllPostsSavedPage;

    gridLinks.forEach((link) => {
        if ((isGridPage || !link.closest('article')) && (link.querySelector('img') || link.href.includes('/reel/'))) {
            // Linkin kendisi küçük bir ikon/metin bağlantısı değil, gerçek gönderi kartı olmalı
            if (link.closest('nav') || link.closest('header')) return;
            if (!link.querySelector('.ig-dl-grid-btn')) {
                link.dataset.igDownloaderGridInjected = 'true';
                injectGridButton(link);
            }
        }
    });
}

function injectCollectionOverviewButton(linkElement) {
    if (linkElement.querySelector('.ig-dl-collection-btn')) return;

    const btn = document.createElement('button');
    btn.className = 'ig-dl-btn ig-dl-collection-btn';
    btn.title = 'Tüm Koleksiyonu İndir';
    btn.style.cssText = 'position: absolute; top: 10px; right: 10px; z-index: 10; padding: 6px; background: rgba(0,0,0,0.6); color: white; border: none; border-radius: 50%; cursor: pointer; display: flex; align-items: center; justify-content: center; backdrop-filter: blur(4px); box-shadow: 0 2px 4px rgba(0,0,0,0.3);';
    btn.innerHTML = ICONS.download;

    btn.onmouseover = () => { btn.style.background = '#0095f6'; };
    btn.onmouseout = () => { btn.style.background = 'rgba(0,0,0,0.6)'; };

    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!checkExtensionAlive()) return;
        sessionStorage.setItem('ig_dl_auto_collection', 'true');
        window.location.href = linkElement.href;
    });

    const mountTarget = resolveGridButtonMount(linkElement);
    mountTarget.appendChild(btn);
}

function injectProfileButton(headerContainer, headingEl) {
    if (document.getElementById('ig-download-all-btn')) return;

    const expectedPath = window.location.pathname;
    const expectedOwnerKey = getCurrentBulkContext().checkpointKey || (currentProfileUsername ? currentProfileUsername.toLowerCase() : '');

    setTimeout(() => {
        if (window.location.pathname !== expectedPath) return;
        if (!headingEl || !headingEl.isConnected) return;
        if (document.getElementById('ig-download-all-btn')) return;

        const btn = document.createElement('button');
        btn.id = 'ig-download-all-btn';
        btn.className = 'ig-dl-download-all-icon';
        btn.title = 'Tümünü İndir';
        btn.dataset.state = 'idle';
        btn.dataset.ownerKey = expectedOwnerKey;

        btn.innerHTML = `
            <svg class="state-download" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
            </svg>
            <svg class="state-spinner" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line>
            </svg>
            <svg class="state-pause" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
            <svg class="state-success" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4CAF50" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 6L9 17l-5-5"></path>
            </svg>
        `;

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (!checkExtensionAlive()) return;

            const isCurrentTargetRunning = autoDownloadState.active || bgBulkState.starting || (bgBulkState.active && isBgBulkTargetingCurrentPage());
            if (isCurrentTargetRunning) {
                cancelAllBulkDownloads();
            } else if (currentProfileUsername) {
                // Başka bir profil arka planda iniyorsa iptal etmez; bu profili otomatik kuyruğa ekler!
                startBackgroundBulkDownload(btn);
            } else {
                startAutoDownload();
                btn.dataset.state = 'active';
                btn.title = 'İptal etmek için tıkla';
            }
        });

        // Bu profil veya koleksiyonda arka planda devam eden bir indirme ya da kayıtlı devam imleci varsa senkronize et
        try {
            const ctx = getCurrentBulkContext();
            chrome.runtime.sendMessage({ action: 'GET_BULK_STATUS', username: currentProfileUsername, checkpointKey: ctx.checkpointKey }, (status) => {
                if (chrome.runtime.lastError || !status) return;
                if (status.active) {
                    applyBackgroundBulkStatus(status);
                } else if (status.checkpoint && !status.checkpoint.completed && status.checkpoint.cursor) {
                    const nextPage = (Number(status.checkpoint.pagesDone) || 1) + 1;
                    btn.title = `Kaldığı yerden devam et (${nextPage}. sayfadan)`;
                } else if (status.checkpoint && status.checkpoint.completed) {
                    btn.title = ctx.isSaved ? 'Yeni kayıtlı gönderileri kontrol et ve indir' : 'Yeni gönderileri kontrol et ve indir';
                }
            });
        } catch (_) {}

        const clearBtn = document.createElement('button');
        clearBtn.id = 'ig-clear-history-btn';
        clearBtn.className = 'ig-dl-download-all-icon';
        clearBtn.title = 'İndirme Geçmişini Sıfırla (Bu profil için)';
        clearBtn.innerHTML = `
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                <line x1="10" y1="11" x2="10" y2="17"></line>
                <line x1="14" y1="11" x2="14" y2="17"></line>
            </svg>
        `;

        clearBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (!checkExtensionAlive()) return;
            const targetUser = currentProfileUsername || 'instagram_user';
            const isConfirmed = await showCustomConfirm(`${targetUser} profilinin indirme geçmişini temizlemek istediğinize emin misiniz?`);
            if (isConfirmed) {
                // Yalnızca BU profil için aktif bir toplu indirme varsa iptal et (başka sekmedeki farklı profili durdurma!)
                if (autoDownloadState.active || (bgBulkState.active && isBgBulkTargetingCurrentPage())) {
                    cancelAllBulkDownloads();
                }
                autoDownloadState.downloadedShortcodes.clear();
                autoDownloadState.failedShortcodes.clear();
                chrome.runtime.sendMessage({ action: 'CLEAR_HISTORY', username: targetUser }, () => {
                    void chrome.runtime.lastError;
                    // Yanındaki Tümünü İndir butonunu (yeşil tik / eski tooltip) anında sıfırla
                    const allBtn = document.getElementById('ig-download-all-btn');
                    if (allBtn) {
                        allBtn.dataset.state = 'idle';
                        allBtn.dataset.paused = 'false';
                        allBtn.title = 'Tümünü İndir';
                        allBtn.classList.remove('sticky-mode');
                    }
                    showCustomAlert("Geçmiş başarıyla sıfırlandı! Artık bu profili en baştan indirmek için tekrar Tümünü İndir diyebilirsiniz.");
                });
            }
        });

        const wrapper = document.createElement('div');
        wrapper.dataset.igDlProfileWrapper = '1';
        wrapper.style.display = 'flex';
        wrapper.style.alignItems = 'center';
        wrapper.style.gap = '0px';
        wrapper.style.marginLeft = '12px';

        btn.style.marginRight = '-4px';
        wrapper.appendChild(btn);
        wrapper.appendChild(clearBtn);

        const section = headingEl.closest('section') || headingEl.closest('header');
        if (section) {
            const threeDotsSvg = section.querySelector('svg[aria-label="Seçenekler"], svg[aria-label="Options"], svg[aria-label="More"], svg[aria-label="Daha fazla"]');
            let threeDotsBtn = null;

            if (threeDotsSvg) {
                threeDotsBtn = threeDotsSvg.closest('button, [role="button"]') || threeDotsSvg.parentElement;
            } else {
                const popupBtns = section.querySelectorAll('[role="button"][aria-haspopup="dialog"], button[aria-haspopup="dialog"]');
                if (popupBtns.length > 0) threeDotsBtn = popupBtns[0];
            }

            if (threeDotsBtn) {
                threeDotsBtn.insertAdjacentElement('afterend', wrapper);
                return;
            }
        }

        let safeNode = headingEl.parentElement;
        while (safeNode && (safeNode.tagName === 'A' || safeNode.closest('a'))) {
            safeNode = safeNode.parentElement;
        }
        if (!safeNode) return;
        if (window.getComputedStyle(safeNode).display !== 'flex') {
            safeNode.style.display = 'flex';
            safeNode.style.alignItems = 'center';
        }
        safeNode.appendChild(wrapper);
    }, 450);
}

// =========================================================================
// HİKAYE (STORY) VE ÖNE ÇIKANLAR (HIGHLIGHT) İNDİRME MOTORU
// =========================================================================

function getStoryPageContext() {
    const parts = window.location.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'stories') {
        return { isStoryPage: false, isHighlight: false, highlightId: null, username: null, storyPk: null };
    }

    const urlParams = new URLSearchParams(window.location.search);
    const queryMediaId = canonicalMediaId(urlParams.get('media_id') || urlParams.get('story_media_id'));

    if (parts[1] === 'highlights' && parts[2]) {
        return {
            isStoryPage: true,
            isHighlight: true,
            highlightId: `highlight:${parts[2]}`,
            username: null,
            storyPk: (parts[3] && /^\d+$/.test(parts[3])) ? parts[3] : queryMediaId
        };
    }

    const username = parts[1] && !EXCLUDED_PATH_SEGMENTS.has(parts[1].toLowerCase()) ? parts[1] : null;
    const storyPk = (parts[2] && /^\d+$/.test(parts[2])) ? parts[2] : queryMediaId;
    return {
        isStoryPage: true,
        isHighlight: false,
        highlightId: null,
        username,
        storyPk
    };
}

function findActiveViewportStoryMedia() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const midX = vw / 2;
    const midY = vh / 2;

    const elements = Array.from(document.querySelectorAll('video, img'));
    let bestVideo = null;
    let bestVideoScore = -Infinity;
    let bestImg = null;
    let bestImgScore = -Infinity;

    for (const el of elements) {
        if (el.closest('nav')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 120) continue;
        if (rect.right < 0 || rect.left > vw || rect.bottom < 0 || rect.top > vh) continue;

        const elMidX = rect.left + rect.width / 2;
        const elMidY = rect.top + rect.height / 2;
        const dist = Math.hypot(elMidX - midX, elMidY - midY);
        const score = (rect.width * rect.height) - dist * 450;

        if (el.tagName === 'VIDEO') {
            if (score > bestVideoScore) {
                bestVideoScore = score;
                bestVideo = el;
            }
        } else {
            const src = el.currentSrc || el.src || '';
            if (!src || src.includes('profile_pic') || src.includes('s150x150') || src.startsWith('data:') || src.startsWith('blob:')) continue;
            if (score > bestImgScore) {
                bestImgScore = score;
                bestImg = el;
            }
        }
    }

    return { videoEl: bestVideo, imgEl: bestImg };
}

function getStoryHeaderUsername() {
    const vw = window.innerWidth || 1280;
    const midX = vw / 2;
    const links = Array.from(document.querySelectorAll('a[href]'));
    let bestUser = null;
    let bestDist = Infinity;

    for (const link of links) {
        if (link.closest('nav')) continue;
        const href = link.getAttribute('href') || '';
        const match = href.match(/^\/([A-Za-z0-9_.]+)\/?$/);
        if (!match || EXCLUDED_PATH_SEGMENTS.has(match[1].toLowerCase())) continue;

        const rect = link.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0 || rect.top < 0 || rect.top > 220) continue;
        const dist = Math.abs((rect.left + rect.width / 2) - midX);
        if (dist < bestDist) {
            bestDist = dist;
            bestUser = match[1];
        }
    }
    return bestUser;
}

async function fetchStoryByPk(storyPk) {
    if (!storyPk || !/^\d+$/.test(String(storyPk))) return null;
    try {
        await waitApiThrottle();
        const res = await fetch(`https://www.instagram.com/api/v1/media/${storyPk}/info/`, {
            method: 'GET',
            credentials: 'include',
            headers: buildInstagramHeaders()
        });
        const data = await safeReadJsonResponse(res);
        if (data && Array.isArray(data.items) && data.items.length > 0) {
            const parsed = parseAnyMediaObject(data.items[0], null);
            if (parsed.length > 0) {
                const storyItem = {
                    ...parsed[0],
                    isStory: true,
                    storyPk: canonicalMediaId(storyPk)
                };
                upsertMediaCache([storyItem]);
                return storyItem;
            }
        }
    } catch (e) {
        console.warn('[IG Downloader] Hikaye REST info hatası:', storyPk, e.message);
    }
    return null;
}

function extractStoryViaReactFiber() {
    return new Promise((resolve) => {
        const targetId = '__ACTIVE_STORY__';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            window.removeEventListener('message', listener);
            resolve(null);
        }, 1800);

        const listener = (event) => {
            if (event.source !== window || !event.data || event.data.articleId !== targetId) return;
            if (event.data.type === 'IG_REACT_VIDEO_FOUND') {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                window.removeEventListener('message', listener);
                resolve({
                    url: event.data.url,
                    type: event.data.mediaType || 'video',
                    mediaId: event.data.mediaId || null,
                    username: event.data.username || null
                });
            } else if (event.data.type === 'IG_REACT_VIDEO_NOT_FOUND') {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                window.removeEventListener('message', listener);
                resolve(null);
            }
        };

        window.addEventListener('message', listener);
        window.dispatchEvent(new CustomEvent('IG_DL_EXTRACT_REACT', { detail: targetId }));
    });
}

function matchStoryInCacheByVisibleMedia(storyCtx, visibleMedia) {
    const visibleUrls = [];
    if (visibleMedia.videoEl) {
        const p = visibleMedia.videoEl.getAttribute('poster');
        if (p && !p.startsWith('blob:')) visibleUrls.push(p);
        const s = visibleMedia.videoEl.currentSrc || visibleMedia.videoEl.src;
        if (s && !s.startsWith('blob:')) visibleUrls.push(s);
    }
    if (visibleMedia.imgEl) {
        const s = visibleMedia.imgEl.currentSrc || visibleMedia.imgEl.src;
        if (s && !s.startsWith('blob:')) visibleUrls.push(s);
    }

    const stems = visibleUrls.map(extractFilenameStem).filter(Boolean);
    if (stems.length === 0) return null;

    const searchPools = [];
    if (storyCtx.highlightId && storyReelCache.has(storyCtx.highlightId)) {
        searchPools.push(storyReelCache.get(storyCtx.highlightId));
    }
    if (storyCtx.username && storyReelCache.has(storyCtx.username.toLowerCase())) {
        searchPools.push(storyReelCache.get(storyCtx.username.toLowerCase()));
    }
    searchPools.push(Array.from(storyByPkCache.values()));

    for (const pool of searchPools) {
        for (const candidate of pool) {
            const urlStem = candidate.url ? extractFilenameStem(candidate.url) : '';
            const coverStem = candidate.coverUrl ? extractFilenameStem(candidate.coverUrl) : '';
            if (stems.some((st) => st === urlStem || st === coverStem)) {
                return candidate;
            }
        }
    }
    return null;
}

async function executeStoryDownload(resetBtn) {
    const storyCtx = getStoryPageContext();
    const visibleMedia = findActiveViewportStoryMedia();
    const fallbackUsername = storyCtx.username || getStoryHeaderUsername() || 'instagram_user';

    let item = null;

    // 1. URL'deki storyPk ile doğrudan hikaye önbelleğine bak
    if (storyCtx.storyPk) {
        const byPk = storyByPkCache.get(storyCtx.storyPk);
        if (byPk && byPk.url && !byPk.needsVideoFetch && !isCdnUrlExpired(byPk.url)) {
            item = byPk;
        } else {
            const fromMain = getCachedItemsForShortcode(storyCtx.storyPk);
            if (fromMain && fromMain[0] && fromMain[0].url && !fromMain[0].needsVideoFetch && !isCdnUrlExpired(fromMain[0].url)) {
                item = fromMain[0];
            }
        }
    }

    // 2. Highlight veya PK olmayan hikaye URL'lerinde görünür görsel/poster gövdesiyle önbellekten eşleştir
    if (!item) {
        const matched = matchStoryInCacheByVisibleMedia(storyCtx, visibleMedia);
        if (matched && matched.url && !matched.needsVideoFetch && !isCdnUrlExpired(matched.url)) {
            item = matched;
        }
    }

    // 3. Önbellekte yoksa (veya süresi dolduysa) storyPk üzerinden doğrudan REST API ile çek
    if (!item && storyCtx.storyPk) {
        const fetched = await fetchStoryByPk(storyCtx.storyPk);
        if (fetched && fetched.url && !fetched.needsVideoFetch) {
            item = fetched;
        }
    }

    // 4. React Fiber üzerinden aktif hikaye bileşeninden doğrudan yüksek kaliteli video/fotoğrafı al
    if (!item) {
        const fiberResult = await extractStoryViaReactFiber();
        if (fiberResult && fiberResult.url) {
            item = {
                url: fiberResult.url,
                type: fiberResult.type || 'video',
                mediaId: fiberResult.mediaId || storyCtx.storyPk || `story_${simpleHash(fiberResult.url)}`,
                username: isValidUsername(fiberResult.username) ? fiberResult.username : fallbackUsername,
                isStory: true,
                isReel: false
            };
        }
    }

    // 5. Son çare: Aktif video akışını (background sniffer) veya ekrandaki büyük hikaye görselini indir
    if (!item) {
        if (visibleMedia.videoEl) {
            const sniffed = await new Promise((resolve) => {
                try {
                    chrome.runtime.sendMessage({ action: 'GET_LATEST_SNIFFED_VIDEO' }, (res) => {
                        if (chrome.runtime.lastError) return resolve(null);
                        resolve(res?.url || null);
                    });
                } catch (_) {
                    resolve(null);
                }
            });
            if (sniffed) {
                item = {
                    url: sniffed,
                    type: 'video',
                    mediaId: storyCtx.storyPk || `story_${simpleHash(sniffed)}`,
                    username: fallbackUsername,
                    isStory: true,
                    isReel: false
                };
            }
        }

        if (!item && visibleMedia.imgEl) {
            const imgUrl = visibleMedia.imgEl.currentSrc || visibleMedia.imgEl.src;
            if (imgUrl && !imgUrl.startsWith('blob:') && !imgUrl.startsWith('data:')) {
                item = {
                    url: imgUrl,
                    type: 'image',
                    mediaId: storyCtx.storyPk || `story_${simpleHash(imgUrl)}`,
                    username: fallbackUsername,
                    isStory: true,
                    isReel: false
                };
            }
        }
    }

    if (item && item.url) {
        const finalItem = {
            ...item,
            isStory: true,
            isReel: false,
            username: isValidUsername(item.username) ? item.username : fallbackUsername,
            mediaId: canonicalMediaId(item.storyPk || item.mediaId) || storyCtx.storyPk || `story_${simpleHash(item.url)}`
        };
        queueForDownload(finalItem, resetBtn);
        return;
    }

    showCustomAlert("Hikaye medyasına erişilemedi. Lütfen hikayenin yüklenmesini bekleyip tekrar deneyin.");
    resetBtn(false);
}

// =========================================================================
// FEED / MODAL / REEL / HİKAYE İNDİRME BUTONU
// =========================================================================

function findShortcodeForPostContainer(postContainer) {
    // Açık gönderi/Reels modalında veya tekli gönderi sayfasında URL'deki shortcode en kesin kaynaktır
    const pathCode = extractShortcodeFromUrl(window.location.pathname);
    if (pathCode && (!postContainer || postContainer.closest('[role="dialog"]') || /^\/(?:p|reel|reels|tv)\//.test(window.location.pathname))) {
        return pathCode;
    }
    if (postContainer) {
        const links = postContainer.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]');
        for (const link of links) {
            const code = extractShortcodeFromUrl(link.pathname || link.getAttribute('href'));
            if (code) return code;
        }
    }
    return pathCode;
}

function injectFeedButton(flexContainer, shareNodeChild, postContainer) {
    const btnContainer = document.createElement('div');
    btnContainer.className = 'ig-dl-feed-btn-container';
    btnContainer.style.display = 'flex';
    btnContainer.style.alignItems = 'center';
    btnContainer.style.justifyContent = 'center';

    const btn = document.createElement('button');
    btn.className = 'ig-dl-btn ig-dl-icon-btn';
    btn.title = 'İndir';
    btn.dataset.dlState = 'idle';
    btn.innerHTML = ICONS.download;
    if (getStoryPageContext().isStoryPage) {
        btn.style.color = '#ffffff';
    }

    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!checkExtensionAlive()) return;

        try {
            chrome.storage.local.get(['carouselMode'], (result) => {
                if (chrome.runtime.lastError) return;
                const mode = (result && result.carouselMode) || 'single';
                executeDownload(mode);
            });
        } catch (_) {
            executeDownload('single');
        }

        async function executeDownload(carouselMode) {
            btn.dataset.dlState = 'loading';
            btn.innerHTML = ICONS.spinner;
            btn.style.pointerEvents = 'none';

            const resetBtn = (success = true) => {
                btn.dataset.dlState = success ? 'success' : 'error';
                btn.innerHTML = success ? ICONS.success : ICONS.error;
                setTimeout(() => {
                    btn.dataset.dlState = 'idle';
                    btn.innerHTML = ICONS.download;
                    btn.style.pointerEvents = 'auto';
                }, 2000);
            };

            // Hikaye (Story) veya Öne Çıkanlar (Highlight) sayfasındaysak özel hikaye motorunu çalıştır
            if (getStoryPageContext().isStoryPage) {
                await executeStoryDownload(resetBtn);
                return;
            }

            const shortcode = findShortcodeForPostContainer(postContainer);
            let items = shortcode ? getCachedItemsForShortcode(shortcode) : null;

            // Önbellekteki kayıtlar eksikse (video URL yoksa) veya CDN link süresi dolduysa tazele
            const needsRefresh =
                !items ||
                items.length === 0 ||
                items.some((i) => i.needsVideoFetch || !i.url || isCdnUrlExpired(i.url));

            if (shortcode && needsRefresh) {
                const isReelPath =
                    window.location.pathname.includes('/reel/') ||
                    window.location.pathname.includes('/reels/') ||
                    Boolean(postContainer.querySelector(`a[href*="/reel/${shortcode}"]`));
                const freshItems = await fetchPostMedia(shortcode, isReelPath ? 'reel' : 'p');
                if (freshItems && freshItems.length > 0) {
                    items = freshItems;
                }
            }

            if (items && items.length > 0) {
                let itemsToDownload = items;
                if (carouselMode === 'single' && items.length > 1) {
                    itemsToDownload = pickVisibleCarouselItem(postContainer, items);
                }

                let completedCount = 0;
                let anyFailed = false;
                const totalToDownload = itemsToDownload.length;

                const onEachDone = (success = true) => {
                    if (!success) anyFailed = true;
                    completedCount++;
                    if (completedCount >= totalToDownload) {
                        resetBtn(!anyFailed);
                    }
                };

                itemsToDownload.forEach((it) => {
                    const cloned = {
                        ...it,
                        username: getPostUsername(postContainer, it.username)
                    };
                    queueForDownload(cloned, onEachDone);
                });
                return;
            }

            // Son çare: React Fiber + DOM görseli
            runSafeFallback(postContainer, shortcode, resetBtn);
        }
    });

    btnContainer.appendChild(btn);
    flexContainer.appendChild(btnContainer);
}

// =========================================================================
// PROFİL / KOLEKSİYON IZGARA (GRID) İNDİRME BUTONU
// =========================================================================

function getReferenceCardRect(linkNode) {
    const mediaEl = linkNode.querySelector('img, video');
    if (mediaEl) {
        const mr = mediaEl.getBoundingClientRect();
        if (mr.width >= 40 && mr.height >= 40) return mr;
    }
    let bestRect = null;
    let bestArea = 0;
    for (const child of linkNode.children) {
        if (child.classList && (child.classList.contains('ig-dl-grid-btn') || child.classList.contains('ig-dl-collection-btn'))) {
            continue;
        }
        const cr = child.getBoundingClientRect();
        const area = cr.width * cr.height;
        if (cr.width >= 40 && cr.height >= 40 && area > bestArea) {
            bestArea = area;
            bestRect = cr;
        }
    }
    if (bestRect) return bestRect;
    const lr = linkNode.getBoundingClientRect();
    return (lr.width >= 40 && lr.height >= 40) ? lr : null;
}

function resolveGridButtonMount(linkNode) {
    const linkStyle = window.getComputedStyle(linkNode);
    const isLinkInline = linkStyle.display === 'inline';
    const refRect = getReferenceCardRect(linkNode);

    const matchesCardSize = (el) => {
        if (!el || el === document.body || el === document.documentElement) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) return false;
        if (!refRect) return true;
        return (
            r.width >= refRect.width * 0.75 &&
            r.height >= refRect.height * 0.75 &&
            r.width <= refRect.width * 1.35 &&
            r.height <= refRect.height * 1.35
        );
    };

    // 1. <a> kendisi inline değilse, zaten positioned ve kart boyutundaysa doğrudan kullan
    if (!isLinkInline && linkStyle.position !== 'static' && matchesCardSize(linkNode)) {
        return linkNode;
    }

    // 2. <a>'nın position: static kaldığı durumda, en yakın positioned atası zaten kart boyutundaysa
    //    Instagram'ın DOM stillerine hiç dokunmadan butonu <a>'ya ekle.
    //    (Inline <a>'ya position: relative vermek, <a>'yı 0x0 containing block'a çevirerek
    //    hem butonumuzu hem Instagram'ın beğeni/yorum hover katmanını sol üst köşeye sıkıştırır.)
    let ancestor = linkNode.parentElement;
    let firstCardSizedAncestor = null;
    for (let depth = 0; depth < 4 && ancestor && ancestor !== document.body; depth++) {
        const as = window.getComputedStyle(ancestor);
        const isCardSized = matchesCardSize(ancestor);
        if (isCardSized && !firstCardSizedAncestor) {
            firstCardSizedAncestor = ancestor;
        }
        if (as.position !== 'static') {
            if (isCardSized) {
                return linkNode;
            }
            break;
        }
        ancestor = ancestor.parentElement;
    }

    // 3. Uygun positioned ata yoksa ve <a> blok/flex bir kart kutusuysa <a>'yı relative yap
    if (!isLinkInline && matchesCardSize(linkNode)) {
        if (linkStyle.position === 'static') {
            linkNode.style.position = 'relative';
        }
        return linkNode;
    }

    // 4. <a> inline (veya çökmüş) ise, kart boyutundaki en yakın atayı relative yap
    if (firstCardSizedAncestor) {
        firstCardSizedAncestor.style.position = 'relative';
        return linkNode;
    }

    // 5. Son çare: <a> içindeki kart boyutlu alt kapsayıcıyı kullan
    for (const child of linkNode.children) {
        if (child.classList && (child.classList.contains('ig-dl-grid-btn') || child.classList.contains('ig-dl-collection-btn'))) {
            continue;
        }
        if (matchesCardSize(child)) {
            const cs = window.getComputedStyle(child);
            if (cs.position === 'static') {
                child.style.position = 'relative';
            }
            return child;
        }
    }

    // 6. Kart henüz layout olmamışsa (ör. arka plan sekmesi) inline <a>'ya asla dokunma
    if (!isLinkInline && linkStyle.position === 'static') {
        linkNode.style.position = 'relative';
    }
    return linkNode;
}

function injectGridButton(linkNode) {
    const mountTarget = resolveGridButtonMount(linkNode);

    const btn = document.createElement('button');
    btn.className = 'ig-dl-btn ig-dl-grid-btn';
    btn.title = 'İndir';
    btn.dataset.dlState = 'idle';
    btn.innerHTML = ICONS.download;

    btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!checkExtensionAlive()) return;

        const href = linkNode.getAttribute('href') || linkNode.href;
        const shortcode = extractShortcodeFromUrl(href);

        if (!shortcode) {
            if (!autoDownloadState.active) {
                showCustomAlert('Gönderi kodu bulunamadı.');
            }
            return;
        }

        const isReelLink = href.includes('/reel/') || href.includes('/reels/');

        btn.dataset.dlState = 'loading';
        btn.innerHTML = ICONS.spinner;
        btn.style.pointerEvents = 'none';

        const resetBtn = (success = true) => {
            btn.dataset.dlState = success ? 'success' : 'error';
            btn.innerHTML = success ? ICONS.success : ICONS.error;
            setTimeout(() => {
                btn.dataset.dlState = 'idle';
                btn.innerHTML = ICONS.download;
                btn.style.pointerEvents = 'auto';
            }, 2000);
        };

        const fallbackUsername = currentProfileUsername || 'instagram_user';
        const startedDuringAuto = autoDownloadState.active;
        const clickGen = bulkCancelGeneration;

        let items = getCachedItemsForShortcode(shortcode);
        const needsRefresh =
            !items ||
            items.length === 0 ||
            items.some((i) => i.needsVideoFetch || !i.url || isCdnUrlExpired(i.url));

        if (needsRefresh) {
            const freshItems = await fetchPostMedia(shortcode, isReelLink ? 'reel' : 'p');
            if (startedDuringAuto && (clickGen !== bulkCancelGeneration || !autoDownloadState.active)) {
                btn.dataset.dlState = 'idle';
                btn.innerHTML = ICONS.download;
                btn.style.pointerEvents = 'auto';
                return;
            }
            if (freshItems && freshItems.length > 0) {
                items = freshItems;
            }
        }

        if (items && items.length > 0) {
            let completed = 0;
            let anyFailed = false;
            const total = items.length;

            items.forEach((it) => {
                const cloned = {
                    ...it,
                    isReel: Boolean(it.isReel || isReelLink),
                    username: isValidUsername(it.username) ? it.username : fallbackUsername
                };
                queueForDownload(cloned, (success) => {
                    if (!success) anyFailed = true;
                    completed++;
                    if (completed >= total) {
                        resetBtn(!anyFailed);
                    }
                });
            });
            return;
        }

        console.error(`[IG Downloader] Grid gönderisi çekilemedi: ${shortcode}`);
        if (!autoDownloadState.active) {
            showCustomAlert("İndirme başarısız. Lütfen gönderiye tıklayarak açın ve oradaki indir butonunu kullanın.");
        }
        resetBtn(false);
    });

    mountTarget.appendChild(btn);
}

// =========================================================================
// SON ÇARE (REACT FIBER & DOM FALLBACK)
// =========================================================================

function fallbackToDomImage(postContainer, shortcode, resetBtn = null) {
    let bestMedia = getVisibleMediaUrl(postContainer);
    if (!bestMedia) {
        const mediaElements = postContainer.querySelectorAll('img[src]');
        for (const el of mediaElements) {
            if (el.closest('header')) continue;
            const src = el.currentSrc || el.src;
            if (src && !src.includes('profile_pic') && !src.includes('s150x150') && !src.startsWith('blob:') && !src.startsWith('data:')) {
                bestMedia = src;
                break;
            }
        }
    }

    if (bestMedia) {
        queueForDownload({
            url: bestMedia,
            username: getPostUsername(postContainer),
            mediaId: shortcode ? `${shortcode}_${simpleHash(bestMedia)}` : Date.now().toString(),
            shortcode: shortcode || null,
            type: 'image'
        }, resetBtn);
    } else {
        if (!autoDownloadState.active) {
            showCustomAlert("Medya bulunamadı veya Video verisine erişilemedi. Gönderiye tıklayıp özel sayfasında açmayı deneyin.");
        }
        if (resetBtn) resetBtn(false);
    }
}

function runSafeFallback(postContainer, shortcode, resetBtn) {
    const mediaElements = postContainer.querySelectorAll('img[src], video');
    const hasVideo = Array.from(mediaElements).some((el) => el.tagName === 'VIDEO' || el.src?.startsWith('blob:'));

    if (hasVideo) {
        const targetId = postContainer.id || ('ig-dl-article-' + Date.now() + '-' + Math.floor(Math.random() * 1000));
        postContainer.id = targetId;

        let settled = false;
        const fallbackTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            window.removeEventListener('message', listener);
            fallbackToDomImage(postContainer, shortcode, resetBtn);
        }, 2000);

        const listener = (event) => {
            if (event.source !== window || !event.data) return;
            if (event.data.articleId !== targetId) return;

            if (event.data.type === 'IG_REACT_VIDEO_FOUND') {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                window.removeEventListener('message', listener);
                queueForDownload({
                    url: event.data.url,
                    username: getPostUsername(postContainer),
                    mediaId: shortcode || Date.now().toString(),
                    shortcode: shortcode || null,
                    type: 'video',
                    isReel: window.location.pathname.includes('/reel')
                }, resetBtn);
            } else if (event.data.type === 'IG_REACT_VIDEO_NOT_FOUND') {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                window.removeEventListener('message', listener);
                fallbackToDomImage(postContainer, shortcode, resetBtn);
            }
        };

        window.addEventListener('message', listener);
        window.dispatchEvent(new CustomEvent('IG_DL_EXTRACT_REACT', { detail: targetId }));
    } else {
        fallbackToDomImage(postContainer, shortcode, resetBtn);
    }
}

// =========================================================================
// İNDİRME KUYRUĞU (Otomatik Süresi Dolmuş URL Yenilemeli)
// =========================================================================

let downloadQueue = [];
let isProcessingQueue = false;

function queueForDownload(item, onComplete = null) {
    if (!item) {
        if (onComplete) onComplete(false);
        return;
    }

    // Hikayelerde isReel=false kalsın; gönderilerde API'den gelen isReel=true değerini koru
    if (!item.isStory && !item.isReel) {
        const domLink = item.shortcode ? document.querySelector(`a[href*="/${item.shortcode}/"]`) : null;
        if (domLink) {
            item.isReel = domLink.href.includes('/reel/') || domLink.href.includes('/reels/');
        } else if (window.location.pathname.includes('/reels/') || window.location.pathname.includes('/reel/')) {
            item.isReel = true;
        }
    }

    // Video URL'si eksikse hemen API'den çekip kuyruğa al
    if (item.needsVideoFetch && item.shortcode) {
        fetchPostMedia(item.shortcode, item.isReel ? 'reel' : 'p').then((freshItems) => {
            const match = freshItems.find((f) => f.index === (item.index || 0)) || freshItems[0];
            if (match && match.url && !match.needsVideoFetch) {
                queueForDownload({
                    ...match,
                    username: isValidUsername(match.username) ? match.username : item.username
                }, onComplete);
            } else if (item.coverUrl || match?.coverUrl) {
                queueForDownload({
                    ...item,
                    url: item.coverUrl || match.coverUrl,
                    type: 'image',
                    needsVideoFetch: false
                }, onComplete);
            } else {
                if (onComplete) onComplete(false);
            }
        });
        return;
    }

    if (!item.url) {
        if (onComplete) onComplete(false);
        return;
    }

    if (currentCollectionName && currentProfileUsername) {
        item.collectionName = currentCollectionName;
        item.savedByUsername = currentProfileUsername;
    }

    // Kuyrukta zaten aynı (mediaId, index) veya aynı URL varsa tekrar ekleme
    const alreadyQueued = downloadQueue.find(
        (q) => q.url === item.url || (q.mediaId === item.mediaId && q.index === item.index && q.shortcode === item.shortcode)
    );
    if (!alreadyQueued) {
        downloadQueue.push({ ...item, onComplete });
        processQueue();
    } else {
        if (onComplete) onComplete(true);
    }
}

async function sendDownloadToBackground(item) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ action: 'downloadMedia', data: item }, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ success: false, error: chrome.runtime.lastError.message });
                } else {
                    resolve(response || { success: false, error: 'Boş yanıt' });
                }
            });
        } catch (err) {
            resolve({ success: false, error: err.message });
        }
    });
}

async function processQueue() {
    if (isProcessingQueue || downloadQueue.length === 0) return;
    isProcessingQueue = true;

    let allSkipped = true;
    let downloadedNowCount = 0;
    let failedNowCount = 0;
    const skippedItems = [];

    if (!autoDownloadState.active) {
        updateStatusLabel("Kontrol ediliyor...", 'loading');
    }

    while (downloadQueue.length > 0) {
        if (autoDownloadState.active && autoDownloadState.paused) {
            const keepGoing = await waitWhileDomPaused();
            if (!keepGoing) break;
        }
        const item = downloadQueue.shift();

        try {
            let checkTimeout = null;
            if (!autoDownloadState.active) {
                const label = document.getElementById('ig-download-status-label');
                if (label && label.textContent !== "İndiriliyor...") {
                    checkTimeout = setTimeout(() => {
                        updateStatusLabel("İndiriliyor...", 'loading');
                    }, 300);
                }
            }

            let response = await sendDownloadToBackground(item);

            // Doğrudan Klasöre Yaz modunda klasör izni düştüyse veya klasör bulunamadıysa kuyruğu duraklat
            if (response && response.pausedForFolder) {
                if (checkTimeout) clearTimeout(checkTimeout);
                showFolderIssueToast(response.folderStatus);
                if (autoDownloadState.active) {
                    autoDownloadState.paused = true;
                    downloadQueue.unshift(item);
                    const keepGoing = await waitWhileDomPaused();
                    if (!keepGoing) break;
                    continue;
                } else {
                    if (item.onComplete) item.onComplete(false);
                    downloadQueue.length = 0;
                    isProcessingQueue = false;
                    return;
                }
            }

            // İnternet kesildiyse (PC uyku / Wi-Fi kopması) anında hata vermek yerine bağlantının dönmesini bekle
            if (response && response.success === false && (response.error === 'NETWORK_DISCONNECTED' || !navigator.onLine)) {
                updateStatusLabel("İnternet bağlantısı bekleniyor...", 'loading');
                await new Promise((resolve) => {
                    if (navigator.onLine) return setTimeout(resolve, 2500);
                    const onBack = () => {
                        window.removeEventListener('online', onBack);
                        clearTimeout(t);
                        setTimeout(resolve, 2000);
                    };
                    const t = setTimeout(() => {
                        window.removeEventListener('online', onBack);
                        resolve();
                    }, 30000);
                    window.addEventListener('online', onBack);
                });
                if (navigator.onLine) {
                    response = await sendDownloadToBackground(item);
                }
            }

            // CDN URL süresi dolmuş veya 403/HTML dönmüşse taze URL çekip 1 kez daha dene
            if (response && response.success === false && response.retryable && !item._retriedFreshUrl && navigator.onLine) {
                let freshMatch = null;
                if (item.isStory && item.mediaId && /^\d+$/.test(String(item.mediaId))) {
                    console.warn(`[IG Downloader] Hikaye indirmesi kesildi (${response.error}), taze URL çekiliyor: ${item.mediaId}`);
                    freshMatch = await fetchStoryByPk(item.mediaId);
                } else if (item.shortcode) {
                    console.warn(`[IG Downloader] İndirme kesildi (${response.error}), taze URL çekilip yeniden deneniyor: ${item.shortcode}`);
                    const freshItems = await fetchPostMedia(item.shortcode, item.isReel ? 'reel' : 'p');
                    freshMatch = freshItems.find((f) => f.index === (item.index || 0)) || freshItems[0];
                }
                if (freshMatch && freshMatch.url && freshMatch.url !== item.url) {
                    const retryItem = {
                        ...item,
                        url: freshMatch.url,
                        type: freshMatch.type || item.type,
                        _retriedFreshUrl: true
                    };
                    response = await sendDownloadToBackground(retryItem);
                }
            }

            if (checkTimeout) clearTimeout(checkTimeout);

            const isSuccess = Boolean(response && response.success !== false);
            if (!isSuccess) {
                failedNowCount++;
            } else if (!response.skipped) {
                downloadedNowCount++;
            }
            if (item.onComplete) item.onComplete(isSuccess);

            if (response && response.skipped) {
                if (!autoDownloadState.active) {
                    const { onComplete, ...itemCopy } = item;
                    skippedItems.push(itemCopy);
                }
            } else {
                allSkipped = false;
            }

            if (autoDownloadState.active) {
                if (response && response.skipped) {
                    consecutiveSkips++;
                    if (autoDownloadState.allowEarlySkipStop && consecutiveSkips >= MAX_SKIPS) {
                        console.log('[IG Downloader] Yeterli sayıda eski dosya bulundu. Otomatik indirme durduruluyor.');
                        stopAutoDownload(true);
                        showCustomAlert("Geçmişte indirilenlere ulaşıldı. İndirme tamamlandı!");
                        isProcessingQueue = false;
                        return;
                    }
                } else if (isSuccess) {
                    consecutiveSkips = 0;
                } else if (item.shortcode) {
                    autoDownloadState.failedShortcodes.add(item.shortcode);
                }
            }

            if (autoDownloadState.active || downloadQueue.length > 0) {
                await new Promise((r) => setTimeout(r, 650));
            }
        } catch (error) {
            console.error('[IG Downloader] Kuyruk işleme hatası:', error);
            failedNowCount++;
            if (item.onComplete) item.onComplete(false);
            if (item.shortcode && autoDownloadState.active) {
                autoDownloadState.failedShortcodes.add(item.shortcode);
            }
        }
    }

    isProcessingQueue = false;

    // Hızlı seri indirmede döngü biterken yeni öğe eklendiyse sonucu kesmeden hemen devam et
    if (downloadQueue.length > 0) {
        processQueue();
        return;
    }

    if (!autoDownloadState.active) {
        if (downloadedNowCount > 0 && failedNowCount === 0) {
            updateStatusLabel(
                downloadedNowCount > 1 ? `İndirildi (${downloadedNowCount})` : 'İndirildi',
                'success'
            );
        } else if (downloadedNowCount > 0 && failedNowCount > 0) {
            updateStatusLabel(`${downloadedNowCount} indirildi, ${failedNowCount} hata`, 'error');
        } else if (failedNowCount > 0) {
            updateStatusLabel('İndirilemedi', 'error');
        } else if (allSkipped && skippedItems.length > 0) {
            chrome.storage.local.get(['allowRedownload'], (res) => {
                if (downloadQueue.length > 0 || isProcessingQueue) return;
                if (res && res.allowRedownload === true) {
                    showRedownloadToast(skippedItems);
                } else {
                    updateStatusLabel(
                        skippedItems.length > 1 ? `Zaten mevcut (${skippedItems.length})` : 'Zaten mevcut',
                        'skipped'
                    );
                }
            });
        } else {
            const label = document.getElementById('ig-download-status-label');
            if (label && (label.textContent === "İndiriliyor..." || label.textContent === "Kontrol ediliyor...")) {
                updateStatusLabel(null);
            }
        }
    }
}

// =========================================================================
// DURUM BİLDİRİMİ (TOAST) & OTOMATİK PROFİL İNDİRME
// =========================================================================

const autoDownloadState = {
    active: false,
    paused: false,
    ownerKey: null,
    allowEarlySkipStop: false,
    tab: 'posts',
    idleTicks: 0,
    waitingForVisibility: false,
    resumeTimer: null,
    downloadedShortcodes: new Set(),
    failedShortcodes: new Set(),
    retryCounts: {},
    successCount: 0,
    errorCount: 0
};

async function waitWhileDomPaused() {
    while (autoDownloadState.active && autoDownloadState.paused) {
        await new Promise((r) => setTimeout(r, 300));
    }
    return autoDownloadState.active;
}

function getScrollBehavior() {
    return document.hidden ? 'auto' : 'smooth';
}

document.addEventListener('visibilitychange', () => {
    if (!document.hidden && autoDownloadState.active && autoDownloadState.waitingForVisibility) {
        autoDownloadState.waitingForVisibility = false;
        autoDownloadState.idleTicks = 0;
        if (autoDownloadState.resumeTimer) {
            clearTimeout(autoDownloadState.resumeTimer);
            autoDownloadState.resumeTimer = null;
        }
        // Sekmeye dönüldüğünde Instagram'ın IntersectionObserver'ını uyandır ve anında devam et
        window.scrollBy(0, 300);
        updateStatusLabel(getStatusString('Devam ediliyor...'), 'loading');
        setTimeout(() => {
            if (autoDownloadState.active) processNextGridItem();
        }, 350);
    }
});

let toastTimeoutId = null;
let lastToastTime = 0;

const TOAST_ICONS = {
    success: '<svg class="ig-dl-toast-icon ig-dl-check-draw" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path pathLength="1" d="M4.5 12.5 L9.5 17.5 L19.5 7.5"/></svg>',
    error: '<svg class="ig-dl-toast-icon" viewBox="0 0 24 24" fill="none" stroke="#ed4956" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
};

function updateStatusLabel(text, type = 'normal') {
    let label = document.getElementById('ig-download-status-label');
    if (!label) {
        label = document.createElement('div');
        label.id = 'ig-download-status-label';
        document.body.appendChild(label);
    }

    label.classList.remove('interactive');
    const controlsBar = document.getElementById('ig-dl-floating-controls');
    label.classList.toggle('has-controls', Boolean(controlsBar && controlsBar.classList.contains('visible')));

    if (toastTimeoutId) {
        clearTimeout(toastTimeoutId);
        toastTimeoutId = null;
    }

    if (text) {
        const now = Date.now();
        const prevType = label.dataset.toastType || '';
        if (now - lastToastTime > 400 || label.textContent !== text || prevType !== type) {
            label.classList.remove('visible', 'loading', 'paused', 'persistent', 'toast-success', 'toast-error');
            void label.offsetWidth;
            lastToastTime = now;
        }

        label.dataset.toastType = type;
        label.textContent = '';

        if (type === 'success' || type === 'error') {
            const iconWrap = document.createElement('span');
            iconWrap.className = 'ig-dl-toast-icon-wrap';
            iconWrap.innerHTML = TOAST_ICONS[type];
            const textSpan = document.createElement('span');
            textSpan.textContent = text;
            label.appendChild(iconWrap);
            label.appendChild(textSpan);
        } else if (type === 'skipped') {
            const textSpan = document.createElement('span');
            textSpan.className = 'ig-dl-apple-shake';
            textSpan.textContent = text;
            label.appendChild(textSpan);
        } else {
            label.textContent = text;
        }

        if (type === 'success') {
            label.classList.remove('loading', 'paused', 'persistent', 'toast-error');
            label.classList.add('toast-success', 'visible');
            toastTimeoutId = setTimeout(() => {
                label.classList.remove('visible', 'toast-success');
                toastTimeoutId = null;
            }, 1800);
        } else if (type === 'loading') {
            label.classList.remove('paused', 'toast-success', 'toast-error');
            label.classList.add('loading', 'visible');
        } else if (type === 'paused') {
            label.classList.remove('loading', 'toast-success', 'toast-error');
            label.classList.add('paused', 'visible');
        } else if (type === 'error') {
            label.classList.remove('loading', 'paused', 'persistent', 'toast-success');
            label.classList.add('toast-error', 'visible');
            toastTimeoutId = setTimeout(() => {
                label.classList.remove('visible', 'toast-error');
                toastTimeoutId = null;
            }, 2600);
        } else {
            label.classList.remove('loading', 'paused', 'persistent', 'toast-success', 'toast-error');
            label.classList.add('visible');
            toastTimeoutId = setTimeout(() => {
                label.classList.remove('visible');
                toastTimeoutId = null;
            }, 2200);
        }
    } else {
        label.dataset.toastType = '';
        label.classList.remove('visible', 'loading', 'paused', 'toast-success', 'toast-error');
    }
}

function showFolderIssueToast(folderStatus) {
    let label = document.getElementById('ig-download-status-label');
    if (!label) {
        label = document.createElement('div');
        label.id = 'ig-download-status-label';
        document.body.appendChild(label);
    }

    if (toastTimeoutId) {
        clearTimeout(toastTimeoutId);
        toastTimeoutId = null;
    }

    const controlsBar = document.getElementById('ig-dl-floating-controls');
    label.classList.remove('visible', 'loading', 'persistent', 'interactive', 'paused');
    label.classList.toggle('has-controls', Boolean(controlsBar && controlsBar.classList.contains('visible')));
    void label.offsetWidth;

    const isRenew = folderStatus === 'needs_permission';
    const text = isRenew
        ? 'Klasör yazma izni yenilenmeli'
        : (folderStatus === 'missing_folder' ? 'Hedef klasör bulunamadı' : 'Hedef klasör seçilmedi');

    label.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = `⚠️ ${text}`;

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'ig-dl-toast-action-btn';
    actionBtn.style.backgroundColor = folderStatus === 'missing_folder' ? '#dc2626' : '#d97706';
    actionBtn.textContent = isRenew ? 'İzni Yenile' : 'Hedef Klasör Seç';
    actionBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!checkExtensionAlive()) return;
        if (toastTimeoutId) {
            clearTimeout(toastTimeoutId);
            toastTimeoutId = null;
        }
        label.classList.remove('visible', 'interactive', 'paused');
        chrome.runtime.sendMessage({
            action: 'OPEN_FOLDER_SETUP',
            mode: isRenew ? 'renew' : 'pick'
        }, () => { void chrome.runtime.lastError; });
    });

    label.appendChild(span);
    label.appendChild(actionBtn);
    label.classList.add('visible', 'interactive', 'paused');

    toastTimeoutId = setTimeout(() => {
        label.classList.remove('visible', 'interactive', 'paused');
        toastTimeoutId = null;
    }, 12000);
}

function showRedownloadToast(skippedItems) {
    let label = document.getElementById('ig-download-status-label');
    if (!label) {
        label = document.createElement('div');
        label.id = 'ig-download-status-label';
        document.body.appendChild(label);
    }

    if (toastTimeoutId) {
        clearTimeout(toastTimeoutId);
        toastTimeoutId = null;
    }

    label.classList.remove('visible', 'loading', 'persistent', 'interactive');
    void label.offsetWidth;

    label.textContent = '';
    const msgSpan = document.createElement('span');
    msgSpan.className = 'ig-dl-apple-shake';
    msgSpan.textContent = skippedItems.length > 1
        ? `Zaten mevcut (${skippedItems.length})`
        : 'Zaten mevcut';

    const redlBtn = document.createElement('button');
    redlBtn.type = 'button';
    redlBtn.className = 'ig-dl-toast-action-btn';
    redlBtn.textContent = 'Tekrar İndir';
    redlBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!checkExtensionAlive()) return;
        if (toastTimeoutId) {
            clearTimeout(toastTimeoutId);
            toastTimeoutId = null;
        }
        label.classList.remove('visible', 'interactive');
        skippedItems.forEach((it) => {
            queueForDownload({ ...it, forceDownload: true });
        });
    });

    label.appendChild(msgSpan);
    label.appendChild(redlBtn);
    label.classList.add('interactive', 'visible');
    lastToastTime = Date.now();

    toastTimeoutId = setTimeout(() => {
        label.classList.remove('visible', 'interactive');
    }, 6000);
}

function startAutoDownload() {
    const myGen = bulkCancelGeneration;
    const ctx = getCurrentBulkContext();
    autoDownloadState.active = true;
    autoDownloadState.paused = false;
    autoDownloadState.ownerKey = ctx.checkpointKey || (currentProfileUsername ? currentProfileUsername.toLowerCase() : null);
    autoDownloadState.allowEarlySkipStop = false;
    autoDownloadState.idleTicks = 0;
    autoDownloadState.waitingForVisibility = false;
    if (autoDownloadState.resumeTimer) {
        clearTimeout(autoDownloadState.resumeTimer);
        autoDownloadState.resumeTimer = null;
    }
    autoDownloadState.downloadedShortcodes.clear();
    autoDownloadState.failedShortcodes.clear();
    autoDownloadState.retryCounts = {};
    autoDownloadState.successCount = 0;
    autoDownloadState.errorCount = 0;
    consecutiveSkips = 0;
    autoDownloadState.tab = window.location.pathname.includes('/reels/') ? 'reels' : 'posts';

    const btn = document.getElementById('ig-download-all-btn');
    if (btn) {
        btn.dataset.state = 'active';
        btn.classList.remove('sticky-mode');
    }

    syncFloatingControls(true, false);
    updateStatusLabel('Geçmiş yükleniyor...', 'loading');

    chrome.runtime.sendMessage({ action: 'GET_BULK_STATUS', username: currentProfileUsername, checkpointKey: ctx.checkpointKey }, (status) => {
        if (chrome.runtime.lastError) status = null;
        if (myGen !== bulkCancelGeneration || !autoDownloadState.active) return;
        autoDownloadState.allowEarlySkipStop = Boolean(status && status.checkpoint && status.checkpoint.completed === true);

        chrome.runtime.sendMessage({ action: 'GET_HISTORY_SHORTCODES', username: currentProfileUsername }, (response) => {
            if (chrome.runtime.lastError) response = null;
            if (myGen !== bulkCancelGeneration || !autoDownloadState.active) return;
            if (response && Array.isArray(response.shortcodes)) {
                response.shortcodes.forEach((code) => autoDownloadState.downloadedShortcodes.add(code));
            }

            if (!autoDownloadState.active) return;
            updateStatusLabel('Taranıyor...', 'loading');
            processNextGridItem();
        });
    });
}

function stopAutoDownload(success = false) {
    autoDownloadState.active = false;
    autoDownloadState.paused = false;
    autoDownloadState.ownerKey = null;
    autoDownloadState.waitingForVisibility = false;
    if (autoDownloadState.resumeTimer) {
        clearTimeout(autoDownloadState.resumeTimer);
        autoDownloadState.resumeTimer = null;
    }
    if (!success) {
        clearPendingDownloadQueue();
    }
    syncFloatingControls(false, false);
    // Toplu indirme bitiminde veya durdurulduğunda yeni indirme varsa otomatik JSON yedeğini güncelle
    try {
        chrome.runtime.sendMessage({ action: 'TRIGGER_AUTO_BACKUP' }, () => { void chrome.runtime.lastError; });
    } catch (_) {}
    const btn = document.getElementById('ig-download-all-btn');
    if (btn) {
        btn.dataset.paused = 'false';
        if (success) {
            btn.dataset.state = 'success';
            updateStatusLabel(`Bitti (Başarılı: ${autoDownloadState.successCount}, Hata: ${autoDownloadState.errorCount})`);
            setTimeout(() => {
                if (btn && !autoDownloadState.active && !bgBulkState.active) {
                    btn.dataset.state = 'idle';
                    btn.title = 'Tümünü İndir';
                    btn.classList.remove('sticky-mode');
                }
                updateStatusLabel('');
            }, 4000);
        } else {
            btn.dataset.state = 'idle';
            btn.title = 'Tümünü İndir';
            btn.classList.remove('sticky-mode');
            updateStatusLabel(`İptal edildi (Başarılı: ${autoDownloadState.successCount}, Hata: ${autoDownloadState.errorCount})`);
        }
    } else {
        updateStatusLabel(success ? '' : 'İndirme iptal edildi');
    }

    if (success && sessionStorage.getItem('ig_dl_return_to_collections') === 'true') {
        sessionStorage.removeItem('ig_dl_return_to_collections');
        setTimeout(() => {
            window.history.back();
        }, 3000);
    }
}

function getStatusString(actionText) {
    return `${actionText} (Başarılı: ${autoDownloadState.successCount}, Hata: ${autoDownloadState.errorCount})`;
}

async function waitForGridButtonResult(gridBtn, maxWaitMs = 25000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        if (!autoDownloadState.active) return 'aborted';
        const st = gridBtn.dataset.dlState;
        if (st === 'success' || st === 'error') return st;
        await new Promise((r) => setTimeout(r, 300));
    }
    return 'timeout';
}

async function processNextGridItem() {
    if (!autoDownloadState.active) return;
    if (!(await waitWhileDomPaused())) return;

    const links = Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"]'));
    let nextLink = null;
    let shortcode = null;

    for (const link of links) {
        if (link.closest('nav') || link.closest('header')) continue;
        const href = link.getAttribute('href') || link.href;
        const code = extractShortcodeFromUrl(href);
        if (code && !autoDownloadState.downloadedShortcodes.has(code)) {
            nextLink = link;
            shortcode = code;
            break;
        }
    }

    if (nextLink && shortcode) {
        autoDownloadState.idleTicks = 0;
        autoDownloadState.waitingForVisibility = false;
        nextLink.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });

        let gridBtn = nextLink.querySelector('.ig-dl-grid-btn');
        if (!gridBtn) {
            await new Promise((r) => setTimeout(r, 500));
            if (!autoDownloadState.active) return;
            gridBtn = nextLink.querySelector('.ig-dl-grid-btn');
        }

        if (gridBtn) {
            gridBtn.click();
            autoDownloadState.downloadedShortcodes.add(shortcode);
            updateStatusLabel(getStatusString('İndiriliyor...'), 'loading');

            const result = await waitForGridButtonResult(gridBtn, 25000);
            if (result === 'aborted') return;

            if (result === 'success') {
                autoDownloadState.successCount++;
            } else {
                autoDownloadState.errorCount++;
                autoDownloadState.failedShortcodes.add(shortcode);
            }
        } else {
            autoDownloadState.downloadedShortcodes.add(shortcode);
            autoDownloadState.errorCount++;
            autoDownloadState.failedShortcodes.add(shortcode);
        }

        await new Promise((r) => setTimeout(r, 1100));
        if (!autoDownloadState.active) return;
        processNextGridItem();
    } else {
        const prevScrollY = window.scrollY;
        window.scrollBy(0, 900);

        // Sekme gizliyken veya tarayıcı simge durumundayken idleTicks artırılmaz;
        // böylece Instagram yeni gönderileri yükleyemezse indirme yanlışlıkla yarıda kesilmez.
        if (document.hidden) {
            autoDownloadState.waitingForVisibility = true;
            updateStatusLabel(getStatusString('Arka planda bekleniyor...'), 'loading');
            if (autoDownloadState.resumeTimer) clearTimeout(autoDownloadState.resumeTimer);
            autoDownloadState.resumeTimer = setTimeout(() => {
                autoDownloadState.resumeTimer = null;
                if (!autoDownloadState.active) return;
                processNextGridItem();
            }, 2500);
            return;
        }

        autoDownloadState.waitingForVisibility = false;
        // Kullanıcı sayfayı yukarı kaydırdıysa veya Instagram yükleme animasyonu görünüyorsa ASLA idleTicks artırma!
        const docHeight = document.documentElement ? document.documentElement.scrollHeight : 0;
        const isSpinnerVisible = Boolean(
            document.querySelector('[role="progressbar"], svg[aria-label*="Yükleniyor" i], svg[aria-label*="Loading" i]')
        );
        const actuallyNearBottom = docHeight <= 0 || (window.scrollY + window.innerHeight >= docHeight - 700);
        const scrollStuckAtBottom = actuallyNearBottom && (window.scrollY <= prevScrollY + 5);

        if (isSpinnerVisible || !actuallyNearBottom) {
            autoDownloadState.idleTicks = 0;
        } else if (scrollStuckAtBottom || actuallyNearBottom) {
            autoDownloadState.idleTicks++;
            // 4. ve 7. denemede Instagram'ın IntersectionObserver tetikleyicisini canlandırmak için küçük yukarı-aşağı dürtme yap
            if (autoDownloadState.idleTicks === 4 || autoDownloadState.idleTicks === 7) {
                window.scrollBy(0, -280);
                await new Promise((r) => setTimeout(r, 350));
                if (!autoDownloadState.active) return;
                window.scrollBy(0, 750);
            }
        }
        updateStatusLabel(getStatusString('Taranıyor...'), 'loading');

        if (autoDownloadState.idleTicks > 10) {
            if (!currentCollectionName && autoDownloadState.tab === 'posts') {
                const reelsTabBtn = document.querySelector(`a[href="/${currentProfileUsername}/reels/"]`);
                if (reelsTabBtn) {
                    autoDownloadState.tab = 'reels';
                    autoDownloadState.idleTicks = 0;
                    updateStatusLabel(getStatusString('Reels geçiliyor...'), 'loading');
                    reelsTabBtn.click();
                    await new Promise((r) => setTimeout(r, 3000));
                    if (!autoDownloadState.active) return;
                    processNextGridItem();
                    return;
                }
            }

            if (autoDownloadState.failedShortcodes.size > 0) {
                processFailedItems();
            } else {
                window.scrollTo({ top: 0, behavior: getScrollBehavior() });
                stopAutoDownload(true);
            }
        } else {
            await new Promise((r) => setTimeout(r, 2000));
            if (!autoDownloadState.active) return;
            processNextGridItem();
        }
    }
}

async function processFailedItems() {
    const failedList = Array.from(autoDownloadState.failedShortcodes);
    let i = 0;

    for (const code of failedList) {
        if (!autoDownloadState.active) return;
        if (!(await waitWhileDomPaused())) return;

        const currentTry = autoDownloadState.retryCounts[code] || 0;
        if (currentTry >= 2) {
            i++;
            continue;
        }

        autoDownloadState.retryCounts[code] = currentTry + 1;
        updateStatusLabel(`Hatalı gönderiler tekrar deneniyor... (${i + 1}/${failedList.length})`, 'loading');

        const link = document.querySelector(`a[href*="/${code}/"]`);
        if (link) {
            link.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
            await new Promise((r) => setTimeout(r, 800));

            const btn = link.querySelector('.ig-dl-grid-btn');
            if (btn) {
                autoDownloadState.failedShortcodes.delete(code);
                autoDownloadState.errorCount = Math.max(0, autoDownloadState.errorCount - 1);

                btn.dataset.dlState = 'idle';
                btn.style.pointerEvents = 'auto';
                btn.click();

                const result = await waitForGridButtonResult(btn, 25000);
                if (result === 'aborted') return;

                if (result === 'success') {
                    autoDownloadState.successCount++;
                } else {
                    autoDownloadState.errorCount++;
                    autoDownloadState.failedShortcodes.add(code);
                }
            } else {
                const fresh = await fetchPostMedia(code);
                if (fresh.length > 0) {
                    autoDownloadState.failedShortcodes.delete(code);
                    autoDownloadState.errorCount = Math.max(0, autoDownloadState.errorCount - 1);
                    fresh.forEach((it) => {
                        queueForDownload({
                            ...it,
                            username: isValidUsername(it.username) ? it.username : (currentProfileUsername || 'instagram_user')
                        });
                    });
                    autoDownloadState.successCount++;
                }
            }
        }
        i++;
    }

    if (
        autoDownloadState.failedShortcodes.size > 0 &&
        Array.from(autoDownloadState.failedShortcodes).some((code) => (autoDownloadState.retryCounts[code] || 0) < 2)
    ) {
        processFailedItems();
    } else {
        window.scrollTo({ top: 0, behavior: getScrollBehavior() });
        stopAutoDownload(true);
    }
}
