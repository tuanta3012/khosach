package com.khosach.ebookfolderpicker;

import android.app.Activity;
import android.content.Intent;
import android.content.UriPermission;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Process;
import android.database.Cursor;
import android.provider.DocumentsContract;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import android.content.res.AssetFileDescriptor;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;
import javax.xml.transform.OutputKeys;
import javax.xml.transform.Transformer;
import javax.xml.transform.TransformerFactory;
import javax.xml.transform.dom.DOMSource;
import javax.xml.transform.stream.StreamResult;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

@CapacitorPlugin(name = "EbookFolderPicker")
public class EbookFolderPickerPlugin extends Plugin {
    private static final Set<String> EBOOK_EXTENSIONS = new HashSet<>(Arrays.asList(
        "epub",
        "pdf"
    ));

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService metadataJsonExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService fileMutationExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService readerCacheExecutor = Executors.newFixedThreadPool(2);
    private final ExecutorService downloadExecutor = Executors.newFixedThreadPool(2);
    private final ExecutorService metadataWritebackExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService audioBookIoExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService audioCompressionExecutor = Executors.newFixedThreadPool(2, runnable -> {
        Thread thread = new Thread(runnable, "khosach-audio-codec");
        thread.setPriority(Math.max(Thread.MIN_PRIORITY, Thread.NORM_PRIORITY - 1));
        return thread;
    });
    private final ExecutorService edgeTtsExecutor = Executors.newFixedThreadPool(2, runnable -> {
        Thread thread = new Thread(runnable, "khosach-edge-tts");
        thread.setPriority(Math.max(Thread.MIN_PRIORITY, Thread.NORM_PRIORITY - 1));
        return thread;
    });
    private final Map<String, Object> folderMutationLocks = new ConcurrentHashMap<>();
    private final Map<String, Object> backupMetadataLocks = new ConcurrentHashMap<>();
    private final Map<String, Object> epubFileLocks = new ConcurrentHashMap<>();
    private final Map<String, AtomicBoolean> audioCompressionCancellations = new ConcurrentHashMap<>();
    private final Map<String, EdgeTtsClient.CancelHandle> edgeTtsCancellations = new ConcurrentHashMap<>();
    private final Map<String, AtomicBoolean> downloadCancellations = new ConcurrentHashMap<>();
    private final Map<String, HttpURLConnection> activeDownloadConnections = new ConcurrentHashMap<>();
    private final Map<String, Uri> resolvedEbookUrisByKey = new ConcurrentHashMap<>();
    private final Map<String, Uri> backupDirUriCache = new ConcurrentHashMap<>();
    private final Map<String, Uri> audioBookDirUriCache = new ConcurrentHashMap<>();
    private final Map<String, Map<String, Uri>> audioBookFileUriCache = new ConcurrentHashMap<>();
    private volatile String lastScannedTreeUri;
    private volatile Map<String, Uri> scannedEbookUrisByPath = Collections.emptyMap();

    private Object getFolderMutationLock(String uriValue) {
        return folderMutationLocks.computeIfAbsent(uriValue, ignored -> new Object());
    }

    private Object getBackupMetadataLock(String uriValue) {
        return backupMetadataLocks.computeIfAbsent(uriValue, ignored -> new Object());
    }

