/**
 * IG Downloader Pro — Direct Folder Storage (File System Access API + IndexedDB Handle Persistence)
 * Medya ve JSON yedeklerini doğrudan kullanıcının seçtiği klasöre (D:\ gibi farklı diskler dahil)
 * chrome.downloads ve diğer eklentilerden tamamen izole şekilde yazar.
 */

const FS_DB_NAME = 'IGDownloaderFS';
const FS_DB_VERSION = 1;
const FS_STORE_NAME = 'handles';
const TARGET_FOLDER_KEY = 'target_folder';
const DEFAULT_ROOT_FOLDER = 'Instagram_Downloader';

let fsDbPromise = null;

function openFsDB() {
  if (fsDbPromise) return fsDbPromise;
  fsDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(FS_DB_NAME, FS_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(FS_STORE_NAME)) {
        db.createObjectStore(FS_STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        fsDbPromise = null;
      };
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        fsDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      fsDbPromise = null;
      reject(req.error);
    };
  });
  return fsDbPromise;
}

function fsTx(mode, operation) {
  return openFsDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(FS_STORE_NAME, mode);
        const store = tx.objectStore(FS_STORE_NAME);
        const req = operation(store);
        if (req && typeof req.onsuccess !== 'undefined') {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        } else {
          tx.oncomplete = () => resolve(req);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('FS transaction aborted'));
        }
      })
  );
}

export function isDirectoryPickerSupported() {
  return typeof self !== 'undefined' && typeof self.showDirectoryPicker === 'function';
}

export async function saveFolderHandle(handle) {
  if (!handle) return null;
  const record = {
    key: TARGET_FOLDER_KEY,
    handle,
    name: handle.name || DEFAULT_ROOT_FOLDER,
    savedAt: Date.now()
  };
  await fsTx('readwrite', (store) => store.put(record));
  return record;
}

export async function getSavedFolderRecord() {
  try {
    const record = await fsTx('readonly', (store) => store.get(TARGET_FOLDER_KEY));
    return record || null;
  } catch {
    return null;
  }
}

export async function clearSavedFolderHandle() {
  try {
    await fsTx('readwrite', (store) => store.delete(TARGET_FOLDER_KEY));
  } catch {
    // ignore
  }
}

/**
 * Kayıtlı klasör handle'ının izin ve disk erişilebilirlik durumunu kontrol eder.
 * Hem MV3 Service Worker hem de UI sayfalarından güvenle çağrılabilir.
 * @returns {Promise<{ status: 'not_configured'|'granted'|'needs_permission'|'missing_folder', folderName: string|null, savedAt: number|null, hasHandle: boolean, handle: FileSystemDirectoryHandle|null }>}
 */
export async function inspectSavedFolder({ verifyExists = true } = {}) {
  const record = await getSavedFolderRecord();
  if (!record?.handle) {
    return {
      status: 'not_configured',
      folderName: null,
      savedAt: null,
      hasHandle: false,
      handle: null
    };
  }

  const handle = record.handle;
  const folderName = record.name || handle.name || DEFAULT_ROOT_FOLDER;
  const savedAt = record.savedAt || null;

  try {
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      return {
        status: 'needs_permission',
        folderName,
        savedAt,
        hasHandle: true,
        handle
      };
    }

    if (verifyExists) {
      // Klasörün diskte hâlâ var olduğunu doğrula (silinmiş/taşınmış klasör veya çıkarılmış diski yakalar)
      const iter = handle.entries();
      await iter.next();
    }

    return {
      status: 'granted',
      folderName,
      savedAt,
      hasHandle: true,
      handle
    };
  } catch (err) {
    const errName = err?.name || '';
    if (errName === 'NotFoundError' || errName === 'InvalidStateError' || errName === 'TypeMismatchError') {
      return {
        status: 'missing_folder',
        folderName,
        savedAt,
        hasHandle: true,
        handle
      };
    }
    if (errName === 'NotAllowedError' || errName === 'SecurityError') {
      return {
        status: 'needs_permission',
        folderName,
        savedAt,
        hasHandle: true,
        handle
      };
    }
    return {
      status: 'missing_folder',
      folderName,
      savedAt,
      hasHandle: true,
      handle
    };
  }
}

/**
 * Kayıtlı klasör handle'ı için yazma izni ister (UI kullanıcı tıklaması gerektirir).
 */
