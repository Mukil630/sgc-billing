package com.sgc.billing;

import android.content.Context;
import android.util.Log;

import com.tom_roush.pdfbox.android.PDFBoxResourceLoader;
import com.tom_roush.pdfbox.pdmodel.PDDocument;
import com.tom_roush.pdfbox.text.PDFTextStripper;
import com.tom_roush.pdfbox.text.TextPosition;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Native Android Deterministic SGC Bill PDF Parser (100% parity with drive_pdf_reconciler.js).
 * Extracts exact (x, y, width, text) coordinates via PDFBox-Android so any Bill_XXXX_*.pdf
 * uploaded to Google Drive from any device is automatically parsed, math-verified, and added
 * directly on Mukil's phone — zero laptop, zero Render server!
 */
public class DrivePdfReconciler {
    private static final String TAG = "SgcPdfReconciler";
    public static final Pattern BILL_PDF_PATTERN = Pattern.compile("^Bill_0*(\\d+)(?:[_\\s-]+(.+?))?\\.pdf$", Pattern.CASE_INSENSITIVE);
    private static volatile boolean pdfBoxInitialized = false;

    public static synchronized void ensureInit(Context context) {
        if (!pdfBoxInitialized) {
            PDFBoxResourceLoader.init(context.getApplicationContext());
            pdfBoxInitialized = true;
        }
    }

    static class TextToken {
        int page;
        String str;
        float x;
        float y;
        float w;
        float cx;
    }

    static class LineGroup {
        float y;
        List<TextToken> items = new ArrayList<>();
        String text;
    }

