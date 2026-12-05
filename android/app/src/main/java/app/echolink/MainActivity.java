package app.echolink;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Hosts the EchoLink web app in a WebView. The launcher page lets this phone host a room
 * (the engine runs in {@link EngineService}) or join someone else's room on the same network.
 */
public class MainActivity extends Activity {
    static final String ACTION_OPEN_HOST = "app.echolink.OPEN_HOST";
    private static final String LAUNCHER = "file:///android_asset/launcher/index.html";
    private static final String HOST_URL = "http://localhost:" + EngineService.PORT + "/host";
    private static final int REQ_FILES = 10;
    private static final int REQ_MIC = 11;
    private static final int REQ_NOTIFY = 12;

    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    private WebView web;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private ValueCallback<Uri[]> fileCallback;
    private PermissionRequest pendingMic;

    static void finishAllAndExit() {
        MainActivity a = current.get();
        if (a != null) a.runOnUiThread(a::finishAndRemoveTask);
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = new WeakReference<>(this);
        web = new WebView(this);
        web.setBackgroundColor(0xFF000000);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " EchoLinkApp/1");
        if (Build.VERSION.SDK_INT >= 26) web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);

        web.addJavascriptInterface(new Bridge(), "EchoLinkApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        if (saved != null) web.restoreState(saved);
        else if (!handleIntent(getIntent())) web.loadUrl(LAUNCHER);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    /** Deep link from a scanned QR code, or the notification tap. */
    private boolean handleIntent(Intent intent) {
        if (intent == null) return false;
        if (ACTION_OPEN_HOST.equals(intent.getAction())) {
            // From the notification (engine already running) or a launcher shortcut: starting is idempotent.
            web.loadUrl(LAUNCHER);
            startHost();
            return true;
        }
        Uri data = intent.getData();
        if (data != null && "http".equals(data.getScheme()) && data.getHost() != null) {
            web.loadUrl(data.toString());
            return true;
        }
        return false;
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    // Deliberately no web.onPause()/pauseTimers(): music and sync keep running in the background.

    @Override
    protected void onDestroy() {
        if (current.get() == this) current = new WeakReference<>(null);
        web.destroy();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        String url = web.getUrl();
        if (url != null && url.startsWith(LAUNCHER)) {
            super.onBackPressed();
        } else if (web.canGoBack()) {
            web.goBack();
        } else {
            web.loadUrl(LAUNCHER);
        }
    }

    // ------------------------------------------------------------------ host / join

    private void startHost() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
        }
        EngineService.start(this);
        new Thread(() -> {
            long deadline = System.currentTimeMillis() + 45000;
            while (System.currentTimeMillis() < deadline) {
                if (EngineService.state == EngineService.State.FAILED) {
                    showLauncherError(EngineService.error != null ? EngineService.error : "The engine stopped.");
                    return;
                }
                if (engineReachable()) {
                    ui.post(() -> web.loadUrl(HOST_URL));
                    return;
                }
                try {
                    Thread.sleep(300);
                } catch (InterruptedException e) {
                    return;
                }
            }
            showLauncherError("The engine is taking too long to start. Close the app completely and try again.");
        }, "echolink-wait").start();
    }

    private static boolean engineReachable() {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL("http://127.0.0.1:" + EngineService.PORT + "/api/info").openConnection();
            c.setConnectTimeout(500);
            c.setReadTimeout(800);
            return c.getResponseCode() == 200;
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void showLauncherError(String message) {
        ui.post(() -> web.evaluateJavascript("window.showError && showError(" + JSONObject.quote(message) + ")", null));
    }

    /** Accepts "192.168.1.5", "192.168.1.5:7350" or a full join link. */
    static String normalizeJoinAddress(String input) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) return null;
        if (!s.matches("(?i)^https?://.*")) s = "http://" + s;
        Uri u = Uri.parse(s);
        if (u.getHost() == null || u.getHost().isEmpty()) return null;
        if (u.getPort() == -1) u = u.buildUpon().encodedAuthority(u.getHost() + ":" + EngineService.PORT).build();
        return u.toString();
    }

    private boolean onLauncherPage() {
        String url = web.getUrl();
        return url != null && url.startsWith("file:///android_asset/launcher/");
    }

    /** Exposed to the launcher page only (calls from network pages are ignored). */
    private final class Bridge {
        @JavascriptInterface
        public void startHost() {
            ui.post(() -> {
                if (onLauncherPage()) MainActivity.this.startHost();
            });
        }

        @JavascriptInterface
        public void join(String address) {
            ui.post(() -> {
                if (!onLauncherPage()) return;
                String url = normalizeJoinAddress(address);
                if (url == null) showLauncherError("Enter the address shown under the host's QR code, like 192.168.43.1");
                else web.loadUrl(url);
            });
        }

        @JavascriptInterface
        public boolean hostRunning() {
            return EngineService.state == EngineService.State.RUNNING;
        }
    }

    private final class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            String scheme = u.getScheme();
            if ("http".equals(scheme) && (u.getPort() == EngineService.PORT || "localhost".equals(u.getHost()))) return false;
            if ("file".equals(scheme)) return false;
            // Everything else (Premium checkout, ad links) opens in the browser.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (ActivityNotFoundException e) {
                Toast.makeText(MainActivity.this, "No browser found to open the link", Toast.LENGTH_SHORT).show();
            }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            // Keep the screen on while in a room so audio isn't suspended.
            if (url != null && url.startsWith("http")) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest request) {
            ui.post(() -> {
                boolean wantsMic = false;
                for (String r : request.getResources()) if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
                String host = request.getOrigin() != null ? request.getOrigin().getHost() : null;
                boolean local = "localhost".equals(host) || "127.0.0.1".equals(host);
                if (!wantsMic || !local) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    if (pendingMic != null) pendingMic.deny();
                    pendingMic = request;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                }
            });
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
            pick.addCategory(Intent.CATEGORY_OPENABLE);
            pick.setType("audio/*");
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
                startActivityForResult(Intent.createChooser(pick, "Add songs"), REQ_FILES);
                return true;
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                Toast.makeText(MainActivity.this, "No file picker found on this phone", Toast.LENGTH_LONG).show();
                return false;
            }
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILES || fileCallback == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == REQ_MIC && pendingMic != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                pendingMic.deny();
                Toast.makeText(this, "Allow the microphone in Settings to make announcements", Toast.LENGTH_LONG).show();
            }
            pendingMic = null;
        }
    }
}
