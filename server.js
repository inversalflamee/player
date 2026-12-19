import express from 'express';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import VylaSDK from '@vyla-entertainment/sdk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
const PORT = Number(process.env.PORT) || 4891;

const sdk = new VylaSDK({
    tmdbApiKey: process.env.TMDB_API_KEY || '3f6703f3e2a0b2b40fe4fbb3e1546244',
    flareSolverrUrl: process.env.FLARESOLVERR_URL
});


function getCleanClientIp(req) {
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    if (ip.includes(',')) ip = ip.split(',')[0].trim();
    if (ip.includes('::ffff:')) ip = ip.replace('::ffff:', '');
    if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.') || !ip) {
        return undefined;
    }
    return ip;
}

app.get('/api/sources', (req, res) => {
    try {
        const sources = sdk.getSources(true);
        res.set({
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=300'
        });
        res.json({ sources });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/cast-info', (req, res) => {
    const interfaces = os.networkInterfaces();
    let lanIp = '127.0.0.1';

    for (const [name, entries] of Object.entries(interfaces)) {
        if (!/wi-fi|wlan|ethernet/i.test(name) || /vbox|virtual|hyper-v/i.test(name)) continue;
        const entry = entries?.find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('192.168.56.') && !item.address.startsWith('169.254.'));
        if (entry) {
            lanIp = entry.address;
            break;
        }
    }

    if (lanIp === '127.0.0.1') {
        for (const entries of Object.values(interfaces)) {
            const entry = entries?.find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('192.168.56.') && !item.address.startsWith('169.254.'));
            if (entry) {
                lanIp = entry.address;
                break;
            }
        }
    }
    res.json({ baseUrl: `http://${lanIp}:${req.socket.localPort || PORT}` });
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const STRIP_RE = /tiktokcdn\.com|ibyteimg\.com|seg\.html|enproxy|letsgocdn\d+\.shop/i;
const STREAM_TTL = 10 * 60 * 1000;
const PROBE_TTL = 3 * 60 * 1000;
const SEG_TTL = 10 * 60 * 1000;
const PLAYLIST_TTL = 5000;
const BYTE_ENTRY_MAX = 16 * 1024 * 1024;
const BYTE_CACHE_MAX = (Number(process.env.CACHE_MB) || 300) * 1024 * 1024;

const memoCache = new Map();
const byteCache = new Map();
const processing = new Map();
let byteCacheSize = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => (v && v !== 'null' && v !== 'undefined' ? String(v) : undefined);

function normHeaders(headers) {
    const h = { ...(headers || {}) };
    delete h.Host;
    delete h.host;
    return h;
}

function cacheKey(url, headers, strip) {
    return `${strip ? 1 : 0}|${url}|${JSON.stringify(headers)}`;
}

function cacheGet(map, key) {
    const e = map.get(key);
    if (!e) return undefined;
    if (e.exp < Date.now()) {
        map.delete(key);
        return undefined;
    }
    return e.val;
}

function cacheSet(map, key, val, ttl) {
    if (map.size >= 2000) map.delete(map.keys().next().value);
    map.set(key, { val, exp: Date.now() + ttl });
}

function memo(key, ttl, fn, shouldKeep) {
    const hit = cacheGet(memoCache, key);
    if (hit) return hit;
    const p = fn();
    cacheSet(memoCache, key, p, ttl);
    p.then(
        (v) => { if (shouldKeep && !shouldKeep(v)) cacheSet(memoCache, key, p, 45000); },
        () => memoCache.delete(key)
    );
    return p;
}

function byteGet(key) {
    const e = byteCache.get(key);
    if (!e) return null;
    if (e.exp < Date.now()) {
        byteCacheSize -= e.buf.length;
        byteCache.delete(key);
        return null;
    }
    byteCache.delete(key);
    byteCache.set(key, e);
    return e;
}

function byteSet(key, buf, ct, ttl, prefetch = null) {
    if (buf.length > BYTE_ENTRY_MAX) return;
    const old = byteCache.get(key);
    if (old) {
        byteCacheSize -= old.buf.length;
        byteCache.delete(key);
    }
    byteCache.set(key, { buf, ct, exp: Date.now() + ttl, prefetch });
    byteCacheSize += buf.length;
    while (byteCacheSize > BYTE_CACHE_MAX && byteCache.size) {
        const k = byteCache.keys().next().value;
        byteCacheSize -= byteCache.get(k).buf.length;
        byteCache.delete(k);
    }
}

async function fetchUpstream(url, headers, range, tries = 2, method = 'GET') {
    const h = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9', ...headers };
    if (range) h.Range = range;
    let response = null;
    let lastErr;
    for (let i = 0; i < tries; i++) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8000);
        try {
            response = await fetch(url, { method, headers: h, redirect: 'follow', signal: ac.signal });
            clearTimeout(timer);
            if (response.ok || response.status === 206 || response.status === 404) break;
            if (response.status === 403 || response.status >= 500) {
                if (i === tries - 1) break;
                response.body?.cancel().catch(() => { });
                await sleep(200 * (i + 1));
                continue;
            }
            break;
        } catch (err) {
            clearTimeout(timer);
            lastErr = err;
            response = null;
            if (i === tries - 1) break;
            await sleep(200 * (i + 1));
        }
    }
    if (!response) throw lastErr || new Error('Bad Gateway');
    return response;
}