    private Object getEpubFileLock(String treeUri, String normalizedRelativePath) {
        String key = (treeUri == null ? "" : treeUri) + "|" + (normalizedRelativePath == null ? "" : normalizedRelativePath.toLowerCase(Locale.ROOT));
        return epubFileLocks.computeIfAbsent(key, ignored -> new Object());
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION |
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            );
            startActivityForResult(call, intent, "pickFolderResult");
        } catch (Exception error) {
            call.reject("Không thể mở bộ chọn thư mục ebook.", error);
        }
    }

    @ActivityCallback
    private void pickFolderResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Không thể chọn thư mục ebook.");
            return;
        }

        Uri treeUri = result.getData().getData();
        if (treeUri == null) {
            call.reject("Bộ chọn không trả về thư mục.");
            return;
        }

        try {
            int permissionFlags = result.getData().getFlags() &
                (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            getContext().getContentResolver().takePersistableUriPermission(treeUri, permissionFlags);
            DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
            if (folder == null || !folder.isDirectory()) {
                call.reject("Không thể truy cập thư mục đã chọn.");
                return;
            }
            JSObject response = new JSObject();
            response.put("uri", treeUri.toString());
            response.put("folderName", folder.getName() == null ? "Ebooks" : folder.getName());
            call.resolve(response);
        } catch (Exception error) {
            call.reject("Không thể lưu quyền truy cập thư mục ebook.", error);
        }
    }

    @PluginMethod
    public void ensureDefaultEbooksFolder(PluginCall call) {
        try {
            // 1. Ưu tiên tái sử dụng quyền SAF đã cấp trước đó cho thư mục "eBooks" (hoặc thư mục hợp lệ bất kỳ)
            Uri fallbackUri = null;
            String fallbackName = null;
            List<UriPermission> persisted = getContext().getContentResolver().getPersistedUriPermissions();
            if (persisted != null) {
                for (UriPermission perm : persisted) {
                    if (perm == null || !perm.isReadPermission() || !perm.isWritePermission()) continue;
                    Uri candidateUri = perm.getUri();
                    if (candidateUri == null) continue;
                    try {
                        DocumentFile dir = DocumentFile.fromTreeUri(getContext(), candidateUri);
                        if (dir == null || !dir.isDirectory() || !dir.canWrite()) continue;
                        String dirName = dir.getName() == null ? "eBooks" : dir.getName();
                        if ("eBooks".equalsIgnoreCase(dirName)) {
                            JSObject response = new JSObject();
                            response.put("uri", candidateUri.toString());
                            response.put("folderName", dirName);
                            response.put("reused", true);
                            call.resolve(response);
                            return;
                        }
                        if (fallbackUri == null) {
                            fallbackUri = candidateUri;
                            fallbackName = dirName;
                        }
                    } catch (Exception ignored) {
                        // Ignore stale persisted URI permissions.
                    }
                }
            }
            if (fallbackUri != null) {
                JSObject response = new JSObject();
                response.put("uri", fallbackUri.toString());
                response.put("folderName", fallbackName == null ? "eBooks" : fallbackName);
                response.put("reused", true);
                call.resolve(response);
                return;
            }

            // 2. Tạo sẵn thư mục "eBooks" trên bộ nhớ chính nếu hệ điều hành cho phép
            boolean defaultFolderReady = false;
            try {
                File mainStorage = Environment.getExternalStorageDirectory();
                if (mainStorage != null) {
                    File ebooksDir = new File(mainStorage, "eBooks");
                    defaultFolderReady = ebooksDir.exists() || ebooksDir.mkdirs();
                }
            } catch (Exception ignored) {
                // Scoped Storage on Android 11+ may restrict direct mkdirs without SAF permission.
            }

            // 3. Mở bộ chọn SAF định hướng sẵn vào primary:eBooks (hoặc gốc bộ nhớ chính) để cấp quyền bền vững 1 lần
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION |
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            );
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    String initialDocId = defaultFolderReady ? "primary:eBooks" : "primary:";
                    Uri initialUri = DocumentsContract.buildDocumentUri(
                        "com.android.externalstorage.documents",
                        initialDocId
                    );
                    intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, initialUri);
                } catch (Exception ignored) {
                    // Fallback to system default location if initial URI is unsupported.
                }
            }
            startActivityForResult(call, intent, "pickFolderResult");
        } catch (Exception error) {
            call.reject("Không thể tự tạo hoặc gắn thư mục eBooks trên thiết bị.", error);
        }
    }

    private Uri resolveBackupDirUri(String uriValue, Uri treeUri, boolean create) {
        Uri cached = backupDirUriCache.get(uriValue);
        if (cached != null) {
            return cached;
        }
        String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri rootChildrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, treeDocId);
        String[] projection = new String[] {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor cursor = getContext().getContentResolver().query(rootChildrenUri, projection, null, null, null)) {
            if (cursor != null) {
                int idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                int mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
                while (cursor.moveToNext()) {
                    if (idIdx < 0 || nameIdx < 0) continue;
                    String name = cursor.getString(nameIdx);
                    if (!"Backup".equals(name)) continue;
                    String mime = mimeIdx >= 0 ? cursor.getString(mimeIdx) : null;
                    if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                        throw new IllegalStateException("'Backup' tồn tại nhưng không phải là thư mục.");
                    }
                    String docId = cursor.getString(idIdx);
                    if (docId != null) {
                        Uri dirUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                        backupDirUriCache.put(uriValue, dirUri);
                        return dirUri;
                    }
                }
            }
        }
        if (!create) return null;
        DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
        if (root == null || !root.isDirectory()) {
            throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
        }
        DocumentFile created = root.createDirectory("Backup");
        if (created == null) throw new IllegalStateException("Không thể tạo thư mục 'Backup'.");
        Uri dirUri = created.getUri();
        backupDirUriCache.put(uriValue, dirUri);
        return dirUri;
    }

    private Map<String, Uri> listBackupChildrenMap(Uri treeUri, Uri backupDirUri) {
        Map<String, Uri> map = new HashMap<>();
        String parentDocId = DocumentsContract.getDocumentId(backupDirUri);
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = new String[] {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor cursor = getContext().getContentResolver().query(childrenUri, projection, null, null, null)) {
            if (cursor == null) {
                throw new IllegalStateException("Không thể đọc nội dung thư mục Backup.");
            }
            int idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
            while (cursor.moveToNext()) {
                if (idIdx < 0 || nameIdx < 0) continue;
                String docId = cursor.getString(idIdx);
                String name = cursor.getString(nameIdx);
                String mime = mimeIdx >= 0 ? cursor.getString(mimeIdx) : null;
                if (docId != null && name != null && !DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    map.put(name, DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
                }
            }
        }
        return map;
    }

    @PluginMethod
    public void readLibraryMetadata(PluginCall call) {
        String uriValue = call.getString("uri");
        String fileName = call.getString("fileName", "ebook-library.json");
        if (fileName == null || fileName.trim().isEmpty()) {
            fileName = "ebook-library.json";
        }
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục ebook.");
            return;
        }

        final String finalFileName = fileName;
        metadataJsonExecutor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                synchronized (getBackupMetadataLock(uriValue)) {
                    for (int attempt = 0; attempt < 2; attempt++) {
                        try {
                            Uri backupDirUri = resolveBackupDirUri(uriValue, treeUri, false);
                            JSObject response = new JSObject();
                            if (backupDirUri == null) {
                                response.put("exists", false);
                                call.resolve(response);
                                return;
                            }
                            Map<String, Uri> files = listBackupChildrenMap(treeUri, backupDirUri);
                            Uri targetUri = files.get(finalFileName);
                            response.put("exists", targetUri != null);
                            if (targetUri != null) {
                                try (InputStream input = getContext().getContentResolver().openInputStream(targetUri)) {
                                    if (input == null) throw new IllegalStateException("Không thể đọc file metadata ebook.");
                                    response.put("content", new String(readAllBytes(input), java.nio.charset.StandardCharsets.UTF_8));
                                }
                            }
                            call.resolve(response);
                            return;
                        } catch (Exception firstError) {
                            if (attempt == 0) {
                                backupDirUriCache.remove(uriValue);
                                continue;
                            }
                            throw firstError;
                        }
                    }
                }
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể đọc metadata ebook trong Backup: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void writeLibraryMetadata(PluginCall call) {
        String uriValue = call.getString("uri");
        String content = call.getString("content");
        String fileName = call.getString("fileName", "ebook-library.json");
        if (fileName == null || fileName.trim().isEmpty()) {
            fileName = "ebook-library.json";
        }
        if (uriValue == null || uriValue.isEmpty() || content == null) {
            call.reject("Thiếu thư mục hoặc nội dung metadata ebook.");
            return;
        }

        final String targetFileName = fileName;
        final String tmpFileName = fileName + ".tmp";
        final String bakFileName = fileName + ".bak";
        final byte[] payload = content.getBytes(java.nio.charset.StandardCharsets.UTF_8);

        metadataJsonExecutor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                android.content.ContentResolver resolver = getContext().getContentResolver();
                synchronized (getBackupMetadataLock(uriValue)) {
                    for (int attempt = 0; attempt < 2; attempt++) {
                        try {
                            Uri backupDirUri = resolveBackupDirUri(uriValue, treeUri, true);
                            if (backupDirUri == null) {
                                throw new IllegalStateException("Không thể mở thư mục 'Backup'.");
                            }
                            Map<String, Uri> files = listBackupChildrenMap(treeUri, backupDirUri);
                            Uri existingUri = files.get(targetFileName);
                            Uri oldTmpUri = files.get(tmpFileName);
                            Uri oldBakUri = files.get(bakFileName);

                            if (oldTmpUri != null && !DocumentsContract.deleteDocument(resolver, oldTmpUri)) {
                                throw new IllegalStateException("Không thể dọn metadata ebook tạm cũ.");
                            }
                            Uri temporaryUri = DocumentsContract.createDocument(resolver, backupDirUri, "application/json", tmpFileName);
                            if (temporaryUri == null) {
                                throw new IllegalStateException("Không thể tạo file metadata tạm.");
                            }
                            try (java.io.OutputStream output = resolver.openOutputStream(temporaryUri, "wt")) {
                                if (output == null) throw new IllegalStateException("Không thể ghi file metadata tạm.");
                                output.write(payload);
                                output.flush();
                            } catch (Exception writeErr) {
                                deleteDocumentQuietly(temporaryUri);
                                throw writeErr;
                            }

                            if (oldBakUri != null && !DocumentsContract.deleteDocument(resolver, oldBakUri)) {
                                deleteDocumentQuietly(temporaryUri);
                                throw new IllegalStateException("Không thể dọn bản sao lưu metadata ebook cũ.");
                            }
                            Uri backedUpUri = null;
                            if (existingUri != null) {
                                try {
                                    backedUpUri = DocumentsContract.renameDocument(resolver, existingUri, bakFileName);
                                } catch (Exception renameErr) {
                                    backedUpUri = null;
                                }
                                if (backedUpUri == null) {
                                    deleteDocumentQuietly(temporaryUri);
                                    throw new IllegalStateException("Không thể sao lưu metadata ebook hiện tại.");
                                }
                            }
                            Uri renamedFinal = null;
                            try {
                                renamedFinal = DocumentsContract.renameDocument(resolver, temporaryUri, targetFileName);
                            } catch (Exception renameErr) {
                                renamedFinal = null;
                            }
                            if (renamedFinal == null) {
                                boolean restored = true;
                                if (backedUpUri != null) {
                                    try {
                                        restored = DocumentsContract.renameDocument(resolver, backedUpUri, targetFileName) != null;
                                    } catch (Exception ignored) {
                                        restored = false;
                                    }
                                }
                                deleteDocumentQuietly(temporaryUri);
                                if (!restored) {
                                    throw new IllegalStateException("Không thể thay thế metadata; bản sao lưu vẫn ở " + bakFileName);
                                }
                                throw new IllegalStateException("Không thể thay thế file metadata ebook.");
                            }
                            if (backedUpUri != null) {
                                try {
                                    if (!DocumentsContract.deleteDocument(resolver, backedUpUri)) {
                                        android.util.Log.w("EbookFolderPicker", "Could not remove previous ebook library metadata backup.");
                                    }
                                } catch (Exception cleanupErr) {
                                    android.util.Log.w("EbookFolderPicker", "Could not remove previous ebook library metadata backup.", cleanupErr);
                                }
                            }
                            call.resolve();
                            return;
                        } catch (Exception firstError) {
                            if (attempt == 0) {
                                backupDirUriCache.remove(uriValue);
                                continue;
                            }
                            throw firstError;
                        }
                    }
                }
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể lưu metadata ebook trong Backup: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void listLibraryMetadataFiles(PluginCall call) {
        String uriValue = call.getString("uri");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục ebook.");
            return;
        }

        metadataJsonExecutor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                synchronized (getBackupMetadataLock(uriValue)) {
                    for (int attempt = 0; attempt < 2; attempt++) {
                        try {
                            Uri backupDirUri = resolveBackupDirUri(uriValue, treeUri, false);
                            JSArray filesArray = new JSArray();
                            if (backupDirUri != null) {
                                Map<String, Uri> files = listBackupChildrenMap(treeUri, backupDirUri);
                                for (String name : files.keySet()) {
                                    if (name == null) continue;
                                    String lower = name.toLowerCase(Locale.ROOT);
                                    boolean isValidName =
                                        name.equals("ebook-library.json") ||
                                        (name.startsWith("ebook-library_") && name.endsWith(".json"));
                                    if (isValidName && !lower.contains("conflict") && !lower.endsWith(".tmp.json") && !lower.contains(".tmp.")) {
                                        filesArray.put(name);
                                    }
                                }
                            }
                            JSObject res = new JSObject();
                            res.put("files", filesArray);
                            call.resolve(res);
                            return;
                        } catch (Exception firstError) {
                            if (attempt == 0) {
                                backupDirUriCache.remove(uriValue);
                                continue;
                            }
                            throw firstError;
                        }
                    }
                }
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể đọc danh sách file metadata trong Backup: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void deleteLibraryFile(PluginCall call) {
        String uriValue = call.getString("uri");
        String fileName = call.getString("fileName");
        if (uriValue == null || uriValue.isEmpty() || fileName == null || fileName.isEmpty()) {
            call.reject("Thiếu thông tin file cần xóa.");
            return;
        }

        metadataJsonExecutor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                android.content.ContentResolver resolver = getContext().getContentResolver();
                synchronized (getBackupMetadataLock(uriValue)) {
                    for (int attempt = 0; attempt < 2; attempt++) {
                        try {
                            Uri backupDirUri = resolveBackupDirUri(uriValue, treeUri, false);
                            boolean deleted = false;
                            if (backupDirUri != null) {
                                Map<String, Uri> files = listBackupChildrenMap(treeUri, backupDirUri);
                                Uri targetUri = files.get(fileName);
                                if (targetUri != null) {
                                    deleted = DocumentsContract.deleteDocument(resolver, targetUri);
                                }
                                Uri bakUri = files.get(fileName + ".bak");
                                if (bakUri != null) {
                                    deleteDocumentQuietly(bakUri);
                                }
                            }
                            JSObject res = new JSObject();
                            res.put("deleted", deleted);
                            call.resolve(res);
                            return;
                        } catch (Exception firstError) {
                            if (attempt == 0) {
                                backupDirUriCache.remove(uriValue);
                                continue;
                            }
                            throw firstError;
                        }
                    }
                }
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể xóa file metadata trong Backup: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void getDeviceIdentity(PluginCall call) {
        try {
            String deviceName = android.os.Build.MODEL;
            if (deviceName == null || deviceName.trim().isEmpty()) {
                deviceName = android.os.Build.DEVICE;
            }
            String androidId = android.provider.Settings.Secure.getString(
                getContext().getContentResolver(),
                android.provider.Settings.Secure.ANDROID_ID
            );
            String shortDeviceId = "";
            if (androidId != null && androidId.trim().length() >= 4) {
                shortDeviceId = androidId.trim().toLowerCase().replaceAll("[^a-z0-9]", "");
                if (shortDeviceId.length() > 8) {
                    shortDeviceId = shortDeviceId.substring(0, 8);
                }
            }
            JSObject res = new JSObject();
            res.put("deviceName", deviceName != null ? deviceName.trim() : "Android");
            res.put("shortDeviceId", shortDeviceId);
            call.resolve(res);
        } catch (Exception e) {
            JSObject res = new JSObject();
            res.put("deviceName", "Android");
            res.put("shortDeviceId", "");
            call.resolve(res);
        }
    }

    private DocumentFile getOrCreateDirectory(DocumentFile parent, String name, boolean create) {
        if (parent == null || !parent.isDirectory()) {
            throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
        }
        DocumentFile directory = parent.findFile(name);
        if (directory != null && directory.isDirectory()) return directory;
        if (directory != null) throw new IllegalStateException("'" + name + "' tồn tại nhưng không phải là thư mục.");
        if (!create) return null;
        directory = parent.createDirectory(name);
        if (directory == null) throw new IllegalStateException("Không thể tạo thư mục '" + name + "'.");
        return directory;
    }

    private static String normalizeSegmentKey(String raw) {
        if (raw == null) return "";
        return Normalizer.normalize(raw.trim(), Normalizer.Form.NFC).toLowerCase(Locale.ROOT);
    }

    private DocumentFile findChildDirectoryFlexible(DocumentFile parent, String name, boolean create) {
        if (parent == null || !parent.isDirectory()) {
            throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
        }
        DocumentFile directory = parent.findFile(name);
        if (directory != null && directory.isDirectory()) return directory;
        if (directory != null) throw new IllegalStateException("'" + name + "' tồn tại nhưng không phải là thư mục.");
        String targetKey = normalizeSegmentKey(name);
        if (!targetKey.isEmpty()) {
            DocumentFile[] children = parent.listFiles();
            if (children != null) {
                for (DocumentFile child : children) {
                    if (child == null || !child.isDirectory() || child.getName() == null) continue;
                    if (targetKey.equals(normalizeSegmentKey(child.getName()))) {
                        return child;
                    }
                }
            }
        }
        if (!create) return null;
        directory = parent.createDirectory(name);
        if (directory == null) throw new IllegalStateException("Không thể tạo thư mục '" + name + "'.");
        return directory;
    }

    private static String validateAudioBookSegment(String raw, String label) {
        if (raw == null) {
            throw new IllegalArgumentException("Thiếu " + label + ".");
        }
        String trimmed = raw.trim();
        if (
            trimmed.isEmpty() ||
            ".".equals(trimmed) ||
            "..".equals(trimmed) ||
            trimmed.contains("/") ||
            trimmed.contains("\\")
        ) {
            throw new IllegalArgumentException(label + " không hợp lệ.");
        }
        return trimmed;
    }

    private static String getAudioBookDirCacheKey(String uriValue, String bookDir) {
        return uriValue + "|" + bookDir;
    }

    private void invalidateAudioBookCache(String uriValue, String bookDir) {
        String key = getAudioBookDirCacheKey(uriValue, bookDir);
        audioBookDirUriCache.remove(key);
        audioBookFileUriCache.remove(key);
    }

    private static String inferAudioBookMimeType(String fileName) {
        if (fileName.endsWith(".json")) return "application/json";
        if (fileName.endsWith(".ogg")) return "audio/ogg";
        if (fileName.endsWith(".m4a")) return "audio/mp4";
        if (fileName.endsWith(".mp3")) return "audio/mpeg";
        return "audio/wav";
    }

    private Uri resolveAudioBookDirUri(String uriValue, Uri treeUri, String bookDir, boolean create) {
        String cacheKey = getAudioBookDirCacheKey(uriValue, bookDir);
        Uri cached = audioBookDirUriCache.get(cacheKey);
        if (cached != null) {
            return cached;
        }
        DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
        DocumentFile audioRoot = findChildDirectoryFlexible(root, "AudioBook", create);
        if (audioRoot == null) return null;
        DocumentFile bookFolder = findChildDirectoryFlexible(audioRoot, bookDir, create);
        if (bookFolder == null) return null;
        Uri dirUri = bookFolder.getUri();
        audioBookDirUriCache.put(cacheKey, dirUri);
        return dirUri;
    }

    private Map<String, Uri> getAudioBookFileUriMap(String uriValue, Uri treeUri, Uri bookDirUri, String bookDir) {
        String cacheKey = getAudioBookDirCacheKey(uriValue, bookDir);
        Map<String, Uri> cached = audioBookFileUriCache.get(cacheKey);
        if (cached != null) {
            return cached;
        }
        Map<String, Uri> map = new HashMap<>();
        String parentDocId = DocumentsContract.getDocumentId(bookDirUri);
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = new String[] {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME
        };
        try (Cursor cursor = getContext().getContentResolver().query(childrenUri, projection, null, null, null)) {
            if (cursor != null) {
                int idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                while (cursor.moveToNext()) {
                    if (idIdx < 0 || nameIdx < 0) continue;
                    String docId = cursor.getString(idIdx);
                    String displayName = cursor.getString(nameIdx);
                    if (docId != null && displayName != null) {
                        map.put(displayName, DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
                    }
                }
            }
        }
        audioBookFileUriCache.put(cacheKey, map);
        return map;
    }

    private void deleteDocumentQuietly(Uri docUri) {
        if (docUri == null) return;
        try {
            DocumentsContract.deleteDocument(getContext().getContentResolver(), docUri);
        } catch (Exception ignored) {
            // Best-effort cleanup for missing/stale documents.
        }
    }

    private void writeDocumentBytesAtomicCached(
        String uriValue,
        Uri treeUri,
        String bookDir,
        String fileName,
        String mimeType,
        byte[] payload
    ) throws Exception {
        String tmpName = fileName + ".tmp";
        String bakName = fileName + ".bak";
        android.content.ContentResolver resolver = getContext().getContentResolver();

        Uri bookDirUri = resolveAudioBookDirUri(uriValue, treeUri, bookDir, true);
        if (bookDirUri == null) {
            throw new IllegalStateException("Không thể mở thư mục AudioBook: " + bookDir);
        }
        Map<String, Uri> fileMap = getAudioBookFileUriMap(uriValue, treeUri, bookDirUri, bookDir);

        Uri existingUri = fileMap.get(fileName);
        Uri oldTmpUri = fileMap.get(tmpName);
        Uri oldBakUri = fileMap.get(bakName);

        if (oldTmpUri != null) {
            deleteDocumentQuietly(oldTmpUri);
            fileMap.remove(tmpName);
        }

        Uri temporaryUri = DocumentsContract.createDocument(resolver, bookDirUri, mimeType, tmpName);
        if (temporaryUri == null) {
            throw new IllegalStateException("Không thể tạo tệp tạm: " + tmpName);
        }
        try (OutputStream rawOutput = resolver.openOutputStream(temporaryUri, "wt")) {
            if (rawOutput == null) {
                throw new IllegalStateException("Không thể mở luồng ghi tệp tạm: " + tmpName);
            }
            BufferedOutputStream output = new BufferedOutputStream(rawOutput, 128 * 1024);
            output.write(payload);
            output.flush();
        } catch (Exception writeError) {
            deleteDocumentQuietly(temporaryUri);
            throw writeError;
        }

        if (oldBakUri != null) {
            deleteDocumentQuietly(oldBakUri);
            fileMap.remove(bakName);
        }

        Uri backedUpUri = null;
        if (existingUri != null) {
            try {
                backedUpUri = DocumentsContract.renameDocument(resolver, existingUri, bakName);
            } catch (Exception renameErr) {
                // Existing file may have been removed externally; drop stale cache entry and continue.
                backedUpUri = null;
                existingUri = null;
                fileMap.remove(fileName);
            }
            if (existingUri != null && backedUpUri == null) {
                deleteDocumentQuietly(temporaryUri);
                throw new IllegalStateException("Không thể sao lưu tệp hiện tại: " + fileName);
            }
            if (backedUpUri != null) {
                fileMap.remove(fileName);
                fileMap.put(bakName, backedUpUri);
            }
        }

        Uri finalUri = null;
        try {
            finalUri = DocumentsContract.renameDocument(resolver, temporaryUri, fileName);
        } catch (Exception renameError) {
            finalUri = null;
        }
        if (finalUri == null) {
            boolean restored = true;
            if (backedUpUri != null) {
                try {
                    Uri restoredUri = DocumentsContract.renameDocument(resolver, backedUpUri, fileName);
                    restored = restoredUri != null;
                    if (restoredUri != null) {
                        fileMap.remove(bakName);
                        fileMap.put(fileName, restoredUri);
                    }
                } catch (Exception ignored) {
                    restored = false;
                }
            }
            deleteDocumentQuietly(temporaryUri);
            if (!restored) {
                throw new IllegalStateException("Không thể thay thế tệp AudioBook; bản sao lưu nằm ở " + bakName);
            }
            throw new IllegalStateException("Không thể hoàn tất ghi tệp AudioBook: " + fileName);
        }

        fileMap.remove(tmpName);
        fileMap.put(fileName, finalUri);
        if (backedUpUri != null) {
            try {
                if (DocumentsContract.deleteDocument(resolver, backedUpUri)) {
                    fileMap.remove(bakName);
                } else {
                    android.util.Log.w("EbookFolderPicker", "Could not remove temporary AudioBook backup: " + bakName);
                }
            } catch (Exception cleanupErr) {
                fileMap.remove(bakName);
            }
        }
    }

    private static boolean deleteDocumentTree(DocumentFile node) {
        if (node == null) return true;
        if (node.isDirectory()) {
            DocumentFile[] children = node.listFiles();
            if (children != null) {
                for (DocumentFile child : children) {
                    if (!deleteDocumentTree(child)) {
                        return false;
                    }
                }
            }
        }
        return node.delete();
    }

    @PluginMethod
    public void readAudioBookFile(PluginCall call) {
        String uriValue = call.getString("uri");
        String rawBookDir = call.getString("bookDir");
        String rawFileName = call.getString("fileName");
        String encoding = call.getString("encoding", "utf8");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục gốc.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                String bookDir = validateAudioBookSegment(rawBookDir, "tên thư mục AudioBook");
                String fileName = validateAudioBookSegment(rawFileName, "tên tệp AudioBook");
                Uri treeUri = Uri.parse(uriValue);
                synchronized (getFolderMutationLock(uriValue)) {
                    byte[] bytes = null;
                    for (int attempt = 0; attempt < 2; attempt++) {
                        Uri bookDirUri = resolveAudioBookDirUri(uriValue, treeUri, bookDir, false);
                        if (bookDirUri == null) {
                            break;
                        }
                        Map<String, Uri> fileMap = getAudioBookFileUriMap(uriValue, treeUri, bookDirUri, bookDir);
                        Uri targetUri = fileMap.get(fileName);
                        if (targetUri == null) {
                            if (attempt == 0) {
                                invalidateAudioBookCache(uriValue, bookDir);
                                continue;
                            }
                            break;
                        }
                        try (InputStream input = getContext().getContentResolver().openInputStream(targetUri)) {
                            if (input == null) {
                                if (attempt == 0) {
                                    invalidateAudioBookCache(uriValue, bookDir);
                                    continue;
                                }
                                throw new IllegalStateException("Không thể đọc tệp AudioBook: " + fileName);
                            }
                            bytes = readAllBytes(input);
                            break;
                        } catch (java.io.FileNotFoundException missingError) {
                            if (attempt == 0) {
                                invalidateAudioBookCache(uriValue, bookDir);
                                continue;
                            }
                            bytes = null;
                            break;
                        }
                    }

                    JSObject response = new JSObject();
                    if (bytes == null) {
                        response.put("exists", false);
                        call.resolve(response);
                        return;
                    }
                    response.put("exists", true);
                    response.put("mimeType", inferAudioBookMimeType(fileName));
                    if ("base64".equalsIgnoreCase(encoding)) {
                        response.put("content", Base64.encodeToString(bytes, Base64.NO_WRAP));
                    } else {
                        response.put("content", new String(bytes, StandardCharsets.UTF_8));
                    }
                    call.resolve(response);
                }
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể đọc dữ liệu AudioBook: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void scanAudioBookPackages(PluginCall call) {
        String uriValue = call.getString("uri");
        JSArray bookDirs = call.getArray("bookDirs");
        boolean scanAll = Boolean.TRUE.equals(call.getBoolean("scanAll", false));
        if (uriValue == null || uriValue.isEmpty() || (!scanAll && bookDirs == null)) {
            call.reject("Thiếu thư mục gốc hoặc danh sách gói AudioBook.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                synchronized (getFolderMutationLock(uriValue)) {
                    DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                    if (root == null || !root.isDirectory()) {
                        throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                    }
                    DocumentFile audioRoot = findChildDirectoryFlexible(root, "AudioBook", false);

                    Map<String, DocumentFile> dirByExactName = new HashMap<>();
                    Map<String, DocumentFile> dirByNormalizedKey = new HashMap<>();
                    List<DocumentFile> allBookFolders = new ArrayList<>();
                    if (audioRoot != null && audioRoot.isDirectory()) {
                        DocumentFile[] entries = audioRoot.listFiles();
                        if (entries != null) {
                            for (DocumentFile entry : entries) {
                                if (entry == null || !entry.isDirectory() || entry.getName() == null) continue;
                                String entryName = entry.getName();
                                dirByExactName.put(entryName, entry);
                                String normKey = normalizeSegmentKey(entryName);
                                if (!dirByNormalizedKey.containsKey(normKey)) {
                                    dirByNormalizedKey.put(normKey, entry);
                                }
                                allBookFolders.add(entry);
                            }
                        }
                    }

                    List<JSObject> packages = new ArrayList<>();
                    if (scanAll) {
                        for (DocumentFile bookFolder : allBookFolders) {
                            String realDirName = bookFolder.getName();
                            if (realDirName == null || realDirName.trim().isEmpty()) continue;
                            JSObject packageEntry = readAudioBookPackageEntry(bookFolder, realDirName);
                            if (packageEntry.has("manifestContent")) {
                                packages.add(packageEntry);
                            }
                        }
                    } else if (bookDirs != null) {
                        for (int index = 0; index < bookDirs.length(); index++) {
                            String requestedDir = validateAudioBookSegment(
                                bookDirs.optString(index, ""),
                                "tên thư mục AudioBook"
                            );
                            DocumentFile bookFolder = dirByExactName.get(requestedDir);
                            if (bookFolder == null) {
                                bookFolder = dirByNormalizedKey.get(normalizeSegmentKey(requestedDir));
                            }
                            if (bookFolder != null && !bookFolder.isDirectory()) {
                                throw new IllegalStateException("Gói AudioBook '" + requestedDir + "' không phải là thư mục.");
                            }
                            String resolvedDirName = bookFolder != null && bookFolder.getName() != null
                                ? bookFolder.getName()
                                : requestedDir;
                            packages.add(readAudioBookPackageEntry(bookFolder, resolvedDirName));
                        }
                    }

                    JSObject response = new JSObject();
                    response.put("packages", JSArray.from(packages.toArray(new JSObject[0])));
                    call.resolve(response);
                }
            } catch (Exception error) {
                call.reject("Không thể quét thư mục AudioBook.", error);
            }
        });
    }

    private JSObject readAudioBookPackageEntry(DocumentFile bookFolder, String bookDirName) throws Exception {
        List<JSObject> files = new ArrayList<>();
        String manifestContent = null;
        if (bookFolder != null && bookFolder.isDirectory()) {
            DocumentFile[] children = bookFolder.listFiles();
            if (children != null) {
                for (DocumentFile file : children) {
                    if (file == null || !file.isFile() || file.getName() == null) continue;
                    String fileName = file.getName();
                    JSObject fileEntry = new JSObject();
                    fileEntry.put("fileName", fileName);
                    fileEntry.put("sizeBytes", Math.max(0, file.length()));
                    files.add(fileEntry);
                    if ("manifest.json".equals(fileName)) {
                        if (file.length() > 10_000_000) {
                            throw new IllegalStateException("Manifest AudioBook vượt quá dung lượng cho phép.");
                        }
                        try (InputStream input = getContext().getContentResolver().openInputStream(file.getUri())) {
                            if (input == null) {
                                throw new IllegalStateException("Không thể đọc manifest AudioBook.");
                            }
                            manifestContent = new String(
                                readAllBytes(input),
                                StandardCharsets.UTF_8
                            );
                        }
                    }
                }
            }
        }
        JSObject packageEntry = new JSObject();
        packageEntry.put("bookDir", bookDirName);
        packageEntry.put("files", JSArray.from(files.toArray(new JSObject[0])));
        if (manifestContent != null) packageEntry.put("manifestContent", manifestContent);
        return packageEntry;
    }

    @PluginMethod
    public void writeAudioBookFile(PluginCall call) {
        String uriValue = call.getString("uri");
        String rawBookDir = call.getString("bookDir");
        String rawFileName = call.getString("fileName");
        String content = call.getString("content");
        String encoding = call.getString("encoding", "utf8");
        String mimeType = call.getString("mimeType");
        if (uriValue == null || uriValue.isEmpty() || content == null) {
            call.reject("Thiếu thông tin thư mục hoặc nội dung AudioBook.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                String bookDir = validateAudioBookSegment(rawBookDir, "tên thư mục AudioBook");
                String fileName = validateAudioBookSegment(rawFileName, "tên tệp AudioBook");
                byte[] payload = "base64".equalsIgnoreCase(encoding)
                    ? Base64.decode(content, Base64.DEFAULT)
                    : content.getBytes(StandardCharsets.UTF_8);
                String resolvedMime = (mimeType != null && !mimeType.trim().isEmpty())
                    ? mimeType.trim()
                    : inferAudioBookMimeType(fileName);
                Uri treeUri = Uri.parse(uriValue);

                synchronized (getFolderMutationLock(uriValue)) {
                    try {
                        writeDocumentBytesAtomicCached(uriValue, treeUri, bookDir, fileName, resolvedMime, payload);
                    } catch (Exception firstError) {
                        invalidateAudioBookCache(uriValue, bookDir);
                        writeDocumentBytesAtomicCached(uriValue, treeUri, bookDir, fileName, resolvedMime, payload);
                    }
                }

                JSObject response = new JSObject();
                response.put("written", true);
                response.put("sizeBytes", payload.length);
                call.resolve(response);
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể lưu tệp AudioBook: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void writeAudioBookFiles(PluginCall call) {
        String uriValue = call.getString("uri");
        String rawBookDir = call.getString("bookDir");
        JSArray files = call.getArray("files");
        if (uriValue == null || uriValue.isEmpty() || files == null) {
            call.reject("Thiếu thông tin thư mục hoặc danh sách tệp AudioBook.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                String bookDir = validateAudioBookSegment(rawBookDir, "tên thư mục AudioBook");
                Uri treeUri = Uri.parse(uriValue);
                int writtenCount = 0;
                long totalBytes = 0L;

                synchronized (getFolderMutationLock(uriValue)) {
                    for (int i = 0; i < files.length(); i++) {
                        org.json.JSONObject item = files.optJSONObject(i);
                        if (item == null) continue;
                        String rawFileName = item.optString("fileName", "");
                        String content = item.optString("content", null);
                        if (rawFileName.isEmpty() || content == null) continue;
                        String encoding = item.optString("encoding", "utf8");
                        String mimeType = item.optString("mimeType", "");
                        String fileName = validateAudioBookSegment(rawFileName, "tên tệp AudioBook");
                        byte[] payload = "base64".equalsIgnoreCase(encoding)
                            ? Base64.decode(content, Base64.DEFAULT)
                            : content.getBytes(StandardCharsets.UTF_8);
                        String resolvedMime = !mimeType.trim().isEmpty()
                            ? mimeType.trim()
                            : inferAudioBookMimeType(fileName);
                        try {
                            writeDocumentBytesAtomicCached(uriValue, treeUri, bookDir, fileName, resolvedMime, payload);
                        } catch (Exception firstError) {
                            invalidateAudioBookCache(uriValue, bookDir);
                            writeDocumentBytesAtomicCached(uriValue, treeUri, bookDir, fileName, resolvedMime, payload);
                        }
                        writtenCount++;
                        totalBytes += payload.length;
                    }
                }

                JSObject response = new JSObject();
                response.put("written", writtenCount);
                response.put("totalBytes", totalBytes);
                call.resolve(response);
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể lưu lô tệp AudioBook: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void deleteAudioBookPackage(PluginCall call) {
        String uriValue = call.getString("uri");
        String rawBookDir = call.getString("bookDir");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục gốc.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                String bookDir = validateAudioBookSegment(rawBookDir, "tên thư mục AudioBook");
                boolean deleted = false;
                synchronized (getFolderMutationLock(uriValue)) {
                    invalidateAudioBookCache(uriValue, bookDir);
                    DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                    DocumentFile audioRoot = findChildDirectoryFlexible(root, "AudioBook", false);
                    DocumentFile bookFolder = audioRoot == null ? null : findChildDirectoryFlexible(audioRoot, bookDir, false);
                    if (bookFolder != null && bookFolder.exists()) {
                        deleted = deleteDocumentTree(bookFolder);
                        if (!deleted) {
                            throw new IllegalStateException("Thiết bị lưu trữ không cho phép xóa thư mục AudioBook.");
                        }
                    }
                }
                JSObject response = new JSObject();
                response.put("deleted", deleted);
                call.resolve(response);
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể xóa gói AudioBook: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void deleteAudioBookFile(PluginCall call) {
        String uriValue = call.getString("uri");
        String rawBookDir = call.getString("bookDir");
        String rawFileName = call.getString("fileName");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục gốc.");
            return;
        }

        audioBookIoExecutor.execute(() -> {
            try {
                String bookDir = validateAudioBookSegment(rawBookDir, "tên thư mục AudioBook");
                String fileName = validateAudioBookSegment(rawFileName, "tên tệp AudioBook");
                Uri treeUri = Uri.parse(uriValue);
                boolean deleted = false;
                synchronized (getFolderMutationLock(uriValue)) {
                    Uri bookDirUri = resolveAudioBookDirUri(uriValue, treeUri, bookDir, false);
                    if (bookDirUri != null) {
                        Map<String, Uri> fileMap = getAudioBookFileUriMap(uriValue, treeUri, bookDirUri, bookDir);
                        Uri targetUri = fileMap.get(fileName);
                        if (targetUri != null) {
                            try {
                                deleted = DocumentsContract.deleteDocument(getContext().getContentResolver(), targetUri);
                                if (!deleted) {
                                    throw new IllegalStateException("Không thể xóa tệp AudioBook: " + fileName);
                                }
                                fileMap.remove(fileName);
                            } catch (java.io.FileNotFoundException ignored) {
                                fileMap.remove(fileName);
                                deleted = false;
                            }
                        } else {
                            invalidateAudioBookCache(uriValue, bookDir);
                        }
                    }
                }

                JSObject response = new JSObject();
                response.put("deleted", deleted);
                call.resolve(response);
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể xóa tệp AudioBook: " + reason, error);
            }
        });
    }

    @PluginMethod
    public void compressAudioToM4a(PluginCall call) {
        compressAudioInternal(call, false);
    }

    @PluginMethod
    public void compressAudioToOpus(PluginCall call) {
        compressAudioInternal(call, true);
    }

    private void compressAudioInternal(PluginCall call, boolean useOpus) {
        if (useOpus && Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            JSObject unsupported = new JSObject();
            unsupported.put("compressed", false);
            unsupported.put("reason", "opus-requires-android-10");
            call.resolve(unsupported);
            return;
        }
        String requestId = call.getString("requestId");
        if (requestId == null || requestId.trim().isEmpty()) {
            requestId = Long.toHexString(System.nanoTime());
        }
        final String compressionId = requestId;
        final String codecLabel = useOpus ? "Opus" : "AAC";
        String base64Audio = call.getString("base64");
        Integer sampleRateObj = call.getInt("sampleRate", 24000);
        Integer channelsObj = call.getInt("channels", 1);
        Integer bitrateObj = call.getInt("bitrateKbps", useOpus ? 32 : 56);
        int fallbackSampleRate = sampleRateObj != null ? sampleRateObj : 24000;
        int fallbackChannels = channelsObj != null ? channelsObj : 1;
        int bitrateKbps = useOpus
            ? Math.max(16, Math.min(96, bitrateObj != null ? bitrateObj : 32))
            : Math.max(32, Math.min(128, bitrateObj != null ? bitrateObj : 56));
        if (base64Audio == null || base64Audio.isEmpty()) {
            JSObject result = new JSObject();
            result.put("compressed", false);
            result.put("reason", "empty-audio");
            call.resolve(result);
            return;
        }

        AtomicBoolean cancellation = new AtomicBoolean(false);
        audioCompressionCancellations.put(compressionId, cancellation);
        final String[] base64Holder = new String[] { base64Audio };
        audioCompressionExecutor.execute(() -> {
            File tempOut = null;
            MediaCodec encoder = null;
            MediaMuxer muxer = null;
            boolean muxerStarted = false;
            try {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_DEFAULT);
                } catch (Exception ignored) {
                    // Bỏ qua nếu thiết bị không cho phép chỉnh thread priority
                }
                ensureAudioCompressionActive(cancellation);
                String pendingBase64 = base64Holder[0];
                base64Holder[0] = null;
                byte[] inputBytes = Base64.decode(pendingBase64, Base64.DEFAULT);
                pendingBase64 = null;
                ensureAudioCompressionActive(cancellation);
                int sampleRate = fallbackSampleRate > 0 ? fallbackSampleRate : 24000;
                int channels = fallbackChannels > 0 ? fallbackChannels : 1;
                int bitsPerSample = 16;
                int pcmOffset = 0;
                int pcmLength = inputBytes.length;

                if (
                    inputBytes.length >= 44 &&
                    inputBytes[0] == 'R' && inputBytes[1] == 'I' && inputBytes[2] == 'F' && inputBytes[3] == 'F' &&
                    inputBytes[8] == 'W' && inputBytes[9] == 'A' && inputBytes[10] == 'V' && inputBytes[11] == 'E'
                ) {
                    ByteBuffer headerBuf = ByteBuffer.wrap(inputBytes).order(ByteOrder.LITTLE_ENDIAN);
                    int pos = 12;
                    boolean foundData = false;
                    while (pos + 8 <= inputBytes.length) {
                        ensureAudioCompressionActive(cancellation);
                        String chunkId = new String(inputBytes, pos, 4, StandardCharsets.US_ASCII);
                        long chunkSize = headerBuf.getInt(pos + 4) & 0xFFFFFFFFL;
                        if ("fmt ".equals(chunkId) && chunkSize >= 16 && pos + 8 + 16 <= inputBytes.length) {
                            int audioFormat = headerBuf.getShort(pos + 8) & 0xFFFF;
                            if (audioFormat != 1) {
                                throw new IllegalStateException("unsupported-wav-format-" + audioFormat);
                            }
                            channels = headerBuf.getShort(pos + 10) & 0xFFFF;
                            sampleRate = headerBuf.getInt(pos + 12);
                            bitsPerSample = Math.max(8, headerBuf.getShort(pos + 22) & 0xFFFF);
                            if (channels <= 0 || sampleRate < 8000) {
                                throw new IllegalStateException("invalid-wav-sample-rate-or-channel-count");
                            }
                        } else if ("data".equals(chunkId)) {
                            pcmOffset = pos + 8;
                            pcmLength = (int) Math.min(chunkSize, Math.max(0L, (long) inputBytes.length - pcmOffset));
                            foundData = true;
                            break;
                        }
                        long paddedSize = (chunkSize + 1L) & ~1L;
                        long nextPos = (long) pos + 8L + paddedSize;
                        if (nextPos <= pos || nextPos > inputBytes.length) {
                            break;
                        }
                        pos = (int) nextPos;
                    }
                    if (!foundData) {
                        pcmOffset = 44;
                        pcmLength = Math.max(0, inputBytes.length - 44);
                    }
                }

                if (bitsPerSample != 16 || pcmLength < 4) {
                    throw new IllegalStateException("unsupported-pcm-geometry");
                }

                byte[] pcmSource;
                int pcmStartOffset;
                int pcmTotalBytes;
                if (channels == 1) {
                    pcmSource = inputBytes;
                    pcmStartOffset = pcmOffset;
                    pcmTotalBytes = pcmLength & ~1;
                } else {
                    int bytesPerFrame = channels * 2;
                    int frameCount = pcmLength / bytesPerFrame;
                    byte[] downmixed = new byte[frameCount * 2];
                    ByteBuffer src = ByteBuffer.wrap(inputBytes, pcmOffset, frameCount * bytesPerFrame)
                        .order(ByteOrder.LITTLE_ENDIAN);
                    ByteBuffer dst = ByteBuffer.wrap(downmixed).order(ByteOrder.LITTLE_ENDIAN);
                    for (int f = 0; f < frameCount; f++) {
                        if ((f & 0x3FFF) == 0) ensureAudioCompressionActive(cancellation);
                        int sum = 0;
                        for (int ch = 0; ch < channels; ch++) {
                            sum += src.getShort();
                        }
                        dst.putShort((short) Math.max(-32768, Math.min(32767, sum / channels)));
                    }
                    pcmSource = downmixed;
                    pcmStartOffset = 0;
                    pcmTotalBytes = downmixed.length;
                }

                if (pcmTotalBytes < 2) {
                    throw new IllegalStateException("unsupported-pcm-geometry");
                }

                if (useOpus) {
                    int opusSampleRate = pickNearestOpusSampleRate(sampleRate);
                    if (opusSampleRate != sampleRate) {
                        pcmSource = resampleMonoPcm16(pcmSource, pcmStartOffset, pcmTotalBytes, sampleRate, opusSampleRate, cancellation);
                        pcmStartOffset = 0;
                        pcmTotalBytes = pcmSource.length;
                        sampleRate = opusSampleRate;
                    }
                }

                int totalSamples = pcmTotalBytes / 2;
                int durationMs = (int) Math.round((totalSamples * 1000.0) / sampleRate);

                ensureAudioCompressionActive(cancellation);
                if (useOpus && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tempOut = File.createTempFile("khosach-opus-", ".ogg", getContext().getCacheDir());
                    MediaFormat format = MediaFormat.createAudioFormat(
                        MediaFormat.MIMETYPE_AUDIO_OPUS,
                        sampleRate,
                        1
                    );
                    format.setInteger(MediaFormat.KEY_BIT_RATE, bitrateKbps * 1000);
                    format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);

                    encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS);
                    boolean configured = false;
                    int[] complexityAttempts = new int[] { 0, 2 };
                    for (int complexity : complexityAttempts) {
                        try {
                            MediaFormat attemptFormat = MediaFormat.createAudioFormat(
                                MediaFormat.MIMETYPE_AUDIO_OPUS,
                                sampleRate,
                                1
                            );
                            attemptFormat.setInteger(MediaFormat.KEY_BIT_RATE, bitrateKbps * 1000);
                            attemptFormat.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);
                            attemptFormat.setInteger(MediaFormat.KEY_COMPLEXITY, complexity);
                            encoder.configure(attemptFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                            configured = true;
                            break;
                        } catch (Exception complexityIgnored) {
                            encoder.reset();
                        }
                    }
                    if (!configured) {
                        MediaFormat fallbackFormat = MediaFormat.createAudioFormat(
                            MediaFormat.MIMETYPE_AUDIO_OPUS,
                            sampleRate,
                            1
                        );
                        fallbackFormat.setInteger(MediaFormat.KEY_BIT_RATE, bitrateKbps * 1000);
                        fallbackFormat.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);
                        encoder.configure(fallbackFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    }
                    encoder.start();

                    muxer = new MediaMuxer(tempOut.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_OGG);
                } else {
                    tempOut = File.createTempFile("khosach-aac-", ".m4a", getContext().getCacheDir());
                    MediaFormat format = MediaFormat.createAudioFormat(
                        MediaFormat.MIMETYPE_AUDIO_AAC,
                        sampleRate,
                        1
                    );
                    format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
                    format.setInteger(MediaFormat.KEY_BIT_RATE, bitrateKbps * 1000);
                    format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);

                    encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
                    encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    encoder.start();

                    muxer = new MediaMuxer(tempOut.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
                }

                int trackIndex = -1;
                MediaCodec.BufferInfo bufferInfo = new MediaCodec.BufferInfo();
                int pcmCursor = 0;
                long samplesFed = 0L;
                long lastPtsUs = -1L;
                boolean inputDone = false;
                boolean outputDone = false;
                boolean wroteAudioSample = false;

                long startMs = System.currentTimeMillis();
                long lastProgressMs = startMs;
                long stallTimeoutMs = 20_000L;
                long maxTotalMs = Math.max(90_000L, (long) durationMs * 2L);

                while (!outputDone) {
                    ensureAudioCompressionActive(cancellation);
                    long nowMs = System.currentTimeMillis();
                    if (nowMs - lastProgressMs > stallTimeoutMs || nowMs - startMs > maxTotalMs) {
                        throw new IllegalStateException(
                            codecLabel.toLowerCase(Locale.ROOT) + "-encoder-timeout (fed=" + pcmCursor + "/" + pcmTotalBytes +
                            ", elapsedMs=" + (nowMs - startMs) +
                            ", stallMs=" + (nowMs - lastProgressMs) +
                            ", muxerStarted=" + muxerStarted +
                            ", wroteSample=" + wroteAudioSample + ")"
                        );
                    }

                    boolean madeProgress = false;

                    for (int feedIter = 0; !inputDone && feedIter < 64; feedIter++) {
                        ensureAudioCompressionActive(cancellation);
                        int inputIndex = encoder.dequeueInputBuffer(0);
                        if (inputIndex < 0) {
                            break;
                        }
                        ByteBuffer inputBuffer = encoder.getInputBuffer(inputIndex);
                        if (inputBuffer == null) {
                            break;
                        }
                        inputBuffer.clear();
                        int remaining = (pcmTotalBytes - pcmCursor) & ~1;
                        if (remaining <= 0) {
                            long ptsUs = (samplesFed * 1_000_000L) / sampleRate;
                            encoder.queueInputBuffer(
                                inputIndex,
                                0,
                                0,
                                ptsUs,
                                MediaCodec.BUFFER_FLAG_END_OF_STREAM
                            );
                            inputDone = true;
                            madeProgress = true;
                        } else {
                            int chunkBytes = Math.min(inputBuffer.capacity(), remaining) & ~1;
                            if (chunkBytes <= 0) {
                                long ptsUs = (samplesFed * 1_000_000L) / sampleRate;
                                encoder.queueInputBuffer(
                                    inputIndex,
                                    0,
                                    0,
                                    ptsUs,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM
                                );
                                inputDone = true;
                                madeProgress = true;
                                break;
                            }
                            inputBuffer.put(pcmSource, pcmStartOffset + pcmCursor, chunkBytes);
                            long ptsUs = (samplesFed * 1_000_000L) / sampleRate;
                            pcmCursor += chunkBytes;
                            samplesFed += chunkBytes / 2;
                            encoder.queueInputBuffer(inputIndex, 0, chunkBytes, ptsUs, 0);
                            madeProgress = true;
                        }
                    }

                    while (!outputDone) {
                        ensureAudioCompressionActive(cancellation);
                        long drainTimeoutUs = !madeProgress ? 500L : 0L;
                        int outputIndex = encoder.dequeueOutputBuffer(bufferInfo, drainTimeoutUs);
                        if (outputIndex == MediaCodec.INFO_TRY_AGAIN_LATER) {
                            break;
                        } else if (outputIndex == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) {
                            madeProgress = true;
                        } else if (outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                            if (muxerStarted) {
                                throw new IllegalStateException(codecLabel + " encoder format changed twice");
                            }
                            MediaFormat newFormat = encoder.getOutputFormat();
                            trackIndex = muxer.addTrack(newFormat);
                            muxer.start();
                            muxerStarted = true;
                            madeProgress = true;
                        } else if (outputIndex >= 0) {
                            ByteBuffer encodedData = encoder.getOutputBuffer(outputIndex);
                            if ((bufferInfo.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                                bufferInfo.size = 0;
                            }
                            if (encodedData != null && bufferInfo.size > 0) {
                                if (!muxerStarted) {
                                    throw new IllegalStateException("Muxer started without " + codecLabel + " output format");
                                }
                                if (bufferInfo.presentationTimeUs <= lastPtsUs) {
                                    bufferInfo.presentationTimeUs = lastPtsUs + 1L;
                                }
                                lastPtsUs = bufferInfo.presentationTimeUs;
                                encodedData.position(bufferInfo.offset);
                                encodedData.limit(bufferInfo.offset + bufferInfo.size);
                                muxer.writeSampleData(trackIndex, encodedData, bufferInfo);
                                wroteAudioSample = true;
                            }
                            encoder.releaseOutputBuffer(outputIndex, false);
                            madeProgress = true;
                            if ((bufferInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                outputDone = true;
                                break;
                            }
                        } else {
                            break;
                        }
                    }

                    if (madeProgress) {
                        lastProgressMs = System.currentTimeMillis();
                    }
                }

                if (!wroteAudioSample) {
                    throw new IllegalStateException(codecLabel + " encoder produced no audio samples.");
                }
                muxer.stop();
                muxerStarted = false;
                muxer.release();
                muxer = null;
                ensureAudioCompressionActive(cancellation);
                byte[] outBytes;
                try (FileInputStream fis = new FileInputStream(tempOut)) {
                    outBytes = readAllBytes(fis);
                }
                if (useOpus) {
                    if (
                        outBytes.length < 28 ||
                        outBytes[0] != 'O' || outBytes[1] != 'g' ||
                        outBytes[2] != 'g' || outBytes[3] != 'S'
                    ) {
                        throw new IllegalStateException("MediaMuxer returned an empty or invalid Ogg Opus file.");
                    }
                } else {
                    if (
                        outBytes.length < 16 ||
                        outBytes[4] != 'f' || outBytes[5] != 't' ||
                        outBytes[6] != 'y' || outBytes[7] != 'p'
                    ) {
                        throw new IllegalStateException("MediaMuxer returned an empty or invalid M4A file.");
                    }
                }

                JSObject response = new JSObject();
                response.put("compressed", true);
                response.put("base64", Base64.encodeToString(outBytes, Base64.NO_WRAP));
                response.put("mimeType", useOpus ? "audio/ogg" : "audio/mp4");
                response.put("extension", useOpus ? "ogg" : "m4a");
                response.put("durationMs", durationMs);
                response.put("sampleRate", sampleRate);
                response.put("channels", 1);
                response.put("bitrateKbps", bitrateKbps);
                call.resolve(response);
            } catch (Exception error) {
                String detail = error.getClass().getSimpleName();
                if (error.getMessage() != null && !error.getMessage().trim().isEmpty()) {
                    detail += ": " + error.getMessage();
                }
                if (cancellation.get()) {
                    android.util.Log.i("EbookFolderPicker", codecLabel + " compression cancelled (" + compressionId + ").");
                } else {
                    android.util.Log.e("EbookFolderPicker", codecLabel + " compression failed (" + compressionId + "): " + detail, error);
                }
                JSObject fallback = new JSObject();
                fallback.put("compressed", false);
                fallback.put("reason", cancellation.get() ? "cancelled" : detail);
                call.resolve(fallback);
            } finally {
                audioCompressionCancellations.remove(compressionId, cancellation);
                if (encoder != null) {
                    try {
                        encoder.stop();
                    } catch (Exception ignored) {
                    }
                    try {
                        encoder.release();
                    } catch (Exception ignored) {
                    }
                }
                if (muxer != null) {
                    if (muxerStarted) {
                        try {
                            muxer.stop();
                        } catch (Exception ignored) {
                        }
                    }
                    try {
                        muxer.release();
                    } catch (Exception ignored) {
                    }
                }
                if (tempOut != null && tempOut.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tempOut.delete();
                }
            }
        });
    }

    private static int pickNearestOpusSampleRate(int rate) {
        if (rate == 8000 || rate == 12000 || rate == 16000 || rate == 24000 || rate == 48000) {
            return rate;
        }
        return rate > 24000 ? 48000 : 24000;
    }

    private static byte[] resampleMonoPcm16(
        byte[] srcBytes,
        int srcOffset,
        int srcLenBytes,
        int srcRate,
        int dstRate,
        AtomicBoolean cancellation
    ) {
        int srcSamples = srcLenBytes / 2;
        if (srcSamples <= 1 || srcRate == dstRate) {
            return Arrays.copyOfRange(srcBytes, srcOffset, srcOffset + (srcLenBytes & ~1));
        }
        int dstSamples = Math.max(1, (int) Math.round((srcSamples * (double) dstRate) / srcRate));
        byte[] out = new byte[dstSamples * 2];
        ByteBuffer srcBuf = ByteBuffer.wrap(srcBytes, srcOffset, srcSamples * 2).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer dstBuf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN);
        double ratio = (double) srcRate / (double) dstRate;
        for (int i = 0; i < dstSamples; i++) {
            if ((i & 0x3FFF) == 0) ensureAudioCompressionActive(cancellation);
            double srcPos = i * ratio;
            int idx0 = Math.min(srcSamples - 1, (int) srcPos);
            int idx1 = Math.min(srcSamples - 1, idx0 + 1);
            double frac = srcPos - idx0;
            short s0 = srcBuf.getShort(idx0 * 2);
            short s1 = srcBuf.getShort(idx1 * 2);
            int sample = (int) Math.round(s0 + (s1 - s0) * frac);
            dstBuf.putShort((short) Math.max(-32768, Math.min(32767, sample)));
        }
        return out;
    }

    @PluginMethod
    public void synthesizeEdgeTts(PluginCall call) {
        String rawSsml = call.getString("ssml");
        if (rawSsml == null || rawSsml.trim().isEmpty()) {
            call.reject("Thiếu nội dung SSML cho Edge TTS.");
            return;
        }
        String reqId = call.getString("requestId");
        if (reqId == null || reqId.trim().isEmpty()) {
            reqId = "edge-" + Long.toHexString(System.nanoTime());
        }
        final String synthesisId = reqId.trim();
        final String ssml = rawSsml.trim();
        JSArray rawTurns = call.getArray("turns");
        final List<EdgeTtsClient.TurnSpec> turns = EdgeTtsClient.parseTurnsJson(rawTurns != null ? rawTurns.toString() : null);
        final EdgeTtsClient.CancelHandle cancelHandle = new EdgeTtsClient.CancelHandle();
        edgeTtsCancellations.put(synthesisId, cancelHandle);

        edgeTtsExecutor.execute(() -> {
            try {
                byte[] mp3Bytes = EdgeTtsClient.synthesizeOrStream(ssml, turns, cancelHandle, null);
                int durationMs = EdgeTtsClient.readMp3DurationMs(mp3Bytes);
                JSObject result = new JSObject();
                result.put("base64", Base64.encodeToString(mp3Bytes, Base64.NO_WRAP));
                result.put("mimeType", EdgeTtsClient.MIME_TYPE);
                result.put("durationMs", durationMs);
                result.put("compressed", false);
                call.resolve(result);
            } catch (Exception error) {
                call.reject(
                    error.getMessage() != null ? error.getMessage() : "Không thể tạo giọng đọc Edge TTS.",
                    error
                );
            } finally {
                edgeTtsCancellations.remove(synthesisId, cancelHandle);
            }
        });
    }

    @PluginMethod
    public void cancelAudioCompression(PluginCall call) {
        String requestId = call.getString("requestId");
        if (requestId == null || requestId.trim().isEmpty()) {
            call.reject("Thiếu mã yêu cầu nén âm thanh cần hủy.");
            return;
        }
        AtomicBoolean cancellation = audioCompressionCancellations.get(requestId);
        if (cancellation != null) cancellation.set(true);
        EdgeTtsClient.CancelHandle edgeCancel = edgeTtsCancellations.get(requestId);
        if (edgeCancel != null) edgeCancel.cancel();
        call.resolve();
    }

    private static void ensureAudioCompressionActive(AtomicBoolean cancellation) {
        if (cancellation.get()) {
            throw new IllegalStateException("Audio compression cancelled");
        }
    }

    private static byte[] readAllBytes(InputStream input) throws java.io.IOException {
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[32768];
        int count;
        while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        return output.toByteArray();
    }

    private static final String DC_NAMESPACE = "http://purl.org/dc/elements/1.1/";
    private static final String OPF_NAMESPACE = "http://www.idpf.org/2007/opf";
    private static final String KHOSACH_NAMESPACE = "https://khosach.app/ns/metadata";

    private static void copyStream(InputStream input, OutputStream output) throws java.io.IOException {
        byte[] buffer = new byte[64 * 1024];
        int count;
        while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
    }

    private DocumentFile findParentDocument(DocumentFile root, String relativePath) {
        String[] segments = relativePath.replace('\\', '/').split("/");
        String rootName = root.getName() == null ? "Ebooks" : root.getName();
        int firstSegment = segments.length > 0 && segments[0].equals(rootName) ? 1 : 0;
        if (segments.length - firstSegment < 2) {
            if (segments.length - firstSegment == 1) return root;
            throw new IllegalArgumentException("Đường dẫn EPUB không hợp lệ.");
        }

        DocumentFile current = root;
        for (int index = firstSegment; index < segments.length - 1; index++) {
            String segment = segments[index];
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new IllegalArgumentException("Đường dẫn EPUB không hợp lệ.");
            }
            current = current.findFile(segment);
            if (current == null || !current.isDirectory()) return null;
        }
        return current;
    }

    private String normalizeRelativeCachePath(DocumentFile root, String relativePath) {
        String cachePath = relativePath.replace('\\', '/');
        String rootPrefix = (root.getName() == null ? "Ebooks" : root.getName()) + "/";
        if (cachePath.toLowerCase(Locale.ROOT).startsWith(rootPrefix.toLowerCase(Locale.ROOT))) {
            cachePath = cachePath.substring(rootPrefix.length());
        }
        return cachePath;
    }

    private Uri getScannedEbookUri(String treeUri, DocumentFile root, String relativePath) {
        String cachePath = normalizeRelativeCachePath(root, relativePath);
        String resolvedKey = treeUri + "|" + cachePath.toLowerCase(Locale.ROOT);
        Uri resolvedUri = resolvedEbookUrisByKey.get(resolvedKey);
        if (resolvedUri != null) {
            return resolvedUri;
        }
        return lastScannedTreeUri != null && lastScannedTreeUri.equals(treeUri)
            ? scannedEbookUrisByPath.get(cachePath.toLowerCase(Locale.ROOT))
            : null;
    }

    private void invalidateCachedEbookUri(String treeUri, DocumentFile root, String relativePath) {
        String cachePath = normalizeRelativeCachePath(root, relativePath).toLowerCase(Locale.ROOT);
        resolvedEbookUrisByKey.remove(treeUri + "|" + cachePath);
        if (lastScannedTreeUri != null && lastScannedTreeUri.equals(treeUri)) {
            scannedEbookUrisByPath.remove(cachePath);
        }
    }

    private Uri resolveEbookUriByTreeWalk(Uri treeUri, DocumentFile root, String relativePath) {
        String[] pathSegments = relativePath.replace('\\', '/').split("/");
        String rootName = root.getName() == null ? "Ebooks" : root.getName();
        int firstSegment = pathSegments.length > 0 && pathSegments[0].equals(rootName) ? 1 : 0;
        if (firstSegment >= pathSegments.length) {
            throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
        }

        String documentId = DocumentsContract.getTreeDocumentId(treeUri);
        String mimeType = DocumentsContract.Document.MIME_TYPE_DIR;
        String[] projection = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };

        for (int segmentIndex = firstSegment; segmentIndex < pathSegments.length; segmentIndex++) {
            String segment = pathSegments[segmentIndex];
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
            }

            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, documentId);
            String nextDocumentId = null;
            String nextMimeType = null;
            try (Cursor cursor = getContext().getContentResolver().query(
                childrenUri,
                projection,
                null,
                null,
                null
            )) {
                if (cursor == null) {
                    throw new IllegalStateException("Không thể đọc thư mục chứa ebook.");
                }
                int documentIdIndex = cursor.getColumnIndexOrThrow(
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID
                );
                int displayNameIndex = cursor.getColumnIndexOrThrow(
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME
                );
                int mimeTypeIndex = cursor.getColumnIndexOrThrow(
                    DocumentsContract.Document.COLUMN_MIME_TYPE
                );
                while (cursor.moveToNext()) {
                    if (segment.equals(cursor.getString(displayNameIndex))) {
                        nextDocumentId = cursor.getString(documentIdIndex);
                        nextMimeType = cursor.getString(mimeTypeIndex);
                        break;
                    }
                }
            }

            if (nextDocumentId == null) {
                throw new IllegalStateException("Không tìm thấy tệp ebook trong thư mục đã chọn.");
            }
            boolean isLastSegment = segmentIndex == pathSegments.length - 1;
            if (!isLastSegment &&
                !DocumentsContract.Document.MIME_TYPE_DIR.equals(nextMimeType)) {
                throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
            }
            documentId = nextDocumentId;
            mimeType = nextMimeType;
        }

        if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType)) {
            throw new IllegalArgumentException("Đường dẫn được chọn không phải tệp ebook.");
        }

        Uri resolvedUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId);
        String cachePath = normalizeRelativeCachePath(root, relativePath).toLowerCase(Locale.ROOT);
        resolvedEbookUrisByKey.put(treeUri.toString() + "|" + cachePath, resolvedUri);
        return resolvedUri;
    }

    private long queryDocumentLastModified(Uri fileUri) {
        String[] projection = { DocumentsContract.Document.COLUMN_LAST_MODIFIED };
        try (Cursor cursor = getContext().getContentResolver().query(fileUri, projection, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
                if (idx >= 0 && !cursor.isNull(idx)) {
                    return Math.max(0L, cursor.getLong(idx));
                }
            }
        } catch (Exception ignored) {
            // Bỏ qua nếu provider không hỗ trợ truy vấn lastModified trực tiếp
        }
        return 0L;
    }

    private void copyUriToFileFast(Uri fileUri, File cachedFile) throws Exception {
        boolean copiedViaChannel = false;
        try (AssetFileDescriptor afd = getContext().getContentResolver().openAssetFileDescriptor(fileUri, "r")) {
            if (afd != null && afd.getLength() > 0) {
                try (
                    FileInputStream fis = afd.createInputStream();
                    FileOutputStream fos = new FileOutputStream(cachedFile);
                    FileChannel inChannel = fis.getChannel();
                    FileChannel outChannel = fos.getChannel()
                ) {
                    long totalSize = afd.getLength();
                    long transferred = 0L;
                    while (transferred < totalSize) {
                        long step = inChannel.transferTo(transferred, totalSize - transferred, outChannel);
                        if (step <= 0) break;
                        transferred += step;
                    }
                    outChannel.force(false);
                    if (transferred == totalSize) {
                        copiedViaChannel = true;
                    }
                }
            }
        } catch (Exception ignored) {
            // Provider có thể trả pipe không seekable -> fallback sang đọc luồng buffer lớn
        }

        if (!copiedViaChannel) {
            try (
                InputStream input = getContext().getContentResolver().openInputStream(fileUri);
                FileOutputStream output = new FileOutputStream(cachedFile)
            ) {
                if (input == null) {
                    throw new IllegalStateException("Không thể đọc nội dung tệp ebook.");
                }
                byte[] buffer = new byte[256 * 1024];
                int bytesRead;
                while ((bytesRead = input.read(buffer)) != -1) {
                    output.write(buffer, 0, bytesRead);
                }
                output.flush();
            }
        }
    }

    private void cleanupStaleReaderTempFiles() {
        try {
            File cacheDir = getContext().getCacheDir();
            if (cacheDir == null || !cacheDir.isDirectory()) return;
            File[] files = cacheDir.listFiles();
            if (files == null) return;
            long staleBefore = System.currentTimeMillis() - (6L * 60L * 60L * 1000L);
            for (File file : files) {
                String name = file.getName();
                if (name.startsWith("khosach-reader-") && file.lastModified() > 0 && file.lastModified() < staleBefore) {
                    file.delete();
                }
            }
        } catch (Exception ignored) {
            // Bỏ qua lỗi dọn rác bộ nhớ tạm
        }
    }

    private static String normalizeZipEntryPath(String rawPath) {
        if (rawPath == null) return "";
        String normalized = rawPath.replace('\\', '/').trim();
        while (normalized.startsWith("./")) {
            normalized = normalized.substring(2);
        }
        while (normalized.startsWith("/")) {
            normalized = normalized.substring(1);
        }
        return normalized;
    }

    private static String safeUrlDecodePath(String path) {
        if (path == null || !path.contains("%")) return path;
        try {
            return URLDecoder.decode(path.replace("+", "%2B"), StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return path;
        }
    }

    private static boolean zipPathsMatch(String entryName, String targetPath) {
        if (entryName == null || targetPath == null) return false;
        String normEntry = normalizeZipEntryPath(entryName);
        String normTarget = normalizeZipEntryPath(targetPath);
        if (normEntry.equalsIgnoreCase(normTarget)) return true;
        String decodedEntry = normalizeZipEntryPath(safeUrlDecodePath(normEntry));
        String decodedTarget = normalizeZipEntryPath(safeUrlDecodePath(normTarget));
        return decodedEntry.equalsIgnoreCase(decodedTarget);
    }

    private static boolean isUnsafeRelativePath(String path) {
        return path.isEmpty() || path.contains("../") || path.equals("..");
    }

    private String findOpfPath(Uri fileUri) throws Exception {
        byte[] containerBytes = null;
        String fallbackOpfEntry = null;
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                String normName = normalizeZipEntryPath(entry.getName());
                if ("META-INF/container.xml".equalsIgnoreCase(normName)) {
                    containerBytes = readAllBytes(zip);
                    break;
                }
                if (fallbackOpfEntry == null && normName.toLowerCase(Locale.ROOT).endsWith(".opf")) {
                    fallbackOpfEntry = entry.getName();
                }
            }
        }
        if (containerBytes != null) {
            try {
                return parseOpfPath(containerBytes);
            } catch (Exception ignored) {
                if (fallbackOpfEntry != null) return fallbackOpfEntry;
            }
        }
        if (fallbackOpfEntry != null) return fallbackOpfEntry;
        throw new IllegalStateException("Không tìm thấy đường dẫn OPF trong EPUB.");
    }

    private static String findOpfPath(ZipFile zip) throws Exception {
        ZipEntry container = findZipEntryIgnoreCase(zip, "META-INF/container.xml");
        if (container != null) {
            try (InputStream input = zip.getInputStream(container)) {
                return parseOpfPath(readAllBytes(input));
            } catch (Exception ignored) {
                // Fall through to scanning for .opf entries
            }
        }
        Enumeration<? extends ZipEntry> entries = zip.entries();
        while (entries.hasMoreElements()) {
            ZipEntry candidate = entries.nextElement();
            if (!candidate.isDirectory() && candidate.getName().toLowerCase(Locale.ROOT).endsWith(".opf")) {
                return candidate.getName();
            }
        }
        throw new IllegalStateException("EPUB thiếu META-INF/container.xml và tệp OPF.");
    }

    private static ZipEntry findZipEntryIgnoreCase(ZipFile zip, String targetPath) {
        ZipEntry direct = zip.getEntry(targetPath);
        if (direct != null) return direct;
        Enumeration<? extends ZipEntry> entries = zip.entries();
        while (entries.hasMoreElements()) {
            ZipEntry candidate = entries.nextElement();
            if (zipPathsMatch(candidate.getName(), targetPath)) {
                return candidate;
            }
        }
        return null;
    }

    private static String parseOpfPath(byte[] containerBytes) throws Exception {
        if (containerBytes == null || containerBytes.length == 0) {
            throw new IllegalStateException("Không tìm thấy META-INF/container.xml trong EPUB.");
        }
        String rawPath = "";
        try {
            Document container = parseXml(containerBytes);
            NodeList rootfiles = container.getElementsByTagNameNS("*", "rootfile");
            if (rootfiles.getLength() == 0) {
                rootfiles = container.getElementsByTagName("rootfile");
            }
            if (rootfiles.getLength() > 0) {
                rawPath = ((Element) rootfiles.item(0)).getAttribute("full-path");
            }
        } catch (Exception xmlErr) {
            // Lenient regex fallback for malformed container.xml
            String text = new String(stripUtf8Bom(containerBytes), StandardCharsets.UTF_8);
            Matcher matcher = Pattern
                .compile("full-path\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE)
                .matcher(text);
            if (matcher.find()) {
                rawPath = unescapeXmlEntities(matcher.group(1));
            }
        }
        String normalized = normalizeZipEntryPath(safeUrlDecodePath(rawPath));
        if (isUnsafeRelativePath(normalized)) {
            throw new IllegalStateException("Đường dẫn OPF trong container.xml không hợp lệ.");
        }
        return normalized;
    }

    private byte[] readZipEntry(Uri fileUri, String entryName) throws Exception {
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (zipPathsMatch(entry.getName(), entryName)) return readAllBytes(zip);
            }
        }
        throw new IllegalStateException("Không tìm thấy OPF trong EPUB.");
    }

    private JSObject readEpubMetadata(Uri fileUri) throws Exception {
        return readEpubMetadata(fileUri, null);
    }

    private JSObject readEpubMetadata(Uri fileUri, String relativePath) throws Exception {
        String opfPath = null;
        byte[] fallbackOpfBytes = null;
        byte[] fallbackXmlMetadataBytes = null;
        byte[] matchedOpfBytes = null;
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (entry.isDirectory()) continue;
                String rawName = entry.getName();
                String normName = normalizeZipEntryPath(rawName);
                String lowerName = normName.toLowerCase(Locale.ROOT);
                if ("meta-inf/container.xml".equals(lowerName)) {
                    try {
                        opfPath = parseOpfPath(readAllBytes(zip));
                    } catch (Exception ignored) {
                        opfPath = null;
                    }
                } else if (opfPath != null && zipPathsMatch(normName, opfPath)) {
                    matchedOpfBytes = readAllBytes(zip);
                    break;
                } else if (lowerName.endsWith(".opf")) {
                    byte[] opfBytes = readAllBytes(zip);
                    if (fallbackOpfBytes == null) {
                        fallbackOpfBytes = opfBytes;
                    }
                    if (opfPath != null && zipPathsMatch(normName, opfPath)) {
                        matchedOpfBytes = opfBytes;
                        break;
                    }
                } else if (
                    fallbackOpfBytes == null &&
                    fallbackXmlMetadataBytes == null &&
                    (lowerName.endsWith(".xml") || lowerName.endsWith(".ncx")) &&
                    !lowerName.startsWith("meta-inf/") &&
                    entry.getSize() <= 256 * 1024
                ) {
                    byte[] candidate = readAllBytes(zip);
                    if (candidate.length <= 256 * 1024) {
                        String snippet = new String(candidate, 0, Math.min(candidate.length, 4096), StandardCharsets.UTF_8)
                            .toLowerCase(Locale.ROOT);
                        if (
                            snippet.contains("<package") ||
                            (snippet.contains("<metadata") && (snippet.contains("dc:title") || snippet.contains("dc:creator")))
                        ) {
                            fallbackXmlMetadataBytes = candidate;
                        }
                    }
                }
            }
        }

        byte[] opfBytesToParse = matchedOpfBytes;
        if (opfBytesToParse == null && opfPath != null) {
            try {
                opfBytesToParse = readZipEntry(fileUri, opfPath);
            } catch (Exception ignored) {
                opfBytesToParse = null;
            }
        }
        if (opfBytesToParse == null) {
            opfBytesToParse = fallbackOpfBytes != null ? fallbackOpfBytes : fallbackXmlMetadataBytes;
        }

        JSObject metadata = new JSObject();
        if (opfBytesToParse != null && opfBytesToParse.length > 0) {
            try {
                metadata = epubMetadataToJson(parseXml(opfBytesToParse));
            } catch (Exception xmlErr) {
                metadata = extractEpubMetadataLenient(opfBytesToParse);
            }
        }
        applyFilenameMetadataFallback(metadata, relativePath);
        return metadata;
    }

    private static byte[] stripUtf8Bom(byte[] bytes) {
        if (
            bytes != null &&
            bytes.length >= 3 &&
            (bytes[0] & 0xFF) == 0xEF &&
            (bytes[1] & 0xFF) == 0xBB &&
            (bytes[2] & 0xFF) == 0xBF
        ) {
            return Arrays.copyOfRange(bytes, 3, bytes.length);
        }
        return bytes == null ? new byte[0] : bytes;
    }

    private static void safeSetFeature(DocumentBuilderFactory factory, String feature, boolean value) {
        try {
            factory.setFeature(feature, value);
        } catch (ParserConfigurationException | UnsupportedOperationException | IllegalArgumentException ignored) {
            // Android's built-in Harmony XML parser may reject optional JAXP features.
        }
    }

    private static Document parseXml(byte[] bytes) throws Exception {
        byte[] cleanBytes = stripUtf8Bom(bytes);
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        try {
            factory.setXIncludeAware(false);
        } catch (UnsupportedOperationException | IllegalArgumentException ignored) {
            // Harmony/Android XML parser throws "Unknown/0.0" on setXIncludeAware(false).
        }
        try {
            factory.setExpandEntityReferences(false);
        } catch (UnsupportedOperationException | IllegalArgumentException ignored) {
            // Ignore when unsupported by Android XML implementation.
        }
        safeSetFeature(factory, "http://apache.org/xml/features/disallow-doctype-decl", true);
        safeSetFeature(factory, "http://xml.org/sax/features/external-general-entities", false);
        safeSetFeature(factory, "http://xml.org/sax/features/external-parameter-entities", false);
        DocumentBuilder builder = factory.newDocumentBuilder();
        return builder.parse(new java.io.ByteArrayInputStream(cleanBytes));
    }

    private static String unescapeXmlEntities(String input) {
        if (input == null || input.isEmpty()) return "";
        return input
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&#34;", "\"")
            .trim();
    }

    private static String extractFirstTagValue(String xml, String localTagName) {
        Pattern pattern = Pattern.compile(
            "<(?:[a-zA-Z0-9_-]+:)?" + Pattern.quote(localTagName) + "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?" + Pattern.quote(localTagName) + ">",
            Pattern.CASE_INSENSITIVE
        );
        Matcher matcher = pattern.matcher(xml);
        while (matcher.find()) {
            String cleaned = unescapeXmlEntities(matcher.group(1).replaceAll("<[^>]+>", " ").replaceAll("\\s+", " "));
            if (!cleaned.isEmpty()) return cleaned;
        }
        return "";
    }

    private static JSObject extractEpubMetadataLenient(byte[] bytes) {
        JSObject metadata = new JSObject();
        String xml = new String(stripUtf8Bom(bytes), StandardCharsets.UTF_8);
        putIfPresent(metadata, "title", extractFirstTagValue(xml, "title"));
        putIfPresent(metadata, "author", extractFirstTagValue(xml, "creator"));
        putIfPresent(metadata, "publisher", extractFirstTagValue(xml, "publisher"));
        putIfPresent(metadata, "category", extractFirstTagValue(xml, "subject"));
        putIfPresent(metadata, "summary", extractFirstTagValue(xml, "description"));
        Matcher coverMatcher = Pattern
            .compile("khosach:cover-url[\"'][^>]*content\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE)
            .matcher(xml);
        if (coverMatcher.find()) {
            putIfPresent(metadata, "coverUrl", unescapeXmlEntities(coverMatcher.group(1)));
        }
        return metadata;
    }

    private static void applyFilenameMetadataFallback(JSObject metadata, String relativePath) {
        if (relativePath == null || relativePath.trim().isEmpty()) return;
        String currentTitle = metadata.getString("title", "");
        String currentAuthor = metadata.getString("author", "");
        if (!currentTitle.trim().isEmpty() && !currentAuthor.trim().isEmpty()) return;

        String baseName = relativePath.replace('\\', '/');
        int slashIdx = baseName.lastIndexOf('/');
        if (slashIdx >= 0) baseName = baseName.substring(slashIdx + 1);
        baseName = baseName.replaceFirst("(?i)\\.(epub|pdf)$", "");
        baseName = baseName.replaceFirst("(?i)\\s*\\((z-lib\\.org|z-library|zlib|libgen[^)]*)\\)\\s*$", "");
        baseName = baseName.replace('_', ' ').replaceAll("\\s+", " ").trim();
        if (baseName.isEmpty()) return;

        String fallbackTitle = baseName;
        String fallbackAuthor = "";
        int sepIdx = baseName.lastIndexOf(" - ");
        if (sepIdx > 0 && sepIdx < baseName.length() - 3) {
            fallbackTitle = baseName.substring(0, sepIdx).trim();
            fallbackAuthor = baseName.substring(sepIdx + 3).trim();
        }
        if (currentTitle.trim().isEmpty() && !fallbackTitle.isEmpty()) {
            metadata.put("title", fallbackTitle);
        }
        if (currentAuthor.trim().isEmpty() && !fallbackAuthor.isEmpty()) {
            metadata.put("author", fallbackAuthor);
        }
    }

    private static JSObject epubMetadataToJson(Document packageDocument) {
        JSObject metadata = new JSObject();
        putIfPresent(metadata, "title", firstDcText(packageDocument, "title"));
        putIfPresent(metadata, "author", firstAuthorText(packageDocument));
        putIfPresent(metadata, "publisher", firstDcText(packageDocument, "publisher"));
        putIfPresent(metadata, "category", firstDcText(packageDocument, "subject"));
        putIfPresent(metadata, "summary", firstDcText(packageDocument, "description"));
        putIfPresent(metadata, "coverUrl", getCoverUrl(packageDocument));
        return metadata;
    }

    private static String firstDcText(Document document, String localName) {
        NodeList nodes = document.getElementsByTagNameNS(DC_NAMESPACE, localName);
        for (int index = 0; index < nodes.getLength(); index++) {
            String value = nodes.item(index).getTextContent();
            if (value != null && !value.trim().isEmpty()) return value.trim();
        }
        return "";
    }

    private static String firstAuthorText(Document document) {
        NodeList creators = document.getElementsByTagNameNS(DC_NAMESPACE, "creator");
        for (int index = 0; index < creators.getLength(); index++) {
            Element creator = (Element) creators.item(index);
            String role = creatorRole(document, creator);
            if (role.isEmpty() || "aut".equalsIgnoreCase(role)) {
                String value = creator.getTextContent();
                if (value != null && !value.trim().isEmpty()) return value.trim();
            }
        }
        return "";
    }

    private static String creatorRole(Document document, Element creator) {
        String role = creator.getAttributeNS(OPF_NAMESPACE, "role");
        if (role.isEmpty()) role = creator.getAttribute("role");
        if (!role.isEmpty()) return role;

        String id = creator.getAttribute("id");
        if (id.isEmpty()) return "";
        NodeList metas = document.getElementsByTagNameNS("*", "meta");
        for (int index = 0; index < metas.getLength(); index++) {
            Element meta = (Element) metas.item(index);
            if (
                ("#" + id).equals(meta.getAttribute("refines")) &&
                "role".equals(meta.getAttribute("property"))
            ) {
                return meta.getTextContent().trim();
            }
        }
        return "";
    }

    private static String getCoverUrl(Document document) {
        NodeList nodes = document.getElementsByTagNameNS("*", "meta");
        for (int index = 0; index < nodes.getLength(); index++) {
            Element meta = (Element) nodes.item(index);
            if (
                "khosach:cover-url".equals(meta.getAttribute("name")) ||
                "khosach:cover-url".equals(meta.getAttribute("property"))
            ) {
                String value = meta.hasAttribute("content")
                    ? meta.getAttribute("content")
                    : meta.getTextContent();
                if (value != null) return value.trim();
            }
        }
        return "";
    }

    private static void putIfPresent(JSObject object, String key, String value) {
        if (value != null && !value.trim().isEmpty()) object.put(key, value.trim());
    }

    private static void updateEpubArchive(
        File source,
        File destination,
        String title,
        String author,
        String publisher,
        String category,
        String summary,
        String coverUrl,
        boolean updateCover
    ) throws Exception {
        try (ZipFile zip = new ZipFile(source)) {
            if (zip.getEntry("META-INF/signatures.xml") != null) {
                throw new IllegalStateException("EPUB có chữ ký số; không thể sửa OPF mà vẫn giữ chữ ký hợp lệ.");
            }
            ZipEntry mimetype = zip.getEntry("mimetype");
            if (mimetype == null) throw new IllegalStateException("EPUB thiếu mục mimetype bắt buộc.");
            try (InputStream input = zip.getInputStream(mimetype)) {
                if (!"application/epub+zip".equals(new String(readAllBytes(input), java.nio.charset.StandardCharsets.US_ASCII))) {
                    throw new IllegalStateException("Tệp không có định dạng EPUB hợp lệ.");
                }
            }
            String opfPath = findOpfPath(zip);
            ZipEntry opfEntry = zip.getEntry(opfPath);
            if (opfEntry == null) throw new IllegalStateException("Không tìm thấy tệp OPF được khai báo.");
            byte[] updatedOpf;
            try (InputStream input = zip.getInputStream(opfEntry)) {
                updatedOpf = updatePackageMetadata(
                    readAllBytes(input),
                    title,
                    author,
                    publisher,
                    category,
                    summary,
                    coverUrl,
                    updateCover
                );
            }

            List<? extends ZipEntry> entries = Collections.list(zip.entries());
            entries.sort((left, right) -> {
                boolean leftMimetype = "mimetype".equals(left.getName());
                boolean rightMimetype = "mimetype".equals(right.getName());
                if (leftMimetype == rightMimetype) return 0;
                return leftMimetype ? -1 : 1;
            });
            try (ZipOutputStream output = new ZipOutputStream(new FileOutputStream(destination))) {
                for (ZipEntry sourceEntry : entries) {
                    ZipEntry targetEntry = new ZipEntry(sourceEntry.getName());
                    if (sourceEntry.getTime() >= 0) targetEntry.setTime(sourceEntry.getTime());
                    byte[] mimetypeBytes = null;
                    if ("mimetype".equals(sourceEntry.getName())) {
                        try (InputStream input = zip.getInputStream(sourceEntry)) {
                            mimetypeBytes = readAllBytes(input);
                        }
                        CRC32 crc = new CRC32();
                        crc.update(mimetypeBytes);
                        targetEntry.setMethod(ZipEntry.STORED);
                        targetEntry.setSize(mimetypeBytes.length);
                        targetEntry.setCompressedSize(mimetypeBytes.length);
                        targetEntry.setCrc(crc.getValue());
                    } else {
                        targetEntry.setMethod(ZipEntry.DEFLATED);
                    }

                    output.putNextEntry(targetEntry);
                    if (mimetypeBytes != null) {
                        output.write(mimetypeBytes);
                    } else if (opfPath.equals(sourceEntry.getName())) {
                        output.write(updatedOpf);
                    } else {
                        try (InputStream input = zip.getInputStream(sourceEntry)) {
                            copyStream(input, output);
                        }
                    }
                    output.closeEntry();
                }
            }
        }
    }

    private static byte[] updatePackageMetadata(
        byte[] opfBytes,
        String title,
        String author,
        String publisher,
        String category,
        String summary,
        String coverUrl,
        boolean updateCover
    ) throws Exception {
        Document document = parseXml(opfBytes);
        Element packageElement = document.getDocumentElement();
        NodeList metadataNodes = document.getElementsByTagNameNS("*", "metadata");
        if (metadataNodes.getLength() == 0) throw new IllegalStateException("OPF thiếu phần metadata.");
        Element metadata = (Element) metadataNodes.item(0);
        if (!DC_NAMESPACE.equals(packageElement.lookupNamespaceURI("dc"))) {
            packageElement.setAttributeNS(XMLConstants.XMLNS_ATTRIBUTE_NS_URI, "xmlns:dc", DC_NAMESPACE);
        }

        replaceDcField(document, metadata, "title", title);
        replaceCreator(document, metadata, author);
        replaceDcField(document, metadata, "publisher", publisher);
        replaceDcField(document, metadata, "subject", category);
        replaceDcField(document, metadata, "description", summary);
        if (updateCover) replaceCoverUrl(document, packageElement, metadata, coverUrl);

        TransformerFactory transformerFactory = TransformerFactory.newInstance();
        Transformer transformer = transformerFactory.newTransformer();
        transformer.setOutputProperty(OutputKeys.ENCODING, "UTF-8");
        transformer.setOutputProperty(OutputKeys.OMIT_XML_DECLARATION, "no");
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        transformer.transform(new DOMSource(document), new StreamResult(output));
        return output.toByteArray();
    }

    private static void replaceDcField(Document document, Element metadata, String localName, String value) {
        NodeList existing = metadata.getElementsByTagNameNS(DC_NAMESPACE, localName);
        Element field = existing.getLength() > 0 ? (Element) existing.item(0) : null;
        List<Node> duplicates = new ArrayList<>();
        for (int index = 1; index < existing.getLength(); index++) duplicates.add(existing.item(index));
        for (Node duplicate : duplicates) duplicate.getParentNode().removeChild(duplicate);
        if (field == null) {
            field = document.createElementNS(DC_NAMESPACE, "dc:" + localName);
            metadata.appendChild(field);
        }
        field.setTextContent(value.trim());
    }

    private static void replaceCreator(Document document, Element metadata, String author) {
        NodeList existing = metadata.getElementsByTagNameNS(DC_NAMESPACE, "creator");
        Element firstAuthor = null;
        List<Node> duplicateAuthors = new ArrayList<>();
        for (int index = 0; index < existing.getLength(); index++) {
            Element creator = (Element) existing.item(index);
            String role = creatorRole(document, creator);
            if (role.isEmpty() || "aut".equalsIgnoreCase(role)) {
                if (firstAuthor == null) firstAuthor = creator;
                else duplicateAuthors.add(creator);
            }
        }
        for (Node duplicate : duplicateAuthors) duplicate.getParentNode().removeChild(duplicate);
        if (firstAuthor == null) {
            firstAuthor = document.createElementNS(DC_NAMESPACE, "dc:creator");
            metadata.appendChild(firstAuthor);
        }
        firstAuthor.setTextContent(author.trim());
    }

    private static void replaceCoverUrl(
        Document document,
        Element packageElement,
        Element metadata,
        String coverUrl
    ) {
        NodeList metas = metadata.getElementsByTagNameNS("*", "meta");
        List<Node> remove = new ArrayList<>();
        for (int index = 0; index < metas.getLength(); index++) {
            Element meta = (Element) metas.item(index);
            if (
                "khosach:cover-url".equals(meta.getAttribute("name")) ||
                "khosach:cover-url".equals(meta.getAttribute("property"))
            ) remove.add(meta);
        }
        for (Node node : remove) node.getParentNode().removeChild(node);

        boolean epub2 = packageElement.getAttribute("version").startsWith("2");
        String packageNamespace = packageElement.getNamespaceURI();
        Element meta = document.createElementNS(packageNamespace, "meta");
        if (epub2) {
            meta.setAttribute("name", "khosach:cover-url");
            meta.setAttribute("content", coverUrl.trim());
        } else {
            if (!KHOSACH_NAMESPACE.equals(packageElement.lookupNamespaceURI("khosach"))) {
                packageElement.setAttributeNS(
                    XMLConstants.XMLNS_ATTRIBUTE_NS_URI,
                    "xmlns:khosach",
                    KHOSACH_NAMESPACE
                );
            }
            meta.setAttribute("property", "khosach:cover-url");
            meta.setTextContent(coverUrl.trim());
        }
        metadata.appendChild(meta);
    }

    private static void verifyUpdatedEpub(
        File epub,
        String title,
        String author,
        String publisher,
        String category,
        String summary,
        String coverUrl,
        boolean updateCover
    ) throws Exception {
        try (ZipFile zip = new ZipFile(epub)) {
            String opfPath = findOpfPath(zip);
            ZipEntry opf = zip.getEntry(opfPath);
            if (opf == null) throw new IllegalStateException("Không đọc lại được OPF sau khi cập nhật.");
            Document document;
            try (InputStream input = zip.getInputStream(opf)) {
                document = parseXml(readAllBytes(input));
            }
            if (
                !title.trim().equals(firstDcText(document, "title")) ||
                !author.trim().equals(firstAuthorText(document)) ||
                !publisher.trim().equals(firstDcText(document, "publisher")) ||
                !category.trim().equals(firstDcText(document, "subject")) ||
                !summary.trim().equals(firstDcText(document, "description")) ||
                (updateCover && !coverUrl.trim().equals(getCoverUrl(document)))
            ) {
                throw new IllegalStateException("Kiểm tra lại metadata EPUB sau khi ghi không khớp.");
            }
        }
    }

    @PluginMethod
    public void deleteEbooks(PluginCall call) {
        String uriValue = call.getString("uri");
        JSArray paths = call.getArray("relativePaths");
        if (uriValue == null || uriValue.isEmpty() || paths == null) {
            call.reject("Thiếu đường dẫn thư mục hoặc danh sách tệp ebook.");
            return;
        }

        fileMutationExecutor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }

                List<String> deletedPaths = new ArrayList<>();
                List<JSObject> failures = new ArrayList<>();
                synchronized (getFolderMutationLock(uriValue)) {
                    for (int index = 0; index < paths.length(); index++) {
                        String relativePath = paths.optString(index, "");
                        try {
                            if (relativePath.trim().isEmpty()) {
                                throw new IllegalArgumentException("Đường dẫn EPUB không hợp lệ.");
                            }

                            Uri scannedUri = getScannedEbookUri(uriValue, root, relativePath);
                            boolean deleted = false;
                            if (scannedUri != null) {
                                try {
                                    deleted = DocumentsContract.deleteDocument(
                                        getContext().getContentResolver(),
                                        scannedUri
                                    );
                                } catch (Exception staleUriError) {
                                    android.util.Log.w(
                                        "EbookFolderPicker",
                                        "Stale scanned URI during deleteEbooks; verifying by path: " + relativePath,
                                        staleUriError
                                    );
                                }
                            }
                            if (!deleted) {
                                DocumentFile target = findDocumentByRelativePath(root, relativePath);
                                if (target == null || !target.exists()) {
                                    // Tệp đã không còn tồn tại trên bộ nhớ (đã xóa trước đó hoặc qua đồng bộ ngoài)
                                    invalidateCachedEbookUri(uriValue, root, relativePath);
                                    deletedPaths.add(relativePath);
                                    continue;
                                }
                                if (!target.isFile() || !isSupportedEbook(target.getName())) {
                                    throw new IllegalStateException("Không tìm thấy tệp ebook hợp lệ trong thư mục đã chọn.");
                                }
                                if (!target.delete()) {
                                    throw new IllegalStateException("Thiết bị lưu trữ không cho phép xóa tệp ebook.");
                                }
                            }
                            invalidateCachedEbookUri(uriValue, root, relativePath);
                            deletedPaths.add(relativePath);
                        } catch (Exception error) {
                            String reason = error.getMessage();
                            if (reason == null || reason.trim().isEmpty()) {
                                reason = error.getClass().getSimpleName();
                            }
                            JSObject failure = new JSObject();
                            failure.put("relativePath", relativePath);
                            failure.put("error", reason);
                            failures.add(failure);
                        }
                    }
                }

                JSObject response = new JSObject();
                response.put("deletedPaths", JSArray.from(deletedPaths.toArray(new String[0])));
                response.put("failures", JSArray.from(failures.toArray(new JSObject[0])));
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể xóa các tệp EPUB.", error);
            }
        });
    }

    @PluginMethod
    public void deleteEbook(PluginCall call) {
        String uriValue = call.getString("uri");
        String relativePath = call.getString("relativePath");
        if (uriValue == null || uriValue.isEmpty() || relativePath == null || relativePath.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục hoặc tệp ebook.");
            return;
        }

        fileMutationExecutor.execute(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }
                synchronized (getFolderMutationLock(uriValue)) {
                    DocumentFile latestTarget = findDocumentByRelativePath(root, relativePath);
                    if (latestTarget == null || !latestTarget.exists()) {
                        invalidateCachedEbookUri(uriValue, root, relativePath);
                        call.resolve();
                        return;
                    }
                    if (!latestTarget.isFile() || !isSupportedEbook(latestTarget.getName())) {
                        throw new IllegalStateException("Không tìm thấy tệp ebook trong thư mục đã chọn.");
                    }
                    if (!latestTarget.delete()) {
                        throw new IllegalStateException("Thiết bị lưu trữ không cho phép xóa tệp ebook.");
                    }
                    invalidateCachedEbookUri(uriValue, root, relativePath);
                }
                call.resolve();
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể xóa EPUB '" + relativePath + "': " + reason, error);
            }
        });
    }

    private DocumentFile findDocumentByRelativePath(DocumentFile root, String relativePath) {
        String[] segments = relativePath.replace('\\', '/').split("/");
        String rootName = root.getName() == null ? "Ebooks" : root.getName();
        int firstSegment = segments.length > 0 && segments[0].equals(rootName) ? 1 : 0;
        if (firstSegment >= segments.length) {
            throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
        }

        DocumentFile current = root;
        for (int index = firstSegment; index < segments.length; index++) {
            String segment = segments[index];
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
            }
            current = current.findFile(segment);
            if (current == null) return null;
            if (index < segments.length - 1 && !current.isDirectory()) {
                throw new IllegalArgumentException("Đường dẫn ebook không hợp lệ.");
            }
        }
        return current;
    }

    @PluginMethod
    public void listEbooks(PluginCall call) {
        String uriValue = call.getString("uri");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục ebook.");
            return;
        }

        executor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(uriValue);
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (root == null || !root.isDirectory()) {
                    call.reject("Không thể mở thư mục ebook đã chọn.");
                    return;
                }

                String folderName = root.getName() == null ? "Ebooks" : root.getName();
                List<String> filePaths = new ArrayList<>();
                JSObject modifiedAt = new JSObject();
                Map<String, Uri> scannedUris = new HashMap<>();
                ArrayDeque<DirectoryEntry> pendingDirectories = new ArrayDeque<>();
                pendingDirectories.add(new DirectoryEntry(
                    DocumentsContract.getTreeDocumentId(treeUri),
                    ""
                ));
                String[] projection = {
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED
                };
                int scannedItems = 0;
                int lastReportedItems = 0;
                long lastProgressUpdate = System.currentTimeMillis();

                while (!pendingDirectories.isEmpty()) {
                    DirectoryEntry current = pendingDirectories.removeLast();
                    Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(
                        treeUri,
                        current.documentId
                    );
                    try (Cursor cursor = getContext().getContentResolver().query(
                        childrenUri,
                        projection,
                        null,
                        null,
                        null
                    )) {
                        if (cursor == null) {
                            throw new IllegalStateException("Không thể đọc nội dung thư mục con.");
                        }
                        int documentIdIndex = cursor.getColumnIndexOrThrow(
                            DocumentsContract.Document.COLUMN_DOCUMENT_ID
                        );
                        int displayNameIndex = cursor.getColumnIndexOrThrow(
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME
                        );
                        int mimeTypeIndex = cursor.getColumnIndexOrThrow(
                            DocumentsContract.Document.COLUMN_MIME_TYPE
                        );
                        int modifiedAtIndex = cursor.getColumnIndex(
                            DocumentsContract.Document.COLUMN_LAST_MODIFIED
                        );

                        while (cursor.moveToNext()) {
                            scannedItems++;
                            String documentId = cursor.getString(documentIdIndex);
                            String name = cursor.getString(displayNameIndex);
                            String mimeType = cursor.getString(mimeTypeIndex);
                            if (name == null || name.isEmpty() || documentId == null) continue;

                            String relativePath = current.relativePath.isEmpty()
                                ? name
                                : current.relativePath + "/" + name;
                            if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType)) {
                                if (
                                    current.relativePath.isEmpty() &&
                                    ("Backup".equalsIgnoreCase(name) || "AudioBook".equalsIgnoreCase(name))
                                ) {
                                    continue;
                                }
                                pendingDirectories.add(new DirectoryEntry(documentId, relativePath));
                            } else if (isSupportedEbook(name)) {
                                filePaths.add(folderName + "/" + relativePath);
                                scannedUris.put(
                                    relativePath.replace('\\', '/').toLowerCase(Locale.ROOT),
                                    DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId)
                                );
                                if (modifiedAtIndex >= 0) {
                                    modifiedAt.put(
                                        folderName + "/" + relativePath,
                                        cursor.getLong(modifiedAtIndex)
                                    );
                                }
                            }

                            long now = System.currentTimeMillis();
                            if (scannedItems - lastReportedItems >= 100 || now - lastProgressUpdate >= 500) {
                                JSObject progress = new JSObject();
                                progress.put("scannedItems", scannedItems);
                                progress.put("ebookCount", filePaths.size());
                                notifyListeners("scanProgress", progress);
                                lastReportedItems = scannedItems;
                                lastProgressUpdate = now;
                            }
                        }
                    }
                }

                JSObject response = new JSObject();
                response.put("folderName", folderName);
                response.put("files", JSArray.from(filePaths.toArray(new String[0])));
                response.put("modifiedAt", modifiedAt);
                lastScannedTreeUri = treeUri.toString();
                scannedEbookUrisByPath = new ConcurrentHashMap<>(scannedUris);
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể đọc danh sách ebook trong thư mục.", error);
            }
        });
    }

    @PluginMethod
    public void listAudioFiles(PluginCall call) {
        String uriValue = call.getString("uri");
        if (uriValue == null || uriValue.trim().isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục nhạc.");
            return;
        }
        final String cleanUri = uriValue.trim();
        executor.execute(() -> {
            try {
                Uri treeUri = Uri.parse(cleanUri);
                DocumentFile folder = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (folder == null || !folder.isDirectory()) {
                    call.reject("Không thể truy cập thư mục nhạc đã chọn.");
                    return;
                }
                String folderName = folder.getName() == null ? "Nhạc nền" : folder.getName();
                List<LocalAmbientFolderPlayer.AudioFileEntry> entries =
                    LocalAmbientFolderPlayer.scanAudioFilesInTree(getContext(), cleanUri, 2000);
                JSArray filesArray = new JSArray();
                for (LocalAmbientFolderPlayer.AudioFileEntry entry : entries) {
                    JSObject obj = new JSObject();
                    obj.put("name", entry.name);
                    obj.put("uri", entry.uri.toString());
                    filesArray.put(obj);
                }
                JSObject response = new JSObject();
                response.put("folderName", folderName);
                response.put("count", entries.size());
                response.put("files", filesArray);
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể đọc danh sách tệp nhạc trong thư mục.", error);
            }
        });
    }

    @PluginMethod
    public void readEpubMetadata(PluginCall call) {
        String uriValue = call.getString("uri");
        JSArray paths = call.getArray("relativePaths");
        if (uriValue == null || uriValue.isEmpty() || paths == null) {
            call.reject("Thiếu thư mục hoặc danh sách đường dẫn EPUB.");
            return;
        }

        executor.execute(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }

                List<JSObject> results = new ArrayList<>();
                int total = paths.length();
                long lastProgressUpdate = 0;
                for (int index = 0; index < paths.length(); index++) {
                    String relativePath = paths.optString(index, "");
                    JSObject result = new JSObject();
                    result.put("relativePath", relativePath);
                    try {
                        Uri fileUri = getScannedEbookUri(uriValue, root, relativePath);
                        if (fileUri == null) {
                            DocumentFile file = findDocumentByRelativePath(root, relativePath);
                            if (file == null || !file.isFile() || !isSupportedEbook(file.getName())) {
                                throw new IllegalStateException("Không tìm thấy EPUB trong thư mục đã chọn.");
                            }
                            fileUri = file.getUri();
                        }
                        String normalizedLockPath = normalizeRelativeCachePath(root, relativePath);
                        synchronized (getEpubFileLock(uriValue, normalizedLockPath)) {
                            result.put("metadata", readEpubMetadata(fileUri, relativePath));
                        }
                    } catch (Exception error) {
                        JSObject fallbackMetadata = new JSObject();
                        applyFilenameMetadataFallback(fallbackMetadata, relativePath);
                        result.put("metadata", fallbackMetadata);
                        result.put("warning", error.getMessage() == null
                            ? "Không thể đọc metadata nhúng; đã dùng tên tệp mặc định."
                            : error.getMessage());
                    }
                    results.add(result);
                    long now = System.currentTimeMillis();
                    if ((index + 1) % 10 == 0 || index + 1 == total || now - lastProgressUpdate >= 300) {
                        JSObject progress = new JSObject();
                        progress.put("processed", index + 1);
                        progress.put("total", total);
                        notifyListeners("metadataReadProgress", progress);
                        lastProgressUpdate = now;
                    }
                }

                JSObject response = new JSObject();
                response.put("items", JSArray.from(results.toArray(new JSObject[0])));
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể đọc metadata EPUB trong thư mục.", error);
            }
        });
    }

    @PluginMethod
    public void writeEpubMetadata(PluginCall call) {
        String uriValue = call.getString("uri");
        String relativePath = call.getString("relativePath");
        String title = call.getString("title");
        String author = call.getString("author");
        String publisher = call.getString("publisher");
        String category = call.getString("category");
        String summary = call.getString("summary");
        String coverUrl = call.getString("coverUrl");
        boolean updateCover = call.getBoolean("updateCover", true);
        if (
            uriValue == null || uriValue.isEmpty() ||
            relativePath == null || relativePath.isEmpty() ||
            title == null || title.trim().isEmpty() ||
            author == null || author.trim().isEmpty() ||
            publisher == null || category == null || summary == null || coverUrl == null
        ) {
            call.reject("Thiếu đường dẫn EPUB hoặc một trong sáu trường metadata.");
            return;
        }

        metadataWritebackExecutor.execute(() -> {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
            File sourceTemp = null;
            File updatedTemp = null;
            DocumentFile staged = null;
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }
                DocumentFile target = findDocumentByRelativePath(root, relativePath);
                if (target == null || !target.isFile() || !isSupportedEbook(target.getName())) {
                    throw new IllegalStateException("Không tìm thấy tệp EPUB trong thư mục đã chọn.");
                }
                long sourceModifiedAt = target.lastModified();
                JSObject existingMetadata = readEpubMetadata(target.getUri());
                if (
                    metadataMatches(
                        existingMetadata,
                        title,
                        author,
                        publisher,
                        category,
                        summary,
                        coverUrl,
                        updateCover
                    ) &&
                    (sourceModifiedAt <= 0 || target.lastModified() == sourceModifiedAt)
                ) {
                    JSObject response = new JSObject();
                    response.put("modifiedAt", target.lastModified());
                    response.put("written", false);
                    call.resolve(response);
                    return;
                }

                sourceTemp = File.createTempFile("khosach-source-", ".epub", getContext().getCacheDir());
                updatedTemp = File.createTempFile("khosach-updated-", ".epub", getContext().getCacheDir());
                try (
                    InputStream input = getContext().getContentResolver().openInputStream(target.getUri());
                    FileOutputStream output = new FileOutputStream(sourceTemp)
                ) {
                    if (input == null) throw new IllegalStateException("Không thể đọc tệp EPUB.");
                    copyStream(input, output);
                    output.flush();
                }

                updateEpubArchive(
                    sourceTemp,
                    updatedTemp,
                    title,
                    author,
                    publisher,
                    category,
                    summary,
                    coverUrl,
                    updateCover
                );
                verifyUpdatedEpub(
                    updatedTemp,
                    title,
                    author,
                    publisher,
                    category,
                    summary,
                    coverUrl,
                    updateCover
                );

                DocumentFile parent = findParentDocument(root, relativePath);
                String originalName = target.getName();
                if (parent == null || originalName == null) {
                    throw new IllegalStateException("Không thể mở thư mục chứa EPUB.");
                }
                String stagedName = originalName + ".khosach.tmp";
                String backupName = originalName + ".khosach.bak";
                DocumentFile latestTarget = findDocumentByRelativePath(root, relativePath);
                if (
                    latestTarget == null ||
                    !latestTarget.isFile() ||
                    (sourceModifiedAt > 0 && latestTarget.lastModified() != sourceModifiedAt)
                ) {
                    throw new IllegalStateException("EPUB đã được cập nhật trong lúc chuẩn bị ghi; cần quét lại trước khi đồng bộ.");
                }
                target = latestTarget;
                DocumentFile oldStage = parent.findFile(stagedName);
                if (oldStage != null && !oldStage.delete()) {
                    throw new IllegalStateException("Không thể dọn file EPUB tạm cũ.");
                }
                staged = parent.createFile("application/octet-stream", stagedName);
                if (staged == null) throw new IllegalStateException("Không thể tạo file EPUB tạm.");
                try (
                    InputStream input = new FileInputStream(updatedTemp);
                    OutputStream output = getContext().getContentResolver().openOutputStream(staged.getUri(), "wt")
                ) {
                    if (output == null) throw new IllegalStateException("Không thể ghi file EPUB tạm.");
                    copyStream(input, output);
                    output.flush();
                }

                long modifiedAt;
                String normalizedLockPath = normalizeRelativeCachePath(root, relativePath);
                synchronized (getFolderMutationLock(uriValue)) {
                    synchronized (getEpubFileLock(uriValue, normalizedLockPath)) {
                        DocumentFile commitTarget = findDocumentByRelativePath(root, relativePath);
                        if (
                            commitTarget == null ||
                            !commitTarget.isFile() ||
                            (sourceModifiedAt > 0 && commitTarget.lastModified() != sourceModifiedAt)
                        ) {
                            throw new IllegalStateException("EPUB đã được cập nhật trong lúc chuẩn bị ghi; cần quét lại trước khi đồng bộ.");
                        }
                        DocumentFile previousBackup = parent.findFile(backupName);
                        if (previousBackup != null && !previousBackup.delete()) {
                            throw new IllegalStateException("Không thể dọn bản sao lưu EPUB cũ.");
                        }
                        if (!commitTarget.renameTo(backupName)) {
                            throw new IllegalStateException("Thiết bị lưu trữ không cho phép thay thế an toàn tệp EPUB.");
                        }
                        if (!staged.renameTo(originalName)) {
                            DocumentFile backup = parent.findFile(backupName);
                            boolean restored = backup != null && backup.renameTo(originalName);
                            staged.delete();
                            if (!restored) {
                                throw new IllegalStateException("Không thể thay EPUB và cũng không khôi phục được bản gốc; bản sao lưu vẫn còn trong thư mục.");
                            }
                            throw new IllegalStateException("Không thể thay thế tệp EPUB; bản gốc đã được khôi phục.");
                        }

                        DocumentFile replacement = parent.findFile(originalName);
                        modifiedAt = replacement == null ? 0 : replacement.lastModified();
                        invalidateCachedEbookUri(uriValue, root, relativePath);
                        DocumentFile backup = parent.findFile(backupName);
                        if (backup != null && !backup.delete()) {
                            android.util.Log.w("EbookFolderPicker", "Could not remove temporary EPUB backup.");
                        }
                    }
                }
                JSObject response = new JSObject();
                response.put("modifiedAt", modifiedAt);
                response.put("written", true);
                call.resolve(response);
            } catch (Exception error) {
                if (staged != null && staged.exists() && !staged.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove staged EPUB file after failure.");
                }
                String detail = error.getMessage();
                if (detail == null || detail.trim().isEmpty()) {
                    detail = error.getClass().getSimpleName();
                }
                call.reject("Không thể ghi metadata an toàn vào EPUB: " + detail, error);
            } finally {
                if (sourceTemp != null && sourceTemp.exists() && !sourceTemp.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove temporary EPUB source copy.");
                }
                if (updatedTemp != null && updatedTemp.exists() && !updatedTemp.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove temporary updated EPUB.");
                }
            }
        });
    }

    private static boolean metadataMatches(
        JSObject metadata,
        String title,
        String author,
        String publisher,
        String category,
        String summary,
        String coverUrl,
        boolean updateCover
    ) {
        return metadataValue(metadata, "title").equals(title.trim()) &&
            metadataValue(metadata, "author").equals(author.trim()) &&
            metadataValue(metadata, "publisher").equals(publisher.trim()) &&
            metadataValue(metadata, "category").equals(category.trim()) &&
            metadataValue(metadata, "summary").equals(summary.trim()) &&
            (!updateCover || metadataValue(metadata, "coverUrl").equals(coverUrl.trim()));
    }

    private static String metadataValue(JSObject metadata, String key) {
        String value = metadata.optString(key, "");
        return value == null ? "" : value.trim();
    }

    @PluginMethod
    public void cacheEbook(PluginCall call) {
        String uriValue = call.getString("uri");
        String relativePath = call.getString("relativePath");
        if (uriValue == null || uriValue.isEmpty() || relativePath == null || relativePath.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục hoặc tệp ebook.");
            return;
        }
        if (!isSupportedEbook(relativePath)) {
            call.reject("Kho ebook hiện chỉ hỗ trợ tệp EPUB và PDF.");
            return;
        }

        readerCacheExecutor.execute(() -> {
            File cachedFile = null;
            try {
                cleanupStaleReaderTempFiles();
                Uri treeUri = Uri.parse(uriValue);
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }

                String[] pathSegments = relativePath.replace('\\', '/').split("/");
                String fileName = pathSegments[pathSegments.length - 1];
                int extensionSeparator = fileName.lastIndexOf('.');
                String extension = extensionSeparator >= 0
                    ? fileName.substring(extensionSeparator).replaceAll("[^A-Za-z0-9.]", "")
                    : ".bin";
                if (!extension.matches("\\.[A-Za-z0-9]{1,8}")) extension = ".bin";

                cachedFile = File.createTempFile(
                    "khosach-reader-",
                    extension,
                    getContext().getCacheDir()
                );

                String normalizedLockPath = normalizeRelativeCachePath(root, relativePath);
                long lastModified = 0L;
                synchronized (getEpubFileLock(uriValue, normalizedLockPath)) {
                    Uri cachedOrScannedUri = getScannedEbookUri(uriValue, root, relativePath);
                    Uri fileUri = cachedOrScannedUri;
                    boolean copied = false;
                    if (fileUri != null) {
                        try {
                            lastModified = queryDocumentLastModified(fileUri);
                            copyUriToFileFast(fileUri, cachedFile);
                            copied = cachedFile.exists() && cachedFile.length() > 0;
                        } catch (Exception cachedError) {
                            invalidateCachedEbookUri(uriValue, root, relativePath);
                            fileUri = null;
                        }
                    }

                    if (!copied) {
                        fileUri = resolveEbookUriByTreeWalk(treeUri, root, relativePath);
                        lastModified = queryDocumentLastModified(fileUri);
                        copyUriToFileFast(fileUri, cachedFile);
                    }
                }

                JSObject response = new JSObject();
                response.put("fileName", cachedFile.getName());
                response.put("cacheUri", Uri.fromFile(cachedFile).toString());
                response.put("sizeBytes", Math.max(0L, cachedFile.length()));
                response.put("lastModified", lastModified);
                call.resolve(response);
            } catch (Exception error) {
                if (cachedFile != null && cachedFile.exists() && !cachedFile.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove incomplete reader cache file.");
                }
                String reason = error.getMessage();
                String message = (reason != null && !reason.trim().isEmpty())
                    ? reason.trim()
                    : "Không thể mở tệp ebook đã chọn.";
                call.reject(message, error);
            }
        });
    }

    @PluginMethod
    public void deleteCachedEbook(PluginCall call) {
        String fileName = call.getString("fileName");
        if (fileName == null || !fileName.matches("khosach-reader-[A-Za-z0-9]+\\.[A-Za-z0-9]{1,8}")) {
            call.reject("Tên tệp bộ nhớ tạm không hợp lệ.");
            return;
        }

        readerCacheExecutor.execute(() -> {
            File cachedFile = new File(getContext().getCacheDir(), fileName);
            if (cachedFile.exists() && !cachedFile.delete()) {
                call.reject("Không thể dọn tệp ebook tạm.");
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void downloadEbookToFolder(PluginCall call) {
        String uriValue = call.getString("uri");
        String downloadUrl = call.getString("downloadUrl");
        String rawFileName = call.getString("fileName");
        String expectedFormatRaw = call.getString("expectedFormat");
        String requestId = call.getString("requestId", "");
        String cookieHeader = call.getString("cookieHeader", "");
        JSObject customHeaders = call.getObject("headers");

        if (uriValue == null || uriValue.trim().isEmpty()) {
            call.reject("Chưa gắn thư mục ebook trên thiết bị.");
            return;
        }
        if (downloadUrl == null || downloadUrl.trim().isEmpty()) {
            call.reject("Thiếu liên kết tải sách.");
            return;
        }
        final String expectedFormat = expectedFormatRaw == null
            ? ""
            : expectedFormatRaw.trim().toLowerCase(Locale.ROOT);
        if (!"epub".equals(expectedFormat) && !"pdf".equals(expectedFormat)) {
            call.reject("Định dạng không được hỗ trợ. Chỉ hỗ trợ EPUB và PDF.");
            return;
        }

        final String safeFileName = sanitizeDownloadedFileName(rawFileName, expectedFormat);
        final String effectiveRequestId = requestId == null ? "" : requestId.trim();
        final AtomicBoolean cancelledFlag = !effectiveRequestId.isEmpty()
            ? downloadCancellations.computeIfAbsent(effectiveRequestId, ignored -> new AtomicBoolean(false))
            : new AtomicBoolean(false);
        if (!effectiveRequestId.isEmpty() && cancelledFlag.get()) {
            downloadCancellations.remove(effectiveRequestId);
            call.reject("Đã hủy tải sách.");
            return;
        }

        downloadExecutor.execute(() -> {
            File tempFile = null;
            HttpURLConnection connection = null;
            try {
                URL currentUrl = validateSafeHttpsUrl(downloadUrl.trim());
                String initialHost = currentUrl.getHost().toLowerCase(Locale.ROOT);

                int redirectCount = 0;
                final int maxRedirects = 5;
                int responseCode;

                while (true) {
                    if (cancelledFlag.get() || Thread.currentThread().isInterrupted()) {
                        throw new IllegalStateException("Đã hủy tải sách.");
                    }
                    connection = (HttpURLConnection) currentUrl.openConnection();
                    if (!effectiveRequestId.isEmpty()) {
                        activeDownloadConnections.put(effectiveRequestId, connection);
                    }
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(12000);
                    connection.setReadTimeout(45000);
                    connection.setRequestMethod("GET");
                    connection.setRequestProperty("Accept", "application/epub+zip, application/pdf, application/octet-stream, */*");
                    connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) KhoSach/1.0");

                    boolean sameOriginOrParent = isSameOrParentHost(
                        initialHost,
                        currentUrl.getHost().toLowerCase(Locale.ROOT)
                    );
                    if (sameOriginOrParent) {
                        if (cookieHeader != null && !cookieHeader.trim().isEmpty()) {
                            connection.setRequestProperty("Cookie", cookieHeader.trim());
                        }
                        if (customHeaders != null) {
                            Iterator<String> keys = customHeaders.keys();
                            while (keys.hasNext()) {
                                String key = keys.next();
                                if (key == null || key.trim().isEmpty()) continue;
                                String val = customHeaders.optString(key, "");
                                if (!val.isEmpty()) {
                                    connection.setRequestProperty(key, val);
                                }
                            }
                        }
                    }

                    responseCode = connection.getResponseCode();
                    if (
                        responseCode == HttpURLConnection.HTTP_MOVED_PERM ||
                        responseCode == HttpURLConnection.HTTP_MOVED_TEMP ||
                        responseCode == HttpURLConnection.HTTP_SEE_OTHER ||
                        responseCode == 307 ||
                        responseCode == 308
                    ) {
                        String location = connection.getHeaderField("Location");
                        connection.disconnect();
                        connection = null;
                        if (location == null || location.trim().isEmpty()) {
                            throw new IllegalStateException("Máy chủ chuyển hướng nhưng thiếu địa chỉ đích.");
                        }
                        redirectCount++;
                        if (redirectCount > maxRedirects) {
                            throw new IllegalStateException("Quá nhiều lần chuyển hướng khi tải tệp.");
                        }
                        URL resolvedNext = new URL(currentUrl, location.trim());
                        currentUrl = validateSafeHttpsUrl(resolvedNext.toString());
                        continue;
                    }
                    break;
                }

                if (responseCode < 200 || responseCode >= 300) {
                    if (responseCode == 401 || responseCode == 403) {
                        throw new IllegalStateException("Phiên đăng nhập Z-Library hết hạn hoặc bị chặn. Vui lòng đăng nhập lại trong Cài đặt.");
                    }
                    if (responseCode == 404) {
                        throw new IllegalStateException("Không tìm thấy tệp sách này trên Z-Library.");
                    }
                    if (responseCode == 429) {
                        throw new IllegalStateException("Đã hết lượt tải tạm thời trong ngày. Vui lòng thử lại sau.");
                    }
                    if (responseCode == 307 || responseCode == 308) {
                        throw new IllegalStateException("Địa chỉ tải sách đang chuyển hướng hoặc tạm đổi máy chủ. Hãy thử lại hoặc đổi Mirror URL.");
                    }
                    if (responseCode >= 500 && responseCode <= 599) {
                        throw new IllegalStateException("Máy chủ Z-Library đang bận hoặc tạm thời gián đoạn. Vui lòng thử lại sau.");
                    }
                    throw new IllegalStateException("Không thể tải tệp sách lúc này. Vui lòng thử lại sau.");
                }

                String contentType = connection.getContentType();
                String normalizedContentType = contentType == null ? "" : contentType.toLowerCase(Locale.ROOT);
                if (
                    normalizedContentType.contains("text/html") ||
                    normalizedContentType.contains("application/xhtml") ||
                    normalizedContentType.contains("application/json") ||
                    normalizedContentType.contains("text/plain")
                ) {
                    String snippet = readErrorSnippet(connection.getInputStream());
                    throw new IllegalStateException(describeInvalidPayload(snippet, normalizedContentType));
                }

                long totalBytes = connection.getContentLengthLong();
                tempFile = File.createTempFile("khosach-zlib-", "." + expectedFormat, getContext().getCacheDir());
                byte[] headerBytes = new byte[512];
                int headerFilled = 0;
                long downloadedBytes = 0L;
                long lastProgressEmit = 0L;
                int lastPercent = -1;

                try (
                    InputStream input = connection.getInputStream();
                    FileOutputStream output = new FileOutputStream(tempFile)
                ) {
                    byte[] buffer = new byte[65536];
                    int bytesRead;
                    while ((bytesRead = input.read(buffer)) != -1) {
                        if (cancelledFlag.get() || Thread.currentThread().isInterrupted()) {
                            throw new IllegalStateException("Đã hủy tải sách.");
                        }
                        if (headerFilled < headerBytes.length) {
                            int copyLen = Math.min(bytesRead, headerBytes.length - headerFilled);
                            System.arraycopy(buffer, 0, headerBytes, headerFilled, copyLen);
                            headerFilled += copyLen;
                        }
                        output.write(buffer, 0, bytesRead);
                        downloadedBytes += bytesRead;

                        long now = System.currentTimeMillis();
                        int percent = totalBytes > 0
                            ? (int) Math.min(98L, Math.round((downloadedBytes * 100.0) / totalBytes))
                            : -1;
                        if (
                            !requestId.isEmpty() &&
                            now - lastProgressEmit >= 120 &&
                            (percent < 0 || percent != lastPercent)
                        ) {
                            JSObject progress = new JSObject();
                            progress.put("requestId", requestId);
                            progress.put("downloadedBytes", downloadedBytes);
                            progress.put("totalBytes", Math.max(0L, totalBytes));
                            progress.put("percent", percent);
                            progress.put("saving", false);
                            notifyListeners("ebookDownloadProgress", progress);
                            lastProgressEmit = now;
                            lastPercent = percent;
                        }
                    }
                    output.flush();
                }

                if (cancelledFlag.get() || Thread.currentThread().isInterrupted()) {
                    throw new IllegalStateException("Đã hủy tải sách.");
                }

                if (downloadedBytes <= 0L || headerFilled < 4) {
                    throw new IllegalStateException("Tệp tải về bị rỗng.");
                }

                String contentEncoding = connection.getContentEncoding();
                boolean isEncodedStream = contentEncoding != null &&
                    !contentEncoding.trim().isEmpty() &&
                    !"identity".equalsIgnoreCase(contentEncoding.trim());
                if (!isEncodedStream && totalBytes > 0L && downloadedBytes != totalBytes) {
                    throw new IllegalStateException(
                        "Tệp tải về chưa đầy đủ (" + downloadedBytes + "/" + totalBytes + " byte). Vui lòng thử tải lại."
                    );
                }

                boolean validMagic;
                if ("epub".equals(expectedFormat)) {
                    validMagic = headerBytes[0] == 0x50 &&
                        headerBytes[1] == 0x4B &&
                        headerBytes[2] == 0x03 &&
                        headerBytes[3] == 0x04;
                } else {
                    validMagic = headerFilled >= 5 &&
                        headerBytes[0] == 0x25 &&
                        headerBytes[1] == 0x50 &&
                        headerBytes[2] == 0x44 &&
                        headerBytes[3] == 0x46 &&
                        headerBytes[4] == 0x2D;
                }
                if (!validMagic) {
                    String snippet = new String(headerBytes, 0, headerFilled, StandardCharsets.UTF_8);
                    throw new IllegalStateException(
                        describeInvalidPayload(snippet, "invalid-magic-" + expectedFormat)
                    );
                }

                if (!requestId.isEmpty()) {
                    JSObject savingProgress = new JSObject();
                    savingProgress.put("requestId", requestId);
                    savingProgress.put("downloadedBytes", downloadedBytes);
                    savingProgress.put("totalBytes", downloadedBytes);
                    savingProgress.put("percent", 99);
                    savingProgress.put("saving", true);
                    notifyListeners("ebookDownloadProgress", savingProgress);
                }

                Uri treeUri = Uri.parse(uriValue);
                String savedFileName;
                long savedModifiedAt = System.currentTimeMillis();
                String mimeType = "epub".equals(expectedFormat)
                    ? "application/epub+zip"
                    : "application/pdf";

                DocumentFile targetFile;
                synchronized (getFolderMutationLock(uriValue)) {
                    DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                    if (root == null || !root.isDirectory()) {
                        throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                    }
                    savedFileName = resolveUniqueFileNameFast(treeUri, root, safeFileName, expectedFormat);
                    targetFile = root.createFile(mimeType, savedFileName);
                    if (targetFile == null) {
                        throw new IllegalStateException("Không thể tạo tệp trong thư mục ebook.");
                    }
                }

                try (
                    FileInputStream in = new FileInputStream(tempFile);
                    OutputStream out = getContext().getContentResolver().openOutputStream(targetFile.getUri(), "w")
                ) {
                    if (out == null) {
                        throw new IllegalStateException("Không thể ghi tệp vào thư mục ebook.");
                    }
                    byte[] copyBuffer = new byte[65536];
                    int read;
                    while ((read = in.read(copyBuffer)) != -1) {
                        out.write(copyBuffer, 0, read);
                    }
                    out.flush();
                } catch (Exception writeError) {
                    targetFile.delete();
                    throw writeError;
                }

                long docModified = targetFile.lastModified();
                if (docModified > 0L) savedModifiedAt = docModified;
                String actualName = targetFile.getName();
                if (actualName != null && !actualName.trim().isEmpty()) {
                    savedFileName = actualName;
                }
                String cacheKey = savedFileName.replace('\\', '/').toLowerCase(Locale.ROOT);
                resolvedEbookUrisByKey.put(treeUri.toString() + "|" + cacheKey, targetFile.getUri());
                if (uriValue.equals(lastScannedTreeUri)) {
                    scannedEbookUrisByPath.put(cacheKey, targetFile.getUri());
                }

                if (!requestId.isEmpty()) {
                    JSObject doneProgress = new JSObject();
                    doneProgress.put("requestId", requestId);
                    doneProgress.put("downloadedBytes", downloadedBytes);
                    doneProgress.put("totalBytes", downloadedBytes);
                    doneProgress.put("percent", 100);
                    doneProgress.put("saving", true);
                    notifyListeners("ebookDownloadProgress", doneProgress);
                }

                JSObject response = new JSObject();
                response.put("saved", true);
                response.put("relativePath", savedFileName);
                response.put("fileName", savedFileName);
                response.put("sizeBytes", downloadedBytes);
                response.put("modifiedAt", savedModifiedAt);
                call.resolve(response);
            } catch (Exception error) {
                if (cancelledFlag.get() || Thread.currentThread().isInterrupted()) {
                    call.reject("Đã hủy tải sách.");
                    return;
                }
                String reason = error.getMessage();
                String message = (reason != null && !reason.trim().isEmpty())
                    ? reason.trim()
                    : "Không thể tải và lưu tệp ebook.";
                call.reject(message, error);
            } finally {
                if (!effectiveRequestId.isEmpty()) {
                    activeDownloadConnections.remove(effectiveRequestId);
                    downloadCancellations.remove(effectiveRequestId);
                }
                if (connection != null) {
                    connection.disconnect();
                }
                if (tempFile != null && tempFile.exists() && !tempFile.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove temporary downloaded ebook file.");
                }
            }
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String requestId = call.getString("requestId", "");
        String cleanId = requestId == null ? "" : requestId.trim();
        if (cleanId.isEmpty()) {
            call.resolve();
            return;
        }
        AtomicBoolean flag = downloadCancellations.computeIfAbsent(cleanId, ignored -> new AtomicBoolean(false));
        flag.set(true);
        final HttpURLConnection activeConnection = activeDownloadConnections.remove(cleanId);
        if (activeConnection != null) {
            new Thread(() -> {
                try {
                    activeConnection.disconnect();
                } catch (Exception ignored) {
                    // Best-effort abort of blocked stream read
                }
            }, "khosach-zlib-cancel").start();
        }
        call.resolve();
    }

    private static URL validateSafeHttpsUrl(String rawUrl) throws Exception {
        URL parsed = new URL(rawUrl);
        if (!"https".equalsIgnoreCase(parsed.getProtocol())) {
            throw new IllegalArgumentException("Chỉ chấp nhận liên kết tải HTTPS an toàn.");
        }
        String host = parsed.getHost();
        if (host == null || host.trim().isEmpty()) {
            throw new IllegalArgumentException("Địa chỉ máy chủ tải không hợp lệ.");
        }
        String userInfo = parsed.getUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) {
            throw new IllegalArgumentException("Liên kết tải không được chứa thông tin xác thực.");
        }
        String lowerHost = host.toLowerCase(Locale.ROOT);
        if ("localhost".equals(lowerHost) || lowerHost.endsWith(".localhost") || lowerHost.endsWith(".local")) {
            throw new SecurityException("Không cho phép tải từ địa chỉ nội bộ.");
        }
        InetAddress[] addresses = InetAddress.getAllByName(host);
        if (addresses.length == 0) {
            throw new IllegalStateException("Không phân giải được tên miền tải sách.");
        }
        for (InetAddress address : addresses) {
            if (isDisallowedIpAddress(address)) {
                throw new SecurityException("Không cho phép tải từ địa chỉ mạng nội bộ.");
            }
        }
        return parsed;
    }

    private static boolean isDisallowedIpAddress(InetAddress address) {
        if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress() || address.isSiteLocalAddress() || address.isMulticastAddress()) {
            return true;
        }
        byte[] bytes = address.getAddress();
        if (address instanceof Inet4Address && bytes.length == 4) {
            int b0 = bytes[0] & 0xFF;
            int b1 = bytes[1] & 0xFF;
            // 0.0.0.0/8, 100.64.0.0/10 (CGNAT), 169.254.0.0/16
            if (b0 == 0) return true;
            if (b0 == 100 && b1 >= 64 && b1 <= 127) return true;
            if (b0 == 169 && b1 == 254) return true;
        } else if (address instanceof Inet6Address && bytes.length == 16) {
            int b0 = bytes[0] & 0xFF;
            // fc00::/7 unique local addresses
            if ((b0 & 0xFE) == 0xFC) return true;
        }
        return false;
    }

    private static boolean isSameOrParentHost(String initialHost, String candidateHost) {
        if (initialHost.equals(candidateHost)) return true;
        return candidateHost.endsWith("." + initialHost) || initialHost.endsWith("." + candidateHost);
    }

    private static String sanitizeDownloadedFileName(String rawFileName, String expectedFormat) {
        String ext = "." + expectedFormat;
        String base = rawFileName == null ? "" : rawFileName.replace('\\', '/');
        int lastSlash = base.lastIndexOf('/');
        if (lastSlash >= 0) base = base.substring(lastSlash + 1);
        base = base.replaceAll("(?i)\\.(epub|pdf)$", "");
        base = base.replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F]", " ");
        base = base.replaceAll("\\s+", " ").trim();
        base = base.replaceAll("[. ]+$", "");
        if (base.isEmpty()) base = "ebook-download";
        if (base.length() > 140) base = base.substring(0, 140).trim();
        return base + ext;
    }

    private String resolveUniqueFileNameFast(
        Uri treeUri,
        DocumentFile root,
        String preferredFileName,
        String expectedFormat
    ) {
        Set<String> existingLowerNames = new HashSet<>();
        boolean queried = false;
        try {
            String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, treeDocId);
            String[] projection = new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME };
            try (Cursor cursor = getContext().getContentResolver().query(childrenUri, projection, null, null, null)) {
                if (cursor != null) {
                    queried = true;
                    int nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                    while (cursor.moveToNext()) {
                        if (nameIdx < 0) continue;
                        String name = cursor.getString(nameIdx);
                        if (name != null && !name.isEmpty()) {
                            existingLowerNames.add(name.toLowerCase(Locale.ROOT));
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            queried = false;
        }
        if (!queried) {
            return resolveUniqueFileName(root, preferredFileName, expectedFormat);
        }
        if (!existingLowerNames.contains(preferredFileName.toLowerCase(Locale.ROOT))) {
            return preferredFileName;
        }
        String ext = "." + expectedFormat;
        String stem = preferredFileName.toLowerCase(Locale.ROOT).endsWith(ext)
            ? preferredFileName.substring(0, preferredFileName.length() - ext.length())
            : preferredFileName;
        for (int index = 2; index <= 99; index++) {
            String candidate = stem + " (" + index + ")" + ext;
            if (!existingLowerNames.contains(candidate.toLowerCase(Locale.ROOT))) {
                return candidate;
            }
        }
        return stem + "-" + System.currentTimeMillis() + ext;
    }

    private static String resolveUniqueFileName(DocumentFile root, String preferredFileName, String expectedFormat) {
        String ext = "." + expectedFormat;
        if (root.findFile(preferredFileName) == null) {
            return preferredFileName;
        }
        String stem = preferredFileName.toLowerCase(Locale.ROOT).endsWith(ext)
            ? preferredFileName.substring(0, preferredFileName.length() - ext.length())
            : preferredFileName;
        for (int index = 2; index <= 99; index++) {
            String candidate = stem + " (" + index + ")" + ext;
            if (root.findFile(candidate) == null) {
                return candidate;
            }
        }
        return stem + "-" + System.currentTimeMillis() + ext;
    }

    private static String readErrorSnippet(InputStream input) {
        if (input == null) return "";
        try (InputStream stream = input) {
            byte[] buf = new byte[512];
            int n = stream.read(buf);
            if (n <= 0) return "";
            return new String(buf, 0, n, StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String describeInvalidPayload(String snippet, String contentTypeOrReason) {
        String lower = snippet == null ? "" : snippet.toLowerCase(Locale.ROOT);
        if (lower.contains("captcha") || lower.contains("cloudflare") || lower.contains("just a moment")) {
            return "Mirror trả về trang kiểm tra CAPTCHA/Cloudflare. Hãy đổi mirror hoặc kiểm tra cookie.";
        }
        if (lower.contains("limit") || lower.contains("quota") || lower.contains("daily")) {
            return "Đã hết lượt tải trong ngày trên tài khoản Z-Library.";
        }
        if (lower.contains("<html") || lower.contains("<!doctype html") || contentTypeOrReason.contains("html")) {
            return "Máy chủ trả về trang HTML thay vì tệp sách. Có thể phiên đăng nhập đã hết hạn.";
        }
        if (contentTypeOrReason.contains("json")) {
            return "Máy chủ trả về phản hồi JSON thay vì tệp sách hợp lệ.";
        }
        return "Tệp tải về không đúng định dạng ebook hợp lệ (" + contentTypeOrReason + ").";
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        metadataJsonExecutor.shutdownNow();
        fileMutationExecutor.shutdownNow();
        readerCacheExecutor.shutdownNow();
        downloadExecutor.shutdownNow();
        metadataWritebackExecutor.shutdownNow();
        audioBookIoExecutor.shutdownNow();
        audioCompressionExecutor.shutdownNow();
        edgeTtsExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private static boolean isSupportedEbook(String fileName) {
        int extensionSeparator = fileName.lastIndexOf('.');
        if (extensionSeparator < 0 || extensionSeparator == fileName.length() - 1) return false;
        return EBOOK_EXTENSIONS.contains(fileName.substring(extensionSeparator + 1).toLowerCase(Locale.ROOT));
    }

    private static final class DirectoryEntry {
        final String documentId;
        final String relativePath;

        DirectoryEntry(String documentId, String relativePath) {
            this.documentId = documentId;
            this.relativePath = relativePath;
        }
    }
}
