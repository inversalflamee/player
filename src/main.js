import { TMDB_API_KEY, baseURL } from './config.js';
import { store } from './state.js';
import { isMobile, isIOS, fmt } from './utils/helpers.js';
import { haptic } from './utils/haptics.js';
import { initLoaderBackdrop, hideLoader, setShouldHideLoader } from './ui/loader.js';

window.store = store;
window.TMDB_API_KEY = TMDB_API_KEY;
window.baseURL = baseURL;
window.isMobile = isMobile;
window.isIOS = isIOS;
window.fmt = fmt;
window.haptic = haptic;
window.hideLoader = hideLoader;

Object.defineProperty(window, 's', { get: () => store.s });
Object.defineProperty(window, 'e', { get: () => store.e });
Object.defineProperty(window, 'id', { get: () => store.id });
Object.defineProperty(window, 'sources', { get: () => store.sources, set: (v) => store.sources = v });
Object.defineProperty(window, 'currentSourceIndex', { get: () => store.currentSourceIndex, set: (v) => store.currentSourceIndex = v });
Object.defineProperty(window, 'buildSourceList', { get: () => store.buildSourceList, set: (v) => store.buildSourceList = v });
Object.defineProperty(window, 'sourcesLoaded', { get: () => store.sourcesLoaded, set: (v) => store.sourcesLoaded = v });

let _playerPlay = null;
let _sourceDiscoveryCancelled = false;
let _activeEventSource = null;

window.__skipSourceDiscovery = false;
window.__sourceDebug = [];
window.__lastSourceError = null;

export function proxyStreamUrl(url, headers = {}) {
    if (!url) return '';
    if (/^\/api\/(proxy|dash)\b/.test(url)) return url;
    const cleanHeaders = { ...(headers || {}) };
    delete cleanHeaders.Host;
    delete cleanHeaders.host;
    const encoded = encodeURIComponent(url);
    const headersParam = Object.keys(cleanHeaders).length ? `&headers=${encodeURIComponent(JSON.stringify(cleanHeaders))}` : '';
    return `${baseURL}/api/proxy?url=${encoded}${headersParam}`;
}
window.proxyStreamUrl = proxyStreamUrl;

function reportSourceDebug(message, details) {
    const entry = { message, details, timestamp: new Date().toISOString() };
    if (!window.__sourceDebug) window.__sourceDebug = [];
    window.__sourceDebug.push(entry);
    if (window.__sourceDebug.length > 25) window.__sourceDebug.shift();
    window.__lastSourceError = entry;
    console.error(`${message}`, details);
    return entry;
}

window.setWatchPartySourceMode = function (enabled) {
    window.__skipSourceDiscovery = !!enabled;
    if (enabled) {
        _sourceDiscoveryCancelled = true;
        if (_activeEventSource) {
            _activeEventSource.close();
            _activeEventSource = null;
        }
        if (typeof window.setShouldHideLoader === 'function') window.setShouldHideLoader(true);
        if (typeof window.hideLoader === 'function') window.hideLoader();
    } else {
        _sourceDiscoveryCancelled = false;
    }
};

function shouldSkipSourceDiscovery() {
    const params = new URLSearchParams(location.search);
    const wpParam = params.get('wp');
    const hashWp = (location.hash.match(/wp=([A-Z0-9]+)/) || [])[1] || null;
    return window.__skipSourceDiscovery || !!(wpParam || hashWp);
}

Object.defineProperty(window, 'play', {
    get: () => {
        return async function (raw, videoId, isFallback) {
            if (raw === '__init__') return;
            if (_playerPlay) return _playerPlay(raw, videoId, isFallback);
        };
    },
    set: (fn) => { _playerPlay = fn; }
});

async function init() {
    const blockedPromise = store.id ? isContentBlocked(store.id) : Promise.resolve(null);
    const modulesPromise = Promise.all([
        import('./api/tmdb.js'),
        import('./api/subtitles.js'),
        import('./ui/toast.js'),
        import('./core/player.js?v=20261219-1'),
        import('./ui/glow.js'),
        import('./features/episodes.js'),
        import('./features/chromecast.js')
    ]);

    const blockedMessage = await blockedPromise;
    if (blockedMessage) {
        initLoaderBackdrop();
        showBlockedScreen(blockedMessage);
        return;
    }

    await modulesPromise;

    initLoaderBackdrop();

    if (isMobile()) {
        const mainVideo = document.getElementById('v');
        if (mainVideo) mainVideo.removeAttribute('controls');
    }

    if (store.id) {
        try { window.play('__init__', store.id); } catch (e) { }
        if (shouldSkipSourceDiscovery()) {
            if (typeof window.setShouldHideLoader === 'function') window.setShouldHideLoader(true);
            if (typeof window.hideLoader === 'function') window.hideLoader();
        } else {
            startSourceDiscovery();
        }
    }
}