async function readUpTo(res, limit) {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
    }
    reader.cancel().catch(() => { });
    return Buffer.concat(chunks);
}

async function readBounded(res, limit) {
    if (!res.body) return null;
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > limit) {
            reader.cancel().catch(() => { });
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

async function probe(url, headers, depth = 0, deadline = Date.now() + 4500) {
    const rem = deadline - Date.now();
    if (rem <= 100) return { ok: false, type: null };
    const normH = normHeaders(headers);
    const isStrip = STRIP_RE.test(url);
    const key = cacheKey(url, normH, isStrip);
    const cached = byteGet(key);
    if (cached) {
        if (cached.ct.includes('mpegurl')) return { ok: true, type: 'hls' };
        if (cached.ct.includes('dash+xml')) return { ok: true, type: 'dash' };
        return { ok: true, type: 'direct' };
    }
    const isManifestUrl = /\.(m3u8|mpd)(\?|#|$)/i.test(url);
    const reqHeaders = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9', ...headers };
    if (!isManifestUrl) reqHeaders.Range = depth > 0 ? 'bytes=0-16383' : 'bytes=0-32767';
    const res = await fetch(url, {
        headers: reqHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(rem)
    });
    if (res.status !== 200 && res.status !== 206) {
        res.body?.cancel().catch(() => { });
        return { ok: false, type: null };
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (/^(text\/html|application\/json|image\/)/i.test(ct) && !isStrip) {
        res.body?.cancel().catch(() => { });
        return { ok: false, type: null };
    }
    if (res.status === 200 && (isManifestUrl || /mpegurl|dash\+xml/i.test(ct))) {
        const full = await readBounded(res, BYTE_ENTRY_MAX);
        if (!full || !full.length) return { ok: false, type: null };
        const idx = full.subarray(0, 4096).indexOf('#EXTM3U');
        if (idx >= 0) {
            storeProcessed(full, ct, res.url || url, normH, isStrip, key, depth, false);
            const lines = full.subarray(idx).toString('utf8').split(/\r?\n/);
            let target = null;
            for (const line of lines) {
                const t = line.trim();
                if (t && !t.startsWith('#')) {
                    try { target = new URL(t, res.url || url).href; } catch { }
                    break;
                }
            }
            if (!target) return { ok: false, type: null };
            if (depth >= 2) return { ok: true, type: 'hls' };
            const sub = await probe(target, headers, depth + 1, deadline);
            return sub.ok ? { ok: true, type: 'hls' } : sub;
        }
        if (full.subarray(0, 4096).indexOf('<MPD') >= 0) {
            storeProcessed(full, ct, res.url || url, normH, isStrip, key, depth, false);
            return { ok: true, type: 'dash' };
        }
        return { ok: false, type: null };
    }
    const buf = await readUpTo(res, 32768);
    if (!buf.length) return { ok: false, type: null };
    const idx = buf.subarray(0, 4096).indexOf('#EXTM3U');
    if (idx < 0) {
        if (buf.subarray(0, 4096).indexOf('<MPD') >= 0) return { ok: true, type: 'dash' };
        if (/text\/html|application\/json/i.test(ct)) return { ok: false, type: null };
        const n = normalizeSegment(buf);
        if (n.ct) return { ok: true, type: 'direct' };
        if (isStrip && buf.length > 120) {
            const stripped = normalizeSegment(buf.subarray(120));
            if (stripped.ct || buf.length >= 1024) return { ok: true, type: 'direct' };
        }
        const okVideoCt = /^(video|audio)\//i.test(ct) && buf.length >= 512;
        return { ok: okVideoCt, type: okVideoCt ? 'direct' : null };
    }
    const lines = buf.subarray(idx).toString('utf8').split(/\r?\n/);
    let target = null;
    for (const line of lines) {
        const t = line.trim();
        if (t && !t.startsWith('#')) {
            try { target = new URL(t, res.url || url).href; } catch { }
            break;
        }
    }
    if (!target) return { ok: false, type: null };
    if (depth >= 2) return { ok: true, type: 'hls' };
    const sub = await probe(target, headers, depth + 1, deadline);
    return sub.ok ? { ok: true, type: 'hls' } : sub;
}

function isStreamPlayable(url, headers = {}) {
    const key = url + '|' + JSON.stringify(headers);
    const hit = cacheGet(memoCache, 'probe|' + key);
    if (hit) return hit;
    const p = probe(url, headers).catch(() => ({ ok: false, type: null }));
    cacheSet(memoCache, 'probe|' + key, p, PROBE_TTL);
    p.then((r) => { if (!r.ok) memoCache.delete('probe|' + key); });
    return p;
}

function normalizeSegment(buf) {
    const lim = Math.min(buf.length - 376, 4096);
    for (let i = 0; i < lim; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
            return { buf: i ? buf.subarray(i) : buf, ct: 'video/MP2T' };
        }
    }
    const head = buf.subarray(0, Math.min(buf.length, 4096));
    for (const tag of ['ftyp', 'styp', 'moof']) {
        const idx = head.indexOf(tag);
        if (idx >= 4) return { buf: buf.subarray(idx - 4), ct: 'video/mp4' };
    }
    return { buf, ct: null };
}

function rewritePlaylist(text, baseUrl, headers, strip, depth, prefetch = true) {
    const hp = Object.keys(headers).length ? `&headers=${encodeURIComponent(JSON.stringify(headers))}` : '';
    const toProxy = (u, st) => {
        if (/^data:/i.test(u)) return { out: u, abs: null };
        let abs;
        try { abs = new URL(u, baseUrl).href; } catch { return { out: u, abs: null }; }
        return { out: `/api/proxy?url=${encodeURIComponent(abs)}${hp}${st ? '&strip=1' : ''}`, abs };
    };
    const lines = text.split(/\r?\n/);
    const targets = [];
    let master = false;
    let ended = false;
    for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (!t) continue;
        if (t.startsWith('#')) {
            if (t.startsWith('#EXT-X-STREAM-INF')) master = true;
            if (t.startsWith('#EXT-X-ENDLIST')) ended = true;
            lines[i] = t.replace(/URI="([^"]*)"/g, (m, u) => `URI="${toProxy(u, strip || STRIP_RE.test(u)).out}"`);
        } else {
            const st = strip || STRIP_RE.test(t);
            const r = toProxy(t, st);
            lines[i] = r.out;
            if (r.abs) targets.push({ url: r.abs, st });
        }
    }
    const nextList = depth < 3 && targets.length
        ? targets.slice(0, master ? 1 : 3).map((tg) => ({ url: tg.url, st: tg.st, depth: depth + 1 }))
        : null;
    if (prefetch && nextList) {
        setImmediate(() => nextList.forEach((tg) => fetchProcessed(tg.url, headers, tg.st, tg.depth)));
    }
    return { body: lines.join('\n'), keep: ended || master, prefetch: prefetch ? null : nextList };
}

