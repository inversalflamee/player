window.__onGCastApiAvailable = function (isAvailable) {
    if (!isAvailable) return;
    try {
        cast.framework.CastContext.getInstance().setOptions({
            receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
            autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
        });
    } catch (_) {}
};

document.getElementById('btn-cast')?.addEventListener('click', async () => {
    try {
        if (!window.cast?.framework || !window.chrome?.cast) {
            await new Promise(resolve => setTimeout(resolve, 1200));
        }
        if (!window.cast?.framework || !window.chrome?.cast) {
            throw new Error('Google Cast is unavailable. Open this page in Chrome or Edge and ensure a Cast device is nearby.');
        }
        const ctx = cast.framework.CastContext.getInstance();
        let session = ctx.getCurrentSession();
        if (!session) {
            await ctx.requestSession();
            session = ctx.getCurrentSession();
        }
        if (!session) {
            throw new Error('No Chromecast device selected or found');
        }

        const v = document.getElementById('v');
        if (!v?.currentSrc) {
            throw new Error('No active media stream to cast');
        }
        let mediaUrl = v.currentSrc;
        if (mediaUrl.startsWith('/')) {
            let castBase = window.location.origin;
            try {
                const info = await fetch('/api/cast-info', { cache: 'no-store' }).then(r => r.ok ? r.json() : null);
                if (info?.baseUrl) castBase = info.baseUrl;
            } catch (_) {}
            mediaUrl = new URL(mediaUrl, castBase).href;
        }
        const isHls = /\.m3u8($|[?])/i.test(mediaUrl) || mediaUrl.includes('/api/proxy') && mediaUrl.includes('m3u8');
        const mediaInfo = new chrome.cast.media.MediaInfo(mediaUrl, isHls ? 'application/vnd.apple.mpegurl' : 'video/mp4');
        const metadata = new chrome.cast.media.GenericMediaMetadata();
        metadata.title = document.title;
        mediaInfo.metadata = metadata;

        const request = new chrome.cast.media.LoadRequest(mediaInfo);
        request.currentTime = v.currentTime;

        await session.loadMedia(request);
        v.pause();
    } catch (e) {
        window.__lastCastError = e;
        if (typeof window.showNotification === 'function') {
            window.showNotification(e.message || 'Casting unavailable', 'error');
        } else {
            const castButton = document.getElementById('btn-cast');
            if (castButton) {
                castButton.setAttribute('title', e.message || 'Casting unavailable');
                castButton.setAttribute('data-tooltip', e.message || 'Casting unavailable');
            }
            console.warn('[casting]', e.message || e);
        }
    }
});