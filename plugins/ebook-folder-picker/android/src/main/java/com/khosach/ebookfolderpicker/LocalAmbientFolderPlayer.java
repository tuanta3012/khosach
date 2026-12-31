package com.khosach.ebookfolderpicker;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.util.Log;
import androidx.documentfile.provider.DocumentFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Plays shuffled audio files (MP3, M4A, WAV, AAC, FLAC, OGG, OPUS, etc.) from a user-selected
 * Android SAF folder URI while obeying the exact same volume ducking, pause swell, fade, and
 * audio focus scaling controls as the built-in synth AmbientBedEngine.
 */
final class LocalAmbientFolderPlayer {
    private static final String TAG = "LocalAmbientPlayer";
    private static final int MAX_TRACKS = 2000;
    private static final int MAX_CONSECUTIVE_ERRORS = 8;
    private static final long RAMP_TICK_MS = 40L;

    static final Set<String> SUPPORTED_AUDIO_EXTENSIONS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "mp3", "m4a", "wav", "aac", "flac", "ogg", "opus", "wma", "webm", "m4b", "3gp", "amr"
        ))
    );

    private static final String SHUFFLE_PREFS_NAME = "khosach_ambient_shuffle_v1";
    private static final String SHUFFLE_STATE_KEY = "folders_json";
    private static final Object SHUFFLE_PREFS_LOCK = new Object();
    private static final int MAX_PERSISTED_FOLDERS = 6;
    private static final int MAX_RECENT_HISTORY = 100;

    static final class AudioFileEntry {
        final String name;
        final Uri uri;
        final long sizeBytes;
        final long lastModifiedMs;
        final String trackId;

        AudioFileEntry(String name, Uri uri, long sizeBytes, long lastModifiedMs) {
            this.name = name;
            this.uri = uri;
            this.sizeBytes = sizeBytes;
            this.lastModifiedMs = lastModifiedMs;
            String identity = uri != null ? uri.toString() : ((name != null ? name : "") + "|" + sizeBytes);
            this.trackId = computeStableHashId(identity, 20);
        }
    }

    private static final class PersistedShuffleState {
        final List<String> remainingIds;
        final List<String> recentIds;
        final String lastPlayedId;

        PersistedShuffleState(List<String> remainingIds, List<String> recentIds, String lastPlayedId) {
            this.remainingIds = remainingIds;
            this.recentIds = recentIds;
            this.lastPlayedId = lastPlayedId != null ? lastPlayedId : "";
        }
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService scanExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "KhoSach-LocalAmbientScan");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService analysisExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "KhoSach-LocalAmbientLoudness");
        t.setDaemon(true);
        t.setPriority(Math.max(Thread.MIN_PRIORITY, Thread.NORM_PRIORITY - 2));
        return t;
    });
    private final LocalAmbientLoudnessAnalyzer loudnessAnalyzer = new LocalAmbientLoudnessAnalyzer();
    private final SecureRandom random = new SecureRandom();
    private AtomicBoolean currentAnalysisCancel = new AtomicBoolean(false);

    interface EmptyFolderListener {
        void onEmptyFolder(String folderUri);
    }

    private volatile Context appContext = null;
    private volatile EmptyFolderListener emptyFolderListener = null;
    private boolean released = false;
    private boolean activeMode = false;
    private boolean enabled = false;
    private String phase = "idle";
    private float speakingVolume = 0.07f;
    private float pauseVolume = 0.20f;
    private int crossfadeMs = 1400;
    private float externalFocusScale = 1.0f;

    private volatile String scannedFolderUri = "";
    private String scanningFolderUri = "";
    private boolean scanInFlight = false;
    private int scanGeneration = 0;
    private volatile List<AudioFileEntry> tracks = Collections.emptyList();
    private final Map<String, AudioFileEntry> trackById = new HashMap<>();
    private final ArrayDeque<String> playQueue = new ArrayDeque<>();
    private final List<String> recentHistory = new ArrayList<>();
    private String lastPlayedTrackId = "";
    private String activeTrackId = "";
    private boolean activeTrackCommitted = false;
    private int consecutiveErrors = 0;

    private MediaPlayer mediaPlayer = null;
    private boolean playerPrepared = false;
    private boolean playerPreparing = false;
    private int playbackGeneration = 0;
    private float currentGain = 0.0f;
    private float currentTrackGain = LocalAmbientLoudnessAnalyzer.DEFAULT_INITIAL_TRACK_GAIN;
    private float targetTrackGain = LocalAmbientLoudnessAnalyzer.DEFAULT_INITIAL_TRACK_GAIN;
    private float lastAppliedPlayerVolume = -1.0f;
    private boolean rampScheduled = false;

    private final Runnable rampRunnable = new Runnable() {
        @Override
        public void run() {
            rampScheduled = false;
            if (released) {
                releasePlayerOnMain();
                return;
            }
            float target = computeTargetGain();
            float stepPerTick = computeGainStepPerTick(target);
            float diff = target - currentGain;
            if (Math.abs(diff) <= stepPerTick) {
                currentGain = target;
            } else {
                currentGain += (diff > 0.0f ? stepPerTick : -stepPerTick);
            }

            float trackSpan = Math.max(0.15f, Math.max(targetTrackGain, currentTrackGain));
            float trackStep = Math.max(0.003f, trackSpan * ((float) RAMP_TICK_MS / 650.0f));
            float trackDiff = targetTrackGain - currentTrackGain;
            if (Math.abs(trackDiff) <= trackStep) {
                currentTrackGain = targetTrackGain;
            } else {
                currentTrackGain += (trackDiff > 0.0f ? trackStep : -trackStep);
            }

            applyGainToPlayer(currentGain);

            boolean shouldAudible = shouldBeAudible();
            if (!shouldAudible && currentGain <= 0.0005f) {
                pauseOrReleaseWhenSilent();
                return;
            }
            if (Math.abs(target - currentGain) > 0.0005f || Math.abs(targetTrackGain - currentTrackGain) > 0.002f) {
                scheduleRampTick();
            }
        }
    };

    void setContext(Context context) {
        if (context != null) {
            this.appContext = context.getApplicationContext();
        }
    }

    void setEmptyFolderListener(EmptyFolderListener listener) {
        this.emptyFolderListener = listener;
    }

    boolean hasPlayableTracks(String folderUri) {
        String clean = folderUri != null ? folderUri.trim() : "";
        if (clean.isEmpty()) return false;
        String scanned = scannedFolderUri;
        List<AudioFileEntry> currentTracks = tracks;
        if (!clean.equals(scanned)) {
            return true; // Optimistically allow until async scan confirms
        }
        if (scanInFlight && clean.equals(scanningFolderUri)) {
            return true;
        }
        return !currentTracks.isEmpty();
    }

    void updateConfig(
        boolean enabled,
        boolean useLocalFolder,
        String folderUri,
        float speakingVolume,
        float pauseVolume,
        int crossfadeMs,
        String phase,
        float externalFocusScale
    ) {
        final String cleanUri = folderUri != null ? folderUri.trim() : "";
        final String cleanPhase = phase != null ? phase.trim() : "idle";
        mainHandler.post(() -> {
            if (released) return;
            this.enabled = enabled;
            this.activeMode = useLocalFolder && !cleanUri.isEmpty();
            this.speakingVolume = clamp(speakingVolume, 0.0f, 0.55f);
            this.pauseVolume = clamp(pauseVolume, 0.0f, 0.75f);
            this.crossfadeMs = Math.max(300, Math.min(3500, crossfadeMs));
            this.phase = cleanPhase;
            this.externalFocusScale = clamp(externalFocusScale, 0.0f, 1.0f);

            if (!this.activeMode) {
                scheduleRampTick();
                return;
            }

            if (!cleanUri.equals(scannedFolderUri)) {
                scannedFolderUri = cleanUri;
                tracks = Collections.emptyList();
                trackById.clear();
                playQueue.clear();
                recentHistory.clear();
                lastPlayedTrackId = "";
                activeTrackId = "";
                activeTrackCommitted = false;
                consecutiveErrors = 0;
                releasePlayerOnMain();
                startFolderScan(cleanUri);
                return;
            }

            if (shouldBeAudible()) {
                ensurePlayingOnMain();
            }
            scheduleRampTick();
        });
    }

    void forceRescanUri(String folderUri) {
        final String cleanUri = folderUri != null ? folderUri.trim() : "";
        if (cleanUri.isEmpty()) return;
        mainHandler.post(() -> {
            if (released) return;
            if (cleanUri.equals(scannedFolderUri)) {
                scannedFolderUri = "";
                tracks = Collections.emptyList();
                trackById.clear();
                playQueue.clear();
                recentHistory.clear();
                lastPlayedTrackId = "";
                activeTrackId = "";
                activeTrackCommitted = false;
                consecutiveErrors = 0;
                releasePlayerOnMain();
            }
            if (activeMode) {
                scannedFolderUri = cleanUri;
                startFolderScan(cleanUri);
            }
        });
    }

    void setPhase(String phase) {
        final String cleanPhase = phase != null ? phase.trim() : "idle";
        mainHandler.post(() -> {
            if (released) return;
            this.phase = cleanPhase;
            if (shouldBeAudible()) {
                ensurePlayingOnMain();
            }
            scheduleRampTick();
        });
    }

    void setAudioFocusScale(float scale) {
        final float clamped = clamp(scale, 0.0f, 1.0f);
        mainHandler.post(() -> {
            if (released) return;
            this.externalFocusScale = clamped;
            scheduleRampTick();
        });
    }

    void skipToNextTrack() {
        mainHandler.post(() -> {
            if (released || !activeMode || tracks.isEmpty()) return;
            consecutiveErrors = 0;
            commitActiveTrackOnMain(true);
            activeTrackId = "";
            activeTrackCommitted = false;
            startCurrentTrackOnMain(true);
        });
    }

    void resetToIdle() {
        mainHandler.post(() -> {
            phase = "idle";
            currentGain = 0.0f;
            activeTrackId = "";
            activeTrackCommitted = false;
            if (rampScheduled) {
                mainHandler.removeCallbacks(rampRunnable);
                rampScheduled = false;
            }
            releasePlayerOnMain();
        });
    }

    void stopImmediately() {
        mainHandler.post(() -> {
            released = true;
            enabled = false;
            activeMode = false;
            phase = "idle";
            currentGain = 0.0f;
            scanGeneration += 1;
            cancelActiveAnalysis();
            if (rampScheduled) {
                mainHandler.removeCallbacks(rampRunnable);
                rampScheduled = false;
            }
            releasePlayerOnMain();
        });
        scanExecutor.shutdownNow();
        analysisExecutor.shutdownNow();
    }

    private boolean shouldBeAudible() {
        return enabled && activeMode && ("playing".equals(phase) || "loading".equals(phase) || "between".equals(phase));
    }

    private float computeTargetGain() {
        if (!shouldBeAudible()) {
            return 0.0f;
        }
        float base = ("loading".equals(phase) || "between".equals(phase)) ? pauseVolume : speakingVolume;
        return base * externalFocusScale;
    }

    private float computeGainStepPerTick(float target) {
        float durationMs;
        if (target <= 0.0001f) {
            durationMs = 680.0f;
        } else if (currentGain <= 0.001f) {
            durationMs = Math.max(450.0f, (float) crossfadeMs);
        } else if (target > currentGain) {
            durationMs = 550.0f;
        } else {
            durationMs = 420.0f;
        }
        float span = Math.max(0.05f, Math.max(target, currentGain));
        return Math.max(0.002f, span * ((float) RAMP_TICK_MS / durationMs));
    }

    private void scheduleRampTick() {
        if (rampScheduled || released) return;
        rampScheduled = true;
        mainHandler.postDelayed(rampRunnable, RAMP_TICK_MS);
    }

    private void startFolderScan(String folderUriString) {
        final Context ctx = appContext;
        if (ctx == null || (scanInFlight && folderUriString.equals(scanningFolderUri))) {
            return;
        }
        final int gen = ++scanGeneration;
        scanInFlight = true;
        scanningFolderUri = folderUriString;
        scanExecutor.execute(() -> {
            loudnessAnalyzer.ensureCacheLoaded(ctx);
            List<AudioFileEntry> found = scanAudioFilesInTree(ctx, folderUriString, MAX_TRACKS);
            PersistedShuffleState savedState = readPersistedFolderState(ctx, folderUriString);
            PersistedShuffleState reconciled = reconcileShuffleState(found, savedState, random);
            if (!found.isEmpty()) {
                writePersistedFolderState(ctx, folderUriString, reconciled);
            }
            mainHandler.post(() -> {
                if (released || gen != scanGeneration) return;
                scanInFlight = false;
                scanningFolderUri = "";
                if (!folderUriString.equals(scannedFolderUri)) return;
                tracks = found;
                trackById.clear();
                for (AudioFileEntry entry : found) {
                    if (!trackById.containsKey(entry.trackId)) {
                        trackById.put(entry.trackId, entry);
                    }
                }
                playQueue.clear();
                playQueue.addAll(reconciled.remainingIds);
                recentHistory.clear();
                recentHistory.addAll(reconciled.recentIds);
                lastPlayedTrackId = reconciled.lastPlayedId;
                activeTrackId = "";
                activeTrackCommitted = false;
                if (found.isEmpty()) {
                    Log.w(TAG, "No playable audio files found in folder: " + folderUriString);
                    EmptyFolderListener cb = emptyFolderListener;
                    if (cb != null) {
                        cb.onEmptyFolder(folderUriString);
                    }
                    return;
                }
                if (shouldBeAudible()) {
                    ensurePlayingOnMain();
                    scheduleRampTick();
                }
            });
        });
    }

    private void ensurePlayingOnMain() {
        if (tracks.isEmpty()) {
            if (!scanInFlight && !scannedFolderUri.isEmpty()) {
                startFolderScan(scannedFolderUri);
            }
            return;
        }
        if (mediaPlayer != null) {
            if (playerPrepared) {
                try {
                    if (!mediaPlayer.isPlaying()) {
                        mediaPlayer.start();
                        commitActiveTrackOnMain(true);
                    }
                    applyGainToPlayer(currentGain);
                } catch (Exception error) {
                    Log.w(TAG, "Failed to resume local ambient player", error);
                    startCurrentTrackOnMain(false);
                }
            }
            return;
        }
        startCurrentTrackOnMain(false);
    }

    private void startCurrentTrackOnMain(boolean restartFade) {
        if (released || tracks.isEmpty()) return;
        final Context ctx = appContext;
        if (ctx == null) return;
        AudioFileEntry entry = dequeueNextPlayableEntryOnMain();
        if (entry == null) return;
        activeTrackId = entry.trackId;
        activeTrackCommitted = false;
        releasePlayerOnMain();
        cancelActiveAnalysis();
        if (restartFade) {
            currentGain = 0.0f;
        }
        final String cacheKey = LocalAmbientLoudnessAnalyzer.buildCacheKey(
            entry.uri.toString(),
            entry.sizeBytes,
            entry.lastModifiedMs
        );
        LocalAmbientLoudnessAnalyzer.LoudnessProfile cached = loudnessAnalyzer.getCached(ctx, cacheKey);
        float initialTrackGain = cached != null
            ? cached.gainFactor
            : LocalAmbientLoudnessAnalyzer.DEFAULT_INITIAL_TRACK_GAIN;
        currentTrackGain = initialTrackGain;
        targetTrackGain = initialTrackGain;

        final int playGen = ++playbackGeneration;
        try {
            MediaPlayer player = new MediaPlayer();
            player.setAudioAttributes(
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            );
            if ("file".equalsIgnoreCase(entry.uri.getScheme()) && entry.uri.getPath() != null) {
                player.setDataSource(entry.uri.getPath());
            } else {
                player.setDataSource(ctx, entry.uri);
            }
            player.setVolume(0.0f, 0.0f);
            player.setOnPreparedListener(mp -> {
                if (released || playGen != playbackGeneration || mp != mediaPlayer) {
                    releaseQuietly(mp);
                    return;
                }
                playerPreparing = false;
                playerPrepared = true;
                consecutiveErrors = 0;
                lastAppliedPlayerVolume = -1.0f;
                if (shouldBeAudible()) {
                    try {
                        applyGainToPlayer(currentGain);
                        mp.start();
                        commitActiveTrackOnMain(true);
                    } catch (Exception error) {
                        Log.w(TAG, "Unable to start prepared ambient track: " + entry.name, error);
                        handleTrackFailureOnMain();
                        return;
                    }
                    scheduleRampTick();
                }
            });
            player.setOnCompletionListener(mp -> {
                if (released || playGen != playbackGeneration || mp != mediaPlayer) return;
                consecutiveErrors = 0;
                commitActiveTrackOnMain(true);
                activeTrackId = "";
                activeTrackCommitted = false;
                if (shouldBeAudible()) {
                    startCurrentTrackOnMain(false);
                } else {
                    releasePlayerOnMain();
                }
            });
            player.setOnErrorListener((mp, what, extra) -> {
                if (released || playGen != playbackGeneration || mp != mediaPlayer) return true;
                Log.w(TAG, "Error playing ambient track " + entry.name + " what=" + what + " extra=" + extra);
                handleTrackFailureOnMain();
                return true;
            });
            mediaPlayer = player;
            playerPreparing = true;
            playerPrepared = false;
            player.prepareAsync();
            if (cached == null) {
                startBackgroundTrackAnalysis(ctx, entry, cacheKey, playGen);
            }
        } catch (Exception error) {
            Log.w(TAG, "Could not open ambient track: " + entry.name, error);
            handleTrackFailureOnMain();
        }
    }

    private void cancelActiveAnalysis() {
        currentAnalysisCancel.set(true);
        currentAnalysisCancel = new AtomicBoolean(false);
    }

    private void startBackgroundTrackAnalysis(Context ctx, AudioFileEntry entry, String cacheKey, int playGen) {
        final AtomicBoolean cancelToken = currentAnalysisCancel;
        // Delay slightly so MediaPlayer fills its initial playback buffer with zero codec/I/O contention
        mainHandler.postDelayed(() -> {
            if (released || playGen != playbackGeneration || cancelToken.get()) return;
            try {
                analysisExecutor.execute(() -> {
                    if (released || cancelToken.get()) return;
                    LocalAmbientLoudnessAnalyzer.LoudnessProfile profile =
                        loudnessAnalyzer.analyzeAndCacheTrack(ctx, entry.uri, cacheKey, false, cancelToken);
                    if (profile == null || cancelToken.get()) return;
                    mainHandler.post(() -> {
                        if (released || playGen != playbackGeneration || cancelToken.get()) return;
                        targetTrackGain = profile.gainFactor;
                        scheduleRampTick();
                    });
                });
            } catch (Exception ignored) {
            }
        }, 700L);
    }

    private void handleTrackFailureOnMain() {
        releasePlayerOnMain();
        commitActiveTrackOnMain(false);
        activeTrackId = "";
        activeTrackCommitted = false;
        consecutiveErrors += 1;
        if (tracks.isEmpty() || consecutiveErrors >= Math.min(MAX_CONSECUTIVE_ERRORS, tracks.size())) {
            Log.w(TAG, "Too many consecutive errors; stopping local ambient loop.");
            return;
        }
        if (shouldBeAudible()) {
            mainHandler.postDelayed(() -> {
                if (!released && shouldBeAudible()) {
                    startCurrentTrackOnMain(false);
                }
            }, 250L);
        }
    }

    private AudioFileEntry dequeueNextPlayableEntryOnMain() {
        if (tracks.isEmpty()) return null;
        int guard = tracks.size() + 4;
        while (guard-- > 0) {
            if (playQueue.isEmpty()) {
                refillPlayQueueOnMain();
                if (playQueue.isEmpty()) return null;
            }
            String headId = playQueue.peekFirst();
            AudioFileEntry entry = headId != null ? trackById.get(headId) : null;
            if (entry != null) {
                return entry;
            }
            playQueue.pollFirst();
        }
        return tracks.isEmpty() ? null : tracks.get(0);
    }

    private void commitActiveTrackOnMain(boolean recordInHistory) {
        if (activeTrackCommitted || tracks.isEmpty()) return;
        String targetId = !activeTrackId.isEmpty() ? activeTrackId : playQueue.peekFirst();
        if (targetId != null && !targetId.isEmpty()) {
            if (targetId.equals(playQueue.peekFirst())) {
                playQueue.pollFirst();
            } else {
                playQueue.remove(targetId);
            }
            if (recordInHistory) {
                appendRecentHistory(recentHistory, targetId, MAX_RECENT_HISTORY);
                lastPlayedTrackId = targetId;
            }
        }
        activeTrackCommitted = true;
        if (playQueue.isEmpty()) {
            refillPlayQueueOnMain();
        }
        persistShuffleStateAsync();
    }

    private void refillPlayQueueOnMain() {
        if (tracks.isEmpty()) return;
        List<String> allIds = new ArrayList<>(tracks.size());
        for (AudioFileEntry entry : tracks) {
            allIds.add(entry.trackId);
        }
        List<String> nextOrder = buildDeepShuffleOrder(allIds, recentHistory, lastPlayedTrackId, random);
        playQueue.clear();
        playQueue.addAll(nextOrder);
    }

    private void persistShuffleStateAsync() {
        Context ctx = appContext;
        String folderUri = scannedFolderUri;
        if (ctx == null || folderUri == null || folderUri.isEmpty()) return;
        PersistedShuffleState snapshot = new PersistedShuffleState(
            new ArrayList<>(playQueue),
            new ArrayList<>(recentHistory),
            lastPlayedTrackId
        );
        writePersistedFolderState(ctx, folderUri, snapshot);
    }

    static int computeRecentAvoidCount(int totalTracks) {
        if (totalTracks <= 1) return 0;
        if (totalTracks == 2) return 1;
        return Math.min(Math.max(1, totalTracks / 3), 25);
    }

    static List<String> buildDeepShuffleOrder(
        List<String> trackIds,
        List<String> recentIds,
        String lastPlayedId,
        SecureRandom rng
    ) {
        List<String> uniqueIds = new ArrayList<>(trackIds.size());
        Set<String> validSet = new HashSet<>(trackIds.size());
        for (String id : trackIds) {
            if (id != null && !id.isEmpty() && validSet.add(id)) {
                uniqueIds.add(id);
            }
        }
        int count = uniqueIds.size();
        if (count == 0) return Collections.emptyList();
        if (count == 1) return uniqueIds;

        List<String> cleanRecent = new ArrayList<>();
        if (recentIds != null) {
            for (String id : recentIds) {
                if (id != null && validSet.contains(id)) {
                    cleanRecent.add(id);
                }
            }
        }
        String effectiveLastId = (lastPlayedId != null && validSet.contains(lastPlayedId))
            ? lastPlayedId
            : (cleanRecent.isEmpty() ? "" : cleanRecent.get(cleanRecent.size() - 1));

        if (count == 2) {
            if (!effectiveLastId.isEmpty()) {
                return uniqueIds.get(0).equals(effectiveLastId)
                    ? Arrays.asList(uniqueIds.get(1), uniqueIds.get(0))
                    : Arrays.asList(uniqueIds.get(0), uniqueIds.get(1));
            }
            Collections.shuffle(uniqueIds, rng);
            return uniqueIds;
        }

        int avoidLimit = computeRecentAvoidCount(count);
        Set<String> avoidSet = new HashSet<>(avoidLimit);
        for (int i = cleanRecent.size() - 1; i >= 0 && avoidSet.size() < avoidLimit; i -= 1) {
            avoidSet.add(cleanRecent.get(i));
        }

        List<String> freshIds = new ArrayList<>(count);
        List<String> cooldownIds = new ArrayList<>(avoidSet.size());
        for (String id : uniqueIds) {
            if (avoidSet.contains(id)) {
                cooldownIds.add(id);
            } else {
                freshIds.add(id);
            }
        }

        if (freshIds.isEmpty()) {
            List<String> fallback = new ArrayList<>(uniqueIds);
            Collections.shuffle(fallback, rng);
            if (!effectiveLastId.isEmpty() && fallback.get(0).equals(effectiveLastId)) {
                int swapIdx = 1 + rng.nextInt(count - 1);
                Collections.swap(fallback, 0, swapIdx);
            }
            return fallback;
        }

        Collections.shuffle(freshIds, rng);
        int frontSafeCount = Math.min(freshIds.size(), Math.max(avoidLimit, (count + 1) / 2));
        List<String> result = new ArrayList<>(count);
        result.addAll(freshIds.subList(0, frontSafeCount));

        List<String> backPool = new ArrayList<>(count - frontSafeCount);
        backPool.addAll(freshIds.subList(frontSafeCount, freshIds.size()));
        backPool.addAll(cooldownIds);
        Collections.shuffle(backPool, rng);
        result.addAll(backPool);

        if (!effectiveLastId.isEmpty() && result.get(0).equals(effectiveLastId) && result.size() >= 2) {
            int swapIdx = 1 + rng.nextInt(result.size() - 1);
            Collections.swap(result, 0, swapIdx);
        }
        return result;
    }

    private static PersistedShuffleState reconcileShuffleState(
        List<AudioFileEntry> found,
        PersistedShuffleState saved,
        SecureRandom rng
    ) {
        if (found == null || found.isEmpty()) {
            return new PersistedShuffleState(Collections.emptyList(), Collections.emptyList(), "");
        }
        List<String> uniqueTrackIds = new ArrayList<>(found.size());
        Set<String> validSet = new HashSet<>(found.size());
        for (AudioFileEntry entry : found) {
            if (validSet.add(entry.trackId)) {
                uniqueTrackIds.add(entry.trackId);
            }
        }

        List<String> recentIds = new ArrayList<>();
        Set<String> recentSet = new LinkedHashSet<>();
        if (saved != null && saved.recentIds != null) {
            for (String id : saved.recentIds) {
                if (id != null && validSet.contains(id) && recentSet.add(id)) {
                    recentIds.add(id);
                }
            }
        }
        if (recentIds.size() > MAX_RECENT_HISTORY) {
            recentIds = new ArrayList<>(recentIds.subList(recentIds.size() - MAX_RECENT_HISTORY, recentIds.size()));
        }

        String lastPlayedId = (saved != null && saved.lastPlayedId != null && validSet.contains(saved.lastPlayedId))
            ? saved.lastPlayedId
            : (recentIds.isEmpty() ? "" : recentIds.get(recentIds.size() - 1));
        if (!lastPlayedId.isEmpty() && (recentIds.isEmpty() || !recentIds.get(recentIds.size() - 1).equals(lastPlayedId))) {
            appendRecentHistory(recentIds, lastPlayedId, MAX_RECENT_HISTORY);
        }

        List<String> remainingIds = new ArrayList<>();
        Set<String> remainingSet = new HashSet<>();
        if (saved != null && saved.remainingIds != null) {
            for (String id : saved.remainingIds) {
                if (id != null && validSet.contains(id) && remainingSet.add(id)) {
                    remainingIds.add(id);
                }
            }
        }

        if (!remainingIds.isEmpty()) {
            List<String> newIds = new ArrayList<>();
            Set<String> recentLookup = new HashSet<>(recentIds);
            for (String id : uniqueTrackIds) {
                if (!remainingSet.contains(id) && !recentLookup.contains(id)) {
                    newIds.add(id);
                }
            }
            Collections.shuffle(newIds, rng);
            for (String newId : newIds) {
                int insertAt = rng.nextInt(remainingIds.size() + 1);
                remainingIds.add(insertAt, newId);
            }
            if (!lastPlayedId.isEmpty() && remainingIds.size() >= 2 && remainingIds.get(0).equals(lastPlayedId)) {
                int swapIdx = 1 + rng.nextInt(remainingIds.size() - 1);
                Collections.swap(remainingIds, 0, swapIdx);
            }
            return new PersistedShuffleState(remainingIds, recentIds, lastPlayedId);
        }

        List<String> nextDeck = buildDeepShuffleOrder(uniqueTrackIds, recentIds, lastPlayedId, rng);
        return new PersistedShuffleState(nextDeck, recentIds, lastPlayedId);
    }

    private static void appendRecentHistory(List<String> history, String trackId, int maxLength) {
        if (trackId == null || trackId.isEmpty()) return;
        history.remove(trackId);
        history.add(trackId);
        while (history.size() > maxLength) {
            history.remove(0);
        }
    }

    private static PersistedShuffleState readPersistedFolderState(Context ctx, String folderUri) {
        if (ctx == null || folderUri == null || folderUri.trim().isEmpty()) return null;
        synchronized (SHUFFLE_PREFS_LOCK) {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(SHUFFLE_PREFS_NAME, Context.MODE_PRIVATE);
                String raw = prefs.getString(SHUFFLE_STATE_KEY, null);
                if (raw == null || raw.isEmpty()) return null;
                JSONObject root = new JSONObject(raw);
                String folderKey = computeStableHashId(folderUri.trim(), 16);
                JSONObject entry = root.optJSONObject(folderKey);
                if (entry == null) return null;
                return new PersistedShuffleState(
                    readJsonStringList(entry.optJSONArray("remaining")),
                    readJsonStringList(entry.optJSONArray("recent")),
                    entry.optString("last", "")
                );
            } catch (Exception error) {
                Log.w(TAG, "Failed to read ambient shuffle state", error);
                return null;
            }
        }
    }

    private static void writePersistedFolderState(Context ctx, String folderUri, PersistedShuffleState state) {
        if (ctx == null || folderUri == null || folderUri.trim().isEmpty() || state == null) return;
        synchronized (SHUFFLE_PREFS_LOCK) {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(SHUFFLE_PREFS_NAME, Context.MODE_PRIVATE);
                String raw = prefs.getString(SHUFFLE_STATE_KEY, null);
                JSONObject root = (raw != null && !raw.isEmpty()) ? new JSONObject(raw) : new JSONObject();
                String folderKey = computeStableHashId(folderUri.trim(), 16);

                JSONObject entry = new JSONObject();
                entry.put("remaining", new JSONArray(state.remainingIds));
                entry.put("recent", new JSONArray(state.recentIds));
                entry.put("last", state.lastPlayedId != null ? state.lastPlayedId : "");
                entry.put("updatedAt", System.currentTimeMillis());
                root.put(folderKey, entry);

                if (root.length() > MAX_PERSISTED_FOLDERS) {
                    List<Map.Entry<String, Long>> folderAges = new ArrayList<>();
                    Iterator<String> keys = root.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        JSONObject obj = root.optJSONObject(key);
                        long ts = obj != null ? obj.optLong("updatedAt", 0L) : 0L;
                        folderAges.add(new java.util.AbstractMap.SimpleEntry<>(key, ts));
                    }
                    Collections.sort(folderAges, (a, b) -> Long.compare(a.getValue(), b.getValue()));
                    int toRemove = folderAges.size() - MAX_PERSISTED_FOLDERS;
                    for (int i = 0; i < toRemove; i += 1) {
                        root.remove(folderAges.get(i).getKey());
                    }
                }
                prefs.edit().putString(SHUFFLE_STATE_KEY, root.toString()).apply();
            } catch (Exception error) {
                Log.w(TAG, "Failed to save ambient shuffle state", error);
            }
        }
    }

    private static List<String> readJsonStringList(JSONArray arr) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<String> list = new ArrayList<>(arr.length());
        for (int i = 0; i < arr.length(); i += 1) {
            String val = arr.optString(i, "");
            if (!val.isEmpty()) {
                list.add(val);
            }
        }
        return list;
    }

    private static String computeStableHashId(String input, int hexChars) {
        String safeInput = input != null ? input : "";
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(safeInput.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(hexChars);
            for (int i = 0; i < bytes.length && sb.length() < hexChars; i += 1) {
                int v = bytes[i] & 0xFF;
                if (v < 0x10) sb.append('0');
                sb.append(Integer.toHexString(v));
            }
            return sb.length() > hexChars ? sb.substring(0, hexChars) : sb.toString();
        } catch (Exception ignored) {
            long h = 0xcbf29ce484222325L;
            for (int i = 0; i < safeInput.length(); i += 1) {
                h ^= safeInput.charAt(i);
                h *= 0x100000001b3L;
            }
            return Long.toHexString(h);
        }
    }

    /**
     * Pure scalar MediaPlayer volume control without attaching DynamicsProcessing or
     * LoudnessEnhancer effects onto the session (prevents FFT artifacts, vendor HAL
     * crackling/distortion, and Binder IPC zipper noise).
     */
    private void applyGainToPlayer(float duckGain) {
        MediaPlayer mp = mediaPlayer;
        if (mp == null || !playerPrepared) return;
        float safeDuck = clamp(duckGain, 0.0f, 1.0f);
        float safeTrack = clamp(
            currentTrackGain,
            LocalAmbientLoudnessAnalyzer.MIN_TRACK_GAIN,
            LocalAmbientLoudnessAnalyzer.MAX_TRACK_GAIN
        );
        float nextVolume = clamp(safeDuck * safeTrack, 0.0f, LocalAmbientLoudnessAnalyzer.MAX_PLAYER_VOLUME);
        if (Math.abs(nextVolume - lastAppliedPlayerVolume) <= 0.0008f) {
            return;
        }
        lastAppliedPlayerVolume = nextVolume;
        try {
            mp.setVolume(nextVolume, nextVolume);
        } catch (Exception ignored) {
        }
    }

    private void pauseOrReleaseWhenSilent() {
        if (!activeMode || "idle".equals(phase) || !enabled) {
            releasePlayerOnMain();
            return;
        }
        MediaPlayer mp = mediaPlayer;
        if (mp != null && playerPrepared) {
            try {
                if (mp.isPlaying()) {
                    mp.pause();
                }
            } catch (Exception ignored) {
            }
        }
    }

    private void releasePlayerOnMain() {
        playbackGeneration += 1;
        lastAppliedPlayerVolume = -1.0f;
        MediaPlayer mp = mediaPlayer;
        mediaPlayer = null;
        playerPrepared = false;
        playerPreparing = false;
        releaseQuietly(mp);
    }

    private static void releaseQuietly(MediaPlayer mp) {
        if (mp == null) return;
        try {
            mp.reset();
        } catch (Exception ignored) {
        }
        try {
            mp.release();
        } catch (Exception ignored) {
        }
    }

    static List<AudioFileEntry> scanAudioFilesInTree(Context context, String treeUriString, int limit) {
        List<AudioFileEntry> results = new ArrayList<>();
        if (context == null || treeUriString == null || treeUriString.trim().isEmpty()) {
            return results;
        }
        if (DefaultAmbientPackManager.isDefaultPackUri(treeUriString)) {
            return DefaultAmbientPackManager.scanDefaultPackAudioFiles(context, limit);
        }
        try {
            Uri treeUri = Uri.parse(treeUriString.trim());
            DocumentFile root = DocumentFile.fromTreeUri(context, treeUri);
            if (root == null || !root.isDirectory()) {
                return results;
            }
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            ArrayDeque<String> pendingDirs = new ArrayDeque<>();
            pendingDirs.add(rootDocId);
            String[] projection = new String[] {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
            };

            while (!pendingDirs.isEmpty() && results.size() < limit) {
                String currentDirDocId = pendingDirs.removeFirst();
                Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, currentDirDocId);
                try (Cursor cursor = context.getContentResolver().query(childrenUri, projection, null, null, null)) {
                    if (cursor == null) continue;
                    int idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                    int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                    int mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
                    int sizeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE);
                    int modIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
                    while (cursor.moveToNext() && results.size() < limit) {
                        if (idIdx < 0 || nameIdx < 0) continue;
                        String docId = cursor.getString(idIdx);
                        String displayName = cursor.getString(nameIdx);
                        String mimeType = mimeIdx >= 0 ? cursor.getString(mimeIdx) : null;
                        if (docId == null || displayName == null || displayName.startsWith(".")) {
                            continue;
                        }
                        if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType)) {
                            pendingDirs.addLast(docId);
                            continue;
                        }
                        if (isSupportedAudioFile(displayName, mimeType)) {
                            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                            long sizeBytes = (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) ? cursor.getLong(sizeIdx) : 0L;
                            long lastModifiedMs = (modIdx >= 0 && !cursor.isNull(modIdx)) ? cursor.getLong(modIdx) : 0L;
                            results.add(new AudioFileEntry(displayName, docUri, sizeBytes, lastModifiedMs));
                        }
                    }
                } catch (Exception dirError) {
                    Log.w(TAG, "Error scanning subfolder " + currentDirDocId, dirError);
                }
            }
        } catch (Exception error) {
            Log.w(TAG, "Error scanning audio folder tree", error);
        }
        return results;
    }

    static boolean isSupportedAudioFile(String displayName, String mimeType) {
        if (displayName != null) {
            String lower = displayName.trim().toLowerCase(Locale.ROOT);
            int dot = lower.lastIndexOf('.');
            if (dot >= 0 && dot < lower.length() - 1) {
                String ext = lower.substring(dot + 1);
                if (SUPPORTED_AUDIO_EXTENSIONS.contains(ext)) {
                    return true;
                }
            }
        }
        if (mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("audio/")) {
            return true;
        }
        return false;
    }

    private static float clamp(float val, float min, float max) {
        return Math.min(max, Math.max(min, val));
    }
}