function rewriteMpd(text, baseUrl, headers, strip) {
    const mk = (abs) => {
        if (!abs.endsWith('/')) abs = abs.slice(0, abs.lastIndexOf('/') + 1);
        const t = Buffer.from(JSON.stringify({ u: abs, h: headers, s: strip ? 1 : 0 })).toString('base64url');
        return `/api/dash/${t}/`;
    };
    let seen = false;
    let out = text.replace(/<BaseURL([^>]*)>([^<]*)<\/BaseURL>/g, (m, attrs, u) => {
        const raw = u.trim().replace(/&amp;/g, '&');
        const first = !seen;
        seen = true;
        if (!first && !/^https?:/i.test(raw)) return m;
        let abs;
        try { abs = new URL(raw, baseUrl).href; } catch { return m; }
        return `<BaseURL${attrs}>${mk(abs)}</BaseURL>`;
    });
    if (!seen) {
        out = out.replace(/(<MPD[^>]*>)/, `$1<BaseURL>${mk(baseUrl)}</BaseURL>`);
    }
    return out;
}

function storeProcessed(raw, ct, baseUrl, headers, strip, key, depth, prefetch = true) {
    const idx = raw.subarray(0, 4096).indexOf('#EXTM3U');
    if (idx >= 0) {
        const { body, keep, prefetch: pending } = rewritePlaylist(raw.subarray(idx).toString('utf8'), baseUrl, headers, strip, depth, prefetch);
        const out = { buf: Buffer.from(body), ct: 'application/vnd.apple.mpegurl' };
        byteSet(key, out.buf, out.ct, keep ? SEG_TTL : PLAYLIST_TTL, pending);
        return out;
    }
    if (raw.subarray(0, 4096).indexOf('<MPD') >= 0) {
        const body = rewriteMpd(raw.toString('utf8'), baseUrl, headers, strip);
        const out = { buf: Buffer.from(body), ct: 'application/dash+xml' };
        byteSet(key, out.buf, out.ct, SEG_TTL);
        return out;
    }
    let buf = raw;
    let outCt = ct;
    const n = normalizeSegment(raw);
    if (n.ct) {
        buf = n.buf;
        outCt = n.ct;
    } else if (strip && buf.length > 120 && (buf[0] === 0x89 || buf[0] === 0xFF || buf[0] === 0x00)) {
        buf = buf.subarray(120);
        outCt = 'video/MP2T';
    }
    const out = { buf, ct: outCt || 'application/octet-stream' };
    byteSet(key, out.buf, out.ct, SEG_TTL);
    return out;
}