    public static JSONObject parseSgcBillPdf(Context context, byte[] pdfBytes, JSONObject fileMeta) throws Exception {
        ensureInit(context);
        List<TextToken> tokens = extractPdfTokens(pdfBytes);
        if (tokens.isEmpty()) {
            throw new IllegalStateException("No extractable text in PDF " + fileMeta.optString("name", ""));
        }
        List<LineGroup> lines = groupIntoLines(tokens, 4.5f);

        String fileName = fileMeta.optString("name", "");
        Matcher fm = BILL_PDF_PATTERN.matcher(fileName);
        int billNo = -1;
        String fileCustomer = "";
        if (fm.matches()) {
            billNo = Integer.parseInt(fm.group(1));
            if (fm.group(2) != null) fileCustomer = fm.group(2).replace('_', ' ').trim();
        }

        String date = "";
        String customer = "";
        String partyGst = "";

        Pattern pBillNo = Pattern.compile("Bill\\s*No\\.?\\s*:\\s*#?(\\d+)", Pattern.CASE_INSENSITIVE);
        Pattern pDate = Pattern.compile("\\bDate\\s*:\\s*(\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4})", Pattern.CASE_INSENSITIVE);
        Pattern pMs = Pattern.compile("^M/s\\.?\\s*(.+)$", Pattern.CASE_INSENSITIVE);
        Pattern pGst = Pattern.compile("^Party\\s*GST\\s*:?\\s*(.+)$", Pattern.CASE_INSENSITIVE);

        for (LineGroup line : lines) {
            String t = line.text;
            Matcher m1 = pBillNo.matcher(t);
            if (m1.find()) billNo = Integer.parseInt(m1.group(1));

            if (!t.toUpperCase(Locale.US).contains("PAID IN FULL")) {
                Matcher m2 = pDate.matcher(t);
                if (m2.find()) date = normalizeDateToIso(m2.group(1));
            }
            if (customer.isEmpty()) {
                Matcher m3 = pMs.matcher(t);
                if (m3.find()) customer = m3.group(1).trim();
            }
            if (partyGst.isEmpty()) {
                Matcher m4 = pGst.matcher(t);
                if (m4.find()) partyGst = m4.group(1).trim();
            }
        }

        if (customer.isEmpty()) customer = fileCustomer;
        if (billNo < 0) throw new IllegalStateException("Could not determine billNo from " + fileName);
        if (date.isEmpty()) {
            String mf = fileMeta.optString("monthFolder", "");
            if (mf.length() >= 7 && mf.charAt(4) == '-') date = mf.substring(0, 7) + "-01";
        }
        if (date.isEmpty()) {
            String ct = fileMeta.optString("createdTime", "");
            if (ct.length() >= 10) date = ct.substring(0, 10);
        }

        // Locate invoice table header row
        LineGroup headerLine = null;
        for (LineGroup l : lines) {
            String u = l.text.toUpperCase(Locale.US);
            if (u.contains("SL.NO") && u.contains("VARIETY") && u.contains("AMOUNT")) {
                headerLine = l;
                break;
            }
        }
        if (headerLine == null) {
            throw new IllegalStateException("Table header not found in PDF Bill #" + billNo);
        }

        TextToken hSl = findHeaderToken(headerLine, "^Sl\\.?\\s*No");
        TextToken hDel = findHeaderToken(headerLine, "^Del\\.?");
        TextToken hPo = findHeaderToken(headerLine, "^PO\\.?");
        TextToken hVariety = findHeaderToken(headerLine, "^Variety$");
        TextToken hCount = findHeaderToken(headerLine, "^Count$");
        TextToken hKattu = findHeaderToken(headerLine, "^Kattu$");
        TextToken hKazhi = findHeaderToken(headerLine, "^Kazhi$");
        TextToken hRate = findHeaderToken(headerLine, "^Rate$");
        TextToken hAmount = findHeaderToken(headerLine, "^Amount$");

        if (hSl == null || hDel == null || hPo == null || hVariety == null || hCount == null
                || hKattu == null || hKazhi == null || hRate == null || hAmount == null) {
            throw new IllegalStateException("Incomplete table headers in PDF Bill #" + billNo + ": " + headerLine.text);
        }

        final float b01 = (hSl.cx + hDel.cx) / 2f;
        final float b12 = (hDel.cx + hPo.cx) / 2f;
        final float b23 = hPo.cx + (hPo.cx - b12);
        final float b45 = (hCount.cx + hKattu.cx) / 2f;
        final float b34 = hCount.cx - (b45 - hCount.cx);
        final float b56 = (hKattu.cx + hKazhi.cx) / 2f;
        final float b67 = (hKazhi.cx + hRate.cx) / 2f;
        final float b78 = (hRate.cx + hAmount.cx) / 2f;

        // Locate footer boundary
        float footerY = Float.MAX_VALUE;
        for (LineGroup l : lines) {
            if (l.y > headerLine.y + 5f) {
                String u = l.text.toUpperCase(Locale.US);
                if (u.startsWith("RUPEES ") || u.contains(" TOTAL ")) {
                    footerY = l.y;
                    break;
                }
            }
        }

        // Collect table tokens & Sl.No anchors
        List<TextToken> tableTokens = new ArrayList<>();
        List<TextToken> slAnchors = new ArrayList<>();
        for (TextToken tok : tokens) {
            if (tok.y > headerLine.y + 5f && tok.y < footerY - 3f) {
                tableTokens.add(tok);
                if (tok.cx < b01 && tok.str.matches("^\\d+$")) {
                    slAnchors.add(tok);
                }
            }
        }
        Collections.sort(slAnchors, Comparator.comparingDouble(a -> a.y));

        JSONArray parsedItems = new JSONArray();
        double itemsSubSum = 0.0;

        for (int i = 0; i < slAnchors.size(); i++) {
            TextToken anchor = slAnchors.get(i);
            float yMin = (i == 0) ? (headerLine.y + 4f) : ((slAnchors.get(i - 1).y + anchor.y) / 2f);
            float yMax = (i == slAnchors.size() - 1)
                    ? Math.min(footerY - 2f, anchor.y + 22f)
                    : ((anchor.y + slAnchors.get(i + 1).y) / 2f);

            List<TextToken> rowToks = new ArrayList<>();
            for (TextToken tok : tableTokens) {
                if (tok.y >= yMin && tok.y < yMax) rowToks.add(tok);
            }
            Collections.sort(rowToks, (a, b) -> {
                int cy = Float.compare(a.y, b.y);
                return cy != 0 ? cy : Float.compare(a.x, b.x);
            });

            StringBuilder delNo = new StringBuilder();
            StringBuilder poNo = new StringBuilder();
            StringBuilder variety = new StringBuilder();
            StringBuilder count = new StringBuilder();
            StringBuilder kattu = new StringBuilder();
            StringBuilder kazhi = new StringBuilder();
            StringBuilder rate = new StringBuilder();
            StringBuilder amount = new StringBuilder();

            for (TextToken tok : rowToks) {
                if (tok.cx < b01) continue; // slNo
                else if (tok.cx < b12) appendSp(delNo, tok.str);
                else if (tok.cx < b23) appendSp(poNo, tok.str);
                else if (tok.cx < b34) appendSp(variety, tok.str);
                else if (tok.cx < b45) appendSp(count, tok.str);
                else if (tok.cx < b56) appendSp(kattu, tok.str);
                else if (tok.cx < b67) appendSp(kazhi, tok.str);
                else if (tok.cx < b78) appendSp(rate, tok.str);
                else appendSp(amount, tok.str);
            }

            double amtNum = parseNumber(amount.toString());
            if (!Double.isNaN(amtNum)) itemsSubSum += amtNum;

            String varStr = variety.toString().trim();
            String cntStr = count.toString().trim();
            if (!varStr.isEmpty() || !cntStr.isEmpty() || (!Double.isNaN(amtNum) && amtNum > 0)) {
                JSONObject item = new JSONObject();
                item.put("id", deterministicId("drv_", billNo + "_" + (i + 1) + "_" + varStr + "_" + amount));
                item.put("delNo", delNo.toString().trim());
                item.put("poNo", poNo.toString().trim());
                item.put("variety", varStr);
                item.put("count", cntStr);
                item.put("kattu", kattu.toString().trim());
                item.put("kazhi", kazhi.toString().trim());
                item.put("rate", rate.toString().trim());
                item.put("amount", Double.isNaN(amtNum) ? "0.00" : String.format(Locale.US, "%.2f", amtNum));
                parsedItems.put(item);
            }
        }

        // Extract footer totals & payment status
        double pdfTotal = Double.NaN;
        double pdfCgst = Double.NaN;
        double pdfSgst = Double.NaN;
        double pdfNet = Double.NaN;
        String status = "pending";
        String paidDate = "";
        String receiptNo = "";
        JSONArray payments = new JSONArray();

        for (LineGroup line : lines) {
            if (line.y < footerY - 5f) continue;
            String t = line.text;
            String u = t.toUpperCase(Locale.US);
            double lastVal = line.items.isEmpty() ? Double.NaN : parseNumber(line.items.get(line.items.size() - 1).str);

            if (u.contains("TOTAL") && !u.contains("NET AMOUNT") && Double.isNaN(pdfTotal)) {
                pdfTotal = lastVal;
            } else if (u.contains("CGST") && Double.isNaN(pdfCgst)) {
                pdfCgst = lastVal;
            } else if (u.contains("SGST") && Double.isNaN(pdfSgst)) {
                pdfSgst = lastVal;
            } else if (u.contains("NET AMOUNT") && Double.isNaN(pdfNet)) {
                pdfNet = lastVal;
            }

            if (u.contains("PAID IN FULL")) {
                status = "paid";
                Matcher dm = Pattern.compile("PAID\\s+IN\\s+FULL\\s*[—–-]\\s*([^|]+)", Pattern.CASE_INSENSITIVE).matcher(t);
                if (dm.find()) paidDate = normalizeDateToIso(dm.group(1).trim());
                Matcher rm = Pattern.compile("Ref:\\s*(.+)$", Pattern.CASE_INSENSITIVE).matcher(t);
                if (rm.find()) receiptNo = rm.group(1).trim();
            } else if (u.contains("PARTIALLY PAID")) {
                status = "partial";
                Matcher pm = Pattern.compile("PARTIALLY\\s+PAID:\\s*₹?\\s*([\\d,]+\\.?\\d*)", Pattern.CASE_INSENSITIVE).matcher(t);
                if (pm.find()) {
                    double paidAmt = parseNumber(pm.group(1));
                    if (!Double.isNaN(paidAmt) && paidAmt > 0) {
                        JSONObject p = new JSONObject();
                        p.put("id", deterministicId("pay_", billNo + "_partial_" + paidAmt));
                        p.put("date", date);
                        p.put("amount", paidAmt);
                        p.put("mode", "Imported from Drive PDF");
                        p.put("receiptNo", "RCP-" + billNo);
                        p.put("note", "Recovered from Drive PDF");
                        payments.put(p);
                    }
                }
            }
        }

        double subtotal = Double.isNaN(pdfTotal) ? Math.round(itemsSubSum * 100.0) / 100.0 : pdfTotal;
        double cgst = Double.isNaN(pdfCgst) ? Math.round(subtotal * 2.5) / 100.0 : pdfCgst;
        double sgst = Double.isNaN(pdfSgst) ? Math.round(subtotal * 2.5) / 100.0 : pdfSgst;
        long netAmount = Double.isNaN(pdfNet) ? (long) Math.floor(subtotal + cgst + sgst) : Math.round(pdfNet);
        boolean mathVerified = parsedItems.length() > 0 && Math.abs(itemsSubSum - subtotal) <= 0.05;

        if ("paid".equals(status) && payments.length() == 0 && netAmount > 0) {
            JSONObject p = new JSONObject();
            p.put("id", deterministicId("pay_", billNo + "_full_" + netAmount));
            p.put("date", !paidDate.isEmpty() ? paidDate : date);
            p.put("amount", netAmount);
            p.put("mode", "Full Settlement");
            p.put("receiptNo", !receiptNo.isEmpty() ? receiptNo : ("RCP-" + billNo));
            p.put("note", "Recovered from Drive PDF");
            payments.put(p);
        }

        String driveFileId = fileMeta.optString("id", "");
        String driveUrl = fileMeta.optString("webViewLink", "");
        if (driveUrl.isEmpty() && !driveFileId.isEmpty()) {
            driveUrl = "https://drive.google.com/file/d/" + driveFileId + "/view?usp=drivesdk";
        }
        String updatedAt = fileMeta.optString("modifiedTime", fileMeta.optString("createdTime", ""));

        JSONObject bill = new JSONObject();
        bill.put("id", deterministicId("drvb_", billNo + "_" + (!driveFileId.isEmpty() ? driveFileId : date)));
        bill.put("billNo", billNo);
        bill.put("date", date);
        bill.put("customer", customer);
        bill.put("partyGst", partyGst);
        bill.put("items", parsedItems);
        bill.put("status", status);
        bill.put("payments", payments);
        bill.put("subtotal", subtotal);
        bill.put("cgst", cgst);
        bill.put("sgst", sgst);
        bill.put("netAmount", netAmount);
        bill.put("updatedAt", updatedAt);
        bill.put("driveUrl", driveUrl);
        bill.put("driveFileId", driveFileId);
        if (!driveFileId.isEmpty()) {
            JSONObject vf = new JSONObject();
            JSONObject mainEntry = new JSONObject();
            mainEntry.put("fileId", driveFileId);
            mainEntry.put("webViewLink", driveUrl);
            vf.put(DriveSyncEngine.MAIN_BILLS_FOLDER_ID, mainEntry);
            bill.put("vaultFiles", vf);
        }
        bill.put("monthFolder", fileMeta.optString("monthFolder", ""));
        bill.put("monthFolderId", fileMeta.optString("monthFolderId", ""));
        bill.put("recoveredFromDrivePdf", true);
        bill.put("mathVerified", mathVerified);
        if (!paidDate.isEmpty()) bill.put("paidDate", paidDate);
        if (!receiptNo.isEmpty()) bill.put("receiptNo", receiptNo);

        Log.i(TAG, "Parsed Drive PDF Bill #" + billNo + " (" + customer + ", items=" + parsedItems.length() + ", net=" + netAmount + ", mathVerified=" + mathVerified + ")");
        return bill;
    }

