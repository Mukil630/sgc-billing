package com.sgc.billing;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;

public class DriveSyncEngine {
    private static final String TAG = "SgcDriveSync";
    public static final String MAIN_BILLS_FOLDER_ID = "11KMBP0HHa2AFl30zjL8-a_-BQk9MgWM9";
    private static final String[] VAULT_FOLDERS = new String[]{
            MAIN_BILLS_FOLDER_ID,
            "155EqYOwPJ2Fc9QfqVSrZu5VnYzZgRcyZ",
            "1a9VJAP_Nypn_mjUEYCNvMpkGN5H9Kwf4"
    };
    private static final String CLOUD_DB_FILENAME = "sgc_cloud_db.json";
    private static final String[] MONTH_NAMES = new String[]{
            "January", "February", "March", "April", "May", "June",
            "July", "August", "September", "October", "November", "December"
    };

    private final Context context;
    private final File dbFile;
    private final Object storeLock = new Object();
    private JSONObject storeData;

    private String clientId = "";
    private String clientSecret = "";
    private String refreshToken = "";
    private String geminiApiKey = "";

    private String cachedAccessToken = null;
    private long cachedTokenExpiryMs = 0L;

    public DriveSyncEngine(Context context) {
        this.context = context.getApplicationContext();
        this.dbFile = new File(this.context.getFilesDir(), "sgc-billing-data.json");
        loadLocalCreds();
        loadStore();
    }

    private void loadLocalCreds() {
        try (InputStream is = context.getAssets().open("sgc_local_creds.json")) {
            String raw = readStreamToString(is);
            JSONObject obj = new JSONObject(raw);
            clientId = obj.optString("client_id", "").trim();
            clientSecret = obj.optString("client_secret", "").trim();
            refreshToken = obj.optString("refresh_token", "").trim();
            geminiApiKey = obj.optString("gemini_api_key", "").trim();
        } catch (Exception e) {
            Log.w(TAG, "Could not load sgc_local_creds.json: " + e.getMessage());
        }
    }

    private void loadStore() {
        synchronized (storeLock) {
            if (dbFile.exists()) {
                try (FileInputStream fis = new FileInputStream(dbFile)) {
                    storeData = new JSONObject(readStreamToString(fis));
                    return;
                } catch (Exception e) {
                    Log.w(TAG, "Failed loading local store: " + e.getMessage());
                }
            }
            storeData = new JSONObject();
        }
    }

    private void saveStore() {
        synchronized (storeLock) {
            try (FileOutputStream fos = new FileOutputStream(dbFile)) {
                fos.write(storeData.toString().getBytes(StandardCharsets.UTF_8));
                fos.flush();
            } catch (Exception e) {
                Log.e(TAG, "Failed saving local store: " + e.getMessage());
            }
        }
    }

    public Object storeGet(String key) {
        if ("drive-folder-id".equals(key)) return MAIN_BILLS_FOLDER_ID;
        synchronized (storeLock) {
            if (!storeData.has(key) || storeData.isNull(key)) return JSONObject.NULL;
            return storeData.opt(key);
        }
    }

    public boolean storeSet(String key, Object value) {
        synchronized (storeLock) {
            try {
                if ("sgc-bills".equals(key) && value instanceof JSONArray) {
                    trackBillTombstones((JSONArray) value);
                }
                if (value == null || value == JSONObject.NULL) {
                    storeData.remove(key);
                } else {
                    storeData.put(key, value);
                }
                saveStore();
                return true;
            } catch (Exception e) {
                Log.e(TAG, "storeSet error: " + e.getMessage());
                return false;
            }
        }
    }

    private void trackBillTombstones(JSONArray nextBills) throws Exception {
        JSONArray prevBills = storeData.optJSONArray("sgc-bills");
        if (prevBills == null) prevBills = new JSONArray();
        JSONObject deletedMap = storeData.optJSONObject("sgc-deleted-bills");
        if (deletedMap == null) deletedMap = new JSONObject();

        Set<String> nextIds = new HashSet<>();
        Set<Integer> nextNos = new HashSet<>();
        for (int i = 0; i < nextBills.length(); i++) {
            JSONObject b = nextBills.optJSONObject(i);
            if (b == null) continue;
            String id = b.optString("id", "");
            if (!id.isEmpty()) nextIds.add(id);
            if (b.has("billNo") && !b.isNull("billNo")) nextNos.add(b.optInt("billNo", -1));
        }

        String nowIso = nowIsoUtc();
        boolean changed = false;
        for (int i = 0; i < prevBills.length(); i++) {
            JSONObject pb = prevBills.optJSONObject(i);
            if (pb == null) continue;
            String id = pb.optString("id", "");
            if (!id.isEmpty() && !nextIds.contains(id)) {
                deletedMap.put(id, nowIso);
                int bno = pb.optInt("billNo", -1);
                if (bno >= 0 && !nextNos.contains(bno)) {
                    deletedMap.put("billno_" + bno, nowIso);
                }
                String dfid = pb.optString("driveFileId", "");
                if (!dfid.isEmpty()) {
                    deletedMap.put("drive_" + dfid, nowIso);
                }
                changed = true;
            }
        }
        for (int i = 0; i < nextBills.length(); i++) {
            JSONObject b = nextBills.optJSONObject(i);
            if (b == null) continue;
            String id = b.optString("id", "");
            if (!id.isEmpty() && deletedMap.has(id)) { deletedMap.remove(id); changed = true; }
            int bno = b.optInt("billNo", -1);
            if (bno >= 0 && deletedMap.has("billno_" + bno)) { deletedMap.remove("billno_" + bno); changed = true; }
            String dfid = b.optString("driveFileId", "");
            if (!dfid.isEmpty() && deletedMap.has("drive_" + dfid)) { deletedMap.remove("drive_" + dfid); changed = true; }
        }
        if (changed) {
            storeData.put("sgc-deleted-bills", deletedMap);
        }
    }

    public boolean hasCredentials() {
        return !clientId.isEmpty() && !clientSecret.isEmpty() && !refreshToken.isEmpty();
    }

