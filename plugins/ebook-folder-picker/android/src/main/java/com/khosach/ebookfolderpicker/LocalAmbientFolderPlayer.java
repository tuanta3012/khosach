package com.khosach.ebookfolderpicker;

import android.content.Context;
import android.database.Cursor;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.audiofx.DynamicsProcessing;
import android.media.audiofx.LoudnessEnhancer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.util.Log;
import androidx.annotation.RequiresApi;
import androidx.documentfile.provider.DocumentFile;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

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

    static final class AudioFileEntry {
        final String name;
        final Uri uri;
        final long sizeBytes;
        final long lastModifiedMs;

        AudioFileEntry(String name, Uri uri, long sizeBytes, long lastModifiedMs) {
            this.name = name;
            this.uri = uri;
            this.sizeBytes = sizeBytes;
            this.lastModifiedMs = lastModifiedMs;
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
    private final Random random = new Random();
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
    private List<Integer> shuffledOrder = new ArrayList<>();
    private int orderPosition = 0;
    private int consecutiveErrors = 0;

    private MediaPlayer mediaPlayer = null;
    private LoudnessEnhancer loudnessEnhancer = null;
    private Object dynamicsProcessing = null;
    private boolean playerPrepared = false;
    private boolean playerPreparing = false;
    private int playbackGeneration = 0;
    private float currentGain = 0.0f;
    private float currentTrackGain = LocalAmbientLoudnessAnalyzer.DEFAULT_INITIAL_TRACK_GAIN;
    private float targetTrackGain = LocalAmbientLoudnessAnalyzer.DEFAULT_INITIAL_TRACK_GAIN;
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
            float trackStep = Math.max(0.004f, trackSpan * ((float) RAMP_TICK_MS / 450.0f));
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
            this.speakingVolume = clamp(speakingVolume, 0.0f, 0.35f);
            this.pauseVolume = clamp(pauseVolume, 0.0f, 0.45f);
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
                shuffledOrder.clear();
                orderPosition = 0;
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
            advanceShuffleIndex();
            startCurrentTrackOnMain(true);
        });
    }

    void resetToIdle() {
        mainHandler.post(() -> {
            phase = "idle";
            currentGain = 0.0f;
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
            mainHandler.post(() -> {
                if (released || gen != scanGeneration) return;
                scanInFlight = false;
                scanningFolderUri = "";
                if (!folderUriString.equals(scannedFolderUri)) return;
                tracks = found;
                rebuildShuffledOrder(-1);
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
        if (shuffledOrder.isEmpty()) {
            rebuildShuffledOrder(-1);
        }
        int trackIndex = shuffledOrder.get(orderPosition % shuffledOrder.size());
        AudioFileEntry entry = tracks.get(trackIndex);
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
            player.setDataSource(ctx, entry.uri);
            player.setVolume(0.0f, 0.0f);
            player.setOnPreparedListener(mp -> {
                if (released || playGen != playbackGeneration || mp != mediaPlayer) {
                    releaseQuietly(mp);
                    return;
                }
                playerPreparing = false;
                playerPrepared = true;
                consecutiveErrors = 0;
                attachAudioEffectsOnMain(mp);
                if (shouldBeAudible()) {
                    try {
                        applyGainToPlayer(currentGain);
                        mp.start();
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
                if (shouldBeAudible()) {
                    advanceShuffleIndex();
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
        final boolean hasDynamicLimiter = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P;
        try {
            analysisExecutor.execute(() -> {
                if (released || cancelToken.get()) return;
                LocalAmbientLoudnessAnalyzer.LoudnessProfile profile =
                    loudnessAnalyzer.analyzeAndCacheTrack(ctx, entry.uri, cacheKey, hasDynamicLimiter, cancelToken);
                if (profile == null || cancelToken.get()) return;
                mainHandler.post(() -> {
                    if (released || playGen != playbackGeneration || cancelToken.get()) return;
                    targetTrackGain = profile.gainFactor;
                    scheduleRampTick();
                });
            });
        } catch (Exception ignored) {
        }
    }

    private void handleTrackFailureOnMain() {
        releasePlayerOnMain();
        consecutiveErrors += 1;
        if (tracks.isEmpty() || consecutiveErrors >= Math.min(MAX_CONSECUTIVE_ERRORS, tracks.size())) {
            Log.w(TAG, "Too many consecutive errors; stopping local ambient loop.");
            return;
        }
        if (shouldBeAudible()) {
            advanceShuffleIndex();
            mainHandler.postDelayed(() -> {
                if (!released && shouldBeAudible()) {
                    startCurrentTrackOnMain(false);
                }
            }, 250L);
        }
    }

    private void advanceShuffleIndex() {
        if (tracks.isEmpty()) return;
        int prevTrackIdx = shuffledOrder.isEmpty() ? -1 : shuffledOrder.get(orderPosition % shuffledOrder.size());
        if (orderPosition + 1 < shuffledOrder.size()) {
            orderPosition += 1;
        } else {
            rebuildShuffledOrder(prevTrackIdx);
        }
    }

    private void rebuildShuffledOrder(int avoidFirstIndex) {
        int count = tracks.size();
        shuffledOrder = new ArrayList<>(count);
        for (int i = 0; i < count; i += 1) {
            shuffledOrder.add(i);
        }
        Collections.shuffle(shuffledOrder, random);
        if (count >= 2 && avoidFirstIndex >= 0 && shuffledOrder.get(0) == avoidFirstIndex) {
            int swapIdx = 1 + random.nextInt(count - 1);
            Collections.swap(shuffledOrder, 0, swapIdx);
        }
        orderPosition = 0;
    }

    private void attachAudioEffectsOnMain(MediaPlayer mp) {
        releaseAudioEffectsOnMain();
        int sessionId;
        try {
            sessionId = mp.getAudioSessionId();
        } catch (Exception ignored) {
            return;
        }
        if (sessionId <= 0) return;

        // LoudnessEnhancer (API 19+): lets quiet tracks boost smoothly above MediaPlayer's 1.0 ceiling
        try {
            LoudnessEnhancer enhancer = new LoudnessEnhancer(sessionId);
            enhancer.setTargetGain(0);
            enhancer.setEnabled(true);
            loudnessEnhancer = enhancer;
        } catch (Exception error) {
            Log.w(TAG, "LoudnessEnhancer unavailable on this device", error);
            loudnessEnhancer = null;
        }

        // DynamicsProcessing (API 28+): gentle wideband compression + peak limiter to tame loud crescendos
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            dynamicsProcessing = createDynamicsProcessingApi28(sessionId);
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.P)
    private static Object createDynamicsProcessingApi28(int sessionId) {
        try {
            DynamicsProcessing.Config.Builder builder = new DynamicsProcessing.Config.Builder(
                DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
                2,
                false, 0,
                true, 1,
                false, 0,
                true
            );
            DynamicsProcessing.Mbc mbc = new DynamicsProcessing.Mbc(true, true, 1);
            DynamicsProcessing.MbcBand band = new DynamicsProcessing.MbcBand(
                true,
                20000.0f,
                18.0f,
                240.0f,
                4.0f,
                -18.0f,
                10.0f,
                -90.0f,
                1.0f,
                0.0f,
                0.0f
            );
            mbc.setBand(0, band);
            builder.setMbcAllChannelsTo(mbc);

            DynamicsProcessing.Limiter limiter = new DynamicsProcessing.Limiter(
                true,
                true,
                0,
                2.0f,
                60.0f,
                10.0f,
                -3.0f,
                0.0f
            );
            builder.setLimiterAllChannelsTo(limiter);

            DynamicsProcessing dp = new DynamicsProcessing(0, sessionId, builder.build());
            dp.setEnabled(true);
            return dp;
        } catch (Exception error) {
            Log.w(TAG, "DynamicsProcessing unavailable on this device", error);
            return null;
        }
    }

    private void releaseAudioEffectsOnMain() {
        LoudnessEnhancer le = loudnessEnhancer;
        loudnessEnhancer = null;
        if (le != null) {
            try {
                le.release();
            } catch (Exception ignored) {
            }
        }
        Object dpObj = dynamicsProcessing;
        dynamicsProcessing = null;
        if (dpObj != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            releaseDynamicsProcessingApi28(dpObj);
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.P)
    private static void releaseDynamicsProcessingApi28(Object dpObj) {
        try {
            ((DynamicsProcessing) dpObj).release();
        } catch (Exception ignored) {
        }
    }

    private void applyGainToPlayer(float duckGain) {
        MediaPlayer mp = mediaPlayer;
        if (mp == null || !playerPrepared) return;
        float safeDuck = clamp(duckGain, 0.0f, 1.0f);
        float safeTrack = clamp(
            currentTrackGain,
            LocalAmbientLoudnessAnalyzer.MIN_TRACK_GAIN,
            LocalAmbientLoudnessAnalyzer.MAX_TRACK_GAIN
        );
        float effectiveGain = safeDuck * safeTrack;
        LocalAmbientLoudnessAnalyzer.GainSplit split =
            LocalAmbientLoudnessAnalyzer.splitPlayerVolumeAndBoost(effectiveGain);
        try {
            mp.setVolume(split.playerVolume, split.playerVolume);
        } catch (Exception ignored) {
        }
        LoudnessEnhancer le = loudnessEnhancer;
        if (le != null) {
            try {
                le.setTargetGain(split.boostMillibels);
            } catch (Exception ignored) {
            }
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
        releaseAudioEffectsOnMain();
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
