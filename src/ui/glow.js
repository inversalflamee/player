var ambientCanvas = null;
var ambientCtx = null;
var ambientRenderId = null;
var ambientLastTime = 0;
var ambientEnabled = true;
var cachedVideoEl = null;
var listenersBound = false;

function scheduleNextFrame() {
    if (ambientRenderId || !ambientEnabled || document.hidden) return;
    var videoEl = cachedVideoEl || (cachedVideoEl = document.getElementById('v'));
    if (!videoEl || videoEl.paused || videoEl.ended) return;
    ambientRenderId = requestAnimationFrame(renderAmbientFrame);
}

function bindAmbientListeners() {
    if (listenersBound) return;
    var videoEl = cachedVideoEl || (cachedVideoEl = document.getElementById('v'));
    if (!videoEl) return;
    listenersBound = true;
    videoEl.addEventListener('play', scheduleNextFrame);
    videoEl.addEventListener('playing', scheduleNextFrame);
    videoEl.addEventListener('pause', function () {
        if (ambientRenderId) {
            cancelAnimationFrame(ambientRenderId);
            ambientRenderId = null;
        }
    });
    videoEl.addEventListener('ended', function () {
        if (ambientRenderId) {
            cancelAnimationFrame(ambientRenderId);
            ambientRenderId = null;
        }
    });
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            if (ambientRenderId) {
                cancelAnimationFrame(ambientRenderId);
                ambientRenderId = null;
            }
        } else {
            scheduleNextFrame();
        }
    });
}

export function initAmbientGlow() {
    ambientCanvas = document.getElementById('ambient-glow-canvas');
    cachedVideoEl = document.getElementById('v');
    if (!ambientCanvas) return;
    ambientCtx = ambientCanvas.getContext('2d', { willReadFrequently: false });
    ambientCanvas.width = 64;
    ambientCanvas.height = 36;
    bindAmbientListeners();
}

export function renderAmbientFrame(timestamp) {
    ambientRenderId = null;
    if (!ambientEnabled || !ambientCtx || document.hidden) {
        return;
    }
    var videoEl = cachedVideoEl || (cachedVideoEl = document.getElementById('v'));
    if (!videoEl || videoEl.paused || videoEl.ended) {
        return;
    }
    if (videoEl.readyState >= 2 && (!timestamp || timestamp - ambientLastTime > 80)) {
        ambientLastTime = timestamp || 0;
        try {
            ambientCtx.drawImage(videoEl, 0, 0, ambientCanvas.width, ambientCanvas.height);
            ambientCanvas.classList.add('active');
        } catch (e) { }
    }
    ambientRenderId = requestAnimationFrame(renderAmbientFrame);
}

export function startAmbientGlow() {
    if (!ambientCanvas) initAmbientGlow();
    bindAmbientListeners();
    scheduleNextFrame();
}

export function stopAmbientGlow() {
    if (ambientRenderId) cancelAnimationFrame(ambientRenderId);
    ambientRenderId = null;
    if (ambientCanvas) ambientCanvas.classList.remove('active');
}

export function toggleAmbientGlow(enabled) {
    ambientEnabled = enabled;
    if (window.videoState) window.videoState.ambientGlow = enabled;
    if (enabled) {
        startAmbientGlow();
    } else {
        stopAmbientGlow();
    }
}

window.toggleAmbientGlow = toggleAmbientGlow;