function fetchProcessed(url, headers, strip, depth = 0) {
    const key = cacheKey(url, headers, strip);
    const hit = byteGet(key);
    if (hit) return Promise.resolve(hit);
    if (processing.has(key)) return processing.get(key);
    const p = (async () => {
        const r = await fetchUpstream(url, headers, undefined, 2);
        if (r.status !== 200) {
            r.body?.cancel().catch(() => { });
            return null;
        }
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        const raw = await readBounded(r, BYTE_ENTRY_MAX);
        if (!raw) return null;
        return storeProcessed(raw, ct, r.url || url, headers, strip, key, depth);
    })().catch(() => null).finally(() => processing.delete(key));
    processing.set(key, p);
    return p;
}

async function resolveStream(provider, tmdbId, s, e, clientIP) {
    try {
        const streamData = await sdk.getStream(provider, tmdbId, s, e, clientIP);
        if (!streamData) return { ok: false, error: 'Stream not found' };

        if (Array.isArray(streamData.allUrls) && streamData.allUrls.length > 0) {
            const candidates = streamData.allUrls.slice(0, 8);
            const checks = await Promise.all(
                candidates.map(async (u) => {
                    if (!u || !u.url) return null;
                    const itemHeaders = u.headers || streamData.headers || {};
                    const r = await isStreamPlayable(u.url, itemHeaders);
                    return r.ok ? { ...u, headers: itemHeaders, type: u.type || r.type } : null;
                })
            );
            streamData.allUrls = checks.filter(Boolean);
            if (streamData.allUrls.length > 0) {
                const matched = streamData.url && streamData.allUrls.find((u) => u.url === streamData.url);
                if (matched) {
                    streamData.type = matched.type;
                    streamData.headers = matched.headers || streamData.headers;
                } else {
                    streamData.url = streamData.allUrls[0].url;
                    streamData.type = streamData.allUrls[0].type;
                    streamData.headers = streamData.allUrls[0].headers || streamData.headers;
                }
            } else {
                streamData.url = null;
            }
        } else if (streamData.url) {
            const r = await isStreamPlayable(streamData.url, streamData.headers || {});
            if (!r.ok) streamData.url = null;
            else streamData.type = r.type;
        }

        if (!streamData.url) return { ok: false, error: 'No playable stream found' };

        return { ok: true, data: streamData };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

app.get('/api/stream', async (req, res) => {
    const { provider, tmdbId } = req.query;
    if (!provider || !tmdbId) {
        return res.status(400).json({ error: 'Missing provider or tmdbId parameter' });
    }
    const s = clean(req.query.season);
    const e = clean(req.query.episode);
    const clientIP = getCleanClientIp(req);
    const result = await memo(
        `stream|${provider}|${tmdbId}|${s || ''}|${e || ''}`,
        STREAM_TTL,
        () => resolveStream(String(provider), String(tmdbId), s, e, clientIP),
        (v) => v.ok
    );
    if (!result.ok) return res.status(404).json({ error: result.error });
    res.set('Cache-Control', 'public, max-age=120');
    res.json({ success: true, provider, stream: result.data });
});

const ANIME_ONLY_KEYS = new Set(['123anime', 'anikoto', 'animeparadise', 'anizone', 'anilight', 'anv', 'kickassanime', 'mynimeku', 'reanime', 'toonix']);

app.get('/api/streams', async (req, res) => {
    const tmdbId = clean(req.query.tmdbId);
    if (!tmdbId) {
        return res.status(400).json({ error: 'Missing tmdbId parameter' });
    }
    const s = clean(req.query.season);
    const e = clean(req.query.episode);
    const clientIP = getCleanClientIp(req);

    let list = sdk.getSources(true);
    if (!s) {
        list = list.filter((src) => !ANIME_ONLY_KEYS.has(src.key) && !src.animeOnly);
    } else {
        list = list.filter((src) => src.key !== 'lmscript');
    }
    const excludedSources = new Set(
        String(req.query.exclude || '')
            .split(',')
            .map((key) => key.trim())
            .filter(Boolean)
    );
    if (excludedSources.size) {
        list = list.filter((src) => !excludedSources.has(src.key));
    }

    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let closed = false;
    req.on('close', () => { closed = true; });

    await Promise.allSettled(
        list.map(async (src) => {
            try {
                const result = await memo(
                    `stream|${src.key}|${tmdbId}|${s || ''}|${e || ''}`,
                    STREAM_TTL,
                    () => resolveStream(String(src.key), String(tmdbId), s, e, clientIP),
                    (v) => v.ok
                );
                if (!closed && result?.ok) {
                    res.write(`event: source\ndata: ${JSON.stringify({ key: src.key, label: src.label || src.key, stream: result.data })}\n\n`);
                }
            } catch { }
        })
    );

    if (!closed) {
        res.write('event: done\ndata: {}\n\n');
        res.end();
    }
});

app.get('/api/subtitles', async (req, res) => {
    const { tmdbId } = req.query;
    if (!tmdbId) return res.json({ subtitles: [] });
    const s = clean(req.query.season);
    const e = clean(req.query.episode);
    try {
        const subtitles = await memo(`subs|${tmdbId}|${s || ''}|${e || ''}`, STREAM_TTL, async () => (await sdk.getSubtitles(String(tmdbId), s, e)) || []);
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ subtitles });
    } catch {
        res.json({ subtitles: [] });
    }
});

