package com.callifae.covertocover;

import android.content.ClipData;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;
import java.util.Set;

public class MainActivity extends BridgeActivity {
    private static final String STATE_LAUNCH_IMPORT_SIG = "ctc_launch_import_sig";
    private static final int MAX_PENDING_IMPORTS = 32;
    private static final Object PENDING_LOCK = new Object();
    private static final LinkedList<PendingImport> PENDING_IMPORTS = new LinkedList<>();

    static final class PendingImport {
        final String uri;
        final String mime;

        PendingImport(String uri, String mime) {
            this.uri = uri;
            this.mime = mime;
        }
    }

    private boolean creating = false;
    private String restoredImportSig = null;
    private String lastHandledImportSig = "";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SafDiscoveryPlugin.class);
        if (savedInstanceState != null) {
            restoredImportSig = savedInstanceState.getString(STATE_LAUNCH_IMPORT_SIG, "");
            lastHandledImportSig = restoredImportSig;
        }
        creating = true;
        super.onCreate(savedInstanceState);
        creating = false;
        restoredImportSig = null;
        Window window = getWindow();
        if (window != null) {
            int bg = Color.parseColor("#0E1420");
            window.getDecorView().setBackgroundColor(bg);
            if (Build.VERSION.SDK_INT < 35) {
                window.setStatusBarColor(bg);
                window.setNavigationBarColor(bg);
            }
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false);
                controller.setAppearanceLightNavigationBars(false);
            }
        }
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(Color.parseColor("#0E1420"));
            ViewCompat.setOnApplyWindowInsetsListener(content, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent == null) return;
        setIntent(intent);
        boolean duringCreate = creating;
        List<PendingImport> found = extractImportItems(intent);
        if (found.isEmpty()) return;
        String sig = importSignature(intent, found);
        if (duringCreate && sig.equals(restoredImportSig)) {
            // Activity recreation redelivers the same launch intent - do not import again.
            return;
        }
        boolean queued = enqueuePendingImports(found);
        lastHandledImportSig = sig;
        if (queued && !duringCreate) {
            SafDiscoveryPlugin.notifyPendingImportsAvailable();
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        if (pendingImportCount() > 0) {
            SafDiscoveryPlugin.notifyPendingImportsAvailable();
        }
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (outState != null) {
            outState.putString(STATE_LAUNCH_IMPORT_SIG, lastHandledImportSig != null ? lastHandledImportSig : "");
        }
    }

    static int pendingImportCount() {
        synchronized (PENDING_LOCK) {
            return PENDING_IMPORTS.size();
        }
    }

    static List<PendingImport> drainPendingImports() {
        synchronized (PENDING_LOCK) {
            List<PendingImport> out = new ArrayList<>(PENDING_IMPORTS);
            PENDING_IMPORTS.clear();
            return out;
        }
    }

    private static boolean enqueuePendingImports(List<PendingImport> items) {
        if (items == null || items.isEmpty()) return false;
        synchronized (PENDING_LOCK) {
            for (PendingImport item : items) {
                if (item == null || item.uri == null || item.uri.isEmpty()) continue;
                boolean exists = false;
                for (PendingImport queued : PENDING_IMPORTS) {
                    if (queued.uri.equals(item.uri)) {
                        exists = true;
                        break;
                    }
                }
                if (exists) continue;
                if (PENDING_IMPORTS.size() >= MAX_PENDING_IMPORTS) PENDING_IMPORTS.removeFirst();
                PENDING_IMPORTS.addLast(item);
            }
        }
        return true;
    }

    private static String normalizeMime(String raw) {
        if (raw == null) return "";
        String m = raw;
        int semi = m.indexOf(';');
        if (semi >= 0) m = m.substring(0, semi);
        m = m.trim().toLowerCase(Locale.US);
        if (m.isEmpty() || "*/*".equals(m)) return "";
        return m;
    }

    private static boolean isImportableUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (scheme == null) return false;
        scheme = scheme.toLowerCase(Locale.US);
        return ("content".equals(scheme) || "file".equals(scheme)) && !uri.toString().trim().isEmpty();
    }

    @SuppressWarnings("deprecation")
    private static List<PendingImport> extractImportItems(Intent intent) {
        List<PendingImport> out = new ArrayList<>();
        if (intent == null) return out;
        String action = intent.getAction();
        if (action == null) return out;
        String mimeHint = normalizeMime(intent.getType());
        Set<String> seen = new HashSet<>();

        if (Intent.ACTION_VIEW.equals(action)) {
            addImportUri(out, seen, intent.getData(), mimeHint);
            return out;
        }
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return out;
        }

        if (Intent.ACTION_SEND.equals(action)) {
            try {
                Object extra = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (extra instanceof Uri) addImportUri(out, seen, (Uri) extra, mimeHint);
            } catch (Exception ignored) {}
        } else {
            try {
                ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (list != null) {
                    for (Uri u : list) addImportUri(out, seen, u, mimeHint);
                }
            } catch (Exception ignored) {}
        }

        try {
            ClipData clip = intent.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri u = null;
                    try {
                        ClipData.Item item = clip.getItemAt(i);
                        if (item != null) u = item.getUri();
                    } catch (Exception ignored) {}
                    addImportUri(out, seen, u, mimeHint);
                }
            }
        } catch (Exception ignored) {}

        addImportUri(out, seen, intent.getData(), mimeHint);
        return out;
    }

    private static void addImportUri(List<PendingImport> out, Set<String> seen, Uri uri, String mimeHint) {
        if (!isImportableUri(uri)) return;
        String raw = uri.toString().trim();
        if (raw.isEmpty() || !seen.add(raw)) return;
        out.add(new PendingImport(raw, mimeHint != null ? mimeHint : ""));
    }

    private static String importSignature(Intent intent, List<PendingImport> items) {
        StringBuilder sb = new StringBuilder();
        sb.append(intent != null && intent.getAction() != null ? intent.getAction() : "").append('\n');
        for (PendingImport item : items) {
            sb.append(item.uri).append('|').append(item.mime).append('\n');
        }
        return sb.toString();
    }
}
