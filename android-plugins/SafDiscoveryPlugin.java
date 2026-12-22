package com.callifae.covertocover;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.speech.RecognizerIntent;
import android.util.Base64;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

@CapacitorPlugin(name = "SafDiscovery")
public class SafDiscoveryPlugin extends Plugin {
    private static final long MAX_BYTES = 1024L * 1024L * 1024L; // 1 GiB local managed limit (streamed, never loaded into RAM)
    private static final int MAX_BASE64_READ_BYTES = 25 * 1024 * 1024; // Safe RAM cap for base64 bridge reads
    private static final List<JSObject> pendingOpenFiles = new ArrayList<>();
    private static final Object pendingOpenLock = new Object();
    private static SafDiscoveryPlugin activeInstance = null;

    @Override
    public void load() {
        super.load();
        activeInstance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) activeInstance = null;
        super.handleOnDestroy();
    }
    private static final Set<String> STUDY_EXT = new HashSet<>(Arrays.asList(
        "pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "txt", "md", "rtf",
        "epub", "odt", "ods", "odp", "csv", "tsv", "json", "log", "xml", "tex", "html", "htm",
        "mp3", "m4a", "mp4", "mov", "webm", "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp"
    ));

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
                if (total > MAX_BASE64_READ_BYTES) {
                    call.reject("File exceeds 25 MB in-memory read limit; use streaming copyUriToDoc and readDocChunk instead.");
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

    private long streamCopyUriToFile(ContentResolver cr, Uri srcUri, File destFile) throws Exception {
        File tmpFile = new File(destFile.getParentFile(), destFile.getName() + "." + System.currentTimeMillis() + ".tmp");
        long total = 0L;
        byte[] buf = new byte[65536];
        try (InputStream in = cr.openInputStream(srcUri)) {
            if (in == null) throw new Exception("Cannot open file stream");
            try (FileOutputStream out = new FileOutputStream(tmpFile)) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BYTES) {
                        throw new IllegalStateException("TOO_LARGE");
                    }
                    out.write(buf, 0, n);
                }
                out.flush();
            }
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
            throw e;
        }
        if (destFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            destFile.delete();
        }
        if (!tmpFile.renameTo(destFile)) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
            throw new Exception("Could not finalize copied file");
        }
        return total;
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

                String docId = UUID.randomUUID().toString();
                File dest = new File(docsDir, docId);
                try {
                    long copied = streamCopyUriToFile(cr, uri, dest);
                    JSObject item = new JSObject();
                    item.put("id", docId);
                    item.put("name", name);
                    item.put("mimeType", mime);
                    item.put("size", copied);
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
                File dest = new File(getDocsDir(), safeId);
                long total = streamCopyUriToFile(cr, srcUri, dest);
                JSObject out = new JSObject();
                out.put("ok", true);
                out.put("size", total);
                out.put("nativePath", "ctc-docs/" + safeId);
                out.put("fileUri", Uri.fromFile(dest).toString());
                call.resolve(out);
            } catch (Exception e) {
                call.reject("copy_failed", e);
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
    public void readDocChunk(PluginCall call) {
        String safeId = sanitizeDocId(call.getString("id"));
        long offset = Math.max(0L, call.getInt("offset", 0).longValue());
        Double offD = call.getDouble("offset");
        if (offD != null && offD >= 0) offset = offD.longValue();
        int len = Math.max(1, Math.min(2 * 1024 * 1024, call.getInt("length", 65536)));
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

    /* ---------- Android Open With (ACTION_VIEW / ACTION_SEND / ACTION_SEND_MULTIPLE) ---------- */
    public static void captureOpenIntent(Activity activity, Intent intent) {
        if (activity == null || intent == null) return;
        String action = intent.getAction();
        if (action == null) return;
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_VIEW.equals(action)) {
            Uri u = intent.getData();
            if (u != null && ("content".equalsIgnoreCase(u.getScheme()) || "file".equalsIgnoreCase(u.getScheme()))) {
                uris.add(u);
            }
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else {
            return;
        }
        if (uris.isEmpty() && intent.getClipData() != null) {
            ClipData cd = intent.getClipData();
            for (int i = 0; i < cd.getItemCount(); i++) {
                Uri u = cd.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        if (uris.isEmpty()) return;

        final ContentResolver cr = activity.getContentResolver();
        final File docsDir = new File(activity.getFilesDir(), "ctc-docs");
        if (!docsDir.exists()) docsDir.mkdirs();

        // Stream-copy URIs into app-managed storage on background thread so permissions never expire & RAM stays tiny
        new Thread(() -> {
            for (Uri uri : uris) {
                try {
                    String name = "Shared Document";
                    long size = 0;
                    try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                        if (c != null && c.moveToFirst()) {
                            String dn = c.getString(0);
                            if (dn != null && !dn.trim().isEmpty()) name = dn.trim();
                            if (!c.isNull(1)) size = c.getLong(1);
                        }
                    } catch (Exception ignored) {}
                    String mime = cr.getType(uri);
                    if (mime == null) mime = "";
                    String safeId = UUID.randomUUID().toString();
                    File dest = new File(docsDir, safeId);
                    long copied = 0;
                    try (InputStream in = cr.openInputStream(uri);
                         FileOutputStream fos = new FileOutputStream(dest)) {
                        if (in == null) continue;
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            copied += n;
                            if (copied > MAX_BYTES) {
                                dest.delete();
                                throw new IllegalStateException("File exceeds 1 GB local limit");
                            }
                            fos.write(buf, 0, n);
                        }
                    }
                    JSObject item = new JSObject();
                    item.put("id", safeId);
                    item.put("name", name);
                    item.put("type", mime);
                    item.put("size", copied > 0 ? copied : size);
                    item.put("nativePath", "ctc-docs/" + safeId);
                    item.put("fileUri", Uri.fromFile(dest).toString());
                    item.put("lastModified", System.currentTimeMillis());
                    synchronized (pendingOpenLock) {
                        pendingOpenFiles.add(item);
                    }
                    SafDiscoveryPlugin inst = activeInstance;
                    if (inst != null) {
                        JSObject ev = new JSObject();
                        JSArray arr = new JSArray();
                        arr.put(item);
                        ev.put("files", arr);
                        try { inst.notifyListeners("openFiles", ev); } catch (Exception ignored) {}
                    }
                } catch (Exception ignored) {}
            }
        }).start();
    }

    @PluginMethod
    public void getPendingOpenFiles(PluginCall call) {
        JSArray arr = new JSArray();
        synchronized (pendingOpenLock) {
            for (JSObject item : pendingOpenFiles) arr.put(item);
            pendingOpenFiles.clear();
        }
        JSObject out = new JSObject();
        out.put("files", arr);
        call.resolve(out);
    }

    /* ---------- Android Native Voice Input (RecognizerIntent) ---------- */
    @PluginMethod
    public void startVoiceInput(PluginCall call) {
        String lang = call.getString("lang", "en-US");
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.RECORD_AUDIO}, 4102);
            // Fall through carefully: RecognizerIntent uses the system speech activity, which may still work on modern Android.
        }
        try {
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
            intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "Ask AI Tutor...");
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            startActivityForResult(call, intent, "onVoiceInputResult");
        } catch (Exception e) {
            call.reject("Speech recognition is not available on this device.", e);
        }
    }

    @ActivityCallback
    private void onVoiceInputResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject out = new JSObject();
            out.put("cancelled", true);
            out.put("text", "");
            call.resolve(out);
            return;
        }
        ArrayList<String> results = result.getData().getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        String text = (results != null && !results.isEmpty() && results.get(0) != null) ? results.get(0).trim() : "";
        JSObject out = new JSObject();
        out.put("cancelled", false);
        out.put("text", text);
        call.resolve(out);
    }

    @PluginMethod
    public void stopVoiceInput(PluginCall call) {
        call.resolve();
    }
}