    public synchronized String getAccessToken() throws Exception {
        if (!hasCredentials()) {
            throw new IllegalStateException("Google Drive credentials not configured");
        }
        long now = System.currentTimeMillis();
        if (cachedAccessToken != null && now < cachedTokenExpiryMs - 60_000L) {
            return cachedAccessToken;
        }
        String form = "client_id=" + urlEnc(clientId)
                + "&client_secret=" + urlEnc(clientSecret)
                + "&refresh_token=" + urlEnc(refreshToken)
                + "&grant_type=refresh_token";
        HttpResult res = httpRequest("POST", "https://oauth2.googleapis.com/token", null,
                "application/x-www-form-urlencoded", form.getBytes(StandardCharsets.UTF_8));
        if (res.code < 200 || res.code >= 300) {
            throw new RuntimeException("OAuth refresh failed (" + res.code + "): " + res.body);
        }
        JSONObject json = new JSONObject(res.body);
        cachedAccessToken = json.getString("access_token");
        long expiresInSec = json.optLong("expires_in", 3500L);
        cachedTokenExpiryMs = now + (expiresInSec * 1000L);
        return cachedAccessToken;
    }

    public boolean isDriveConnected() {
        if (!hasCredentials()) return false;
        try {
            String tok = getAccessToken();
            return tok != null && !tok.isEmpty();
        } catch (Exception e) {
            Log.w(TAG, "Drive status check failed: " + e.getMessage());
            return false;
        }
    }

    // ── 2-WAY CLOUD DB SYNC + DRIVE PDF AUTO-RECONCILER ───────────────────────
    public JSONObject syncCloudDb() {
        return syncCloudDb(true);
    }

