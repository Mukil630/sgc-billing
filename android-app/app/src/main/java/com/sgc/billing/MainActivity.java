package com.sgc.billing;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {
    private static final String TAG = "SgcMainActivity";

    private WebView webView;
    private DriveSyncEngine syncEngine;
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable pendingSyncRunnable = null;
    private WebView printWebViewRef = null;

    private String pendingImageCallId = null;
    private ValueCallback<Uri[]> fileChooserCallback = null;

    private final ActivityResultLauncher<Intent> imagePickerLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                String callId = pendingImageCallId;
                pendingImageCallId = null;
                if (callId == null) return;

                if (result.getResultCode() != RESULT_OK || result.getData() == null || result.getData().getData() == null) {
                    resolveJs(callId, "{\"canceled\":true}");
                    return;
                }
                Uri uri = result.getData().getData();
                executor.execute(() -> {
                    try (InputStream is = getContentResolver().openInputStream(uri)) {
                        ByteArrayOutputStream baos = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
                        String mime = getContentResolver().getType(uri);
                        if (mime == null || mime.isEmpty()) mime = "image/jpeg";
                        String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                        JSONObject resp = new JSONObject();
                        resp.put("canceled", false);
                        resp.put("base64", b64);
                        resp.put("mimeType", mime);
                        resp.put("fileName", "challan.jpg");
                        resp.put("dataUrl", "data:" + mime + ";base64," + b64);
                        resolveJs(callId, resp.toString());
                    } catch (Exception e) {
                        resolveJs(callId, "{\"canceled\":true,\"error\":" + JSONObject.quote(e.getMessage()) + "}");
                    }
                });
            });

    private final ActivityResultLauncher<Intent> webFileChooserLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (fileChooserCallback == null) return;
                Uri[] uris = null;
                if (result.getResultCode() == RESULT_OK && result.getData() != null && result.getData().getData() != null) {
                    uris = new Uri[]{result.getData().getData()};
                }
                fileChooserCallback.onReceiveValue(uris);
                fileChooserCallback = null;
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        syncEngine = new DriveSyncEngine(this);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);

        WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String host = uri.getHost();
                if ("appassets.androidplatform.net".equals(host)) {
                    return false;
                }
                openExternalUri(uri.toString());
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;
                try {
                    webFileChooserLauncher.launch(params.createIntent());
                    return true;
                } catch (Exception e) {
                    fileChooserCallback = null;
                    return false;
                }
            }
        });

        webView.addJavascriptInterface(new SgcAndroidBridge(), "SgcAndroid");
        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html");

        // Periodic background sync every 3 minutes while app is open
        mainHandler.postDelayed(periodicSyncRunnable, 180_000L);
    }

    private final Runnable periodicSyncRunnable = new Runnable() {
        @Override
        public void run() {
            triggerBackgroundSync();
            mainHandler.postDelayed(this, 180_000L);
        }
    };

    @Override
    protected void onResume() {
        super.onResume();
        triggerBackgroundSync();
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacks(periodicSyncRunnable);
        if (pendingSyncRunnable != null) mainHandler.removeCallbacks(pendingSyncRunnable);
        executor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript("(window.__sgcHandleAndroidBack ? window.__sgcHandleAndroidBack() : false)", val -> {
                if (!"true".equals(val)) {
                    super.onBackPressed();
                }
            });
        } else {
            super.onBackPressed();
        }
    }

    private void triggerBackgroundSync() {
        executor.execute(() -> {
            JSONObject res = syncEngine.syncCloudDb();
            if (res.optBoolean("success", false) && res.optBoolean("localChanged", false)) {
                JSONObject merged = res.optJSONObject("mergedState");
                if (merged != null) emitCloudStateToJs(merged);
            }
        });
    }

    private void scheduleDebouncedSync() {
        if (pendingSyncRunnable != null) mainHandler.removeCallbacks(pendingSyncRunnable);
        pendingSyncRunnable = this::triggerBackgroundSync;
        mainHandler.postDelayed(pendingSyncRunnable, 1500L);
    }

    private void resolveJs(String callId, String resultJson) {
        String safeJson = (resultJson == null || resultJson.isEmpty()) ? "null" : resultJson;
        mainHandler.post(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.__sgcBridgeResolve(" + JSONObject.quote(callId) + "," + safeJson + ");", null);
            }
        });
    }

    private void emitCloudStateToJs(JSONObject mergedState) {
        String json = mergedState.toString();
        mainHandler.post(() -> {
            if (webView != null) {
                webView.evaluateJavascript("if(window.__sgcEmitCloudState){window.__sgcEmitCloudState(" + json + ");}", null);
            }
        });
    }

    private void openExternalUri(String url) {
        mainHandler.post(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception e) {
                Log.w(TAG, "openExternal failed: " + e.getMessage());
            }
        });
    }

    private void launchAndroidPrint(String htmlContent, String jobName) {
        mainHandler.post(() -> {
            try {
                WebView pwv = new WebView(MainActivity.this);
                printWebViewRef = pwv;
                pwv.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        PrintManager pm = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                        if (pm != null) {
                            PrintDocumentAdapter adapter = view.createPrintDocumentAdapter(jobName);
                            PrintAttributes attrs = new PrintAttributes.Builder()
                                    .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                                    .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                                    .build();
                            pm.print(jobName, adapter, attrs);
                        }
                        printWebViewRef = null;
                    }
                });
                pwv.loadDataWithBaseURL("https://appassets.androidplatform.net/", htmlContent, "text/html", "UTF-8", null);
            } catch (Exception e) {
                Log.e(TAG, "Print failed", e);
            }
        });
    }

    private void shareExportedFile(String fileName, String content, String mimeType) {
        try {
            File outFile = new File(getCacheDir(), fileName);
            try (FileOutputStream fos = new FileOutputStream(outFile)) {
                fos.write(content.getBytes(StandardCharsets.UTF_8));
            }
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", outFile);
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType(mimeType);
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            mainHandler.post(() -> startActivity(Intent.createChooser(share, "Share " + fileName)));
        } catch (Exception e) {
            Log.e(TAG, "shareExportedFile error", e);
        }
    }

    private class SgcAndroidBridge {
        @JavascriptInterface
        public void call(String callId, String method, String payloadJson) {
            executor.execute(() -> {
                try {
                    JSONObject payload = (payloadJson != null && !payloadJson.isEmpty() && payloadJson.trim().startsWith("{"))
                            ? new JSONObject(payloadJson)
                            : new JSONObject();

                    switch (method) {
                        case "storeGet": {
                            String key = payload.optString("key", "");
                            Object val = syncEngine.storeGet(key);
                            JSONObject wrap = new JSONObject();
                            wrap.put("value", val == null ? JSONObject.NULL : val);
                            resolveJs(callId, wrap.toString());
                            break;
                        }
                        case "storeSet": {
                            String key = payload.optString("key", "");
                            Object val = payload.has("value") ? payload.get("value") : JSONObject.NULL;
                            boolean ok = syncEngine.storeSet(key, val);
                            if ("sgc-bills".equals(key) || "sgc-customers".equals(key)
                                    || "sgc-countmap".equals(key) || "sgc-company-profile".equals(key)) {
                                scheduleDebouncedSync();
                            }
                            resolveJs(callId, ok ? "true" : "false");
                            break;
                        }
                        case "googleAuthStatus": {
                            boolean connected = syncEngine.isDriveConnected();
                            resolveJs(callId, "{\"connected\":" + connected + "}");
                            break;
                        }
                        case "syncCloudDb": {
                            JSONObject res = syncEngine.syncCloudDb();
                            JSONObject merged = res.optJSONObject("mergedState");
                            if (res.optBoolean("success", false) && res.optBoolean("localChanged", false) && merged != null) {
                                emitCloudStateToJs(merged);
                            }
                            res.remove("mergedState");
                            resolveJs(callId, res.toString());
                            break;
                        }
                        case "ensureMonthFolder": {
                            resolveJs(callId, syncEngine.ensureMonthFolder().toString());
                            break;
                        }
                        case "saveAndUploadBill": {
                            JSONObject billData = payload.optJSONObject("billData");
                            String html = payload.optString("htmlContent", "");
                            byte[] pdfBytes = PdfGenerator.htmlToA4PdfBytes(MainActivity.this, html);
                            JSONObject upRes = syncEngine.uploadBillPdfToVaults(billData, pdfBytes);
                            scheduleDebouncedSync();
                            resolveJs(callId, upRes.toString());
                            break;
                        }
                        case "deleteBillFromDrive": {
                            JSONObject billData = payload.optJSONObject("billData");
                            resolveJs(callId, syncEngine.deleteBillFromDrive(billData).toString());
                            break;
                        }
                        case "organizeDriveBills": {
                            resolveJs(callId, syncEngine.organizeDriveBills().toString());
                            break;
                        }
                        case "scanHandwrittenBill": {
                            resolveJs(callId, syncEngine.scanHandwrittenBill(payload).toString());
                            break;
                        }
                        case "openExternal": {
                            String url = payload.optString("url", "");
                            if (!url.isEmpty()) openExternalUri(url);
                            resolveJs(callId, "true");
                            break;
                        }
                        case "printBill":
                        case "saveLocalPdf": {
                            String html = payload.optString("htmlContent", payload.optString("html", ""));
                            JSONObject bd = payload.optJSONObject("billData");
                            String jobName = "SGC_Bill_" + (bd != null ? bd.optString("billNo", "Invoice") : "Invoice");
                            launchAndroidPrint(html, jobName);
                            resolveJs(callId, "{\"success\":true}");
                            break;
                        }
                        case "exportFile": {
                            String defaultName = payload.optString("defaultName", "SGC_Export.csv");
                            String content = payload.optString("content", "");
                            String ext = payload.optString("extension", "csv");
                            String mime = "json".equalsIgnoreCase(ext) ? "application/json" : "text/csv";
                            shareExportedFile(defaultName, content, mime);
                            resolveJs(callId, "{\"success\":true}");
                            break;
                        }
                        case "openImageDialog": {
                            pendingImageCallId = callId;
                            mainHandler.post(() -> {
                                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                                pick.setType("image/*");
                                imagePickerLauncher.launch(Intent.createChooser(pick, "Select Challan / Note Photo"));
                            });
                            break;
                        }
                        default:
                            resolveJs(callId, "{\"success\":false,\"error\":\"Unsupported method\"}");
                    }
                } catch (Exception e) {
                    Log.e(TAG, "Bridge error on " + method, e);
                    resolveJs(callId, "{\"success\":false,\"error\":" + JSONObject.quote(e.getMessage()) + "}");
                }
            });
        }
    }
}
