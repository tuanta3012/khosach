package com.khosach.ebookfolderpicker;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.database.Cursor;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "EbookFolderPicker")
public class EbookFolderPickerPlugin extends Plugin {
    private static final Set<String> EBOOK_EXTENSIONS = new HashSet<>(Arrays.asList(
        "epub", "pdf", "mobi", "azw", "azw3", "prc", "fb2", "txt", "djvu", "cbz", "cbr"
    ));

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void pickFolder(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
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
            int permissionFlags = result.getData().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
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
                ArrayDeque<DirectoryEntry> pendingDirectories = new ArrayDeque<>();
                pendingDirectories.add(new DirectoryEntry(
                    DocumentsContract.getTreeDocumentId(treeUri),
                    ""
                ));
                String[] projection = {
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE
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
                                pendingDirectories.add(new DirectoryEntry(documentId, relativePath));
                            } else if (isSupportedEbook(name)) {
                                filePaths.add(folderName + "/" + relativePath);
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
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể đọc danh sách ebook trong thư mục.", error);
            }
        });
    }

    @PluginMethod
    public void cacheEbook(PluginCall call) {
        String uriValue = call.getString("uri");
        String relativePath = call.getString("relativePath");
        if (uriValue == null || uriValue.isEmpty() || relativePath == null || relativePath.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục hoặc tệp ebook.");
            return;
        }

        executor.execute(() -> {
            File cachedFile = null;
            try {
                Uri treeUri = Uri.parse(uriValue);
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }

                String[] pathSegments = relativePath.split("/");
                String rootName = root.getName() == null ? "Ebooks" : root.getName();
                int firstSegment = pathSegments.length > 0 &&
                    pathSegments[0].equals(rootName) ? 1 : 0;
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

                Uri fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId);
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
                try (
                    InputStream input = getContext().getContentResolver().openInputStream(fileUri);
                    FileOutputStream output = new FileOutputStream(cachedFile)
                ) {
                    if (input == null) {
                        throw new IllegalStateException("Không thể đọc nội dung tệp ebook.");
                    }
                    byte[] buffer = new byte[64 * 1024];
                    int bytesRead;
                    while ((bytesRead = input.read(buffer)) != -1) {
                        output.write(buffer, 0, bytesRead);
                    }
                    output.flush();
                }

                JSObject response = new JSObject();
                response.put("fileName", cachedFile.getName());
                call.resolve(response);
            } catch (Exception error) {
                if (cachedFile != null && cachedFile.exists() && !cachedFile.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove incomplete reader cache file.");
                }
                call.reject("Không thể mở tệp ebook đã chọn.", error);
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

        File cachedFile = new File(getContext().getCacheDir(), fileName);
        if (cachedFile.exists() && !cachedFile.delete()) {
            call.reject("Không thể dọn tệp ebook tạm.");
            return;
        }
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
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