    private static List<TextToken> extractPdfTokens(byte[] pdfBytes) throws IOException {
        final List<TextToken> tokens = new ArrayList<>();
        try (PDDocument doc = PDDocument.load(pdfBytes)) {
            final float[] pageYOffset = new float[]{0f};
            for (int p = 1; p <= doc.getNumberOfPages(); p++) {
                final int pageNum = p;
                final float pageHeight = doc.getPage(p - 1).getMediaBox().getHeight();
                PDFTextStripper stripper = new PDFTextStripper() {
                    @Override
                    protected void writeString(String text, List<TextPosition> positions) {
                        if (positions == null || positions.isEmpty()) return;
                        StringBuilder cur = new StringBuilder();
                        float startX = 0f, endX = 0f, ySum = 0f;
                        int count = 0;

                        for (int i = 0; i < positions.size(); i++) {
                            TextPosition tp = positions.get(i);
                            String ch = tp.getUnicode();
                            if (ch == null || ch.isEmpty()) continue;

                            float tx = tp.getXDirAdj();
                            float tw = tp.getWidthDirAdj();
                            float ty = pageYOffset[0] + tp.getYDirAdj();
                            float spW = Math.max(2.5f, tp.getWidthOfSpace());

                            boolean gapSplit = count > 0 && (tx - endX) > Math.max(spW * 1.8f, 6.0f);
                            boolean wsSplit = ch.trim().isEmpty() && count > 0 && (i + 1 < positions.size())
                                    && (positions.get(i + 1).getXDirAdj() - endX) > Math.max(spW * 1.8f, 6.0f);

                            if (gapSplit || wsSplit) {
                                flushToken(tokens, pageNum, cur, startX, endX, ySum / count);
                                cur.setLength(0);
                                count = 0;
                                if (ch.trim().isEmpty()) continue;
                            }

                            if (count == 0) {
                                if (ch.trim().isEmpty()) continue;
                                startX = tx;
                                endX = tx + tw;
                                ySum = ty;
                                count = 1;
                                cur.append(ch);
                            } else {
                                endX = Math.max(endX, tx + tw);
                                ySum += ty;
                                count++;
                                cur.append(ch);
                            }
                        }
                        if (count > 0) {
                            flushToken(tokens, pageNum, cur, startX, endX, ySum / count);
                        }
                    }
                };
                stripper.setSortByPosition(true);
                stripper.setStartPage(p);
                stripper.setEndPage(p);
                stripper.getText(doc);
                pageYOffset[0] += pageHeight + 20f;
            }
        }
        return tokens;
    }