export async function requestSavedFolderPermission() {
  const record = await getSavedFolderRecord();
  if (!record?.handle) {
    return { ok: false, status: 'not_configured', folderName: null };
  }
  try {
    const perm = await record.handle.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      return { ok: false, status: 'needs_permission', folderName: record.name || record.handle.name };
    }
    const check = await inspectSavedFolder({ verifyExists: true });
    return {
      ok: check.status === 'granted',
      status: check.status,
      folderName: check.folderName
    };
  } catch (err) {
    const errName = err?.name || '';
    const status = errName === 'NotFoundError' ? 'missing_folder' : 'needs_permission';
    return { ok: false, status, folderName: record.name || record.handle.name, error: err?.message || String(err) };
  }
}

/**
 * Chrome klasör seçicisini açar ve seçilen klasörü IndexedDB'ye kalıcı olarak kaydeder.
 */
export async function pickAndSaveFolder() {
  if (!isDirectoryPickerSupported()) {
    return { ok: false, status: 'unsupported', error: 'File System Access API is not supported in this browser.' };
  }
  try {
    const handle = await self.showDirectoryPicker({
      id: 'ig-downloader-folder',
      mode: 'readwrite',
      startIn: 'downloads'
    });
    await saveFolderHandle(handle);
    const check = await inspectSavedFolder({ verifyExists: true });
    return {
      ok: check.status === 'granted',
      status: check.status,
      folderName: check.folderName
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, aborted: true };
    }
    return { ok: false, status: 'error', error: err?.message || String(err) };
  }
}

/**
 * Standart Mod'da başka bir eklentinin dosya yolunu ezip ezmediğini algılar.
 */
export function isDownloadPathMismatched(expectedRelativePath, actualFullPath) {
  if (!expectedRelativePath || !actualFullPath) return false;
  const normExpected = String(expectedRelativePath).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const normActual = String(actualFullPath).replace(/\\/g, '/').toLowerCase();

  const lastSlash = normExpected.lastIndexOf('/');
  if (lastSlash <= 0) return false;

  const expectedDir = normExpected.slice(0, lastSlash);
  if (!normActual.includes(`/${expectedDir}/`) && !normActual.startsWith(`${expectedDir}/`)) {
    return true;
  }
  return false;
}

/**
 * Göreli yolu doğrudan klasöre yazma için normalize eder.
 * Kullanıcı doğrudan "Instagram_Downloader" klasörünü seçtiyse çift iç içe klasör oluşturmayı önler.
 */
export function resolveDirectRelativePath(relativePath, rootFolderName = '', configuredDownloadFolder = DEFAULT_ROOT_FOLDER) {
  const segments = String(relativePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');

  if (segments.length === 0) {
    return { dirs: [], filename: 'download.bin' };
  }

  const rootLower = String(rootFolderName || '').trim().toLowerCase();
  const cfgLower = String(configuredDownloadFolder || '').trim().toLowerCase();
  if (segments.length >= 2 && rootLower && segments[0].toLowerCase() === rootLower) {
    segments.shift();
  } else if (segments.length >= 2 && rootLower && cfgLower && rootLower === cfgLower && segments[0].toLowerCase() === cfgLower) {
    segments.shift();
  }

  const filename = segments.pop();
  return { dirs: segments, filename };
}

function splitFilenameExt(filename) {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0) return { base: filename, ext: '' };
  return { base: filename.slice(0, idx), ext: filename.slice(idx) };
}

async function resolveTargetFileHandle(dirHandle, filename, conflictAction = 'overwrite') {
  if (conflictAction === 'overwrite') {
    return {
      fileHandle: await dirHandle.getFileHandle(filename, { create: true }),
      finalName: filename
    };
  }

  const { base, ext } = splitFilenameExt(filename);
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? filename : `${base} (${i})${ext}`;
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        return {
          fileHandle: await dirHandle.getFileHandle(candidate, { create: true }),
          finalName: candidate
        };
      }
      throw err;
    }
  }
  const fallback = `${base}_${Date.now()}${ext}`;
  return {
    fileHandle: await dirHandle.getFileHandle(fallback, { create: true }),
    finalName: fallback
  };
}

async function ensureNestedDirectory(rootHandle, dirs) {
  let current = rootHandle;
  for (const dirName of dirs) {
    current = await current.getDirectoryHandle(dirName, { create: true });
  }
  return current;
}

function createFolderError(code, message) {
  const err = new Error(message || code);
  err.folderErrorCode = code;
  return err;
}

const directWriteLocks = new Map();

async function withDirectWriteLock(lockKey, task) {
  const prev = directWriteLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  directWriteLocks.set(lockKey, chained);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (directWriteLocks.get(lockKey) === chained) {
      directWriteLocks.delete(lockKey);
    }
  }
}

/**
 * Fetch yanıtını doğrudan kayıtlı FileSystemDirectoryHandle içine akış (stream) ile yazar.
 * Klasör erişilemez veya izin düşmüşse `err.folderErrorCode` fırlatır.
 */
