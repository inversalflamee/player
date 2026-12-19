let queuedProgress = null;
let savePromise = null;
let hasReportedSaveError = false;
let hasReportedSignedOut = false;

async function saveProgress(progress) {
    const client = window.getSupabaseClient?.();
    if (!client) throw new Error('Supabase is unavailable in the player.');

    const { data, error: sessionError } = await client.auth.getSession();
    if (sessionError) throw sessionError;
    const userId = data?.session?.user?.id;
    if (!userId) {
        if (!hasReportedSignedOut) {
            console.warn('Playback progress is local-only because no account is signed in.');
            hasReportedSignedOut = true;
        }
        return null;
    }
    hasReportedSignedOut = false;

    const mediaId = String(progress.id);
    const season = progress.season ?? null;
    const episode = progress.episode ?? null;
    const payload = {
        user_id: userId,
        media_id: mediaId,
        media_type: progress.type,
        season,
        episode,
        title: progress.title || null,
        poster_path: progress.poster_path || null,
        progress_seconds: progress.currentTime || 0,
        duration_seconds: progress.duration || 0,
        last_updated: new Date().toISOString()
    };

    let updateQuery = client
        .from('watch_progress')
        .update({
            title: payload.title,
            poster_path: payload.poster_path,
            progress_seconds: payload.progress_seconds,
            duration_seconds: payload.duration_seconds,
            last_updated: payload.last_updated
        })
        .eq('user_id', userId)
        .eq('media_id', mediaId)
        .eq('media_type', payload.media_type);
    if (season == null && episode == null) {
        updateQuery = updateQuery.is('season', null).is('episode', null);
    } else {
        updateQuery = updateQuery.eq('season', season).eq('episode', episode);
    }
    const { data: updatedRows, error: updateError } = await updateQuery.select('media_id');
    if (updateError) throw updateError;
    if (!updatedRows || updatedRows.length === 0) {
        const { error: insertError } = await client.from('watch_progress').insert(payload);
        if (insertError) throw insertError;
    }

    return true;
}

async function flushQueuedProgress() {
    let saved = true;
    while (queuedProgress) {
        const progress = queuedProgress;
        queuedProgress = null;
        try {
            const result = await saveProgress(progress);
            if (result === true) hasReportedSaveError = false;
            else if (result === null) saved = false;
        } catch (error) {
            saved = false;
            if (!hasReportedSaveError) {
                console.error('Could not sync playback progress to the account.', error);
                hasReportedSaveError = true;
            }
        }
    }
    return saved;
}

export function syncPlaybackProgressToAccount(progress) {
    if (!progress?.id || !Number.isFinite(progress.duration) || progress.duration <= 0) {
        return Promise.resolve(false);
    }

    queuedProgress = progress;
    if (!savePromise) {
        savePromise = flushQueuedProgress().finally(() => {
            savePromise = null;
            if (queuedProgress) syncPlaybackProgressToAccount(queuedProgress);
        });
    }
    return savePromise;
}
