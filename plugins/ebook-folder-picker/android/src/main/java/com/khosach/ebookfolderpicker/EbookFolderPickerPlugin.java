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