    public JSONObject syncCloudDb(boolean reconcileDrivePdfs) {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            JSONObject localState = buildLocalStateSnapshot();

            // 1. Find & read remote sgc_cloud_db.json
            String fileId = findFileInFolder(token, MAIN_BILLS_FOLDER_ID, CLOUD_DB_FILENAME, null);
            JSONObject remoteState = null;
            if (fileId != null) {
                HttpResult dl = httpRequest("GET",
                        "https://www.googleapis.com/drive/v3/files/" + fileId + "?alt=media",
                        token, null, null);
                if (dl.code >= 200 && dl.code < 300 && dl.body != null && !dl.body.trim().isEmpty()) {
                    remoteState = new JSONObject(dl.body);
                }
            }

            // 2. Merge local + remote (identical semantics to cloud_db_sync.js)
            MergeResult merged = mergeStates(localState, remoteState);

            // 2b. Google Drive PDF Auto-Reconciler (scans Drive month folders for any missing Bill_XXXX_*.pdf)
            JSONArray importedBillNos = new JSONArray();
            if (reconcileDrivePdfs) {
                try {
                    boolean pdfChanged = reconcileMissingDrivePdfs(token, merged.mergedState, importedBillNos);
                    if (pdfChanged) {
                        merged.localChanged = true;
                        merged.remoteChanged = true;
                        merged.mergedState.put("updatedAt", nowIsoUtc());
                    }
                } catch (Exception recErr) {
                    Log.w(TAG, "Drive PDF reconciliation warning: " + recErr.getMessage());
                }
            }

            // 3. Apply merged state locally if changed
            if (merged.localChanged) {
                synchronized (storeLock) {
                    storeData.put("sgc-bills", merged.mergedState.getJSONArray("bills"));
                    storeData.put("sgc-deleted-bills", merged.mergedState.getJSONObject("deletedBillIds"));
                    JSONArray custs = merged.mergedState.getJSONArray("customers");
                    if (custs.length() > 0) storeData.put("sgc-customers", custs);
                    JSONArray cmap = merged.mergedState.getJSONArray("countMap");
                    if (cmap.length() > 0) storeData.put("sgc-countmap", cmap);
                    JSONObject comp = merged.mergedState.optJSONObject("company");
                    if (comp != null) storeData.put("sgc-company-profile", comp);
                    saveStore();
                }
            }

            // 4. Push merged state to Drive if remote needs updating
            if (merged.remoteChanged) {
                byte[] payloadBytes = merged.mergedState.toString(2).getBytes(StandardCharsets.UTF_8);
                if (fileId != null) {
                    httpRequest("PATCH",
                            "https://www.googleapis.com/upload/drive/v3/files/" + fileId + "?uploadType=media&fields=id,modifiedTime",
                            token, "application/json", payloadBytes);
                } else {
                    JSONObject meta = new JSONObject();
                    meta.put("name", CLOUD_DB_FILENAME);
                    meta.put("parents", new JSONArray().put(MAIN_BILLS_FOLDER_ID));
                    meta.put("mimeType", "application/json");
                    JSONObject created = multipartUpload(token, "POST",
                            "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime",
                            meta, "application/json", payloadBytes);
                    fileId = created.optString("id", null);
                }
            }

            out.put("success", true);
            out.put("totalBills", merged.mergedState.getJSONArray("bills").length());
            out.put("importedCount", importedBillNos.length());
            out.put("importedBillNos", importedBillNos);
            out.put("localChanged", merged.localChanged);
            out.put("remoteChanged", merged.remoteChanged);
            out.put("fileId", fileId);
            out.put("mergedState", merged.mergedState);
            out.put("syncedAt", nowIsoUtc());
        } catch (Exception e) {
            Log.e(TAG, "syncCloudDb error", e);
            try {
                out.put("success", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return out;
    }

    private boolean reconcileMissingDrivePdfs(String token, JSONObject mergedState, JSONArray importedBillNosOut) throws Exception {
        JSONArray bills = mergedState.getJSONArray("bills");
        JSONObject deletedMap = mergedState.optJSONObject("deletedBillIds");
        if (deletedMap == null) deletedMap = new JSONObject();
        JSONArray customers = mergedState.optJSONArray("customers");
        if (customers == null) {
            customers = new JSONArray();
            mergedState.put("customers", customers);
        }

        // Index existing bills by billNo & driveFileId
        Map<Integer, JSONObject> byBillNo = new HashMap<>();
        Map<String, JSONObject> byFileId = new HashMap<>();
        for (int i = 0; i < bills.length(); i++) {
            JSONObject b = bills.optJSONObject(i);
            if (b == null) continue;
            if (b.has("billNo") && !b.isNull("billNo")) byBillNo.put(b.optInt("billNo", -1), b);
            String fid = b.optString("driveFileId", "");
            if (!fid.isEmpty()) byFileId.put(fid, b);
        }

        // Index existing customers by lowercase name
        Map<String, JSONObject> custByKey = new HashMap<>();
        for (int i = 0; i < customers.length(); i++) {
            JSONObject c = customers.optJSONObject(i);
            if (c != null && !c.optString("name", "").trim().isEmpty()) {
                custByKey.put(norm(c.optString("name", "")), c);
            }
        }

        // 1. List all month folders inside MAIN_BILLS_FOLDER_ID
        List<JSONObject> scanTargets = new ArrayList<>();
        scanTargets.add(new JSONObject().put("id", MAIN_BILLS_FOLDER_ID).put("name", ""));
        String fq = "'" + MAIN_BILLS_FOLDER_ID + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
        HttpResult fRes = httpRequest("GET",
                "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(fq) + "&fields=files(id,name)&pageSize=100",
                token, null, null);
        if (fRes.code >= 200 && fRes.code < 300) {
            JSONArray folders = new JSONObject(fRes.body).optJSONArray("files");
            if (folders != null) {
                for (int i = 0; i < folders.length(); i++) {
                    scanTargets.add(folders.getJSONObject(i));
                }
            }
        }

        // 2. Collect all Bill_XXXX_*.pdf files (deduplicated by billNo, keeping newest modifiedTime)
        Map<Integer, JSONObject> drivePdfsByBillNo = new LinkedHashMap<>();
        for (JSONObject target : scanTargets) {
            String tid = target.getString("id");
            String tname = target.optString("name", "");
            String pq = "'" + tid + "' in parents and mimeType = 'application/pdf' and trashed = false";
            HttpResult pRes = httpRequest("GET",
                    "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(pq) + "&fields=files(id,name,webViewLink,createdTime,modifiedTime)&pageSize=200",
                    token, null, null);
            if (pRes.code < 200 || pRes.code >= 300) continue;
            JSONArray files = new JSONObject(pRes.body).optJSONArray("files");
            if (files == null) continue;
            for (int i = 0; i < files.length(); i++) {
                JSONObject f = files.getJSONObject(i);
                String name = f.optString("name", "");
                java.util.regex.Matcher m = DrivePdfReconciler.BILL_PDF_PATTERN.matcher(name);
                if (!m.matches()) continue; // Ignore SGC_Auditor_Book_* and non-bill PDFs
                int bno = Integer.parseInt(m.group(1));
                f.put("billNo", bno);
                f.put("monthFolder", tname);
                f.put("monthFolderId", tid);
                JSONObject prev = drivePdfsByBillNo.get(bno);
                if (prev == null || toTimeMs(f.optString("modifiedTime", "")) > toTimeMs(prev.optString("modifiedTime", ""))) {
                    drivePdfsByBillNo.put(bno, f);
                }
            }
        }

        // 3. Reconcile missing Drive PDFs into bills
        boolean anyChanged = false;
        List<JSONObject> addedBills = new ArrayList<>();

        for (JSONObject pdf : drivePdfsByBillNo.values()) {
            int bno = pdf.getInt("billNo");
            String fid = pdf.getString("id");
            String link = pdf.optString("webViewLink", "https://drive.google.com/file/d/" + fid + "/view?usp=drivesdk");

            JSONObject existing = byFileId.get(fid);
            if (existing == null) existing = byBillNo.get(bno);
            if (existing != null) {
                if (existing.optString("driveUrl", "").isEmpty()) { existing.put("driveUrl", link); anyChanged = true; }
                if (existing.optString("driveFileId", "").isEmpty()) { existing.put("driveFileId", fid); anyChanged = true; }
                if (existing.optString("monthFolder", "").isEmpty() && !pdf.optString("monthFolder", "").isEmpty()) {
                    existing.put("monthFolder", pdf.optString("monthFolder"));
                    anyChanged = true;
                }
                if (existing.optString("monthFolderId", "").isEmpty() && !pdf.optString("monthFolderId", "").isEmpty()) {
                    existing.put("monthFolderId", pdf.optString("monthFolderId"));
                    anyChanged = true;
                }
                continue;
            }

            // Respect deletion tombstones newer than the PDF's modifiedTime
            long pdfTs = Math.max(toTimeMs(pdf.optString("modifiedTime", "")), toTimeMs(pdf.optString("createdTime", "")));
            if (deletedMap.has("billno_" + bno) && toTimeMs(deletedMap.optString("billno_" + bno, "")) >= pdfTs) continue;
            if (deletedMap.has("drive_" + fid) && toTimeMs(deletedMap.optString("drive_" + fid, "")) >= pdfTs) continue;

            try {
                byte[] pdfBytes = httpGetBytes("https://www.googleapis.com/drive/v3/files/" + fid + "?alt=media", token);
                if (pdfBytes == null || pdfBytes.length < 100) continue;
                JSONObject parsedBill = DrivePdfReconciler.parseSgcBillPdf(context, pdfBytes, pdf);
                String pid = parsedBill.optString("id", "");
                if (!pid.isEmpty() && deletedMap.has(pid) && toTimeMs(deletedMap.optString(pid, "")) >= pdfTs) continue;

                addedBills.add(parsedBill);
                importedBillNosOut.put(parsedBill.getInt("billNo"));
                anyChanged = true;

                // Auto-register missing customer
                String cName = parsedBill.optString("customer", "").trim();
                String cGst = parsedBill.optString("partyGst", "").trim();
                if (!cName.isEmpty()) {
                    String ck = norm(cName);
                    if (!custByKey.containsKey(ck)) {
                        JSONObject nc = new JSONObject();
                        nc.put("name", cName);
                        nc.put("gst", cGst);
                        nc.put("phone", "");
                        customers.put(nc);
                        custByKey.put(ck, nc);
                    } else if (!cGst.isEmpty() && custByKey.get(ck).optString("gst", "").isEmpty()) {
                        custByKey.get(ck).put("gst", cGst);
                    }
                }
            } catch (Exception parseErr) {
                Log.w(TAG, "Failed parsing Drive PDF Bill #" + bno + ": " + parseErr.getMessage());
            }
        }

        if (!addedBills.isEmpty()) {
            List<JSONObject> all = new ArrayList<>();
            for (int i = 0; i < bills.length(); i++) {
                JSONObject b = bills.optJSONObject(i);
                if (b != null) all.add(b);
            }
            all.addAll(addedBills);
            Collections.sort(all, Comparator.comparingInt(o -> o.optInt("billNo", 0)));
            JSONArray sortedArr = new JSONArray();
            for (JSONObject b : all) sortedArr.put(b);
            mergedState.put("bills", sortedArr);
        }

        return anyChanged;
    }

    private byte[] httpGetBytes(String urlStr, String bearerToken) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setRequestMethod("GET");
        if (bearerToken != null) conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        int code = conn.getResponseCode();
        if (code < 200 || code >= 300) {
            conn.disconnect();
            throw new RuntimeException("PDF download HTTP " + code);
        }
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (InputStream is = conn.getInputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
        }
        conn.disconnect();
        return baos.toByteArray();
    }

    private JSONObject buildLocalStateSnapshot() throws Exception {
        synchronized (storeLock) {
            JSONObject st = new JSONObject();
            st.put("bills", storeData.optJSONArray("sgc-bills") != null ? storeData.optJSONArray("sgc-bills") : new JSONArray());
            st.put("deletedBillIds", storeData.optJSONObject("sgc-deleted-bills") != null ? storeData.optJSONObject("sgc-deleted-bills") : new JSONObject());
            st.put("customers", storeData.optJSONArray("sgc-customers") != null ? storeData.optJSONArray("sgc-customers") : new JSONArray());
            st.put("countMap", storeData.optJSONArray("sgc-countmap") != null ? storeData.optJSONArray("sgc-countmap") : new JSONArray());
            JSONObject comp = storeData.optJSONObject("sgc-company-profile");
            if (comp != null) st.put("company", comp);
            return st;
        }
    }

    private static class MergeResult {
        JSONObject mergedState;
        boolean localChanged;
        boolean remoteChanged;
    }

    private MergeResult mergeStates(JSONObject localState, JSONObject remoteState) throws Exception {
        // 1. Merge deletedBillIds tombstones
        JSONObject mergedDeleted = new JSONObject();
        mergeTombstonesInto(mergedDeleted, localState != null ? localState.optJSONObject("deletedBillIds") : null);
        mergeTombstonesInto(mergedDeleted, remoteState != null ? remoteState.optJSONObject("deletedBillIds") : null);

        // 2. Merge bills by ID
        Map<String, JSONObject> byId = new LinkedHashMap<>();
        ingestBills(byId, localState != null ? localState.optJSONArray("bills") : null, mergedDeleted);
        ingestBills(byId, remoteState != null ? remoteState.optJSONArray("bills") : null, mergedDeleted);

        // Secondary dedup by billNo|date|customer
        Map<String, JSONObject> bySig = new LinkedHashMap<>();
        for (JSONObject b : byId.values()) {
            int bno = b.optInt("billNo", -1);
            String sig = (bno >= 0 ? String.valueOf(bno) : "") + "|" + b.optString("date", "") + "|" + norm(b.optString("customer", ""));
            if (bno >= 0 && bySig.containsKey(sig)) {
                bySig.put(sig, mergeTwoBills(bySig.get(sig), b));
            } else {
                bySig.put(bno >= 0 ? sig : b.optString("id", sig), b);
            }
        }

        List<JSONObject> billList = new ArrayList<>(bySig.values());
        Collections.sort(billList, Comparator.comparingInt(o -> o.optInt("billNo", 0)));
        JSONArray mergedBills = new JSONArray();
        for (JSONObject b : billList) mergedBills.put(b);

        // 3. Merge customers
        Map<String, JSONObject> custMap = new LinkedHashMap<>();
        ingestCustomers(custMap, remoteState != null ? remoteState.optJSONArray("customers") : null);
        ingestCustomers(custMap, localState != null ? localState.optJSONArray("customers") : null);
        JSONArray mergedCustomers = new JSONArray();
        for (JSONObject c : custMap.values()) mergedCustomers.put(c);

        // 4. Merge countMap
        Map<String, JSONObject> cmMap = new LinkedHashMap<>();
        ingestCountMap(cmMap, remoteState != null ? remoteState.optJSONArray("countMap") : null);
        ingestCountMap(cmMap, localState != null ? localState.optJSONArray("countMap") : null);
        JSONArray mergedCountMap = new JSONArray();
        for (JSONObject item : cmMap.values()) mergedCountMap.put(item);

        // 5. Merge company profile
        JSONObject localComp = localState != null ? localState.optJSONObject("company") : null;
        JSONObject remoteComp = remoteState != null ? remoteState.optJSONObject("company") : null;
        JSONObject mergedCompany = localComp != null ? new JSONObject(localComp.toString()) : (remoteComp != null ? new JSONObject(remoteComp.toString()) : null);
        if (localComp != null && remoteComp != null) {
            long lt = toTimeMs(localComp.optString("updatedAt", ""));
            long rt = toTimeMs(remoteComp.optString("updatedAt", ""));
            JSONObject primary = rt > lt ? remoteComp : localComp;
            JSONObject secondary = rt > lt ? localComp : remoteComp;
            mergedCompany = new JSONObject(secondary.toString());
            Iterator<String> keys = primary.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                mergedCompany.put(k, primary.get(k));
            }
            if (mergedCompany.optString("signatureImage", "").isEmpty() && !secondary.optString("signatureImage", "").isEmpty()) {
                mergedCompany.put("signatureImage", secondary.optString("signatureImage"));
            }
        }

        JSONObject mergedCore = new JSONObject();
        mergedCore.put("bills", mergedBills);
        mergedCore.put("deletedBillIds", mergedDeleted);
        mergedCore.put("customers", mergedCustomers);
        mergedCore.put("countMap", mergedCountMap);
        if (mergedCompany != null) mergedCore.put("company", mergedCompany);

        String localSig = stripCore(localState).toString();
        String remoteSig = remoteState != null ? stripCore(remoteState).toString() : "";
        String mergedSig = mergedCore.toString();

        JSONObject finalPayload = new JSONObject();
        finalPayload.put("schemaVersion", 1);
        finalPayload.put("updatedAt", nowIsoUtc());
        finalPayload.put("sourceOs", "android");
        finalPayload.put("bills", mergedBills);
        finalPayload.put("deletedBillIds", mergedDeleted);
        finalPayload.put("customers", mergedCustomers);
        finalPayload.put("countMap", mergedCountMap);
        if (mergedCompany != null) finalPayload.put("company", mergedCompany);

        MergeResult res = new MergeResult();
        res.mergedState = finalPayload;
        res.localChanged = !localSig.equals(mergedSig);
        res.remoteChanged = remoteState == null || !remoteSig.equals(mergedSig);
        return res;
    }