let activeAuthPromise = null;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
let refreshTimer = null;

function scheduleTokenRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    if (!store.sessionTokenExpiresAt) return;
    const delay = Math.max(store.sessionTokenExpiresAt - Date.now() - TOKEN_REFRESH_MARGIN_MS, 0);
    refreshTimer = setTimeout(() => { getSessionToken(true).catch(() => { }); }, delay);
}

async function requestNewToken() {
    const res = await fetch(`${BASE_URL}/api/auth`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        }
    });

    if (!res.ok) throw new Error(`Auth failed: ${res.status}`);
    return res.json();
}

async function requestRefreshedToken(currentToken) {
    const res = await fetch(`${BASE_URL}/api/auth/refresh`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Session-Token': currentToken
        }
    });

    if (!res.ok) throw new Error(`Refresh failed: ${res.status}`);
    return res.json();
}

async function getSessionToken(forceRefresh) {
    if (!forceRefresh && store.sessionToken) return store.sessionToken;
    if (activeAuthPromise) return activeAuthPromise;
    activeAuthPromise = (async () => {
        let data;
        try {
            data = store.sessionToken ? await requestRefreshedToken(store.sessionToken) : await requestNewToken();
        } catch (err) {
            data = await requestNewToken();
        }
        store.sessionToken = data.token;
        store.sessionTokenExpiresAt = Date.now() + 30 * 60 * 1000;
        scheduleTokenRefresh();
        activeAuthPromise = null;
        return data.token;
    })().catch((err) => {
        activeAuthPromise = null;
        throw err;
    });
    return activeAuthPromise;
}

async function testSource(sourceKey) {
    const params = new URLSearchParams({
        provider: sourceKey,
        tmdbId: store.id
    });
    if (store.s) {
        params.set('season', store.s);
        params.set('episode', store.e || '1');
    }
    const res = await fetch(`${baseURL}/api/stream?${params.toString()}`);
    if (!res.ok) throw new Error(`Source check failed (${res.status})`);
    const data = await res.json();
    const streamInfo = data.stream || data;
    if (!streamInfo || (!streamInfo.url && (!streamInfo.allUrls || !streamInfo.allUrls.length))) {
        throw new Error(`No URL for ${sourceKey}`);
    }
    return streamInfo;
}

function showErrorScreen(error = null) {
    const spinnerEl = document.getElementById('loader-spinner-wrap');
    if (spinnerEl) spinnerEl.style.display = 'none';
    const errScreen = document.getElementById('error-screen');
    const errText = document.querySelector('.err-text');
    const errSub = document.querySelector('.err-sub');
    const detail = error?.message || error || 'The video source could not be loaded.';
    if (errText) errText.textContent = 'Playback failed';
    if (errSub) {
        errSub.textContent = detail;
    } else if (errText) {
        errText.insertAdjacentHTML('afterend', `<div class="err-sub">${String(detail).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`);
    }
    if (errScreen) errScreen.classList.add('show');
}

function waitForCnoPlaybackStart(timeoutMs = 15000) {
    const video = document.getElementById('v');
    if (!video) return Promise.resolve('timeout');

    return new Promise((resolve) => {
        let timeout;
        const finish = (result) => {
            clearTimeout(timeout);
            video.removeEventListener('playing', onPlaying);
            window.removeEventListener('player-playback-error', onError);
            resolve(result);
        };
        const onPlaying = () => finish('playing');
        const onError = () => finish('error');

        video.addEventListener('playing', onPlaying, { once: true });
        window.addEventListener('player-playback-error', onError, { once: true });
        timeout = setTimeout(() => finish('timeout'), timeoutMs);
    });
}

function setSourceDiscoveryUiHidden(hidden) {
    window.__sourceDiscoveryUiHidden = !!hidden;
    if (!hidden) return;
    if (typeof window.hideUI === 'function') window.hideUI();
    const controlsWrapper = document.getElementById('player-controls-wrapper');
    const titleBar = document.getElementById('title-bar');
    const player = document.getElementById('player');
    if (controlsWrapper) controlsWrapper.classList.remove('on');
    if (titleBar) titleBar.classList.remove('on');
    if (player) player.classList.remove('ui-on');
}