    private static void flushToken(List<TextToken> out, int page, StringBuilder sb, float startX, float endX, float avgY) {
        String s = sb.toString().trim();
        if (s.isEmpty()) return;
        TextToken t = new TextToken();
        t.page = page;
        t.str = s;
        t.x = startX;
        t.y = avgY;
        t.w = Math.max(0f, endX - startX);
        t.cx = startX + (t.w / 2f);
        out.add(t);
    }

    private static List<LineGroup> groupIntoLines(List<TextToken> tokens, float yTol) {
        List<TextToken> sorted = new ArrayList<>(tokens);
        Collections.sort(sorted, (a, b) -> {
            int cy = Float.compare(a.y, b.y);
            return cy != 0 ? cy : Float.compare(a.x, b.x);
        });
        List<LineGroup> lines = new ArrayList<>();
        for (TextToken tok : sorted) {
            LineGroup target = null;
            for (int i = lines.size() - 1; i >= 0; i--) {
                LineGroup lg = lines.get(i);
                if (Math.abs(lg.y - tok.y) <= yTol) {
                    target = lg;
                    break;
                }
                if (tok.y - lg.y > yTol * 2f) break;
            }
            if (target == null) {
                target = new LineGroup();
                target.y = tok.y;
                target.items.add(tok);
                lines.add(target);
            } else {
                target.items.add(tok);
                float sum = 0f;
                for (TextToken x : target.items) sum += x.y;
                target.y = sum / target.items.size();
            }
        }
        for (LineGroup lg : lines) {
            Collections.sort(lg.items, Comparator.comparingDouble(a -> a.x));
            StringBuilder sb = new StringBuilder();
            for (TextToken it : lg.items) {
                if (sb.length() > 0) sb.append(' ');
                sb.append(it.str);
            }
            lg.text = sb.toString();
        }
        return lines;
    }

