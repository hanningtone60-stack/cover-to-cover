package com.callifae.covertocover;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

@CapacitorPlugin(
    name = "SafDiscovery",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class SafDiscoveryPlugin extends Plugin {
    private static final long MAX_BYTES = 1024L * 1024 * 1024; // 1 GiB local attachment limit
    private static final long LEGACY_READ_MAX_BYTES = 20L * 1024 * 1024; // base64 in-memory read cap
    private static final long FREE_SPACE_MARGIN_BYTES = 4L * 1024 * 1024;
    private static final long DOC_CHUNK_MAX_BYTES = 2L * 1024 * 1024;
    private static final Set<String> STUDY_EXT = new HashSet<>(Arrays.asList(
        "pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "txt", "md", "rtf",
        "epub", "odt", "ods", "odp", "csv", "tsv", "json", "log", "xml", "tex", "html", "htm",
        "mp3", "m4a", "mp4", "mov", "webm", "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp"
    ));
    private static final Set<String> SUPPORTED_MIME = new HashSet<>(Arrays.asList(
        "application/pdf", "application/x-pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.oasis.opendocument.text",
        "application/vnd.oasis.opendocument.spreadsheet",
        "application/vnd.oasis.opendocument.presentation",
        "application/epub+zip",
        "application/rtf", "text/rtf",
        "application/json",
        "application/xml", "text/xml",
        "text/html", "text/markdown", "text/csv", "text/tab-separated-values"
    ));
    private static final Set<String> IMAGE_EXT = new HashSet<>(Arrays.asList("png", "jpg", "jpeg", "webp", "gif", "svg", "bmp"));
    private static final Set<String> AUDIO_EXT = new HashSet<>(Arrays.asList("mp3", "m4a", "wav", "ogg"));
    private static final Set<String> VIDEO_EXT = new HashSet<>(Arrays.asList("mp4", "mov", "webm"));
    private static final Set<String> ZIP_BASED_EXT = new HashSet<>(Arrays.asList("epub", "docx", "pptx", "xlsx", "odt", "ods", "odp"));

    private static SafDiscoveryPlugin instance;

    private final Handler voiceHandler = new Handler(Looper.getMainLooper());
    private volatile SpeechRecognizer speechRecognizer;
    private volatile PluginCall pendingVoiceStartCall;
    private volatile PluginCall pendingVoicePermissionCall;
    private volatile boolean voiceListening = false;
    private volatile boolean voiceStopping = false;
    private volatile long voiceSessionId = 0;
    private volatile String voicePartial = "";
    private volatile Runnable voiceStopFallback;

    @Override
    public void load() {
        super.load();
        instance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
        cancelVoiceSession(false);
        super.handleOnDestroy();
    }

    public static void notifyPendingImportsAvailable() {
        SafDiscoveryPlugin p = instance;
        if (p == null) return;
        try {
            JSObject data = new JSObject();
            data.put("count", MainActivity.pendingImportCount());
            p.notifyListeners("pendingImports", data, true);
        } catch (Exception ignored) {}
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "onPickFolderResult");
    }

    @ActivityCallback
    private void onPickFolderResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.reject("cancelled");
            return;
        }
        Uri treeUri = result.getData().getData();
        ContentResolver cr = getContext().getContentResolver();
        try {
            int flags = result.getData().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
            if (flags == 0) flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
            cr.takePersistableUriPermission(treeUri, flags);
        } catch (Exception ignored) {}

        String name = "Folder";
        String docId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
        try (Cursor c = cr.query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) {
                name = c.getString(0);
            }
        } catch (Exception ignored) {}

        JSObject out = new JSObject();
        out.put("uri", treeUri.toString());
        out.put("name", name);
        call.resolve(out);
    }

    @PluginMethod
    public void scanFolder(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing folder URI");
            return;
        }
        Uri treeUri = Uri.parse(uriStr);
        ContentResolver cr = getContext().getContentResolver();
        JSArray files = new JSArray();
        try {
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            walkTree(cr, treeUri, rootDocId, "", 0, files);
            JSObject out = new JSObject();
            out.put("files", files);
            call.resolve(out);
        } catch (SecurityException se) {
            call.reject("permission", se);
        } catch (Exception e) {
            call.reject("scan_failed", e);
        }
    }

    private void walkTree(ContentResolver cr, Uri treeUri, String parentDocId, String prefix, int depth, JSArray out) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] proj = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        try (Cursor c = cr.query(childrenUri, proj, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String docId = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                long size = c.isNull(3) ? 0L : c.getLong(3);
                long lastMod = c.isNull(4) ? 0L : c.getLong(4);
                if (name == null || name.startsWith(".")) continue;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    if (depth < 3) walkTree(cr, treeUri, docId, prefix + name + "/", depth + 1, out);
                } else {
                    int dot = name.lastIndexOf('.');
                    String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
                    if (!STUDY_EXT.contains(ext) || size > MAX_BYTES) continue;
                    Uri fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    JSObject item = new JSObject();
                    item.put("path", prefix + name);
                    item.put("name", name);
                    item.put("uri", fileUri.toString());
                    item.put("mimeType", mime != null ? mime : "");
                    item.put("size", size);
                    item.put("lastModified", lastMod);
                    out.put(item);
                }
            }
        }
    }

    @PluginMethod
    public void readFile(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing file URI");
            return;
        }
        Uri fileUri = Uri.parse(uriStr);
        ContentResolver cr = getContext().getContentResolver();
        try (InputStream in = cr.openInputStream(fileUri)) {
            if (in == null) {
                call.reject("Cannot open stream");
                return;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > LEGACY_READ_MAX_BYTES) {
                    call.reject("File exceeds the 20 MB in-memory read limit. Use streaming copy instead.", "TOO_LARGE");
                    return;
                }
                bos.write(buf, 0, n);
            }
            JSObject out = new JSObject();
            out.put("base64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
            String mime = cr.getType(fileUri);
            out.put("mimeType", mime != null ? mime : "");
            call.resolve(out);
        } catch (SecurityException se) {
            call.reject("permission", se);
        } catch (OutOfMemoryError oom) {
            call.reject("Not enough memory to read this file. Use streaming copy instead.", "TOO_LARGE");
        } catch (Exception e) {
            call.reject("read_failed", e);
        }
    }

    private File getDocsDir() {
        File dir = new File(getContext().getFilesDir(), "ctc-docs");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private String sanitizeDocId(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("[^a-zA-Z0-9_-]", "");
    }

    private static final class CopyOutcome {
        final long size;
        final String sha256;

        CopyOutcome(long size, String sha256) {
            this.size = size;
            this.sha256 = sha256;
        }
    }

    private static String bytesToHex(byte[] bytes) {
        final char[] hex = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            out[i * 2] = hex[v >>> 4];
            out[i * 2 + 1] = hex[v & 0x0f];
        }
        return new String(out);
    }

    @PluginMethod
    public void hashUri(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("Missing file URI");
            return;
        }
        new Thread(() -> {
            try (InputStream in = getContext().getContentResolver().openInputStream(Uri.parse(uriStr))) {
                if (in == null) throw new Exception("Cannot open stream");
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] buf = new byte[65536];
                long total = 0L;
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BYTES) throw new IllegalStateException("TOO_LARGE");
                    digest.update(buf, 0, n);
                }
                JSObject out = new JSObject();
                out.put("sha256", bytesToHex(digest.digest()));
                out.put("size", total);
                call.resolve(out);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "hash_failed", e);
            }
        }).start();
    }

    private static boolean hasUsableSpace(File dir, long neededBytes) {
        if (dir == null || neededBytes <= 0) return true;
        long usable = dir.getUsableSpace();
        if (usable <= 0) return true; // unknown; stream copy still maps ENOSPC below
        return usable >= neededBytes + FREE_SPACE_MARGIN_BYTES;
    }

    private static Exception classifyCopyFailure(Exception e) {
        if (e instanceof IllegalStateException) return e; // TOO_LARGE signal
        String msg = e.getMessage() != null ? e.getMessage() : "";
        String low = msg.toLowerCase(Locale.US);
        if (low.contains("no space left") || low.contains("enospc") || low.contains("disk full")
                || low.contains("not enough space") || low.contains("not enough free space")
                || low.contains("quota exceeded") || low.contains("edquot") || low.contains("insufficient storage")) {
            return new Exception("Not enough free storage on this device. Free up space and try again.", e);
        }
        if (low.contains("interrupted") || low.contains("aborted") || low.contains("cancelled") || low.contains("canceled")) {
            return new Exception("Import was interrupted. Please try again.", e);
        }
        return e;
    }

    private static String failureReason(Exception err) {
        String msg = err != null && err.getMessage() != null ? err.getMessage().toLowerCase(Locale.US) : "";
        if (msg.contains("free storage") || msg.contains("no space") || msg.contains("storage")) return "insufficient_storage";
        if (msg.contains("interrupted")) return "interrupted";
        return "copy_failed";
    }

    private CopyOutcome streamCopyUriToFile(ContentResolver cr, Uri srcUri, File destFile) throws Exception {
        File parent = destFile.getAbsoluteFile().getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        File tmpFile = new File(parent, destFile.getName() + "." + System.nanoTime() + ".tmp");
        long total = 0L;
        byte[] buf = new byte[65536];
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = cr.openInputStream(srcUri)) {
            if (in == null) throw new Exception("Cannot open file stream");
            try (FileOutputStream out = new FileOutputStream(tmpFile)) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BYTES) {
                        throw new IllegalStateException("TOO_LARGE");
                    }
                    digest.update(buf, 0, n);
                    out.write(buf, 0, n);
                }
                out.flush();
            }
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
            throw classifyCopyFailure(e);
        }
        if (!tmpFile.renameTo(destFile)) {
            // Avoid deleting an existing good copy until the atomic rename can succeed.
            if (destFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                destFile.delete();
            }
            if (!tmpFile.renameTo(destFile)) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                throw new Exception("Import was interrupted while finalizing the copied file. Please try again.");
            }
        }
        return new CopyOutcome(total, bytesToHex(digest.digest()));
    }

    @PluginMethod
    public void pickFiles(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivityForResult(call, intent, "onPickFilesResult");
    }

    @ActivityCallback
    private void onPickFilesResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            cancelled.put("files", new JSArray());
            call.resolve(cancelled);
            return;
        }
        Intent data = result.getData();
        final List<Uri> uris = new ArrayList<>();
        if (data.getClipData() != null) {
            int count = data.getClipData().getItemCount();
            for (int i = 0; i < count; i++) {
                Uri u = data.getClipData().getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        if (uris.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("cancelled", true);
            empty.put("files", new JSArray());
            call.resolve(empty);
            return;
        }

        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            File docsDir = getDocsDir();
            JSArray outFiles = new JSArray();
            for (Uri uri : uris) {
                String name = "document";
                long reportedSize = -1L;
                try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        int sIdx = c.getColumnIndex(OpenableColumns.SIZE);
                        if (nIdx >= 0 && c.getString(nIdx) != null) name = c.getString(nIdx);
                        if (sIdx >= 0 && !c.isNull(sIdx)) reportedSize = c.getLong(sIdx);
                    }
                } catch (Exception ignored) {}

                String mime = "";
                try {
                    String t = cr.getType(uri);
                    if (t != null) mime = t;
                } catch (Exception ignored) {}

                if (reportedSize > MAX_BYTES) {
                    JSObject item = new JSObject();
                    item.put("name", name);
                    item.put("size", reportedSize);
                    item.put("tooLarge", true);
                    outFiles.put(item);
                    continue;
                }
                if (!hasUsableSpace(docsDir, reportedSize)) {
                    JSObject item = new JSObject();
                    item.put("name", name);
                    item.put("size", reportedSize);
                    item.put("failed", true);
                    item.put("reason", "insufficient_storage");
                    item.put("error", "Not enough free storage for this file.");
                    outFiles.put(item);
                    continue;
                }

                String docId = UUID.randomUUID().toString();
                File dest = new File(docsDir, docId);
                try {
                    CopyOutcome copied = streamCopyUriToFile(cr, uri, dest);
                    JSObject item = new JSObject();
                    item.put("id", docId);
                    item.put("name", name);
                    item.put("mimeType", mime);
                    item.put("size", copied.size);
                    item.put("sha256", copied.sha256);
                    item.put("lastModified", System.currentTimeMillis());
                    item.put("nativePath", "ctc-docs/" + docId);
                    item.put("fileUri", Uri.fromFile(dest).toString());
                    outFiles.put(item);
                } catch (IllegalStateException tooBig) {
                    JSObject item = new JSObject();
                    item.put("name", name);
                    item.put("size", reportedSize > 0 ? reportedSize : MAX_BYTES + 1L);
                    item.put("tooLarge", true);
                    outFiles.put(item);
                } catch (Exception err) {
                    JSObject item = new JSObject();
                    item.put("name", name);
                    item.put("failed", true);
                    item.put("reason", failureReason(err));
                    item.put("error", err.getMessage() != null ? err.getMessage() : "copy_failed");
                    outFiles.put(item);
                }
            }
            JSObject res = new JSObject();
            res.put("cancelled", false);
            res.put("files", outFiles);
            call.resolve(res);
        }).start();
    }

    @PluginMethod
    public void copyUriToDoc(PluginCall call) {
        String uriStr = call.getString("uri");
        String safeId = sanitizeDocId(call.getString("id"));
        if (uriStr == null || uriStr.isEmpty() || safeId.isEmpty()) {
            call.reject("Missing URI or document ID");
            return;
        }
        new Thread(() -> {
            try {
                Uri srcUri = Uri.parse(uriStr);
                ContentResolver cr = getContext().getContentResolver();
                File docsDir = getDocsDir();
                long knownSize = -1L;
                try (AssetFileDescriptor afd = cr.openAssetFileDescriptor(srcUri, "r")) {
                    if (afd != null && afd.getLength() >= 0) knownSize = afd.getLength();
                } catch (Exception ignored) {}
                if (knownSize > MAX_BYTES) {
                    call.reject("File exceeds the 1 GB local attachment limit.", "TOO_LARGE");
                    return;
                }
                if (!hasUsableSpace(docsDir, knownSize)) {
                    call.reject("Not enough free storage on this device. Free up space and try again.", "insufficient_storage");
                    return;
                }
                File dest = new File(docsDir, safeId);
                CopyOutcome copied = streamCopyUriToFile(cr, srcUri, dest);
                JSObject out = new JSObject();
                out.put("ok", true);
                out.put("size", copied.size);
                out.put("sha256", copied.sha256);
                out.put("nativePath", "ctc-docs/" + safeId);
                out.put("fileUri", Uri.fromFile(dest).toString());
                call.resolve(out);
            } catch (IllegalStateException tooBig) {
                call.reject("File exceeds the 1 GB local attachment limit.", "TOO_LARGE");
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : "copy_failed";
                call.reject(msg, e);
            }
        }).start();
    }

    @PluginMethod
    public void getDocInfo(PluginCall call) {
        String safeId = sanitizeDocId(call.getString("id"));
        if (safeId.isEmpty()) {
            call.reject("Invalid document ID");
            return;
        }
        File f = new File(getDocsDir(), safeId);
        JSObject out = new JSObject();
        boolean exists = f.exists() && f.isFile();
        out.put("exists", exists);
        out.put("size", exists ? f.length() : 0L);
        out.put("fileUri", exists ? Uri.fromFile(f).toString() : "");
        call.resolve(out);
    }

    @PluginMethod
    public void getStorageStatus(PluginCall call) {
        try {
            File docsDir = getDocsDir();
            long usable = docsDir.getUsableSpace();
            JSObject out = new JSObject();
            out.put("known", usable > 0);
            out.put("freeBytes", usable > 0 ? usable : 0L);
            out.put("maxAttachmentBytes", MAX_BYTES);
            out.put("marginBytes", FREE_SPACE_MARGIN_BYTES);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("storage_status_failed", e);
        }
    }

    @PluginMethod
    public void readDocChunk(PluginCall call) {
        String safeId = sanitizeDocId(call.getString("id"));
        long offset = Math.max(0L, call.getInt("offset", 0).longValue());
        Double offD = call.getDouble("offset");
        if (offD != null && offD >= 0) offset = offD.longValue();
        int len = (int) Math.max(1L, Math.min(DOC_CHUNK_MAX_BYTES, call.getInt("length", 65536)));
        if (safeId.isEmpty()) {
            call.reject("Invalid document ID");
            return;
        }
        File f = new File(getDocsDir(), safeId);
        if (!f.exists() || !f.isFile()) {
            call.reject("not_found");
            return;
        }
        final long startOffset = offset;
        new Thread(() -> {
            try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
                long fileLen = raf.length();
                if (startOffset >= fileLen) {
                    JSObject out = new JSObject();
                    out.put("base64", "");
                    out.put("bytesRead", 0);
                    out.put("totalSize", fileLen);
                    call.resolve(out);
                    return;
                }
                raf.seek(startOffset);
                int toRead = (int) Math.min(len, fileLen - startOffset);
                byte[] buf = new byte[toRead];
                int readTotal = 0;
                while (readTotal < toRead) {
                    int n = raf.read(buf, readTotal, toRead - readTotal);
                    if (n < 0) break;
                    readTotal += n;
                }
                JSObject out = new JSObject();
                out.put("base64", Base64.encodeToString(buf, 0, readTotal, Base64.NO_WRAP));
                out.put("bytesRead", readTotal);
                out.put("totalSize", fileLen);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("chunk_read_failed", e);
            }
        }).start();
    }

    private static String lowerExt(String name) {
        if (name == null) return "";
        int dot = name.lastIndexOf('.');
        if (dot < 0 || dot == name.length() - 1) return "";
        return name.substring(dot + 1).toLowerCase(Locale.US);
    }

    private static String normalizeMime(String raw) {
        if (raw == null) return "";
        String m = raw;
        try { m = Uri.decode(m); } catch (Exception ignored) {}
        int semi = m.indexOf(';');
        if (semi >= 0) m = m.substring(0, semi);
        return m.trim().toLowerCase(Locale.US);
    }

    private static boolean isSupportedStudyFile(String name, String mime) {
        String ext = lowerExt(name);
        if (!STUDY_EXT.contains(ext)) return false;
        if (mime == null || mime.isEmpty() || "application/octet-stream".equals(mime) || "*/*".equals(mime)) return true;
        if (SUPPORTED_MIME.contains(mime)) return true;
        if (mime.startsWith("text/")) return true;
        if (mime.startsWith("image/")) return IMAGE_EXT.contains(ext);
        if (mime.startsWith("audio/")) return AUDIO_EXT.contains(ext);
        if (mime.startsWith("video/")) return VIDEO_EXT.contains(ext);
        if ("application/zip".equals(mime)) return ZIP_BASED_EXT.contains(ext);
        return false;
    }

    @PluginMethod
    public void getPendingImports(PluginCall call) {
        final List<MainActivity.PendingImport> first = MainActivity.drainPendingImports();
        if (first.isEmpty()) {
            JSObject out = new JSObject();
            out.put("files", new JSArray());
            call.resolve(out);
            return;
        }
        new Thread(() -> {
            JSArray outFiles = new JSArray();
            ContentResolver cr = getContext().getContentResolver();
            List<MainActivity.PendingImport> batch = first;
            try {
                while (!batch.isEmpty()) {
                    for (MainActivity.PendingImport pi : batch) {
                        if (pi == null || pi.uri == null || pi.uri.isEmpty()) continue;
                        Uri uri;
                        try { uri = Uri.parse(pi.uri); } catch (Exception e) { continue; }
                        outFiles.put(importPendingUri(cr, uri, pi.mime));
                    }
                    batch = MainActivity.drainPendingImports();
                }
            } catch (Exception e) {
                JSObject out = new JSObject();
                out.put("files", outFiles);
                out.put("error", e.getMessage() != null ? e.getMessage() : "import_failed");
                call.resolve(out);
                return;
            }
            JSObject out = new JSObject();
            out.put("files", outFiles);
            call.resolve(out);
        }).start();
    }

    private JSObject importPendingUri(ContentResolver cr, Uri uri, String hintMime) {
        JSObject item = new JSObject();
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
        if (!"content".equals(scheme) && !"file".equals(scheme)) {
            item.put("name", "document");
            item.put("rejected", true);
            item.put("reason", "Unsupported source");
            return item;
        }
        String name = "document";
        long reportedSize = -1L;
        try (Cursor c = cr.query(uri, new String[]{ OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sIdx = c.getColumnIndex(OpenableColumns.SIZE);
                if (nIdx >= 0 && c.getString(nIdx) != null && !c.getString(nIdx).trim().isEmpty()) name = c.getString(nIdx).trim();
                if (sIdx >= 0 && !c.isNull(sIdx)) reportedSize = c.getLong(sIdx);
            }
        } catch (Exception ignored) {}
        if ("document".equals(name)) {
            String last = uri.getLastPathSegment();
            if (last != null && !last.trim().isEmpty()) name = last.trim();
        }
        if (reportedSize < 0) {
            try (AssetFileDescriptor afd = cr.openAssetFileDescriptor(uri, "r")) {
                if (afd != null && afd.getLength() >= 0) reportedSize = afd.getLength();
            } catch (Exception ignored) {}
        }
        String mime = "";
        try {
            String t = cr.getType(uri);
            if (t != null) mime = normalizeMime(t);
        } catch (Exception ignored) {}
        if (mime.isEmpty()) mime = normalizeMime(hintMime);
        String ext = lowerExt(name);
        if (ext.isEmpty() && !mime.isEmpty()) {
            String guessed = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
            if (guessed != null && STUDY_EXT.contains(guessed.toLowerCase(Locale.US))) {
                name = name + "." + guessed.toLowerCase(Locale.US);
                ext = guessed.toLowerCase(Locale.US);
            }
        }
        if (ext.isEmpty() || !isSupportedStudyFile(name, mime)) {
            item.put("name", name);
            item.put("mimeType", mime);
            item.put("rejected", true);
            item.put("reason", "Unsupported file type");
            return item;
        }
        if (reportedSize > MAX_BYTES) {
            item.put("name", name);
            item.put("mimeType", mime);
            item.put("size", reportedSize);
            item.put("tooLarge", true);
            return item;
        }
        File docsDir = getDocsDir();
        if (reportedSize > 0) {
            long usable = docsDir.getUsableSpace();
            if (usable > 0 && usable < reportedSize + 4L * 1024L * 1024L) {
                item.put("name", name);
                item.put("mimeType", mime);
                item.put("size", reportedSize);
                item.put("failed", true);
                item.put("reason", "insufficient_storage");
                item.put("error", "Not enough free storage for this file.");
                return item;
            }
        }
        String docId = UUID.randomUUID().toString();
        File dest = new File(docsDir, docId);
        try {
            CopyOutcome copied = streamCopyUriToFile(cr, uri, dest);
            item.put("id", docId);
            item.put("name", name);
            item.put("mimeType", mime);
            item.put("size", copied.size);
            item.put("sha256", copied.sha256);
            item.put("lastModified", System.currentTimeMillis());
            item.put("nativePath", "ctc-docs/" + docId);
            item.put("fileUri", Uri.fromFile(dest).toString());
            return item;
        } catch (IllegalStateException tooBig) {
            item.put("name", name);
            item.put("mimeType", mime);
            item.put("size", MAX_BYTES + 1L);
            item.put("tooLarge", true);
            return item;
        } catch (Exception err) {
            String msg = err.getMessage() != null ? err.getMessage() : "copy_failed";
            String reason = failureReason(err);
            item.put("name", name);
            item.put("mimeType", mime);
            item.put("failed", true);
            item.put("reason", reason);
            item.put("error", "insufficient_storage".equals(reason) ? "Not enough free storage for this file." : msg);
            return item;
        }
    }

    /* ---------- Native Android SpeechRecognizer (voice input) ---------- */

    private void runOnMain(Runnable task) {
        if (task == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) task.run();
        else voiceHandler.post(task);
    }

    private void notifyVoiceState(String state) {
        JSObject data = new JSObject();
        data.put("state", state);
        notifyListeners("voiceState", data, false);
    }

    private void cancelVoiceStopFallback() {
        if (voiceStopFallback != null) {
            try { voiceHandler.removeCallbacks(voiceStopFallback); } catch (Exception ignored) {}
            voiceStopFallback = null;
        }
    }

    private void destroyRecognizer() {
        if (speechRecognizer != null) {
            try { speechRecognizer.setRecognitionListener(null); } catch (Exception ignored) {}
            try { speechRecognizer.cancel(); } catch (Exception ignored) {}
            try { speechRecognizer.destroy(); } catch (Exception ignored) {}
            speechRecognizer = null;
        }
    }

    /** Defer recognizer teardown so we never destroy it from inside its own callback. */
    private void scheduleDestroyRecognizer() {
        voiceHandler.post(this::destroyRecognizer);
    }

    private static String bestSpeechText(Bundle bundle) {
        if (bundle == null) return "";
        try {
            ArrayList<String> list = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            if (list != null) {
                for (String text : list) {
                    if (text != null && !text.trim().isEmpty()) return text.trim();
                }
            }
        } catch (Exception ignored) {}
        return "";
    }

    @PluginMethod
    public void getVoiceStatus(PluginCall call) {
        JSObject out = new JSObject();
        out.put("available", SpeechRecognizer.isRecognitionAvailable(getContext()));
        PermissionState perm = getPermissionState("microphone");
        out.put("permission", perm != null ? perm.toString() : PermissionState.PROMPT.toString());
        out.put("listening", voiceListening);
        call.resolve(out);
    }

    @PluginMethod
    public void startVoiceInput(PluginCall call) {
        Context ctx = getContext();
        if (!SpeechRecognizer.isRecognitionAvailable(ctx)) {
            call.reject("Speech recognition is not available on this device. You can keep typing your question.", "UNAVAILABLE");
            return;
        }
        if (voiceListening || pendingVoiceStartCall != null || pendingVoicePermissionCall != null) {
            call.reject("Voice input is already active.", "BUSY");
            return;
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            pendingVoicePermissionCall = call;
            requestPermissionForAlias("microphone", call, "voicePermissionCallback");
            return;
        }
        beginVoiceRecognition(call);
    }

    @PermissionCallback
    private void voicePermissionCallback(PluginCall call) {
        if (call == null) return;
        if (call != pendingVoicePermissionCall) {
            call.reject("Voice input cancelled.", "CANCELLED");
            return;
        }
        pendingVoicePermissionCall = null;
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microphone permission denied. Enable Microphone access in Android Settings to use voice input.", "PERMISSION_DENIED");
            return;
        }
        beginVoiceRecognition(call);
    }

    private void beginVoiceRecognition(PluginCall call) {
        String lang = call.getString("lang", "en-US");
        if (lang == null || lang.trim().isEmpty()) lang = "en-US";
        final String language = lang.trim();
        final long sessionId = ++voiceSessionId;
        pendingVoiceStartCall = call;
        voiceListening = true;
        voiceStopping = false;
        voicePartial = "";
        cancelVoiceStopFallback();
        final Activity activity = getActivity();
        runOnMain(() -> {
            if (sessionId != voiceSessionId) return;
            if (activity == null) {
                finishVoiceWithError(sessionId, "VOICE_UNAVAILABLE", "Voice input is not available right now. You can type your question instead.");
                return;
            }
            destroyRecognizer();
            try {
                SpeechRecognizer recognizer = SpeechRecognizer.createSpeechRecognizer(activity);
                speechRecognizer = recognizer;
                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        notifyVoiceState("listening");
                    }

                    @Override
                    public void onBeginningOfSpeech() {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        notifyVoiceState("listening");
                    }

                    @Override
                    public void onRmsChanged(float rmsdB) {}

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        notifyVoiceState("processing");
                    }

                    @Override
                    public void onError(int error) {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                            if (voiceStopping && !voicePartial.isEmpty()) {
                                finishVoiceFinal(sessionId, voicePartial);
                                return;
                            }
                            finishVoiceWithError(sessionId, "NO_SPEECH", "No speech detected. Tap the microphone and try speaking again.");
                        } else if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                            finishVoiceWithError(sessionId, "PERMISSION_DENIED", "Microphone permission denied. Enable Microphone access in Android Settings to use voice input.");
                        } else if (error == SpeechRecognizer.ERROR_NETWORK || error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT) {
                            finishVoiceWithError(sessionId, "NETWORK", "Speech recognition needs a network connection or on-device language pack. You can type your question instead.");
                        } else if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
                            finishVoiceWithError(sessionId, "BUSY", "Voice input is busy. Wait a moment and try again.");
                        } else if (error == SpeechRecognizer.ERROR_CLIENT) {
                            if (voiceStopping && !voicePartial.isEmpty()) {
                                finishVoiceFinal(sessionId, voicePartial);
                            } else {
                                finishVoiceWithError(sessionId, "CLIENT", "Voice input stopped unexpectedly. Tap the microphone to try again.");
                            }
                        } else if (error == SpeechRecognizer.ERROR_AUDIO) {
                            finishVoiceWithError(sessionId, "AUDIO", "Could not access the microphone. Check that no other app is using it and try again.");
                        } else {
                            finishVoiceWithError(sessionId, "ERROR", "Voice input error. You can type your question instead.");
                        }
                    }

                    @Override
                    public void onResults(Bundle results) {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        String text = bestSpeechText(results);
                        if (text.isEmpty()) text = voicePartial;
                        finishVoiceFinal(sessionId, text);
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        if (sessionId != voiceSessionId || !voiceListening) return;
                        String text = bestSpeechText(partialResults);
                        if (text.isEmpty()) return;
                        voicePartial = text;
                        JSObject data = new JSObject();
                        data.put("text", text);
                        notifyListeners("voicePartial", data, false);
                    }

                    @Override
                    public void onEvent(int eventType, Bundle params) {}
                });
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, language);
                intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
                recognizer.startListening(intent);
                notifyVoiceState("listening");
                PluginCall pending = pendingVoiceStartCall;
                pendingVoiceStartCall = null;
                if (pending != null) {
                    JSObject out = new JSObject();
                    out.put("ok", true);
                    out.put("listening", true);
                    pending.resolve(out);
                }
            } catch (Exception e) {
                finishVoiceWithError(sessionId, "START_FAILED", "Could not start voice input. You can keep typing your question.");
            }
        });
    }

    private void finishVoiceFinal(long sessionId, String text) {
        if (sessionId != voiceSessionId) return;
        cancelVoiceStopFallback();
        String clean = text == null ? "" : text.trim();
        voiceListening = false;
        voiceStopping = false;
        final PluginCall pending = pendingVoiceStartCall;
        pendingVoiceStartCall = null;
        scheduleDestroyRecognizer();
        JSObject data = new JSObject();
        data.put("text", clean);
        notifyListeners("voiceFinal", data, false);
        notifyVoiceState("idle");
        if (pending != null) {
            JSObject out = new JSObject();
            out.put("ok", true);
            out.put("listening", false);
            out.put("text", clean);
            pending.resolve(out);
        }
    }

    private void finishVoiceWithError(long sessionId, String code, String message) {
        if (sessionId != voiceSessionId) return;
        cancelVoiceStopFallback();
        voiceListening = false;
        voiceStopping = false;
        final PluginCall pending = pendingVoiceStartCall;
        pendingVoiceStartCall = null;
        scheduleDestroyRecognizer();
        JSObject data = new JSObject();
        data.put("code", code);
        data.put("message", message);
        notifyListeners("voiceError", data, false);
        notifyVoiceState("idle");
        if (pending != null) {
            try { pending.reject(message, code); } catch (Exception ignored) {}
        }
    }

    @PluginMethod
    public void stopVoiceInput(PluginCall call) {
        if (!voiceListening && speechRecognizer == null) {
            JSObject out = new JSObject();
            out.put("stopped", false);
            call.resolve(out);
            return;
        }
        voiceStopping = true;
        final long sessionId = voiceSessionId;
        runOnMain(() -> {
            if (sessionId != voiceSessionId) return;
            try {
                if (speechRecognizer != null) {
                    speechRecognizer.stopListening();
                } else if (!voicePartial.isEmpty()) {
                    finishVoiceFinal(sessionId, voicePartial);
                } else {
                    finishVoiceWithError(sessionId, "NO_SPEECH", "No speech detected. Tap the microphone and try speaking again.");
                }
            } catch (Exception e) {
                if (!voicePartial.isEmpty()) finishVoiceFinal(sessionId, voicePartial);
                else finishVoiceWithError(sessionId, "STOP_FAILED", "Could not finish voice input. You can type your question instead.");
            }
        });
        cancelVoiceStopFallback();
        voiceStopFallback = () -> {
            if (sessionId != voiceSessionId || !voiceListening) return;
            if (!voicePartial.isEmpty()) finishVoiceFinal(sessionId, voicePartial);
            else finishVoiceWithError(sessionId, "NO_SPEECH", "No speech detected. Tap the microphone and try speaking again.");
        };
        voiceHandler.postDelayed(voiceStopFallback, 2500);
        JSObject out = new JSObject();
        out.put("ok", true);
        out.put("stopping", true);
        call.resolve(out);
    }

    @PluginMethod
    public void cancelVoiceInput(PluginCall call) {
        PluginCall perm = pendingVoicePermissionCall;
        pendingVoicePermissionCall = null;
        if (perm != null) {
            try { perm.reject("Voice input cancelled.", "CANCELLED"); } catch (Exception ignored) {}
        }
        cancelVoiceSession(true);
        JSObject out = new JSObject();
        out.put("ok", true);
        out.put("cancelled", true);
        call.resolve(out);
    }

    private void cancelVoiceSession(boolean notify) {
        ++voiceSessionId;
        voiceListening = false;
        voiceStopping = false;
        voicePartial = "";
        cancelVoiceStopFallback();
        final PluginCall pending = pendingVoiceStartCall;
        pendingVoiceStartCall = null;
        runOnMain(() -> {
            destroyRecognizer();
            if (notify) notifyVoiceState("idle");
        });
        if (pending != null) {
            try { pending.reject("Voice input cancelled.", "CANCELLED"); } catch (Exception ignored) {}
        }
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                intent.putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(Uri.fromParts("package", getContext().getPackageName(), null));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("open_settings_failed", e);
        }
    }
}