async function loadTitleMeta() {
    try {
        const mediaType = store.s ? 'tv' : 'movie';
        const res = await fetch(`https://api.themoviedb.org/3/${mediaType}/${store.id}?api_key=${TMDB_API_KEY}`);
        if (!res.ok) {
            const fallbackTitle = store.s ? `TV Show (TMDB: ${store.id}) · S${store.s}E${store.e || '1'}` : `Movie (TMDB: ${store.id})`;
            document.title = fallbackTitle;
            return;
        }
        const meta = await res.json();
        let metaTitle = meta.title || meta.name || 'Unknown';
        if (store.s) metaTitle += ` · S${store.s}E${store.e || '1'}`;
        document.title = metaTitle;
        try {
            const metadataById = JSON.parse(localStorage.getItem('vylaPlaybackMetadata') || '{}');
            metadataById[store.id] = {
                ...(metadataById[store.id] || {}),
                id: String(store.id),
                type: mediaType,
                title: meta.title || meta.name || 'Unknown',
                poster_path: meta.poster_path || metadataById[store.id]?.poster_path || null,
                backdrop_path: meta.backdrop_path || metadataById[store.id]?.backdrop_path || null,
                release_date: meta.release_date || meta.first_air_date || null
            };
            localStorage.setItem('vylaPlaybackMetadata', JSON.stringify(metadataById));
        } catch (error) {
            console.error('Could not cache player metadata for account history.', error);
        }
        if (typeof window.setTitleWithTmdbImage === 'function') {
            await window.setTitleWithTmdbImage(metaTitle, Object.assign({}, meta, { tmdb_id: store.id }));
        }
        if (typeof window.showNowPlayingToast === 'function') window.showNowPlayingToast(metaTitle);
    } catch (e) {
        reportSourceDebug('Title meta fetch error', { error: e.message });
    }
}

async function testSourceForDiscovery(sourceMeta) {
    try {
        const streamData = await testSource(sourceMeta.key);
        const rawUrl = streamData.url || (streamData.allUrls && streamData.allUrls[0] && streamData.allUrls[0].url);
        const headers = streamData.headers || {};
        const proxiedUrl = proxyStreamUrl(rawUrl, headers);
        if (!window.__streamKindHints) window.__streamKindHints = {};
        if (streamData.type && proxiedUrl) window.__streamKindHints[proxiedUrl] = streamData.type;
        localStorage.setItem('vyla_last_source', sourceMeta.key);
        return {
            key: sourceMeta.key,
            label: sourceMeta.label || sourceMeta.key,
            ok: true,
            url: proxiedUrl,
            rawUrl: rawUrl,
            headers: headers,
            allUrls: (streamData.allUrls || []).map(u => {
                const uHeaders = u.headers || headers;
                const pUrl = proxyStreamUrl(u.url, uHeaders);
                if (u.type && pUrl) window.__streamKindHints[pUrl] = u.type;
                return {
                    ...u,
                    headers: uHeaders,
                    proxiedUrl: pUrl
                };
            })
        };
    } catch (e) {
        return { key: sourceMeta.key, label: sourceMeta.label || sourceMeta.key, ok: false, error: e.message };
    }
}

let _blockedPromise = null;

function loadBlockedData() {
    if (!_blockedPromise) {
        _blockedPromise = fetch('/src/blocked-ids.json')
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
            .then((d) => {
                window.__blockedData = d;
                return d;
            });
    }
    return _blockedPromise;
}

async function isContentBlocked(videoId) {
    if (!videoId) return null;
    const data = await loadBlockedData();
    if (data && data.blockedIds && data.blockedIds.some((id) => String(id) === String(videoId))) {
        return data.dmcaMessage || 'DMCA takedown - this content can no longer be played';
    }
    return null;
}

function showBlockedScreen(message) {
    setSourceDiscoveryUiHidden(true);
    if (typeof setShouldHideLoader === 'function') setShouldHideLoader(true);
    if (typeof hideLoader === 'function') hideLoader();

    const loader = document.getElementById('loader');
    const bufferingSpinner = document.getElementById('buffering-spinner');
    if (loader) loader.style.display = 'none';
    if (bufferingSpinner) bufferingSpinner.style.display = 'none';

    const errText = document.querySelector('.err-text');
    let errSub = document.querySelector('.err-sub');
    if (errText) errText.textContent = 'Content Blocked';
    if (!errSub && errText) {
        errText.insertAdjacentHTML('afterend', '<div class="err-sub"></div>');
        errSub = document.querySelector('.err-sub');
    }
    if (errSub) errSub.textContent = message;
    const errScreen = document.getElementById('error-screen');
    if (errScreen) errScreen.classList.add('show');
}