    private static TextToken findHeaderToken(LineGroup headerLine, String regex) {
        Pattern p = Pattern.compile(regex, Pattern.CASE_INSENSITIVE);
        for (TextToken it : headerLine.items) {
            if (p.matcher(it.str).find()) return it;
        }
        return null;
    }

    private static void appendSp(StringBuilder sb, String s) {
        if (s == null || s.trim().isEmpty()) return;
        if (sb.length() > 0) sb.append(' ');
        sb.append(s.trim());
    }

    private static double parseNumber(String raw) {
        if (raw == null) return Double.NaN;
        String clean = raw.replaceAll("[₹,\\s]", "");
        if (clean.isEmpty()) return Double.NaN;
        try {
            return Double.parseDouble(clean);
        } catch (Exception e) {
            return Double.NaN;
        }
    }

    private static String normalizeDateToIso(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        Matcher m1 = Pattern.compile("^(\\d{4})[-/.](\\d{1,2})[-/.](\\d{1,2})$").matcher(s);
        if (m1.matches()) {
            return String.format(Locale.US, "%s-%02d-%02d", m1.group(1), Integer.parseInt(m1.group(2)), Integer.parseInt(m1.group(3)));
        }
        Matcher m2 = Pattern.compile("^(\\d{1,2})[-/.](\\d{1,2})[-/.](\\d{4})$").matcher(s);
        if (m2.matches()) {
            return String.format(Locale.US, "%s-%02d-%02d", m2.group(3), Integer.parseInt(m2.group(2)), Integer.parseInt(m2.group(1)));
        }
        return s;
    }

    private static String deterministicId(String prefix, String seed) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(seed.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(prefix);
            for (int i = 0; i < 5; i++) sb.append(String.format("%02x", d[i]));
            return sb.toString();
        } catch (Exception e) {
            return prefix + Math.abs(seed.hashCode());
        }
    }
}