app.get('/api/download-sources', (req, res) => {
    try {
        const sources = typeof sdk.getDownloadSources === 'function' ? sdk.getDownloadSources(true) : [];
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ sources });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/downloads', async (req, res) => {
    const { tmdbId } = req.query;
    if (!tmdbId) return res.json({ downloads: [] });
    const s = clean(req.query.season);
    const e = clean(req.query.episode);
    const source = clean(req.query.source);
    const clientIP = getCleanClientIp(req);
    try {
        const allowedKeys = typeof sdk.getDownloadSources === 'function'
            ? new Set(sdk.getDownloadSources(true).map((d) => d.key))
            : null;
        const downloads = await memo(
            `dl|${source || 'all'}|${tmdbId}|${s || ''}|${e || ''}`,
            STREAM_TTL,
            async () => {
                const list = (await sdk.getDownloads(String(tmdbId), s, e, { source, clientIP })) || [];
                return allowedKeys ? list.filter((d) => allowedKeys.has(d.source)) : list;
            },
            (v) => Array.isArray(v) && v.length > 0
        );
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ downloads });
    } catch {
        res.json({ downloads: [] });
    }
});

app.get('/api/download', async (req, res) => {
    const targetUrl = clean(req.query.url);
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
        return res.status(400).send('Invalid url parameter');
    }
    let headers = {};
    if (req.query.headers) {
        try { headers = normHeaders(JSON.parse(req.query.headers)); } catch { }
    }
    const rawName = clean(req.query.filename) || 'video.mp4';
    const safeName = rawName.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 180) || 'video.mp4';
    try {
        const upstream = await fetchUpstream(targetUrl, headers, req.headers.range, 2, 'GET');
        if (!upstream.ok && upstream.status !== 206) {
            upstream.body?.cancel().catch(() => { });
            return res.status(upstream.status).send(`Upstream error: ${upstream.status}`);
        }
        if (!upstream.body) return res.status(upstream.status).end();
        res.set('Content-Disposition', `attachment; filename="${safeName}"`);
        ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
            if (upstream.headers.has(h)) res.set(h, upstream.headers.get(h));
        });
        res.status(upstream.status);
        const reader = upstream.body.getReader();
        res.on('close', () => { reader.cancel().catch(() => { }); });
        while (!res.destroyed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(value)) {
                await new Promise((resolve) => {
                    const finish = () => {
                        res.off('drain', finish);
                        res.off('close', finish);
                        resolve();
                    };
                    res.on('drain', finish);
                    res.on('close', finish);
                });
            }
        }
        if (!res.destroyed) res.end();
    } catch (err) {
        if (!res.headersSent) res.status(502).send(err.message);
        else res.end();
    }
});

