package com.khosach.ebookfolderpicker;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Manages silent background downloading, safe ZIP extraction, and atomic storage
 * of the default ambient music pack inside app-private filesDir so it persists across
 * APK updates without extra permissions or public media clutter.
 */
final class DefaultAmbientPackManager {
    private static final String TAG = "DefaultAmbientPack";
    static final String DEFAULT_PACK_INTERNAL_URI = "app-ambient://default";
    static final String DEFAULT_PACK_ZIP_URL =
        "https://github.com/tuanta3012/khosach/releases/download/ambient-pack/sound.zip";

    private static final String PACK_DIR_NAME = "ambient_music_pack";
    private static final String STAGING_DIR_NAME = "ambient_music_pack_staging";
    private static final String BACKUP_DIR_NAME = "ambient_music_pack_backup";
    private static final String TEMP_ZIP_NAME = "ambient_music_pack_download.zip.part";

    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int MAX_REDIRECTS = 8;
    private static final long MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L;
    private static final long MAX_SINGLE_ENTRY_BYTES = 128L * 1024L * 1024L;
    private static final long MAX_TOTAL_EXTRACTED_BYTES = 768L * 1024L * 1024L;
    private static final int IO_BUFFER_SIZE = 32 * 1024;

    private static final Object PACK_FS_LOCK = new Object();
    private static final Object DOWNLOAD_LOCK = new Object();
    private static volatile boolean downloadInFlight = false;

    static final class PackEnsureOutcome {
        final boolean ready;
        final boolean downloaded;
        final int trackCount;
        final String errorMessage;

        PackEnsureOutcome(boolean ready, boolean downloaded, int trackCount, String errorMessage) {
            this.ready = ready;
            this.downloaded = downloaded;
            this.trackCount = trackCount;
            this.errorMessage = errorMessage != null ? errorMessage : "";
        }
    }

    private DefaultAmbientPackManager() {}

    static boolean isDefaultPackUri(String uriString) {
        return uriString != null && DEFAULT_PACK_INTERNAL_URI.equals(uriString.trim());
    }

    static File getPackDirectory(Context context) {
        return new File(context.getFilesDir(), PACK_DIR_NAME);
    }

    static boolean hasDefaultPackTracks(Context context) {
        if (context == null) return false;
        synchronized (PACK_FS_LOCK) {
            File packDir = getPackDirectory(context);
            if (!packDir.exists() || !packDir.isDirectory()) {
                return false;
            }
            return containsPlayableAudioFileLocked(packDir);
        }
    }

    static List<LocalAmbientFolderPlayer.AudioFileEntry> scanDefaultPackAudioFiles(Context context, int limit) {
        List<LocalAmbientFolderPlayer.AudioFileEntry> results = new ArrayList<>();
        if (context == null || limit <= 0) return results;

        final List<File> collectedFiles = new ArrayList<>();
        final String rootPrefix;
        synchronized (PACK_FS_LOCK) {
            File packDir = getPackDirectory(context);
            if (!packDir.exists() || !packDir.isDirectory()) {
                return results;
            }
            rootPrefix = packDir.getAbsolutePath();
            ArrayDeque<File> pendingDirs = new ArrayDeque<>();
            pendingDirs.add(packDir);
            while (!pendingDirs.isEmpty() && collectedFiles.size() < limit) {
                File dir = pendingDirs.removeFirst();
                File[] children = dir.listFiles();
                if (children == null || children.length == 0) continue;
                for (File child : children) {
                    if (child == null) continue;
                    String name = child.getName();
                    if (name == null || name.isEmpty() || name.startsWith(".") || "__MACOSX".equalsIgnoreCase(name)) {
                        continue;
                    }
                    if (child.isDirectory()) {
                        pendingDirs.addLast(child);
                    } else if (child.isFile() && child.length() > 0L && LocalAmbientFolderPlayer.isSupportedAudioFile(name, null)) {
                        collectedFiles.add(child);
                        if (collectedFiles.size() >= limit) {
                            break;
                        }
                    }
                }
            }
        }

        Collections.sort(collectedFiles, (a, b) -> {
            String pa = relativeNormalizedPath(rootPrefix, a);
            String pb = relativeNormalizedPath(rootPrefix, b);
            return pa.compareToIgnoreCase(pb);
        });

        for (File file : collectedFiles) {
            results.add(
                new LocalAmbientFolderPlayer.AudioFileEntry(
                    file.getName(),
                    Uri.fromFile(file),
                    file.length(),
                    file.lastModified()
                )
            );
            if (results.size() >= limit) {
                break;
            }
        }
        return results;
    }

