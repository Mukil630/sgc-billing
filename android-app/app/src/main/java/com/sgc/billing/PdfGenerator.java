package com.sgc.billing;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.pdf.PdfDocument;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Generates crisp A4 GST Tax Invoice PDF bytes from HTML using Android's
 * official public PdfDocument + offscreen WebView rendering (zero server needed!).
 */
public class PdfGenerator {
    private static final int A4_WIDTH_PT = 595;
    private static final int A4_HEIGHT_PT = 842;
    private static final int RENDER_WIDTH_PX = 780;

    public static byte[] htmlToA4PdfBytes(Context context, String htmlContent) throws Exception {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<byte[]> resultRef = new AtomicReference<>();
        AtomicReference<Throwable> errorRef = new AtomicReference<>();

        Handler mainHandler = new Handler(Looper.getMainLooper());
        mainHandler.post(() -> {
            try {
                WebView webView = new WebView(context.getApplicationContext());
                WebSettings ws = webView.getSettings();
                ws.setJavaScriptEnabled(false);
                ws.setLoadWithOverviewMode(true);
                ws.setUseWideViewPort(true);
                ws.setDefaultTextEncodingName("utf-8");

                int widthSpec = View.MeasureSpec.makeMeasureSpec(RENDER_WIDTH_PX, View.MeasureSpec.EXACTLY);
                int heightSpec = View.MeasureSpec.makeMeasureSpec(1200, View.MeasureSpec.UNSPECIFIED);
                webView.measure(widthSpec, heightSpec);
                webView.layout(0, 0, RENDER_WIDTH_PX, 1200);

                webView.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        // Wait briefly for layout & inline SVG rendering to settle
                        mainHandler.postDelayed(() -> {
                            try {
                                int contentHeightPx = Math.max(1060, (int) Math.ceil(view.getContentHeight() * view.getScale()));
                                if (contentHeightPx < 900) contentHeightPx = 1100;
                                int wSpec = View.MeasureSpec.makeMeasureSpec(RENDER_WIDTH_PX, View.MeasureSpec.EXACTLY);
                                int hSpec = View.MeasureSpec.makeMeasureSpec(contentHeightPx, View.MeasureSpec.EXACTLY);
                                view.measure(wSpec, hSpec);
                                view.layout(0, 0, RENDER_WIDTH_PX, contentHeightPx);

                                PdfDocument doc = new PdfDocument();
                                float scale = (float) (A4_WIDTH_PT - 24) / (float) RENDER_WIDTH_PX;
                                int pageContentHeightPx = (int) Math.floor((A4_HEIGHT_PT - 24) / scale);
                                int totalPages = Math.max(1, (int) Math.ceil((double) contentHeightPx / (double) pageContentHeightPx));

                                for (int p = 0; p < totalPages; p++) {
                                    PdfDocument.PageInfo pageInfo = new PdfDocument.PageInfo.Builder(A4_WIDTH_PT, A4_HEIGHT_PT, p + 1).create();
                                    PdfDocument.Page page = doc.startPage(pageInfo);
                                    Canvas canvas = page.getCanvas();
                                    canvas.save();
                                    canvas.translate(12f, 12f);
                                    canvas.scale(scale, scale);
                                    canvas.translate(0f, -(p * pageContentHeightPx));
                                    view.draw(canvas);
                                    canvas.restore();
                                    doc.finishPage(page);
                                }

                                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                                doc.writeTo(baos);
                                doc.close();
                                resultRef.set(baos.toByteArray());
                            } catch (Throwable t) {
                                errorRef.set(t);
                            } finally {
                                try { view.destroy(); } catch (Throwable ignored) {}
                                latch.countDown();
                            }
                        }, 350);
                    }
                });

                webView.loadDataWithBaseURL("https://appassets.androidplatform.net/", htmlContent, "text/html", "UTF-8", null);
            } catch (Throwable t) {
                errorRef.set(t);
                latch.countDown();
            }
        });

        boolean ok = latch.await(25, TimeUnit.SECONDS);
        if (!ok) throw new RuntimeException("PDF rendering timed out");
        if (errorRef.get() != null) throw new RuntimeException("PDF render failed: " + errorRef.get().getMessage(), errorRef.get());
        byte[] pdf = resultRef.get();
        if (pdf == null || pdf.length < 100) throw new RuntimeException("Generated PDF was empty");
        return pdf;
    }
}