function sendBuffer(req, res, buf, ct) {
    res.set('Content-Type', ct);
    res.set('Accept-Ranges', 'bytes');
    if (ct === 'application/vnd.apple.mpegurl') {
        const hasEnd = buf.includes('#EXT-X-ENDLIST') || buf.includes('#EXT-X-STREAM-INF');
        res.set('Cache-Control', hasEnd ? 'public, max-age=120' : 'no-cache');
    } else {
        res.set('Cache-Control', 'public, max-age=600');
    }
    const range = req.headers.range;
    const m = range && /bytes=(\d*)-(\d*)/.exec(range);
    if (m && (m[1] !== '' || m[2] !== '')) {
        let start;
        let end;
        if (m[1] === '') {
            start = Math.max(0, buf.length - parseInt(m[2], 10));
            end = buf.length - 1;
        } else {
            start = parseInt(m[1], 10);
            end = m[2] === '' ? buf.length - 1 : Math.min(parseInt(m[2], 10), buf.length - 1);
        }
        if (start >= buf.length || start > end) {
            res.set('Content-Range', `bytes */${buf.length}`);
            return res.sendStatus(416);
        }
        res.status(206);
        res.set('Content-Range', `bytes ${start}-${end}/${buf.length}`);
        res.set('Content-Length', String(end - start + 1));
        return req.method === 'HEAD' ? res.end() : res.end(buf.subarray(start, end + 1));
    }
    res.status(200);
    res.set('Content-Length', String(buf.length));
    return req.method === 'HEAD' ? res.end() : res.end(buf);
}

async function readAtLeast(reader, n) {
    const chunks = [];
    let total = 0;
    while (total < n) {
        const { done, value } = await reader.read();
        if (done) return { chunks, done: true };
        chunks.push(value);
        total += value.length;
    }
    return { chunks, done: false };
}

async function readRest(reader) {
    const chunks = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
    }
    return chunks;
}

app.all('/api/proxy', (req, res) => {
    let h = {};
    if (req.query.headers) {
        try { h = JSON.parse(req.query.headers); } catch { }
    }
    proxyRequest(req, res, req.query.url, h, req.query.strip === '1' || req.query.tt === '1');
});