    static PackEnsureOutcome ensureDefaultPack(Context context, String customDownloadUrl) {
        if (context == null) {
            return new PackEnsureOutcome(false, false, 0, "Missing context");
        }
        Context appCtx = context.getApplicationContext();

        if (hasDefaultPackTracks(appCtx)) {
            int existingCount = scanDefaultPackAudioFiles(appCtx, 2000).size();
            return new PackEnsureOutcome(true, false, existingCount, "");
        }

        synchronized (DOWNLOAD_LOCK) {
            if (hasDefaultPackTracks(appCtx)) {
                int existingCount = scanDefaultPackAudioFiles(appCtx, 2000).size();
                return new PackEnsureOutcome(true, false, existingCount, "");
            }
            if (downloadInFlight) {
                return new PackEnsureOutcome(false, false, 0, "Download already in progress");
            }
            downloadInFlight = true;
        }

        File filesDir = appCtx.getFilesDir();
        File tempZip = new File(filesDir, TEMP_ZIP_NAME);
        File stagingDir = new File(filesDir, STAGING_DIR_NAME);
        File backupDir = new File(filesDir, BACKUP_DIR_NAME);
        File packDir = getPackDirectory(appCtx);

        String targetUrl = (customDownloadUrl != null && !customDownloadUrl.trim().isEmpty())
            ? customDownloadUrl.trim()
            : DEFAULT_PACK_ZIP_URL;

        try {
            cleanupQuietly(stagingDir);
            cleanupQuietly(backupDir);
            if (tempZip.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempZip.delete();
            }

            long downloadedBytes = downloadFileWithRedirects(targetUrl, tempZip);
            if (downloadedBytes <= 0L || !tempZip.exists() || tempZip.length() <= 0L) {
                throw new IOException("Downloaded ambient pack zip is empty.");
            }

            if (!stagingDir.mkdirs() && !stagingDir.isDirectory()) {
                throw new IOException("Could not create staging directory for ambient pack.");
            }

            int extractedTracks = extractAudioEntriesSafely(tempZip, stagingDir);
            if (extractedTracks <= 0) {
                throw new IOException("No supported audio tracks found inside sound.zip.");
            }

            synchronized (PACK_FS_LOCK) {
                if (packDir.exists()) {
                    cleanupQuietly(backupDir);
                    if (!packDir.renameTo(backupDir)) {
                        cleanupQuietly(packDir);
                    }
                }
                if (!stagingDir.renameTo(packDir)) {
                    throw new IOException("Failed to move extracted ambient pack into final directory.");
                }
                cleanupQuietly(backupDir);
            }

            Log.i(TAG, "Default ambient pack installed silently with " + extractedTracks + " track(s).");
            return new PackEnsureOutcome(true, true, extractedTracks, "");
        } catch (Exception error) {
            Log.w(TAG, "Background download/extract of default ambient pack failed: " + error.getMessage(), error);
            synchronized (PACK_FS_LOCK) {
                if (!packDir.exists() && backupDir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    backupDir.renameTo(packDir);
                }
            }
            return new PackEnsureOutcome(false, false, 0, error.getMessage());
        } finally {
            cleanupQuietly(stagingDir);
            cleanupQuietly(backupDir);
            if (tempZip.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempZip.delete();
            }
            synchronized (DOWNLOAD_LOCK) {
                downloadInFlight = false;
            }
        }
    }