async function startSourceDiscovery() {
    if (shouldSkipSourceDiscovery()) {
        if (typeof window.setShouldHideLoader === 'function') window.setShouldHideLoader(true);
        if (typeof window.hideLoader === 'function') window.hideLoader();
        return;
    }

    const blockedMessage = await isContentBlocked(store.id);
    if (blockedMessage) {
        showBlockedScreen(blockedMessage);
        return;
    }

    if (_activeEventSource) {
        _activeEventSource.close();
        _activeEventSource = null;
    }

    _sourceDiscoveryCancelled = false;
    setSourceDiscoveryUiHidden(true);
    store.sources = [];
    store.sourcesLoaded = false;

    const loaderLabel = document.getElementById('loader-spinner-label');
    if (loaderLabel) loaderLabel.textContent = 'Finding Sources...';

    loadTitleMeta();

    const sourceOnlyKey = store.sourceOnly || (store.cnoOnly ? 'cno' : '');
    if (sourceOnlyKey) {
        const sourceMeta = {
            key: sourceOnlyKey,
            label: sourceOnlyKey === 'cno' ? 'CNO' : sourceOnlyKey
        };
        if (loaderLabel) loaderLabel.textContent = `Finding ${sourceMeta.label} source...`;
        const onlyResult = await testSourceForDiscovery(sourceMeta);
        if (!onlyResult.ok) {
            setShouldHideLoader(true);
            window.hideLoader();
            setSourceDiscoveryUiHidden(false);
            showErrorScreen(`${sourceMeta.label} source unavailable: ${onlyResult.error}`);
            return;
        }

        store.sources = [{ ...onlyResult, source: sourceOnlyKey }];
        store.currentSourceIndex = 0;
        store.sourcesLoaded = true;
        if (typeof window.buildSourceList === 'function') window.buildSourceList();
        if (loaderLabel) loaderLabel.textContent = `Starting ${sourceMeta.label}`;
        setShouldHideLoader(true);
        window.hideLoader();
        setSourceDiscoveryUiHidden(false);
        window.play(onlyResult.url, store.id);
        return;
    }

    const params = new URLSearchParams({ tmdbId: store.id });
    if (store.s) {
        params.set('season', store.s);
        params.set('episode', store.e || '1');
    }

    if (loaderLabel) loaderLabel.textContent = 'Finding CNO source...';
    const cnoResult = await testSourceForDiscovery({ key: 'cno', label: 'CNO' });

    let foundWorking = cnoResult.ok;
    let cnoPlaybackStart = null;
    if (cnoResult.ok) {
        store.sources = [{ ...cnoResult, source: 'cno' }];
        store.currentSourceIndex = 0;
        store.sourcesLoaded = true;
        if (typeof window.buildSourceList === 'function') window.buildSourceList();
        if (loaderLabel) loaderLabel.textContent = 'Starting CNO';
        setShouldHideLoader(true);
        window.hideLoader();
        setSourceDiscoveryUiHidden(false);
        cnoPlaybackStart = waitForCnoPlaybackStart();
        window.play(cnoResult.url, store.id);
    } else if (loaderLabel) {
        loaderLabel.textContent = 'Finding Sources...';
    }

    if (cnoPlaybackStart) await cnoPlaybackStart;

    params.set('exclude', 'cno');
    let cnoFallbackStarted = false;
    const es = new EventSource(`${baseURL}/api/streams?${params.toString()}`);
    _activeEventSource = es;

    es.addEventListener('source', (ev) => {
        if (_sourceDiscoveryCancelled) {
            es.close();
            return;
        }
        let payload;
        try { payload = JSON.parse(ev.data); } catch { return; }
        if (payload?.key === 'cno') return;
        const streamData = payload?.stream;
        if (!streamData) return;

        const rawUrl = streamData.url || (streamData.allUrls && streamData.allUrls[0] && streamData.allUrls[0].url);
        if (!rawUrl) return;

        const headers = streamData.headers || {};
        const proxiedUrl = proxyStreamUrl(rawUrl, headers);
        if (!window.__streamKindHints) window.__streamKindHints = {};
        if (streamData.type && proxiedUrl) window.__streamKindHints[proxiedUrl] = streamData.type;

        const src = {
            key: payload.key,
            source: payload.key,
            label: payload.label || payload.key,
            url: proxiedUrl,
            rawUrl,
            headers,
            allUrls: (streamData.allUrls || []).map((u) => {
                const uHeaders = u.headers || headers;
                const pUrl = proxyStreamUrl(u.url, uHeaders);
                if (u.type && pUrl) window.__streamKindHints[pUrl] = u.type;
                return {
                    ...u,
                    headers: uHeaders,
                    proxiedUrl: pUrl
                };
            })
        };

        store.sources.push(src);

        const errorScreen = document.getElementById('error-screen');
        const shouldStartFallback =
            cnoResult.ok &&
            !cnoFallbackStarted &&
            store.currentSourceIndex === 0 &&
            errorScreen?.classList.contains('show');
        if (shouldStartFallback) {
            cnoFallbackStarted = true;
            store.currentSourceIndex = store.sources.length - 1;
            window._activeSourceLabel = src.label;
        }

        const cnoIndex = store.sources.findIndex(source => source.key === 'cno');
        if (cnoIndex > 0) {
            const [cnoSource] = store.sources.splice(cnoIndex, 1);
            store.sources.unshift(cnoSource);
        }

        store.sourcesLoaded = true;
        if (typeof window.buildSourceList === 'function') window.buildSourceList();

        if (shouldStartFallback) window.play(src.url, store.id);

        if (!foundWorking) {
            foundWorking = true;
            if (src.key === 'cno') localStorage.setItem('vyla_last_source', 'cno');
            if (src.key === 'cno') {
                store.currentSourceIndex = store.sources.findIndex(source => source.key === 'cno');
            } else {
                const cnoIndex = store.sources.findIndex(source => source.key === 'cno');
                store.currentSourceIndex = cnoIndex >= 0 ? cnoIndex : store.sources.length - 1;
            }
            if (loaderLabel) loaderLabel.textContent = `Starting ${src.label}`;
            setShouldHideLoader(true);
            window.hideLoader();
            setSourceDiscoveryUiHidden(false);
            window.play(src.url, store.id);
        }
    });

    const finish = () => {
        es.close();
        if (_activeEventSource === es) _activeEventSource = null;
        if (!foundWorking && !_sourceDiscoveryCancelled) {
            setSourceDiscoveryUiHidden(false);
            showErrorScreen('No stream available from the providers.');
        }
    };

    es.addEventListener('done', finish);
    es.addEventListener('error', finish);
}