app.use('/api/dash', (req, res) => {
    const m = /^\/([^/?]+)([^]*)$/.exec(req.url);
    if (!m) return res.sendStatus(400);
    let t;
    try { t = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return res.sendStatus(400); }
    proxyRequest(req, res, t.u + m[2].replace(/^\//, ''), t.h || {}, !!t.s);
});

app.get('/', (req, res) => {
    if (!req.query.id) {
        return res.status(400).send('Missing id query parameter');
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.use('/css', express.static(path.join(__dirname, 'css'), { index: false, dotfiles: 'deny' }));
app.use('/src', express.static(path.join(__dirname, 'src'), { index: false, dotfiles: 'deny' }));
app.get('/favicon.ico', (req, res, next) => {
    res.sendFile(path.join(__dirname, 'favicon.ico'), (err) => {
        if (err) next(err);
    });
});

async function proxyRequest(req, res, targetUrl, headersIn, stripFlag) {
    if (!targetUrl) return res.status(400).send('Missing url parameter');

    res.set({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);

    const customHeaders = normHeaders(headersIn);
    const isStrip = stripFlag || STRIP_RE.test(targetUrl);
    const key = cacheKey(targetUrl, customHeaders, isStrip);

    try {
        const cached = byteGet(key);
        if (cached) {
            if (cached.prefetch) {
                const list = cached.prefetch;
                cached.prefetch = null;
                setImmediate(() => list.forEach((tg) => fetchProcessed(tg.url, customHeaders, tg.st, tg.depth)));
            }
            return sendBuffer(req, res, cached.buf, cached.ct);
        }

        if (processing.has(key)) {
            const out = await processing.get(key);
            if (out) return sendBuffer(req, res, out.buf, out.ct);
        }

        if (req.method === 'HEAD') {
            const r = await fetchUpstream(targetUrl, customHeaders, undefined, 2, 'HEAD');
            ['content-type', 'content-length', 'accept-ranges'].forEach((h) => { if (r.headers.has(h)) res.set(h, r.headers.get(h)); });
            return res.status(r.ok ? 200 : r.status).end();
        }

        const upstream = await fetchUpstream(targetUrl, customHeaders, req.headers.range);

        if (!upstream.ok && upstream.status !== 206) {
            upstream.body?.cancel().catch(() => { });
            return res.status(upstream.status).send(`Upstream error: ${upstream.status}`);
        }
        if (!upstream.body) return res.status(upstream.status).end();

        const ct = (upstream.headers.get('content-type') || '').toLowerCase();
        const cl = parseInt(upstream.headers.get('content-length') || '', 10);
        const hasCl = Number.isFinite(cl);
        const reader = upstream.body.getReader();
        res.on('close', () => { reader.cancel().catch(() => { }); });

        const first = await readAtLeast(reader, 4096);
        const head = Buffer.concat(first.chunks);
        const baseUrl = upstream.url || targetUrl;

        const isPlaylist = upstream.status === 200 && head.subarray(0, 4096).indexOf('#EXTM3U') >= 0;
        if (isPlaylist) {
            const rest = first.done ? [] : await readRest(reader);
            const out = storeProcessed(Buffer.concat([head, ...rest]), ct, baseUrl, customHeaders, isStrip, key, 0);
            return sendBuffer(req, res, out.buf, out.ct);
        }

        const videoLike = /^(video|audio)\//.test(ct) && !isStrip;
        const looksMp4 = head.subarray(0, 16).indexOf('ftyp') >= 0;
        const bufferable = upstream.status === 200 && !req.headers.range && (isStrip || !videoLike) && (hasCl ? cl <= BYTE_ENTRY_MAX : !looksMp4);
        if (bufferable) {
            const rest = first.done ? [] : await readRest(reader);
            const out = storeProcessed(Buffer.concat([head, ...rest]), ct, baseUrl, customHeaders, isStrip, key, 0);
            return sendBuffer(req, res, out.buf, out.ct);
        }

        ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
            if (upstream.headers.has(h)) res.set(h, upstream.headers.get(h));
        });
        res.status(upstream.status);

        const cacheable = upstream.status === 200 && !req.headers.range && hasCl && cl <= BYTE_ENTRY_MAX;
        const acc = cacheable ? [] : null;
        const write = (chunk) => {
            if (res.write(chunk)) return Promise.resolve();
            return new Promise((resolve) => {
                const finish = () => {
                    res.off('drain', finish);
                    res.off('close', finish);
                    resolve();
                };
                res.on('drain', finish);
                res.on('close', finish);
            });
        };

        for (const c of first.chunks) {
            if (acc) acc.push(c);
            await write(c);
        }
        if (!first.done) {
            while (!res.destroyed) {
                const { done, value } = await reader.read();
                if (done) break;
                if (acc) acc.push(value);
                await write(value);
            }
        }
        if (res.destroyed) return;
        res.end();
        if (acc) {
            const buf = Buffer.concat(acc);
            if (buf.length === cl) byteSet(key, buf, ct || 'application/octet-stream', SEG_TTL);
        }
    } catch (err) {
        if (!res.headersSent) res.status(502).send(err.message);
        else res.end();
    }
}

export default app;

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Ascida player running on port ${PORT}`);
    });
}