    private static boolean containsPlayableAudioFileLocked(File dir) {
        ArrayDeque<File> stack = new ArrayDeque<>();
        stack.add(dir);
        while (!stack.isEmpty()) {
            File current = stack.removeFirst();
            File[] children = current.listFiles();
            if (children == null) continue;
            for (File child : children) {
                if (child == null) continue;
                String name = child.getName();
                if (name == null || name.isEmpty() || name.startsWith(".") || "__MACOSX".equalsIgnoreCase(name)) {
                    continue;
                }
                if (child.isDirectory()) {
                    stack.addLast(child);
                } else if (child.isFile() && child.length() > 0L && LocalAmbientFolderPlayer.isSupportedAudioFile(name, null)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static long downloadFileWithRedirects(String initialUrl, File targetFile) throws IOException {
        String currentUrl = initialUrl;
        HttpURLConnection conn = null;

        for (int redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
            URL url = new URL(currentUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "KhoSachAndroid/1.0");
            conn.setRequestProperty("Accept", "application/octet-stream, application/zip, */*");

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                || code == HttpURLConnection.HTTP_MOVED_TEMP
                || code == HttpURLConnection.HTTP_SEE_OTHER
                || code == 307
                || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                conn = null;
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("Redirect without Location header (HTTP " + code + ")");
                }
                URL nextUrl = new URL(url, location.trim());
                currentUrl = nextUrl.toString();
                continue;
            }

            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("Unexpected HTTP status " + code + " while downloading sound.zip");
            }

            long expectedLength = -1L;
            String contentLengthHeader = conn.getHeaderField("Content-Length");
            if (contentLengthHeader != null && !contentLengthHeader.trim().isEmpty()) {
                try {
                    expectedLength = Long.parseLong(contentLengthHeader.trim());
                } catch (NumberFormatException ignored) {
                    expectedLength = -1L;
                }
            }
            if (expectedLength > MAX_DOWNLOAD_BYTES) {
                conn.disconnect();
                throw new IOException("Ambient pack exceeds max allowed size.");
            }

            long totalWritten = 0L;
            byte[] buffer = new byte[IO_BUFFER_SIZE];
            try (InputStream in = new BufferedInputStream(conn.getInputStream(), IO_BUFFER_SIZE);
                 FileOutputStream out = new FileOutputStream(targetFile, false)) {
                int read;
                while ((read = in.read(buffer)) >= 0) {
                    if (read == 0) continue;
                    totalWritten += read;
                    if (totalWritten > MAX_DOWNLOAD_BYTES) {
                        throw new IOException("Downloaded ambient pack exceeded safety size limit.");
                    }
                    out.write(buffer, 0, read);
                }
                out.flush();
            } finally {
                conn.disconnect();
            }

            if (expectedLength > 0L && totalWritten != expectedLength) {
                throw new IOException("Incomplete download (" + totalWritten + " / " + expectedLength + " bytes).");
            }
            return totalWritten;
        }

        throw new IOException("Too many redirects while downloading sound.zip.");
    }

    private static int extractAudioEntriesSafely(File zipFile, File stagingDir) throws IOException {
        final String canonicalRoot = stagingDir.getCanonicalPath() + File.separator;
        int extractedCount = 0;
        long totalExtractedBytes = 0L;
        byte[] buffer = new byte[IO_BUFFER_SIZE];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile), IO_BUFFER_SIZE))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                try {
                    if (entry.isDirectory()) {
                        continue;
                    }
                    String sanitizedRelPath = sanitizeZipEntryPath(entry.getName());
                    if (sanitizedRelPath == null || sanitizedRelPath.isEmpty()) {
                        continue;
                    }
                    String fileName = extractFileName(sanitizedRelPath);
                    if (!LocalAmbientFolderPlayer.isSupportedAudioFile(fileName, null)) {
                        continue;
                    }

                    File outFile = new File(stagingDir, sanitizedRelPath);
                    String canonicalOut = outFile.getCanonicalPath();
                    if (!canonicalOut.startsWith(canonicalRoot)) {
                        throw new SecurityException("Blocked unsafe ZIP entry path: " + entry.getName());
                    }

                    File parentDir = outFile.getParentFile();
                    if (parentDir != null && !parentDir.exists() && !parentDir.mkdirs()) {
                        throw new IOException("Failed to create parent directory: " + parentDir.getAbsolutePath());
                    }

                    long entryWritten = 0L;
                    try (FileOutputStream fos = new FileOutputStream(outFile, false)) {
                        int read;
                        while ((read = zis.read(buffer)) >= 0) {
                            if (read == 0) continue;
                            entryWritten += read;
                            totalExtractedBytes += read;
                            if (entryWritten > MAX_SINGLE_ENTRY_BYTES || totalExtractedBytes > MAX_TOTAL_EXTRACTED_BYTES) {
                                throw new IOException("Extracted audio pack exceeds safety size limit.");
                            }
                            fos.write(buffer, 0, read);
                        }
                        fos.flush();
                    }

                    if (entryWritten > 0L) {
                        extractedCount += 1;
                    } else {
                        //noinspection ResultOfMethodCallIgnored
                        outFile.delete();
                    }
                } finally {
                    zis.closeEntry();
                }
            }
        }
        return extractedCount;
    }

    private static String sanitizeZipEntryPath(String rawName) {
        if (rawName == null) return null;
        String normalized = rawName.replace('\\', '/').trim();
        if (normalized.isEmpty()) return null;

        String[] rawSegments = normalized.split("/");
        List<String> cleanSegments = new ArrayList<>(rawSegments.length);
        for (String seg : rawSegments) {
            if (seg == null || seg.isEmpty() || ".".equals(seg)) {
                continue;
            }
            if ("..".equals(seg) || seg.startsWith(".") || "__MACOSX".equalsIgnoreCase(seg) || seg.contains(":")) {
                return null;
            }
            cleanSegments.add(seg);
        }
        if (cleanSegments.isEmpty()) {
            return null;
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < cleanSegments.size(); i += 1) {
            if (i > 0) sb.append(File.separatorChar);
            sb.append(cleanSegments.get(i));
        }
        return sb.toString();
    }

    private static String extractFileName(String path) {
        if (path == null) return "";
        int slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf(File.separatorChar));
        return slash >= 0 ? path.substring(slash + 1) : path;
    }

    private static String relativeNormalizedPath(String rootPrefix, File file) {
        String abs = file.getAbsolutePath();
        if (rootPrefix != null && abs.startsWith(rootPrefix)) {
            return abs.substring(rootPrefix.length()).toLowerCase(Locale.ROOT);
        }
        return file.getName().toLowerCase(Locale.ROOT);
    }

    private static void cleanupQuietly(File target) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) {
                    cleanupQuietly(child);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        target.delete();
    }
}
