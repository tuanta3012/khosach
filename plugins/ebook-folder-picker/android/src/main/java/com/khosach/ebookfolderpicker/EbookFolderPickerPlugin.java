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
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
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
        "epub"
    ));

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService metadataWritebackExecutor = Executors.newSingleThreadExecutor();
    private final Map<String, Object> folderMutationLocks = new ConcurrentHashMap<>();
    private String lastScannedTreeUri;
    private Map<String, Uri> scannedEbookUrisByPath = Collections.emptyMap();

    private Object getFolderMutationLock(String uriValue) {
        return folderMutationLocks.computeIfAbsent(uriValue, ignored -> new Object());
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
    public void readLibraryMetadata(PluginCall call) {
        String uriValue = call.getString("uri");
        if (uriValue == null || uriValue.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục ebook.");
            return;
        }

        executor.execute(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                DocumentFile backup = getOrCreateDirectory(root, "Backup", false);
                DocumentFile metadata = backup == null ? null : backup.findFile("ebook-library.json");
                JSObject response = new JSObject();
                response.put("exists", metadata != null && metadata.isFile());
                if (metadata != null && metadata.isFile()) {
                    try (InputStream input = getContext().getContentResolver().openInputStream(metadata.getUri())) {
                        if (input == null) throw new IllegalStateException("Không thể đọc file metadata ebook.");
                        response.put("content", new String(readAllBytes(input), java.nio.charset.StandardCharsets.UTF_8));
                    }
                }
                call.resolve(response);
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
        if (uriValue == null || uriValue.isEmpty() || content == null) {
            call.reject("Thiếu thư mục hoặc nội dung metadata ebook.");
            return;
        }

        executor.execute(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                DocumentFile backup = getOrCreateDirectory(root, "Backup", true);
                DocumentFile existing = backup.findFile("ebook-library.json");
                DocumentFile temporary = backup.findFile("ebook-library.json.tmp");
                if (temporary != null && !temporary.delete()) {
                    throw new IllegalStateException("Không thể dọn metadata ebook tạm cũ.");
                }
                temporary = backup.createFile("application/json", "ebook-library.json.tmp");
                if (temporary == null) throw new IllegalStateException("Không thể tạo file metadata tạm.");

                try (java.io.OutputStream output = getContext().getContentResolver().openOutputStream(temporary.getUri(), "wt")) {
                    if (output == null) throw new IllegalStateException("Không thể ghi file metadata tạm.");
                    output.write(content.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    output.flush();
                }

                DocumentFile previous = backup.findFile("ebook-library.json.bak");
                if (previous != null && !previous.delete()) {
                    temporary.delete();
                    throw new IllegalStateException("Không thể dọn bản sao lưu metadata ebook cũ.");
                }
                if (existing != null && !existing.renameTo("ebook-library.json.bak")) {
                    temporary.delete();
                    throw new IllegalStateException("Không thể sao lưu metadata ebook hiện tại.");
                }
                if (!temporary.renameTo("ebook-library.json")) {
                    DocumentFile backupFile = backup.findFile("ebook-library.json.bak");
                    boolean restored = backupFile == null || backupFile.renameTo("ebook-library.json");
                    temporary.delete();
                    if (!restored) {
                        throw new IllegalStateException("Không thể thay thế metadata; bản sao lưu vẫn ở ebook-library.json.bak.");
                    }
                    throw new IllegalStateException("Không thể thay thế file metadata ebook.");
                }
                DocumentFile backupFile = backup.findFile("ebook-library.json.bak");
                if (backupFile != null && !backupFile.delete()) {
                    android.util.Log.w("EbookFolderPicker", "Could not remove previous ebook library metadata backup.");
                }
                call.resolve();
            } catch (Exception error) {
                String reason = error.getMessage();
                if (reason == null || reason.trim().isEmpty()) {
                    reason = error.getClass().getSimpleName();
                }
                call.reject("Không thể lưu metadata ebook trong Backup: " + reason, error);
            }
        });
    }

    private DocumentFile getOrCreateDirectory(DocumentFile parent, String name, boolean create) {
        if (parent == null || !parent.isDirectory()) {
            throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
        }
        DocumentFile directory = parent.findFile(name);
        if (directory != null && directory.isDirectory()) return directory;
        if (directory != null) throw new IllegalStateException("Backup tồn tại nhưng không phải là thư mục.");
        if (!create) return null;
        directory = parent.createDirectory(name);
        if (directory == null) throw new IllegalStateException("Không thể tạo thư mục Backup.");
        return directory;
    }

    private static byte[] readAllBytes(InputStream input) throws java.io.IOException {
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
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

    private Uri getScannedEbookUri(String treeUri, DocumentFile root, String relativePath) {
        String cachePath = relativePath.replace('\\', '/');
        String rootPrefix = (root.getName() == null ? "Ebooks" : root.getName()) + "/";
        if (cachePath.toLowerCase(Locale.ROOT).startsWith(rootPrefix.toLowerCase(Locale.ROOT))) {
            cachePath = cachePath.substring(rootPrefix.length());
        }
        return lastScannedTreeUri != null && lastScannedTreeUri.equals(treeUri)
            ? scannedEbookUrisByPath.get(cachePath.toLowerCase(Locale.ROOT))
            : null;
    }

    private String findOpfPath(Uri fileUri) throws Exception {
        byte[] containerBytes = null;
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if ("META-INF/container.xml".equals(entry.getName())) {
                    containerBytes = readAllBytes(zip);
                    break;
                }
            }
        }
        return parseOpfPath(containerBytes);
    }

    private static String findOpfPath(ZipFile zip) throws Exception {
        ZipEntry container = zip.getEntry("META-INF/container.xml");
        if (container == null) throw new IllegalStateException("EPUB thiếu META-INF/container.xml.");
        try (InputStream input = zip.getInputStream(container)) {
            return parseOpfPath(readAllBytes(input));
        }
    }

    private static String parseOpfPath(byte[] containerBytes) throws Exception {
        if (containerBytes == null) {
            throw new IllegalStateException("Không tìm thấy META-INF/container.xml trong EPUB.");
        }
        Document container = parseXml(containerBytes);
        NodeList rootfiles = container.getElementsByTagNameNS("*", "rootfile");
        if (rootfiles.getLength() == 0) throw new IllegalStateException("container.xml không khai báo OPF.");
        String path = ((Element) rootfiles.item(0)).getAttribute("full-path").trim();
        if (
            path.isEmpty() ||
            path.startsWith("/") ||
            path.contains("../") ||
            path.equals("..") ||
            path.contains("\\")
        ) {
            throw new IllegalStateException("Đường dẫn OPF trong container.xml không hợp lệ.");
        }
        return path;
    }

    private byte[] readZipEntry(Uri fileUri, String entryName) throws Exception {
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (entryName.equals(entry.getName())) return readAllBytes(zip);
            }
        }
        throw new IllegalStateException("Không tìm thấy OPF trong EPUB.");
    }

    private JSObject readEpubMetadata(Uri fileUri) throws Exception {
        String opfPath = null;
        InputStream input = getContext().getContentResolver().openInputStream(fileUri);
        if (input == null) throw new IllegalStateException("Không thể đọc EPUB.");
        try (ZipInputStream zip = new ZipInputStream(input)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if ("META-INF/container.xml".equals(entry.getName())) {
                    opfPath = parseOpfPath(readAllBytes(zip));
                } else if (opfPath != null && opfPath.equals(entry.getName())) {
                    return epubMetadataToJson(parseXml(readAllBytes(zip)));
                }
            }
        }
        if (opfPath == null) throw new IllegalStateException("Không tìm thấy đường dẫn OPF trong EPUB.");
        return epubMetadataToJson(parseXml(readZipEntry(fileUri, opfPath)));
    }

    private static Document parseXml(byte[] bytes) throws Exception {
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        factory.setXIncludeAware(false);
        factory.setExpandEntityReferences(false);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
        factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
        DocumentBuilder builder = factory.newDocumentBuilder();
        return builder.parse(new java.io.ByteArrayInputStream(bytes));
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
    public void deleteEbook(PluginCall call) {
        String uriValue = call.getString("uri");
        String relativePath = call.getString("relativePath");
        if (uriValue == null || uriValue.isEmpty() || relativePath == null || relativePath.isEmpty()) {
            call.reject("Thiếu đường dẫn thư mục hoặc tệp ebook.");
            return;
        }

        executor.execute(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), Uri.parse(uriValue));
                if (root == null || !root.isDirectory()) {
                    throw new IllegalStateException("Không thể mở thư mục ebook đã chọn.");
                }
                Uri scannedUri = getScannedEbookUri(uriValue, root, relativePath);
                DocumentFile target = null;
                if (scannedUri != null) {
                    try {
                        DocumentFile cachedTarget = DocumentFile.fromSingleUri(getContext(), scannedUri);
                        if (cachedTarget != null && cachedTarget.exists() && cachedTarget.isFile()) {
                            target = cachedTarget;
                        }
                    } catch (Exception cacheError) {
                        android.util.Log.w(
                            "EbookFolderPicker",
                            "Không dùng được URI EPUB đã quét; sẽ tìm lại theo đường dẫn.",
                            cacheError
                        );
                    }
                }
                if (target == null) {
                    android.util.Log.w(
                        "EbookFolderPicker",
                        "Không có URI EPUB hợp lệ trong cache; tìm theo đường dẫn: " + relativePath
                    );
                    target = findDocumentByRelativePath(root, relativePath);
                }
                if (target == null || !target.isFile() || !isSupportedEbook(target.getName())) {
                    throw new IllegalStateException("Không tìm thấy tệp ebook trong thư mục đã chọn.");
                }
                synchronized (getFolderMutationLock(uriValue)) {
                    DocumentFile latestTarget = findDocumentByRelativePath(root, relativePath);
                    if (latestTarget == null || !latestTarget.isFile() || !isSupportedEbook(latestTarget.getName())) {
                        throw new IllegalStateException("Không tìm thấy tệp ebook trong thư mục đã chọn.");
                    }
                    if (!latestTarget.delete()) {
                        throw new IllegalStateException("Thiết bị lưu trữ không cho phép xóa tệp ebook.");
                    }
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
                    synchronized (getFolderMutationLock(uriValue)) {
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
                }

                JSObject response = new JSObject();
                response.put("folderName", folderName);
                response.put("files", JSArray.from(filePaths.toArray(new String[0])));
                response.put("modifiedAt", modifiedAt);
                lastScannedTreeUri = treeUri.toString();
                scannedEbookUrisByPath = scannedUris;
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Không thể đọc danh sách ebook trong thư mục.", error);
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
                        synchronized (getFolderMutationLock(uriValue)) {
                            result.put("metadata", readEpubMetadata(fileUri));
                        }
                    } catch (Exception error) {
                        result.put("error", error.getMessage() == null
                            ? "Không thể đọc metadata EPUB."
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
                synchronized (getFolderMutationLock(uriValue)) {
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
                    DocumentFile backup = parent.findFile(backupName);
                    if (backup != null && !backup.delete()) {
                        android.util.Log.w("EbookFolderPicker", "Could not remove temporary EPUB backup.");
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
                call.reject("Không thể ghi metadata an toàn vào EPUB.", error);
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
            call.reject("Kho ebook hiện chỉ hỗ trợ tệp EPUB.");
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
                synchronized (getFolderMutationLock(uriValue)) {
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
        metadataWritebackExecutor.shutdownNow();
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
