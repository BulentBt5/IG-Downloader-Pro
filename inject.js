// inject.js
// Sayfanın ana bağlamında (Main World, document_start) çalışır.
// Prototype zincirini bozmadan fetch/XHR dinler, SSR JSON verilerini okur ve React Fiber çıkarır.

(function () {
  if (window.__IG_DL_MAIN_INJECTED__) return;
  window.__IG_DL_MAIN_INJECTED__ = true;

  // Instagram'ın canlı oturum başlıklarını ve güncel GraphQL doc_id'lerini yakala
  const sessionMeta = {
    appId: '936619743392459',
    asbdId: '129477',
    lsd: null,
    fbDtsg: null,
    claim: null,
    postDocIds: [],
    profilePostsDocIds: [],
    profileReelsDocIds: [],
    profileUsers: {} // username (lowercase) -> numeric userId
  };

  let metaDirty = false;
  let metaBroadcastTimer = null;

  function scheduleMetaBroadcast() {
    if (!metaDirty) return;
    if (metaBroadcastTimer) return;
    metaBroadcastTimer = setTimeout(() => {
      metaBroadcastTimer = null;
      metaDirty = false;
      try {
        window.postMessage({
          type: 'IG_SESSION_META',
          payload: {
            appId: sessionMeta.appId,
            asbdId: sessionMeta.asbdId,
            lsd: sessionMeta.lsd,
            fbDtsg: sessionMeta.fbDtsg,
            claim: sessionMeta.claim,
            postDocIds: [...sessionMeta.postDocIds],
            profilePostsDocIds: [...sessionMeta.profilePostsDocIds],
            profileReelsDocIds: [...sessionMeta.profileReelsDocIds],
            profileUsers: { ...sessionMeta.profileUsers }
          }
        }, window.location.origin);
      } catch (_) {}
    }, 150);
  }

  function recordProfileUser(username, userId) {
    if (!username || !userId) return;
    const uname = String(username).toLowerCase();
    const uid = String(userId).split('_')[0];
    if (!/^\d+$/.test(uid)) return;
    if (sessionMeta.profileUsers[uname] !== uid) {
      sessionMeta.profileUsers[uname] = uid;
      metaDirty = true;
      scheduleMetaBroadcast();
    }
  }

  function recordHeader(name, value) {
    if (!name || !value) return;
    const key = String(name).toLowerCase();
    const val = String(value).trim();
    if (!val) return;

    if (key === 'x-ig-app-id' && sessionMeta.appId !== val) {
      sessionMeta.appId = val;
      metaDirty = true;
    } else if (key === 'x-asbd-id' && sessionMeta.asbdId !== val) {
      sessionMeta.asbdId = val;
      metaDirty = true;
    } else if (key === 'x-fb-lsd' && sessionMeta.lsd !== val) {
      sessionMeta.lsd = val;
      metaDirty = true;
    } else if (key === 'x-ig-www-claim' && sessionMeta.claim !== val) {
      sessionMeta.claim = val;
      metaDirty = true;
    }
    scheduleMetaBroadcast();
  }

  function inspectRequestBody(body) {
    if (!body) return;
    try {
      let str = null;
      if (typeof body === 'string') {
        str = body;
      } else if (body instanceof URLSearchParams) {
        str = body.toString();
      }
      if (!str || str.length > 50000) return;

      const params = new URLSearchParams(str);
      const lsd = params.get('lsd');
      if (lsd && sessionMeta.lsd !== lsd) {
        sessionMeta.lsd = lsd;
        metaDirty = true;
      }
      const fbDtsg = params.get('fb_dtsg');
      if (fbDtsg && sessionMeta.fbDtsg !== fbDtsg) {
        sessionMeta.fbDtsg = fbDtsg;
        metaDirty = true;
      }

      const docId = params.get('doc_id');
      const friendlyName = params.get('fb_api_req_friendly_name') || '';
      const variables = params.get('variables') || '';

      // Instagram'ın kendi post/profil/reels sorgularından güncel doc_id yakala
      if (docId && /^\d+$/.test(docId)) {
        if (
          /PolarisPost.*Query|Shortcode|MediaInfo/i.test(friendlyName) ||
          (variables.includes('"shortcode"') && !/Comment|Like|Share/i.test(friendlyName))
        ) {
          if (!sessionMeta.postDocIds.includes(docId)) {
            sessionMeta.postDocIds.unshift(docId);
            if (sessionMeta.postDocIds.length > 5) sessionMeta.postDocIds.pop();
            metaDirty = true;
          }
        } else if (/PolarisProfilePosts/i.test(friendlyName)) {
          if (!sessionMeta.profilePostsDocIds.includes(docId)) {
            sessionMeta.profilePostsDocIds.unshift(docId);
            if (sessionMeta.profilePostsDocIds.length > 4) sessionMeta.profilePostsDocIds.pop();
            metaDirty = true;
          }
        } else if (/PolarisProfileReels/i.test(friendlyName)) {
          if (!sessionMeta.profileReelsDocIds.includes(docId)) {
            sessionMeta.profileReelsDocIds.unshift(docId);
            if (sessionMeta.profileReelsDocIds.length > 4) sessionMeta.profileReelsDocIds.pop();
            metaDirty = true;
          }
        }
      }

      scheduleMetaBroadcast();
    } catch (_) {}
  }

  function isTargetApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return (
      url.includes('/graphql/query') ||
      url.includes('/api/graphql') ||
      url.includes('/api/v1/') ||
      url.includes('graphql')
    );
  }

  // Çok satırlı (NDJSON / Relay Incremental Delivery) ve `for (;;);` önekli JSON yanıtlarını çöz
  function parseResponseTextAndExtract(text, url) {
    if (!text || typeof text !== 'string') return;
    let cleaned = text.trim();
    if (!cleaned) return;

    // Meta anti-XSSI öneki
    if (cleaned.startsWith('for (;;);')) {
      cleaned = cleaned.slice(9).trim();
    }

    // HTML yanıtları doğrudan atla
    if (cleaned.startsWith('<')) return;

    // 1. Tek parça JSON dene
    try {
      const parsed = JSON.parse(cleaned);
      extractMediaFromData(parsed, url);
      return;
    } catch (_) {}

    // 2. NDJSON (satır satır akışlı Relay GraphQL yanıtı)
    const lines = cleaned.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('for (;;);')) line = line.slice(9).trim();
      if (!line.startsWith('{') && !line.startsWith('[')) continue;
      try {
        const parsed = JSON.parse(line);
        extractMediaFromData(parsed, url);
      } catch (_) {}
    }
  }

  // =========================================================================
  // 1. FETCH INTERCEPTOR (Güvenli sarmalama)
  // =========================================================================
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      let url = '';
      try {
        const input = args[0];
        const init = args[1];
        url = typeof input === 'string' ? input : (input && input.url) || '';

        // İstek başlıklarını ve gövdesini incele
        const headers = (init && init.headers) || (input && typeof input === 'object' && input.headers);
        if (headers) {
          if (headers instanceof Headers) {
            headers.forEach((val, key) => recordHeader(key, val));
          } else if (Array.isArray(headers)) {
            for (const pair of headers) {
              if (pair && pair.length >= 2) recordHeader(pair[0], pair[1]);
            }
          } else if (typeof headers === 'object') {
            for (const key of Object.keys(headers)) {
              recordHeader(key, headers[key]);
            }
          }
        }
        if (init && init.body) {
          inspectRequestBody(init.body);
        }
      } catch (_) {}

      const fetchPromise = originalFetch.apply(this, args);

      if (isTargetApiUrl(url)) {
        fetchPromise
          .then((response) => {
            try {
              if (!response || !response.ok) return;
              const ct = (response.headers && response.headers.get('content-type')) || '';
              if (ct.includes('text/html')) return;
              response.clone().text().then((txt) => {
                parseResponseTextAndExtract(txt, url);
              }).catch(() => {});
            } catch (_) {}
          })
          .catch(() => {});
      }

      return fetchPromise;
    };
  }

  // =========================================================================
  // 2. XHR PROTOTYPE INTERCEPTOR (Prototype zincirini ASLA bozmaz!)
  // =========================================================================
  const xhrMeta = new WeakMap();
  const XHRProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;

  if (XHRProto) {
    const origOpen = XHRProto.open;
    const origSetRequestHeader = XHRProto.setRequestHeader;
    const origSend = XHRProto.send;

    XHRProto.open = function (method, url) {
      try {
        xhrMeta.set(this, { method: method || 'GET', url: typeof url === 'string' ? url : String(url || '') });
      } catch (_) {}
      return origOpen.apply(this, arguments);
    };

    XHRProto.setRequestHeader = function (name, value) {
      try {
        recordHeader(name, value);
      } catch (_) {}
      return origSetRequestHeader.apply(this, arguments);
    };

    XHRProto.send = function (body) {
      try {
        const meta = xhrMeta.get(this);
        if (body) inspectRequestBody(body);

        if (meta && isTargetApiUrl(meta.url)) {
          this.addEventListener('load', function () {
            try {
              if (this.status < 200 || this.status >= 300) return;
              if (this.responseType && this.responseType !== '' && this.responseType !== 'text') return;
              const txt = this.responseText;
              if (txt) parseResponseTextAndExtract(txt, meta.url);
            } catch (_) {}
          });
        }
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  }

  // =========================================================================
  // 3. MEDYA AYRIŞTIRICI (Modern GraphQL + REST + SSR uyumlu)
  // =========================================================================
  const IGNORED_KEYS = new Set([
    'carousel_media',
    'edge_sidecar_to_children',
    'user',
    'owner',
    'coauthor_producers',
    'comments',
    'preview_comments',
    'edge_media_to_comment',
    'edge_media_to_parent_comment',
    'edge_media_preview_comment',
    'clips_music_attribution_info',
    'original_sound_info',
    'music_info',
    'usertags',
    'edge_media_to_tagged_user',
    'extensions',
    'page_info'
  ]);

  function canonicalMediaId(id) {
    if (id === null || id === undefined) return null;
    return String(id).split('_')[0];
  }

  function isCroppedCdnUrl(url) {
    if (!url || typeof url !== 'string') return false;
    // Instagram kırpılmış küçük resimleri genellikle /c0.123.456.789a/ veya s640x640 / p640x640 içerir
    return /\/c\d+\.\d+\.\d+\.\d+a?\//i.test(url) || /[/_](?:s|p)(?:150|240|320|480|640)x(?:150|240|320|480|640)[/_]/i.test(url);
  }

  function pickBestImage(media) {
    const candidates = [];

    if (media.image_versions2 && Array.isArray(media.image_versions2.candidates)) {
      for (const c of media.image_versions2.candidates) {
        if (c && c.url) {
          candidates.push({
            url: c.url,
            width: Number(c.width) || 0,
            height: Number(c.height) || 0
          });
        }
      }
    }

    if (Array.isArray(media.display_resources)) {
      for (const r of media.display_resources) {
        if (r && r.src) {
          candidates.push({
            url: r.src,
            width: Number(r.config_width) || 0,
            height: Number(r.config_height) || 0
          });
        }
      }
    }

    if (media.display_url) {
      candidates.push({
        url: media.display_url,
        width: Number(media.dimensions?.width || media.original_width) || 0,
        height: Number(media.dimensions?.height || media.original_height) || 0
      });
    }

    if (candidates.length === 0) return { url: null, width: 0, height: 0 };

    const origW = Number(media.original_width || media.dimensions?.width) || 0;
    const origH = Number(media.original_height || media.dimensions?.height) || 0;
    const origRatio = origW > 0 && origH > 0 ? origW / origH : 0;

    // Puanlama: orijinal en-boy oranına uyan ve kırpılmamış en yüksek çözünürlüğü seç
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

  function pickBestVideo(media) {
    if (Array.isArray(media.video_versions) && media.video_versions.length > 0) {
      const valid = media.video_versions.filter((v) => v && v.url);
      if (valid.length > 0) {
        // Genişlik ve yüksekliği olan gerçek video akışlarını öne al (ses-only akışları ele)
        const withDims = valid.filter((v) => Number(v.width) > 0 && Number(v.height) > 0);
        const pool = withDims.length > 0 ? withDims : valid;
        pool.sort((a, b) => {
          const areaDiff = (Number(b.width || 0) * Number(b.height || 0)) - (Number(a.width || 0) * Number(a.height || 0));
          if (areaDiff !== 0) return areaDiff;
          // Instagram type 101 genelde en yüksek kaliteli progressive MP4
          const a101 = a.type === 101 ? 1 : 0;
          const b101 = b.type === 101 ? 1 : 0;
          return b101 - a101;
        });
        return {
          url: pool[0].url,
          width: Number(pool[0].width) || 0,
          height: Number(pool[0].height) || 0
        };
      }
    }

    if (media.video_url) {
      return {
        url: media.video_url,
        width: Number(media.dimensions?.width || media.original_width) || 0,
        height: Number(media.dimensions?.height || media.original_height) || 0
      };
    }

    return { url: null, width: 0, height: 0 };
  }

  function looksLikeMediaNode(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const hasId = Boolean(obj.id || obj.pk);
    const hasCode = Boolean(obj.code || obj.shortcode);
    const hasMediaPayload = Boolean(
      obj.image_versions2 ||
      obj.video_versions ||
      obj.display_url ||
      obj.display_resources ||
      obj.carousel_media ||
      obj.edge_sidecar_to_children ||
      obj.video_url
    );
    return hasId && (hasCode || hasMediaPayload) && hasMediaPayload;
  }

  function extractMediaFromData(data, url) {
    if (!data || typeof data !== 'object') return;

    const rawPosts = [];
    const seenNodeKeys = new Set();
    const storyItemsOut = [];
    const seenStoryKeys = new Set();

    function addStoryReel(reelObj, fallbackUsername) {
      if (!reelObj || typeof reelObj !== 'object' || !Array.isArray(reelObj.items) || reelObj.items.length === 0) return;
      const reelUsername = reelObj.user?.username || reelObj.owner?.username || fallbackUsername || 'unknown';
      const reelId = reelObj.id !== undefined && reelObj.id !== null ? String(reelObj.id) : null;

      reelObj.items.forEach((storyNode, slideIdx) => {
        if (!looksLikeMediaNode(storyNode)) return;
        const storyId = canonicalMediaId(storyNode.id || storyNode.pk);
        const storyCode = storyNode.code || storyNode.shortcode || null;
        const dedupeKey = `${storyId || storyCode}`;
        if (!dedupeKey) return;

        const itemUser = storyNode.user?.username || storyNode.owner?.username || reelUsername;
        const parsed = parseSingleMedia(storyNode, itemUser, 0, storyId, storyCode, false);
        if (!parsed) return;

        parsed.isStory = true;
        parsed.storyPk = storyId;
        parsed.storyReelId = reelId;
        parsed.storySlideIndex = slideIdx;

        if (!seenStoryKeys.has(dedupeKey)) {
          seenStoryKeys.add(dedupeKey);
          storyItemsOut.push(parsed);
        } else {
          const prevIdx = storyItemsOut.findIndex((s) => `${s.storyPk || s.shortcode}` === dedupeKey);
          if (prevIdx !== -1 && storyItemsOut[prevIdx].needsVideoFetch && !parsed.needsVideoFetch) {
            storyItemsOut[prevIdx] = parsed;
          }
        }
      });
    }

    function looksLikeStoryReelContainer(obj) {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
      if (!Array.isArray(obj.items) || obj.items.length === 0) return false;
      const idStr = String(obj.id || '');
      const typeName = String(obj.__typename || '');
      return Boolean(
        idStr.startsWith('highlight:') ||
        typeName.includes('Reel') ||
        typeName.includes('Story') ||
        obj.reel_type ||
        obj.expiring_at ||
        obj.latest_reel_media !== undefined ||
        obj.seen !== undefined
      );
    }

    function addPostCandidate(node) {
      if (!node || typeof node !== 'object') return;
      const media = node.media && typeof node.media === 'object' ? node.media : node;
      if (!looksLikeMediaNode(media)) return;
      const dedupeKey = media.code || media.shortcode || canonicalMediaId(media.id || media.pk);
      if (!dedupeKey) return;

      // Aynı yanıt içinde aynı gönderi iki kez geçerse daha zengin olanı tut
      if (seenNodeKeys.has(dedupeKey)) {
        const idx = rawPosts.findIndex((p) => {
          const k = p.code || p.shortcode || canonicalMediaId(p.id || p.pk);
          return k === dedupeKey;
        });
        if (idx !== -1) {
          const prev = rawPosts[idx];
          const prevHasVideo = Boolean(prev.video_versions?.length || prev.video_url);
          const nextHasVideo = Boolean(media.video_versions?.length || media.video_url);
          const prevHasCarousel = Boolean(prev.carousel_media?.length || prev.edge_sidecar_to_children?.edges?.length);
          const nextHasCarousel = Boolean(media.carousel_media?.length || media.edge_sidecar_to_children?.edges?.length);
          if ((!prevHasVideo && nextHasVideo) || (!prevHasCarousel && nextHasCarousel)) {
            rawPosts[idx] = media;
          }
        }
        return;
      }

      seenNodeKeys.add(dedupeKey);
      rawPosts.push(media);
    }

    try {
      const rootUsername =
        data?.data?.user?.username ||
        data?.data?.xdt_api__v1__feed__user_timeline_graphql_connection?.edges?.[0]?.node?.user?.username ||
        null;

      // Profil userId eşleştirmesini kaydet (background API sayfalama için)
      if (data?.data?.user?.username && (data.data.user.pk || data.data.user.id)) {
        recordProfileUser(data.data.user.username, data.data.user.pk || data.data.user.id);
      }
      if (data?.user?.username && (data.user.pk || data.user.id)) {
        recordProfileUser(data.user.username, data.user.pk || data.user.id);
      }

      // Bilinen doğrudan Hikaye / Highlight yolları
      const reelsMediaArr =
        data?.data?.xdt_api__v1__feed__reels_media?.reels_media ||
        data?.reels_media ||
        null;
      if (Array.isArray(reelsMediaArr)) {
        reelsMediaArr.forEach((r) => addStoryReel(r, rootUsername));
      }

      const reelsConnEdges = data?.data?.xdt_api__v1__feed__reels_media_connection?.edges;
      if (Array.isArray(reelsConnEdges)) {
        reelsConnEdges.forEach((e) => {
          if (e && e.node) addStoryReel(e.node, rootUsername);
        });
      }

      if (data?.reels && typeof data.reels === 'object') {
        Object.values(data.reels).forEach((r) => addStoryReel(r, rootUsername));
      }

      // Bilinen doğrudan Gönderi yolları
      if (data?.data?.xdt_shortcode_media) addPostCandidate(data.data.xdt_shortcode_media);
      if (data?.data?.shortcode_media) addPostCandidate(data.data.shortcode_media);
      if (Array.isArray(data?.data?.xdt_api__v1__media__shortcode__web_info?.items)) {
        data.data.xdt_api__v1__media__shortcode__web_info.items.forEach(addPostCandidate);
      }
      if (Array.isArray(data?.items)) {
        data.items.forEach(addPostCandidate);
      }

      const visited = new WeakSet();

      function walk(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 18) return;
        if (visited.has(obj)) return;
        visited.add(obj);

        if (Array.isArray(obj)) {
          for (let i = 0; i < obj.length; i++) {
            const el = obj[i];
            if (!el || typeof el !== 'object') continue;
            if (looksLikeStoryReelContainer(el)) {
              addStoryReel(el, rootUsername);
              continue;
            }
            if (el.node && typeof el.node === 'object') {
              if (looksLikeStoryReelContainer(el.node)) {
                addStoryReel(el.node, rootUsername);
                continue;
              }
              const target = el.node.media && typeof el.node.media === 'object' ? el.node.media : el.node;
              if (looksLikeMediaNode(target)) {
                addPostCandidate(target);
                continue;
              }
            }
            if (looksLikeMediaNode(el)) {
              addPostCandidate(el);
              continue;
            }
            walk(el, depth + 1);
          }
          return;
        }

        if (looksLikeStoryReelContainer(obj)) {
          addStoryReel(obj, rootUsername);
          return;
        }

        if (looksLikeMediaNode(obj) && (obj.code || obj.shortcode)) {
          addPostCandidate(obj);
          return;
        }

        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (IGNORED_KEYS.has(key)) continue;
          const val = obj[key];
          if (val && typeof val === 'object') {
            walk(val, depth + 1);
          }
        }
      }

      walk(data, 0);

      if (rawPosts.length === 0 && storyItemsOut.length === 0) return;

      const mediaItems = [...storyItemsOut];

      for (const media of rawPosts) {
        const userObj = media.user || media.owner || {};
        if (userObj.username && (userObj.pk || userObj.id)) {
          recordProfileUser(userObj.username, userObj.pk || userObj.id);
        }
        const username = userObj.username || rootUsername || 'unknown';
        const parentId = canonicalMediaId(media.id || media.pk);
        const parentCode = media.code || media.shortcode || null;

        if (!parentId && !parentCode) continue;
        // Hikaye olarak zaten yakalandıysa gönderi listesinde tekrar ekleme
        if (parentId && seenStoryKeys.has(parentId)) continue;

        const parentIsReel = Boolean(
          media.product_type === 'clips' ||
          media.clips_metadata ||
          media.__typename === 'XDTClipsMedia'
        );

        // Çoklu (Carousel) gönderi
        const carouselChildren = Array.isArray(media.carousel_media) && media.carousel_media.length > 0
          ? media.carousel_media
          : (Array.isArray(media.edge_sidecar_to_children?.edges) && media.edge_sidecar_to_children.edges.length > 0
            ? media.edge_sidecar_to_children.edges.map((e) => e && e.node).filter(Boolean)
            : null);

        if (carouselChildren) {
          carouselChildren.forEach((child, index) => {
            const parsed = parseSingleMedia(child, username, index, parentId, parentCode, false);
            if (parsed) mediaItems.push(parsed);
          });
        } else {
          const parsed = parseSingleMedia(media, username, 0, parentId, parentCode, parentIsReel);
          if (parsed) mediaItems.push(parsed);
        }
      }

      if (mediaItems.length > 0) {
        window.postMessage({
          type: 'IG_MEDIA_INTERCEPTED',
          payload: mediaItems
        }, window.location.origin);
      }
    } catch (e) {
      console.warn('[IG Downloader] Intercepted data parse error:', e);
    }
  }

  function parseSingleMedia(media, username, index, parentMediaId, parentShortcode, parentIsReel) {
    if (!media || typeof media !== 'object') return null;

    const isReel = Boolean(parentIsReel || media.product_type === 'clips' || media.clips_metadata);
    const isVideoNode = Boolean(
      media.is_video ||
      media.media_type === 2 ||
      (Array.isArray(media.video_versions) && media.video_versions.length > 0) ||
      media.video_url ||
      isReel
    );

    const bestImg = pickBestImage(media);
    const bestVid = pickBestVideo(media);

    let url = null;
    let width = 0;
    let height = 0;
    let type = 'image';
    let needsVideoFetch = false;
    const coverUrl = bestImg.url || null;

    if (isVideoNode) {
      type = 'video';
      if (bestVid.url) {
        url = bestVid.url;
        width = bestVid.width || bestImg.width;
        height = bestVid.height || bestImg.height;
      } else {
        // Video/Reel ama pakette video linki yok (sadece kapak görseli gelmiş)
        needsVideoFetch = true;
        url = coverUrl;
        width = bestImg.width;
        height = bestImg.height;
      }
    } else if (bestImg.url) {
      type = 'image';
      url = bestImg.url;
      width = bestImg.width;
      height = bestImg.height;
    }

    if (!url && !needsVideoFetch) return null;

    return {
      url,
      coverUrl,
      width,
      height,
      type,
      needsVideoFetch,
      isReel,
      username: username || 'unknown',
      mediaId: canonicalMediaId(media.id || media.pk) || parentMediaId,
      shortcode: parentShortcode || media.code || media.shortcode || null,
      index,
      timestamp: Date.now()
    };
  }

  // =========================================================================
  // 4. SSR / GÖMÜLÜ JSON TARAYICI (<script type="application/json" data-sjs>)
  //    Sayfanın ilk açılışındaki ilk 12+ gönderiyi ve LSD token'ı anında yakalar
  // =========================================================================
  function scanEmbeddedScripts() {
    try {
      const scripts = document.querySelectorAll('script[type="application/json"]');
      for (let i = 0; i < scripts.length; i++) {
        const scriptEl = scripts[i];
        if (scriptEl.dataset.igDlScanned === '1') continue;
        const text = scriptEl.textContent;
        if (!text || text.length < 30) continue;

        // LSD token yakala
        if (!sessionMeta.lsd && text.includes('"LSD"')) {
          const lsdMatch = text.match(/\["LSD",\[\],\{"token":"([^"]+)"\}/);
          if (lsdMatch && lsdMatch[1]) {
            sessionMeta.lsd = lsdMatch[1];
            metaDirty = true;
            scheduleMetaBroadcast();
          }
        }

        // Sadece medya içerebilecek JSON bloklarını ayrıştır (performans için ön filtre)
        if (
          text.includes('image_versions2') ||
          text.includes('video_versions') ||
          text.includes('xdt_shortcode_media') ||
          text.includes('xdt_api__v1__') ||
          text.includes('edge_sidecar_to_children') ||
          text.includes('reels_media')
        ) {
          scriptEl.dataset.igDlScanned = '1';
          try {
            const parsed = JSON.parse(text);
            extractMediaFromData(parsed, 'ssr-embedded-json');
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      scanEmbeddedScripts();
      setTimeout(scanEmbeddedScripts, 1200);
    }, { once: true });
  } else {
    scanEmbeddedScripts();
    setTimeout(scanEmbeddedScripts, 1200);
  }

  window.addEventListener('IG_DL_RESCAN_SSR', () => {
    scanEmbeddedScripts();
  });

  // =========================================================================
  // 5. GÜVENLİ REACT FIBER TARAYICISI (Gönderi + Hikaye + Highlight destekli)
  // =========================================================================
  function findActiveViewportMediaElement() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const midX = vw / 2;
    const midY = vh / 2;

    const candidates = Array.from(document.querySelectorAll('video, img'));
    let bestEl = null;
    let bestScore = -Infinity;

    for (const el of candidates) {
      if (el.closest('header') || el.closest('nav')) continue;
      if (el.tagName === 'IMG') {
        const src = el.currentSrc || el.src || '';
        if (!src || src.includes('profile_pic') || src.includes('s150x150') || src.startsWith('data:')) continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) continue;
      if (rect.right < 0 || rect.left > vw || rect.bottom < 0 || rect.top > vh) continue;

      const elMidX = rect.left + rect.width / 2;
      const elMidY = rect.top + rect.height / 2;
      const dist = Math.hypot(elMidX - midX, elMidY - midY);
      const area = rect.width * rect.height;
      // Merkeze yakın ve büyük olan (video ise hafif öncelikli)
      const videoBonus = el.tagName === 'VIDEO' ? 50000 : 0;
      const score = area + videoBonus - dist * 400;

      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
    return bestEl;
  }

  window.addEventListener('IG_DL_EXTRACT_REACT', (e) => {
    const articleId = e.detail;
    const isStoryMode = articleId === '__ACTIVE_STORY__';
    let anchorEl = null;

    if (isStoryMode) {
      anchorEl = findActiveViewportMediaElement();
    } else {
      const article = document.getElementById(articleId);
      if (!article) {
        window.postMessage({ type: 'IG_REACT_VIDEO_NOT_FOUND', articleId }, window.location.origin);
        return;
      }
      anchorEl = article.querySelector('video') || article.querySelector('img');
    }

    if (!anchorEl) {
      window.postMessage({ type: 'IG_REACT_VIDEO_NOT_FOUND', articleId }, window.location.origin);
      return;
    }

    let node = anchorEl;
    let fiberKey = null;
    while (node && node !== document.body) {
      fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      if (fiberKey) break;
      node = node.parentElement;
    }

    if (!fiberKey) {
      window.postMessage({ type: 'IG_REACT_VIDEO_NOT_FOUND', articleId }, window.location.origin);
      return;
    }

    let fiber = node[fiberKey];
    const visited = new WeakSet();

    function findMediaInProps(obj, depth, allowImages) {
      if (depth > 8 || !obj || typeof obj !== 'object') return null;
      if (obj instanceof Node || obj instanceof Window) return null;
      if (visited.has(obj)) return null;
      visited.add(obj);

      if (Array.isArray(obj.video_versions) && obj.video_versions.length > 0) {
        return obj;
      }
      if (typeof obj.video_url === 'string' && obj.video_url.startsWith('http')) {
        return obj;
      }
      if (obj.media && typeof obj.media === 'object' && (obj.media.video_versions || obj.media.video_url)) {
        return obj.media;
      }
      if (allowImages && obj.image_versions2 && Array.isArray(obj.image_versions2.candidates) && obj.image_versions2.candidates.length > 0 && (obj.id || obj.pk)) {
        return obj;
      }
      if (allowImages && obj.media && typeof obj.media === 'object' && obj.media.image_versions2?.candidates?.length > 0) {
        return obj.media;
      }

      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === 'children' || key === 'sibling' || key === 'return' || key === 'stateNode' || key.startsWith('__')) {
          continue;
        }
        const val = obj[key];
        if (val && typeof val === 'object') {
          const found = findMediaInProps(val, depth + 1, allowImages);
          if (found) return found;
        }
      }
      return null;
    }

    let attempts = 0;
    let foundVideoObj = null;
    let foundImageObj = null;
    while (fiber && !foundVideoObj && attempts < 30) {
      if (fiber.memoizedProps) {
        const vidCandidate = findMediaInProps(fiber.memoizedProps, 0, false);
        if (vidCandidate) {
          foundVideoObj = vidCandidate;
          break;
        }
        if (isStoryMode && !foundImageObj) {
          foundImageObj = findMediaInProps(fiber.memoizedProps, 0, true);
        }
      }
      fiber = fiber.return;
      attempts++;
    }

    const chosenObj = foundVideoObj || foundImageObj;
    let url = null;
    let type = 'video';
    let mediaId = null;
    let username = null;

    if (chosenObj) {
      const bestVid = pickBestVideo(chosenObj);
      const bestImg = pickBestImage(chosenObj);
      if (bestVid.url) {
        url = bestVid.url;
        type = 'video';
      } else if (isStoryMode && bestImg.url) {
        url = bestImg.url;
        type = 'image';
      }
      mediaId = canonicalMediaId(chosenObj.id || chosenObj.pk);
      username = chosenObj.user?.username || chosenObj.owner?.username || null;
    }

    if (url) {
      url = url.replace(/\\u0026/g, '&').replace(/\\/g, '');
      window.postMessage({
        type: 'IG_REACT_VIDEO_FOUND',
        articleId,
        url,
        mediaType: type,
        mediaId,
        username
      }, window.location.origin);
    } else {
      window.postMessage({ type: 'IG_REACT_VIDEO_NOT_FOUND', articleId }, window.location.origin);
    }
  });

  console.log('[IG Downloader] Network Interceptor, SSR Hydration & Safe Fiber Extractor ready.');
})();