export async function writeResponseToDirectFolder(
  relativePath,
  response,
  { conflictAction = 'overwrite', configuredDownloadFolder = DEFAULT_ROOT_FOLDER, signal = null } = {}
) {
  const check = await inspectSavedFolder({ verifyExists: true });
  if (check.status !== 'granted' || !check.handle) {
    throw createFolderError(check.status, `Direct folder unavailable: ${check.status}`);
  }

  const { dirs, filename } = resolveDirectRelativePath(relativePath, check.folderName, configuredDownloadFolder);
  const lockKey = `${check.folderName}/${dirs.join('/')}/${filename}`.toLowerCase();

  return withDirectWriteLock(lockKey, async () => {
    let writable = null;
    try {
      const targetDir = await ensureNestedDirectory(check.handle, dirs);
      const { fileHandle, finalName } = await resolveTargetFileHandle(targetDir, filename, conflictAction);
      writable = await fileHandle.createWritable();

      if (response.body && typeof response.body.pipeTo === 'function') {
        await response.body.pipeTo(writable, signal ? { signal } : undefined);
        writable = null;
      } else {
        const buf = await response.arrayBuffer();
        await writable.write(buf);
        await writable.close();
        writable = null;
      }

      const joined = [...dirs, finalName].join('/');
      return {
        folderName: check.folderName,
        writtenPath: `${check.folderName}/${joined}`
      };
    } catch (err) {
      if (writable) {
        try {
          await writable.abort();
        } catch {
          // ignore
        }
      }
      const errName = err?.name || '';
      if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        throw createFolderError('needs_permission', err.message);
      }
      if (errName === 'NotFoundError' || errName === 'InvalidStateError') {
        throw createFolderError('missing_folder', err.message);
      }
      throw err;
    }
  });
}

/**
 * UTF-8 metin dosyasını (ör. JSON geçmiş yedeği) doğrudan seçilen klasöre yazar.
 */
export async function writeTextToDirectFolder(
  relativePath,
  textContent,
  { conflictAction = 'overwrite', configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}
) {
  const check = await inspectSavedFolder({ verifyExists: true });
  if (check.status !== 'granted' || !check.handle) {
    throw createFolderError(check.status, `Direct folder unavailable: ${check.status}`);
  }

  const { dirs, filename } = resolveDirectRelativePath(relativePath, check.folderName, configuredDownloadFolder);
  const lockKey = `${check.folderName}/${dirs.join('/')}/${filename}`.toLowerCase();

  return withDirectWriteLock(lockKey, async () => {
    let writable = null;
    try {
      const targetDir = await ensureNestedDirectory(check.handle, dirs);
      const { fileHandle, finalName } = await resolveTargetFileHandle(targetDir, filename, conflictAction);
      writable = await fileHandle.createWritable();
      await writable.write(textContent);
      await writable.close();
      writable = null;

      const joined = [...dirs, finalName].join('/');
      return {
        folderName: check.folderName,
        writtenPath: `${check.folderName}/${joined}`
      };
    } catch (err) {
      if (writable) {
        try {
          await writable.abort();
        } catch {
          // ignore
        }
      }
      const errName = err?.name || '';
      if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        throw createFolderError('needs_permission', err.message);
      }
      if (errName === 'NotFoundError' || errName === 'InvalidStateError') {
        throw createFolderError('missing_folder', err.message);
      }
      throw err;
    }
  });
}

/**
 * Dosya Gezgini'ne yapıştırılabilir evrensel klasör yolu oluşturur:
 * Windows: %USERPROFILE%\Downloads\...
 * macOS / Linux: ~/Downloads/...
 */