    private JSONObject stripCore(JSONObject st) throws Exception {
        JSONObject out = new JSONObject();
        out.put("bills", st != null && st.optJSONArray("bills") != null ? st.optJSONArray("bills") : new JSONArray());
        out.put("deletedBillIds", st != null && st.optJSONObject("deletedBillIds") != null ? st.optJSONObject("deletedBillIds") : new JSONObject());
        out.put("customers", st != null && st.optJSONArray("customers") != null ? st.optJSONArray("customers") : new JSONArray());
        out.put("countMap", st != null && st.optJSONArray("countMap") != null ? st.optJSONArray("countMap") : new JSONArray());
        if (st != null && st.optJSONObject("company") != null) out.put("company", st.optJSONObject("company"));
        return out;
    }

    private void mergeTombstonesInto(JSONObject target, JSONObject src) throws Exception {
        if (src == null) return;
        Iterator<String> it = src.keys();
        while (it.hasNext()) {
            String k = it.next();
            String ts = src.optString(k, "");
            if (!target.has(k) || toTimeMs(ts) > toTimeMs(target.optString(k, ""))) {
                target.put(k, ts.isEmpty() ? nowIsoUtc() : ts);
            }
        }
    }

    private void ingestBills(Map<String, JSONObject> byId, JSONArray list, JSONObject deletedMap) throws Exception {
        if (list == null) return;
        for (int i = 0; i < list.length(); i++) {
            JSONObject b = list.optJSONObject(i);
            if (b == null) continue;
            JSONObject copy = new JSONObject(b.toString());
            String id = copy.optString("id", "");
            if (id.isEmpty()) {
                id = "billno_" + copy.optInt("billNo", 0) + "_" + copy.optString("date", "");
                copy.put("id", id);
            }
            if (deletedMap.has(id)) {
                long delTs = toTimeMs(deletedMap.optString(id, ""));
                long updTs = toTimeMs(copy.optString("updatedAt", ""));
                if (delTs >= updTs) continue;
            }
            if (byId.containsKey(id)) {
                byId.put(id, mergeTwoBills(byId.get(id), copy));
            } else {
                byId.put(id, copy);
            }
        }
    }