document.addEventListener('click', async (e) => {
    const sourcesOpts = document.getElementById('sources-opts');
    if (sourcesOpts && sourcesOpts.contains(e.target)) {
        const item = e.target.closest('#sources-opts > div');
        if (item) {
            const idx = Array.from(sourcesOpts.children).indexOf(item);
            if (idx !== -1 && idx !== store.currentSourceIndex) {
                const source = store.sources[idx];
                if (!source.url) {
                    if (item.dataset.fetching) return;
                    item.dataset.fetching = "1";
                    const listView = document.getElementById('src-list-view');
                    const detailView = document.getElementById('src-detail-view');
                    const titleEl = document.getElementById('src-detail-title');
                    const loadingState = document.getElementById('src-loading-state');
                    const failedState = document.getElementById('src-failed-state');
                    if (titleEl) titleEl.textContent = source.label;
                    if (loadingState) loadingState.style.display = 'flex';
                    if (failedState) failedState.style.display = 'none';
                    if (listView) listView.style.display = 'none';
                    if (detailView) detailView.style.display = 'flex';
                    try {
                        const url = await testSource(source.key);
                        source.url = url;
                        item.removeAttribute('data-fetching');
                        if (listView) listView.style.display = 'flex';
                        if (detailView) detailView.style.display = 'none';
                        item.click();
                    } catch (err) {
                        item.removeAttribute('data-fetching');
                        loadingState.style.display = 'none';
                        failedState.style.display = 'flex';
                    }
                }
            }
        }
    }
}, true);

document.addEventListener('keydown', (e) => {
    const target = e.target;
    const isSpace = e.code === 'Space' || e.key === ' ';
    const isK = e.key === 'k' || e.key === 'K';
    if (!isSpace && !isK) return;

    if (target?.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target?.tagName)) return;

    const settingsOpen = document.getElementById('settings-modal-wrap')?.classList.contains('open');
    const episodesOpen = document.getElementById('ep-panel')?.classList.contains('open');

    e.preventDefault();
    e.stopImmediatePropagation();
    if (settingsOpen || episodesOpen) return;

    const v = document.getElementById('v');
    if (!v) return;
    haptic(10);
    v.paused ? v.play().catch(() => {}) : v.pause();
}, true);

init();