export function buildCopyableFolderPath(relativeFilePath, { platform = '', customBasePath = '' } = {}) {
  const norm = String(relativeFilePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const lastSlash = norm.lastIndexOf('/');
  let folderRel = lastSlash > 0 ? norm.slice(0, lastSlash) : norm;

  if (/^downloads(\/|$)/i.test(folderRel)) {
    folderRel = folderRel.replace(/^downloads\/?/i, '');
  }

  const ua = platform || (typeof navigator !== 'undefined' ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : '');
  const isWin = /win/i.test(ua);
  const sep = isWin ? '\\' : '/';
  const base = (customBasePath || (isWin ? '%USERPROFILE%\\Downloads' : '~/Downloads')).replace(/[\\/]+$/, '');

  if (!folderRel) return base;
  return `${base}${sep}${folderRel.split('/').join(sep)}`;
}

/**
 * Doğrudan Klasöre Yaz modunda kaydedilen dosyayı yeni sekmede geçici Blob URL ile önizler.
 */
export async function openDirectFileInNewTab(relativePath, { configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}) {
  const check = await inspectSavedFolder({ verifyExists: false });
  if (check.status !== 'granted' || !check.handle) {
    return { ok: false, status: check.status };
  }
  try {
    const { dirs, filename } = resolveDirectRelativePath(relativePath, check.folderName, configuredDownloadFolder);
    let current = check.handle;
    for (const dirName of dirs) {
      current = await current.getDirectoryHandle(dirName, { create: false });
    }
    const fileHandle = await current.getFileHandle(filename, { create: false });
    const file = await fileHandle.getFile();
    const blobUrl = URL.createObjectURL(file);
    window.open(blobUrl, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
    return { ok: true };
  } catch (err) {
    return { ok: false, status: err?.name === 'NotFoundError' ? 'missing_file' : 'error', error: err?.message };
  }
}

/**
 * Doğrudan Klasöre Yaz modunda kayıtlı bir metin/JSON dosyasını okur.
 */
export async function readTextFromDirectFolder(relativePath, { configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}) {
  const check = await inspectSavedFolder({ verifyExists: false });
  if (check.status !== 'granted' || !check.handle) {
    return { ok: false, status: check.status };
  }
  try {
    const { dirs, filename } = resolveDirectRelativePath(relativePath, check.folderName, configuredDownloadFolder);
    let current = check.handle;
    for (const dirName of dirs) {
      current = await current.getDirectoryHandle(dirName, { create: false });
    }
    const fileHandle = await current.getFileHandle(filename, { create: false });
    const file = await fileHandle.getFile();
    const text = await file.text();
    return { ok: true, text, lastModified: file.lastModified || 0, size: file.size || 0 };
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      return { ok: false, notFound: true };
    }
    return { ok: false, status: 'error', error: err?.message };
  }
}

/**
 * Tarihli yedek klasöründe en fazla `maxFiles` adet `.json` yedeği saklar, eskilerini siler.
 */
export async function rotateDirectFolderBackups(
  backupDirRelativePath,
  { maxFiles = 5, configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}
) {
  const check = await inspectSavedFolder({ verifyExists: false });
  if (check.status !== 'granted' || !check.handle) return { ok: false, removed: 0 };
  try {
    const { dirs } = resolveDirectRelativePath(`${backupDirRelativePath}/_`, check.folderName, configuredDownloadFolder);
    let current = check.handle;
    for (const dirName of dirs) {
      current = await current.getDirectoryHandle(dirName, { create: false });
    }
    const names = [];
    for await (const [name, handle] of current.entries()) {
      if (handle.kind === 'file' && name.toLowerCase().endsWith('.json')) {
        names.push(name);
      }
    }
    if (names.length <= maxFiles) return { ok: true, removed: 0 };
    // Dosya adları YYYYMMDD_HHMMSS içerdiği için alfabetik sıralama kronolojiktir
    names.sort();
    const toRemove = names.slice(0, names.length - maxFiles);
    let removed = 0;
    for (const name of toRemove) {
      try {
        await current.removeEntry(name);
        removed++;
      } catch {
        // ignore single delete error
      }
    }
    return { ok: true, removed };
  } catch {
    return { ok: false, removed: 0 };
  }
}

const directDirMediaCache = new Map();
const DIRECT_DIR_CACHE_TTL_MS = 30000;
const DIRECT_DIR_CACHE_MAX_ENTRIES = 200;

function setDirectDirCacheEntry(cacheKey, keys) {
  if (!directDirMediaCache.has(cacheKey) && directDirMediaCache.size >= DIRECT_DIR_CACHE_MAX_ENTRIES) {
    const oldest = directDirMediaCache.keys().next().value;
    if (oldest !== undefined) directDirMediaCache.delete(oldest);
  }
  directDirMediaCache.set(cacheKey, { keys, ts: Date.now() });
}

function extractMediaKeyFromFilename(filename) {
  // Desen: ..._<safeMediaId>_<normIndex>.<ext> (veya isteğe bağlı " (1)" son eki)
  const m = String(filename || '').match(/_([^_\\/]+)_(\d+)(?:\s*\(\d+\))?\.[^.\\/]+$/);
  if (!m) return null;
  return `${m[1]}_${m[2]}`.toLowerCase();
}

/**
 * Doğrudan Klasöre Yaz modunda hedef alt klasörde belirtilen (safeMediaId, normIndex)
 * dosyası daha önce indirilmiş mi diye diskten (30 sn önbellekli) kontrol eder.
 */
export async function hasMediaFileInDirectDir(
  relativeDirPath,
  safeMediaId,
  normIndex,
  { configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}
) {
  const targetKey = `${String(safeMediaId || '')}_${String(normIndex ?? 0)}`.toLowerCase();
  if (!safeMediaId) return false;

  const check = await inspectSavedFolder({ verifyExists: false });
  if (check.status !== 'granted' || !check.handle) return false;

  const { dirs } = resolveDirectRelativePath(`${relativeDirPath}/_`, check.folderName, configuredDownloadFolder);
  const cacheKey = `${check.folderName}/${dirs.join('/')}`.toLowerCase();
  const cached = directDirMediaCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < DIRECT_DIR_CACHE_TTL_MS) {
    return cached.keys.has(targetKey);
  }

  try {
    let current = check.handle;
    for (const dirName of dirs) {
      current = await current.getDirectoryHandle(dirName, { create: false });
    }
    const keys = new Set();
    for await (const [name, handle] of current.entries()) {
      if (handle.kind !== 'file') continue;
      const k = extractMediaKeyFromFilename(name);
      if (k) keys.add(k);
    }
    setDirectDirCacheEntry(cacheKey, keys);
    return keys.has(targetKey);
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      setDirectDirCacheEntry(cacheKey, new Set());
    }
    return false;
  }
}