    private JSONObject mergeTwoBills(JSONObject a, JSONObject b) throws Exception {
        long ta = toTimeMs(a.optString("updatedAt", ""));
        long tb = toTimeMs(b.optString("updatedAt", ""));
        JSONObject primary = new JSONObject((tb > ta ? b : a).toString());
        JSONObject secondary = tb > ta ? a : b;

        String[] metaFields = new String[]{"driveUrl", "driveFileId", "monthFolder", "monthFolderId"};
        for (String f : metaFields) {
            if (primary.optString(f, "").isEmpty() && !secondary.optString(f, "").isEmpty()) {
                primary.put(f, secondary.optString(f));
            }
        }
        if (!primary.has("vaultFiles") && secondary.has("vaultFiles")) {
            primary.put("vaultFiles", secondary.get("vaultFiles"));
        }
        JSONArray pPay = primary.optJSONArray("payments");
        JSONArray sPay = secondary.optJSONArray("payments");
        if ((pPay == null || pPay.length() == 0) && sPay != null && sPay.length() > 0) {
            primary.put("payments", sPay);
        }
        return primary;
    }

    private void ingestCustomers(Map<String, JSONObject> custMap, JSONArray list) throws Exception {
        if (list == null) return;
        for (int i = 0; i < list.length(); i++) {
            JSONObject c = list.optJSONObject(i);
            if (c == null || c.optString("name", "").trim().isEmpty()) continue;
            String key = norm(c.optString("name", ""));
            if (!custMap.containsKey(key)) {
                custMap.put(key, new JSONObject(c.toString()));
            } else {
                JSONObject cur = custMap.get(key);
                JSONObject merged = new JSONObject(cur.toString());
                Iterator<String> keys = c.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    String val = c.optString(k, "");
                    if (!val.isEmpty() || !merged.has(k)) merged.put(k, c.get(k));
                }
                custMap.put(key, merged);
            }
        }
    }

    private void ingestCountMap(Map<String, JSONObject> cmMap, JSONArray list) throws Exception {
        if (list == null) return;
        for (int i = 0; i < list.length(); i++) {
            JSONObject item = list.optJSONObject(i);
            if (item == null || item.optString("count", "").trim().isEmpty()) continue;
            cmMap.put(norm(item.optString("count", "")), new JSONObject(item.toString()));
        }
    }

    // ── DRIVE PDF UPLOAD, DELETE, ORGANIZE ────────────────────────────────────
    public JSONObject ensureMonthFolder() {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            String folderName = getMonthFolderName(nowIsoUtc());
            String folderId = getOrCreateMonthFolder(token, MAIN_BILLS_FOLDER_ID, folderName);
            out.put("success", true);
            out.put("folderName", folderName);
            out.put("folderId", folderId);
        } catch (Exception e) {
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    public JSONObject uploadBillPdfToVaults(JSONObject billData, byte[] pdfBytes) {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            String monthFolderName = getMonthFolderName(billData.optString("date", ""));
            int bno = billData.optInt("billNo", 0);
            String padded = String.format(Locale.US, "%04d", bno);
            String safeCust = billData.optString("customer", "Customer").replaceAll("[\\\\/:*?\"<>|]", "_").trim();
            String fileName = "Bill_" + padded + "_" + safeCust + ".pdf";
            String prefix = "Bill_" + padded + "_";

            JSONObject vaultFiles = new JSONObject();
            String primaryUrl = null;
            String primaryFileId = null;
            String primaryMonthId = null;

            for (String parentId : VAULT_FOLDERS) {
                try {
                    String targetFolderId = getOrCreateMonthFolder(token, parentId, monthFolderName);
                    String existingId = findPdfByPrefix(token, targetFolderId, prefix);
                    JSONObject meta = new JSONObject();
                    meta.put("name", fileName);
                    JSONObject fileRes;
                    if (existingId != null) {
                        fileRes = multipartUpload(token, "PATCH",
                                "https://www.googleapis.com/upload/drive/v3/files/" + existingId + "?uploadType=multipart&fields=id,webViewLink",
                                meta, "application/pdf", pdfBytes);
                    } else {
                        meta.put("parents", new JSONArray().put(targetFolderId));
                        meta.put("mimeType", "application/pdf");
                        fileRes = multipartUpload(token, "POST",
                                "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
                                meta, "application/pdf", pdfBytes);
                    }
                    String fid = fileRes.getString("id");
                    String link = fileRes.optString("webViewLink", "https://drive.google.com/file/d/" + fid + "/view?usp=drivesdk");
                    JSONObject vf = new JSONObject();
                    vf.put("fileId", fid);
                    vf.put("webViewLink", link);
                    vaultFiles.put(parentId, vf);
                    if (MAIN_BILLS_FOLDER_ID.equals(parentId) || primaryFileId == null) {
                        primaryFileId = fid;
                        primaryUrl = link;
                        primaryMonthId = targetFolderId;
                    }
                } catch (Exception ve) {
                    Log.w(TAG, "Vault upload failed for " + parentId + ": " + ve.getMessage());
                }
            }

            if (primaryFileId == null) {
                out.put("success", false);
                out.put("error", "PDF upload failed to Google Drive vaults");
                return out;
            }

            out.put("success", true);
            out.put("driveUrl", primaryUrl);
            out.put("fileId", primaryFileId);
            out.put("vaultFiles", vaultFiles);
            out.put("monthFolderName", monthFolderName);
            out.put("monthFolderId", primaryMonthId);
        } catch (Exception e) {
            Log.e(TAG, "uploadBillPdfToVaults error", e);
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    public JSONObject deleteBillFromDrive(JSONObject billData) {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            Set<String> fids = new HashSet<>();
            String fid = billData != null ? billData.optString("driveFileId", "") : "";
            if (!fid.isEmpty()) fids.add(fid);
            JSONObject vf = billData != null ? billData.optJSONObject("vaultFiles") : null;
            if (vf != null) {
                Iterator<String> keys = vf.keys();
                while (keys.hasNext()) {
                    JSONObject item = vf.optJSONObject(keys.next());
                    if (item != null && !item.optString("fileId", "").isEmpty()) {
                        fids.add(item.optString("fileId"));
                    }
                }
            }
            int deleted = 0;
            byte[] trashBody = "{\"trashed\":true}".getBytes(StandardCharsets.UTF_8);
            for (String id : fids) {
                try {
                    httpRequest("PATCH", "https://www.googleapis.com/drive/v3/files/" + id, token, "application/json", trashBody);
                    deleted++;
                } catch (Exception ignored) {}
            }
            out.put("success", true);
            out.put("deleted", deleted);
        } catch (Exception e) {
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    public JSONObject organizeDriveBills() {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            JSONArray bills = storeData.optJSONArray("sgc-bills");
            if (bills == null) bills = new JSONArray();
            String q = "'" + MAIN_BILLS_FOLDER_ID + "' in parents and mimeType = 'application/pdf' and trashed = false";
            HttpResult res = httpRequest("GET",
                    "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(q) + "&fields=files(id,name)&pageSize=100",
                    token, null, null);
            JSONArray files = new JSONObject(res.body).optJSONArray("files");
            int moved = 0;
            if (files != null) {
                for (int i = 0; i < files.length(); i++) {
                    JSONObject f = files.getJSONObject(i);
                    String name = f.optString("name", "");
                    if (!name.startsWith("Bill_")) continue;
                    String dateStr = "";
                    for (int j = 0; j < bills.length(); j++) {
                        JSONObject b = bills.optJSONObject(j);
                        if (b != null && name.contains(String.format(Locale.US, "%04d", b.optInt("billNo", -1)))) {
                            dateStr = b.optString("date", "");
                            break;
                        }
                    }
                    String monthName = getMonthFolderName(dateStr);
                    String monthId = getOrCreateMonthFolder(token, MAIN_BILLS_FOLDER_ID, monthName);
                    httpRequest("PATCH",
                            "https://www.googleapis.com/drive/v3/files/" + f.getString("id")
                                    + "?addParents=" + urlEnc(monthId) + "&removeParents=" + urlEnc(MAIN_BILLS_FOLDER_ID),
                            token, "application/json", "{}".getBytes(StandardCharsets.UTF_8));
                    moved++;
                }
            }
            JSONObject report = new JSONObject();
            report.put("moved", moved);
            report.put("alreadyInPlace", Math.max(0, bills.length() - moved));
            out.put("success", true);
            out.put("report", report);
        } catch (Exception e) {
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    // ── AI CHALLAN SCANNER (Direct Gemini Vision API — Exact PC Fallback Chain) ──
    private static final String[] GEMINI_MODELS = new String[]{
            "gemini-3.1-flash-lite",
            "gemini-flash-lite-latest",
            "gemini-3.5-flash-lite",
            "gemini-3-flash-preview",
            "gemini-3.1-flash-lite-preview",
            "gemini-3.6-flash",
            "gemini-3.8-flash",
            "gemini-2.5-flash"
    };

    public JSONObject scanHandwrittenBill(JSONObject payload) {
        JSONObject out = new JSONObject();
        try {
            if (geminiApiKey == null || geminiApiKey.isEmpty()) {
                out.put("success", false);
                out.put("error", "Gemini API key not configured in APK");
                return out;
            }
            String b64 = payload.optString("base64Data", payload.optString("base64", ""));
            String mimeType = payload.optString("mimeType", "image/jpeg");
            if (b64.contains(";base64,")) {
                String[] parts = b64.split(";base64,", 2);
                if (parts[0].contains("image/")) mimeType = parts[0].replace("data:", "");
                b64 = parts[1];
            }
            if (b64.isEmpty()) {
                out.put("success", false);
                out.put("error", "No image data received for scanning.");
                return out;
            }

            String companyName = payload.optString("companyName", "Sri Ganapathi Colours");
            JSONArray knownCustomers = payload.optJSONArray("knownCustomers");
            StringBuilder custNames = new StringBuilder();
            if (knownCustomers != null) {
                for (int i = 0; i < knownCustomers.length(); i++) {
                    JSONObject c = knownCustomers.optJSONObject(i);
                    String nm = c != null ? c.optString("name", "").trim() : knownCustomers.optString(i, "").trim();
                    if (!nm.isEmpty()) {
                        if (custNames.length() > 0) custNames.append(", ");
                        custNames.append(nm);
                    }
                }
            }
            String knownStr = custNames.length() > 0
                    ? custNames.toString()
                    : "Rameshwari Fabrics, Nandhi Fabrics, SRI ASHWINI INTERNATIONAL, Metro Fabrics, Ponni Fab, Marvel Fabrics";

            String prompt = "You are an expert OCR, handwriting transcription, and auditing assistant for " + companyName
                    + " (Yarn Dyeing Unit, Karur, Tamil Nadu).\n"
                    + "Inspect this photo of a handwritten notebook page, diary entry, or mill delivery challan slip and extract billing information into strict JSON.\n\n"
                    + "Known Regular Customers (match party name closely): " + knownStr + "\n"
                    + "Common Yarn Counts: 10s, 2/20s, 2/10s, 6s, 2/17s, 20s, 30s, 2/40s, 2/30s, 40s\n"
                    + "Columns: delNo (Delivery Challan No), poNo (PO No), variety (Shade/Colour), count (Yarn count), kattu (bundles), kazhi (loose skeins, '0' if blank), rate (unit rate), amount (line amount or '').\n"
                    + "Date format: YYYY-MM-DD (if 2-digit year like 26, use 2026; if absent, '').\n"
                    + "Return ONLY a single valid JSON object with NO markdown fences:\n"
                    + "{\"customer\":\"\",\"partyGst\":\"\",\"date\":\"\",\"billNo\":null,"
                    + "\"items\":[{\"delNo\":\"\",\"poNo\":\"\",\"variety\":\"\",\"count\":\"\",\"kattu\":\"\",\"kazhi\":\"\",\"rate\":\"\",\"amount\":\"\"}],"
                    + "\"rawNotes\":\"Brief 1-line note\"}";

            JSONObject inlineData = new JSONObject().put("mime_type", mimeType).put("data", b64);
            JSONObject partImg = new JSONObject().put("inline_data", inlineData);
            JSONObject partText = new JSONObject().put("text", prompt);
            JSONArray parts = new JSONArray().put(partImg).put(partText);
            JSONObject content = new JSONObject().put("parts", parts);
            JSONObject genCfg = new JSONObject()
                    .put("responseMimeType", "application/json")
                    .put("temperature", 0.1);
            JSONObject body = new JSONObject()
                    .put("contents", new JSONArray().put(content))
                    .put("generationConfig", genCfg);
            byte[] bodyBytes = body.toString().getBytes(StandardCharsets.UTF_8);

            String lastErr = "All Gemini Vision models failed";
            for (String model : GEMINI_MODELS) {
                try {
                    String url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + urlEnc(geminiApiKey);
                    HttpResult res = httpRequest("POST", url, null, "application/json", bodyBytes);
                    if (res.code < 200 || res.code >= 300) {
                        lastErr = "HTTP " + res.code + " from " + model;
                        Log.w(TAG, "[AI-Scanner] " + lastErr + ": " + (res.body != null ? res.body.substring(0, Math.min(180, res.body.length())) : ""));
                        if (res.code == 503 || res.code == 429) {
                            try { Thread.sleep(1000); } catch (InterruptedException ignored) {}
                        }
                        continue;
                    }
                    JSONObject gJson = new JSONObject(res.body);
                    String txt = gJson.getJSONArray("candidates").getJSONObject(0)
                            .getJSONObject("content").getJSONArray("parts").getJSONObject(0).getString("text");
                    txt = txt.replaceAll("(?s)```json\\s*", "").replaceAll("(?s)```", "").trim();
                    int braceStart = txt.indexOf('{');
                    int braceEnd = txt.lastIndexOf('}');
                    if (braceStart >= 0 && braceEnd > braceStart) {
                        txt = txt.substring(braceStart, braceEnd + 1);
                    }
                    JSONObject parsed = new JSONObject(txt);

                    // Match customer against known customers
                    String rawCust = parsed.optString("customer", "").trim();
                    if (!rawCust.isEmpty() && knownCustomers != null) {
                        String q = rawCust.toLowerCase(Locale.US);
                        for (int i = 0; i < knownCustomers.length(); i++) {
                            JSONObject kc = knownCustomers.optJSONObject(i);
                            if (kc == null) continue;
                            String kn = kc.optString("name", "").trim();
                            String kl = kn.toLowerCase(Locale.US);
                            if (!kl.isEmpty() && (kl.equals(q) || kl.contains(q) || q.contains(kl))) {
                                parsed.put("customer", kn);
                                if (parsed.optString("partyGst", "").isEmpty() && !kc.optString("gst", "").isEmpty()) {
                                    parsed.put("partyGst", kc.optString("gst"));
                                }
                                break;
                            }
                        }
                    }

                    out.put("success", true);
                    out.put("modelUsed", model);
                    out.put("billData", parsed);
                    return out;
                } catch (Exception me) {
                    lastErr = me.getMessage() != null ? me.getMessage() : ("Error on " + model);
                    Log.w(TAG, "[AI-Scanner] " + model + " failed: " + lastErr);
                }
            }

            out.put("success", false);
            out.put("error", lastErr);
        } catch (Exception e) {
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    // ── UPLOAD AUDITOR BOOK PDF TO DRIVE ──────────────────────────────────────
    public JSONObject uploadAuditorBookPdf(String monthKey, String fileName, byte[] pdfBytes) {
        JSONObject out = new JSONObject();
        try {
            String token = getAccessToken();
            String monthFolderName = getMonthFolderName(monthKey + "-01");
            String primaryUrl = null;
            for (String parentId : VAULT_FOLDERS) {
                try {
                    String targetFolderId = getOrCreateMonthFolder(token, parentId, monthFolderName);
                    String existingId = findFileInFolder(token, targetFolderId, fileName, "application/pdf");
                    JSONObject meta = new JSONObject();
                    meta.put("name", fileName);
                    JSONObject fileRes;
                    if (existingId != null) {
                        fileRes = multipartUpload(token, "PATCH",
                                "https://www.googleapis.com/upload/drive/v3/files/" + existingId + "?uploadType=multipart&fields=id,webViewLink",
                                meta, "application/pdf", pdfBytes);
                    } else {
                        meta.put("parents", new JSONArray().put(targetFolderId));
                        meta.put("mimeType", "application/pdf");
                        fileRes = multipartUpload(token, "POST",
                                "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
                                meta, "application/pdf", pdfBytes);
                    }
                    if (MAIN_BILLS_FOLDER_ID.equals(parentId) || primaryUrl == null) {
                        String fid = fileRes.getString("id");
                        primaryUrl = fileRes.optString("webViewLink", "https://drive.google.com/file/d/" + fid + "/view?usp=drivesdk");
                    }
                } catch (Exception ve) {
                    Log.w(TAG, "Auditor PDF upload failed for vault " + parentId + ": " + ve.getMessage());
                }
            }
            out.put("success", true);
            if (primaryUrl != null) out.put("driveUrl", primaryUrl);
        } catch (Exception e) {
            try { out.put("success", false); out.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    // ── DRIVE QUERY & HTTP HELPERS ────────────────────────────────────────────
    private String getOrCreateMonthFolder(String token, String parentId, String folderName) throws Exception {
        String existing = findFileInFolder(token, parentId, folderName, "application/vnd.google-apps.folder");
        if (existing != null) return existing;
        JSONObject meta = new JSONObject();
        meta.put("name", folderName);
        meta.put("mimeType", "application/vnd.google-apps.folder");
        meta.put("parents", new JSONArray().put(parentId));
        HttpResult res = httpRequest("POST", "https://www.googleapis.com/drive/v3/files?fields=id",
                token, "application/json", meta.toString().getBytes(StandardCharsets.UTF_8));
        if (res.code < 200 || res.code >= 300) {
            throw new RuntimeException("Folder create failed: " + res.body);
        }
        return new JSONObject(res.body).getString("id");
    }

    private String findFileInFolder(String token, String folderId, String name, String mimeType) throws Exception {
        String safe = name.replace("'", "\\'");
        StringBuilder q = new StringBuilder();
        q.append("name = '").append(safe).append("' and '").append(folderId).append("' in parents and trashed = false");
        if (mimeType != null) {
            q.append(" and mimeType = '").append(mimeType).append("'");
        }
        HttpResult res = httpRequest("GET",
                "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(q.toString()) + "&fields=files(id,name,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=5",
                token, null, null);
        if (res.code < 200 || res.code >= 300) return null;
        JSONArray files = new JSONObject(res.body).optJSONArray("files");
        if (files != null && files.length() > 0) return files.getJSONObject(0).getString("id");
        return null;
    }

    private String findPdfByPrefix(String token, String folderId, String prefix) throws Exception {
        String safe = prefix.replace("'", "\\'");
        String q = "'" + folderId + "' in parents and mimeType = 'application/pdf' and name contains '" + safe + "' and trashed = false";
        HttpResult res = httpRequest("GET",
                "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(q) + "&fields=files(id,name)&pageSize=5",
                token, null, null);
        if (res.code < 200 || res.code >= 300) return null;
        JSONArray files = new JSONObject(res.body).optJSONArray("files");
        if (files != null && files.length() > 0) return files.getJSONObject(0).getString("id");
        return null;
    }

    private JSONObject multipartUpload(String token, String method, String urlStr, JSONObject metadata, String mediaMime, byte[] mediaBytes) throws Exception {
        String boundary = "sgc_boundary_" + System.currentTimeMillis();
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        baos.write(("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        baos.write(metadata.toString().getBytes(StandardCharsets.UTF_8));
        baos.write(("\r\n--" + boundary + "\r\nContent-Type: " + mediaMime + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        baos.write(mediaBytes);
        baos.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

        HttpResult res = httpRequest(method, urlStr, token, "multipart/related; boundary=" + boundary, baos.toByteArray());
        if (res.code < 200 || res.code >= 300) {
            throw new RuntimeException("Drive upload failed (" + res.code + "): " + res.body);
        }
        return new JSONObject(res.body);
    }

    private static class HttpResult {
        int code;
        String body;
    }

    private HttpResult httpRequest(String method, String urlStr, String bearerToken, String contentType, byte[] body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        if ("PATCH".equals(method)) {
            conn.setRequestMethod("POST");
            conn.setRequestProperty("X-HTTP-Method-Override", "PATCH");
        } else {
            conn.setRequestMethod(method);
        }
        if (bearerToken != null) {
            conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        }
        if (contentType != null) {
            conn.setRequestProperty("Content-Type", contentType);
        }
        if (body != null) {
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }
        }
        HttpResult r = new HttpResult();
        r.code = conn.getResponseCode();
        InputStream is = r.code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        r.body = is != null ? readStreamToString(is) : "";
        conn.disconnect();
        return r;
    }

    private static String getMonthFolderName(String dateString) {
        int year = 0, month = 0;
        if (dateString != null) {
            String s = dateString.trim();
            if (s.length() >= 7 && s.charAt(4) == '-') {
                try {
                    year = Integer.parseInt(s.substring(0, 4));
                    month = Integer.parseInt(s.substring(5, 7));
                } catch (Exception ignored) {}
            }
        }
        if (year < 2000 || month < 1 || month > 12) {
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM", Locale.US);
            String ym = sdf.format(new Date());
            year = Integer.parseInt(ym.substring(0, 4));
            month = Integer.parseInt(ym.substring(5, 7));
        }
        return String.format(Locale.US, "%04d-%02d (%s %04d)", year, month, MONTH_NAMES[month - 1], year);
    }

    private static String nowIsoUtc() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }

    private static long toTimeMs(String iso) {
        if (iso == null || iso.trim().isEmpty()) return 0L;
        try {
            return Instant.parse(iso.trim()).toEpochMilli();
        } catch (Exception e) {
            return 0L;
        }
    }

    private static String norm(String s) {
        return s == null ? "" : s.trim().toLowerCase(Locale.US);
    }

    private static String urlEnc(String s) throws Exception {
        return URLEncoder.encode(s, "UTF-8");
    }

    private static String readStreamToString(InputStream is) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
        return baos.toString("UTF-8");
    }
}