export function noteMediaFileInDirectDirCache(
  relativeDirPath,
  safeMediaId,
  normIndex,
  { folderName = '', configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}
) {
  if (!safeMediaId) return;
  const { dirs } = resolveDirectRelativePath(`${relativeDirPath}/_`, folderName, configuredDownloadFolder);
  const cacheKey = `${folderName}/${dirs.join('/')}`.toLowerCase();
  const cached = directDirMediaCache.get(cacheKey);
  if (cached) {
    cached.keys.add(`${String(safeMediaId)}_${String(normIndex ?? 0)}`.toLowerCase());
    cached.ts = Date.now();
  }
}

/**
 * Doğrudan Klasöre Yaz modunda kök klasördeki tüm kullanıcı alt klasörlerini
 * (Posts, Reels, Stories, Collections/*) tarayıp mevcut indirilen medya anahtarlarını çıkarır.
 * Format sonrası veya .json yedeği olmadan geçmişi diskten yeniden inşa etmek için kullanılır.
 */
export async function scanDirectFolderMediaHistory({ configuredDownloadFolder = DEFAULT_ROOT_FOLDER } = {}) {
  const check = await inspectSavedFolder({ verifyExists: true });
  if (check.status !== 'granted' || !check.handle) {
    return { ok: false, status: check.status, error: 'Target folder is unavailable or permission needs renewal.' };
  }

  // Kök klasör doğrudan Instagram_Downloader değilse içinde Instagram_Downloader alt klasörü var mı bak
  let rootDir = check.handle;
  const rootNameLower = String(check.folderName || '').trim().toLowerCase();
  const cfgLower = String(configuredDownloadFolder || DEFAULT_ROOT_FOLDER).trim().toLowerCase();
  if (rootNameLower && cfgLower && rootNameLower !== cfgLower) {
    try {
      rootDir = await check.handle.getDirectoryHandle(configuredDownloadFolder, { create: false });
    } catch {
      rootDir = check.handle;
    }
  }

  const users = {};
  let totalFiles = 0;

  async function collectDirFiles(dirHandle, userKey, depth = 0) {
    if (depth > 3) return;
    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'file') {
        const mediaKey = extractMediaKeyFromFilename(name);
        if (mediaKey) {
          if (!users[userKey]) users[userKey] = new Set();
          if (!users[userKey].has(mediaKey)) {
            users[userKey].add(mediaKey);
            totalFiles++;
          }
        }
      } else if (handle.kind === 'directory' && !name.startsWith('_') && !name.startsWith('.')) {
        await collectDirFiles(handle, userKey, depth + 1);
      }
    }
  }

  try {
    for await (const [entryName, handle] of rootDir.entries()) {
      if (handle.kind !== 'directory') continue;
      if (entryName.startsWith('_') || entryName.startsWith('.')) continue;
      const userKey = entryName.trim().toLowerCase();
      if (!userKey) continue;
      await collectDirFiles(handle, userKey, 0);
    }

    const usersPlain = {};
    for (const [u, set] of Object.entries(users)) {
      if (set.size > 0) usersPlain[u] = Array.from(set);
    }
    return {
      ok: true,
      users: usersPlain,
      totalProfiles: Object.keys(usersPlain).length,
      totalFiles
    };
  } catch (err) {
    return { ok: false, status: 'error', error: err?.message || String(err) };
  }
}
