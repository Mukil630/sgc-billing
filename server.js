/**
 * SGC Billing — Mobile PWA & 24/7 Cloud Web Server
 *
 * Works seamlessly in BOTH modes:
 *   1. Local / Tailscale Mode (Ubuntu Linux / Windows): Shares live local DB with
 *      Electron desktop app + 2-way Google Drive sync (`sgc_cloud_db.json` + PDFs).
 *   2. 24/7 Cloud Mode (Render / Docker): Hydrates directly from Google Drive
 *      (`sgc_cloud_db.json` + Drive PDF Auto-Reconciler) and pushes every change
 *      & generated PDF straight to Google Drive vaults.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { google } = require('googleapis');

const { syncCloudDatabase } = require('./cloud_db_sync.js');
const { generateBillHTML } = require('./bill_html.js');

const PORT = parseInt(process.env.PORT || '3737', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAIN_BILLS_FOLDER_ID = process.env.DRIVE_MAIN_BILLS_FOLDER_ID || '11KMBP0HHa2AFl30zjL8-a_-BQk9MgWM9';
const VAULT_FOLDERS = [
  MAIN_BILLS_FOLDER_ID,
  '155EqYOwPJ2Fc9QfqVSrZu5VnYzZgRcyZ',
  '1a9VJAP_Nypn_mjUEYCNvMpkGN5H9Kwf4',
];

const APP_PIN = (process.env.SGC_APP_PIN || '').trim();
const SESSION_SECRET = process.env.SGC_SESSION_SECRET || crypto.createHash('sha256').update(`sgc_billing_${APP_PIN || 'local'}_${MAIN_BILLS_FOLDER_ID}`).digest('hex');

// ── STORAGE LAYER (Live Local Electron DB or Cloud Cache) ─────────────────────
const LOCAL_LINUX_DB = path.join(os.homedir(), '.config', 'sgc-billing', 'sgc-billing-data.json');
const LOCAL_WIN_DB = process.env.APPDATA ? path.join(process.env.APPDATA, 'sgc-billing', 'sgc-billing-data.json') : '';
const IS_CLOUD = Boolean(process.env.RENDER || process.env.CLOUD_MODE === 'true');
const DB_PATH = (!IS_CLOUD && fs.existsSync(LOCAL_LINUX_DB))
  ? LOCAL_LINUX_DB
  : (!IS_CLOUD && LOCAL_WIN_DB && fs.existsSync(LOCAL_WIN_DB))
    ? LOCAL_WIN_DB
    : path.join(os.tmpdir(), 'sgc-billing-cloud-cache.json');

const JARVIS_MIRROR_PATH = path.join(os.homedir(), 'jarvis-core', 'storage', 'memory', 'sgc-billing-data.json');
const VAULT_TOKEN_PATH = path.join(os.homedir(), 'jarvis-core', 'storage', 'vault', 'google_drive_token.json');

let memoryStore = {};
function loadDiskStore() {
  try {
    if (fs.existsSync(DB_PATH)) {
      memoryStore = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    }
  } catch (e) {
    console.warn('[Store] Failed reading disk store:', e.message);
  }
  return memoryStore;
}
function saveDiskStore() {
  try {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(DB_PATH, JSON.stringify(memoryStore, null, 2), 'utf8');
  } catch (e) {
    console.warn('[Store] Failed writing disk store:', e.message);
  }
}
loadDiskStore();

const store = {
  get(key, defaultValue = null) {
    // Re-read on local PC so Electron desktop edits appear instantly on phone
    if (!IS_CLOUD) loadDiskStore();
    return memoryStore[key] !== undefined ? memoryStore[key] : defaultValue;
  },
  set(key, value) {
    if (!IS_CLOUD) loadDiskStore();
    memoryStore[key] = value;
    saveDiskStore();
  },
};

function mirrorStoreToJarvis(key, value) {
  if (IS_CLOUD) return;
  try {
    if (fs.existsSync(JARVIS_MIRROR_PATH)) {
      const mdata = JSON.parse(fs.readFileSync(JARVIS_MIRROR_PATH, 'utf8'));
      mdata[key] = value;
      fs.writeFileSync(JARVIS_MIRROR_PATH, JSON.stringify(mdata, null, 2), 'utf8');
    }
  } catch (_) {}
}

// ── GOOGLE DRIVE AUTH (Env Vars for Cloud OR Local Vault/Store) ───────────────
function getDriveClient() {
  let tokens = null;
  let clientSecret = null;

  // 1. Cloud Environment Variables (Render / Docker)
  if (process.env.GOOGLE_REFRESH_TOKEN && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    tokens = {
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN.trim(),
      access_token: process.env.GOOGLE_ACCESS_TOKEN || undefined,
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive',
      token_type: 'Bearer',
    };
    clientSecret = {
      installed: {
        client_id: process.env.GOOGLE_CLIENT_ID.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET.trim(),
        redirect_uris: ['http://localhost'],
      },
    };
  } else if (process.env.GOOGLE_TOKENS_JSON && process.env.GOOGLE_CLIENT_SECRET_JSON) {
    try {
      tokens = JSON.parse(process.env.GOOGLE_TOKENS_JSON);
      clientSecret = JSON.parse(process.env.GOOGLE_CLIENT_SECRET_JSON);
    } catch (e) {
      console.error('[DriveAuth] Invalid GOOGLE_*_JSON env:', e.message);
    }
  }

  // 2. Local Electron Store
  if (!tokens) tokens = store.get('google-tokens', null);
  if (!clientSecret) clientSecret = store.get('google-client-secret', null);

  // 3. JARVIS Master Vault Fallback
  if ((!tokens || !tokens.refresh_token) && fs.existsSync(VAULT_TOKEN_PATH)) {
    try {
      const v = JSON.parse(fs.readFileSync(VAULT_TOKEN_PATH, 'utf8'));
      tokens = {
        access_token: v.token || v.access_token,
        refresh_token: v.refresh_token,
        scope: Array.isArray(v.scopes) ? v.scopes.join(' ') : (v.scopes || 'https://www.googleapis.com/auth/drive'),
        token_type: 'Bearer',
        expiry_date: v.expiry ? new Date(v.expiry).getTime() : Date.now() + 3600000,
      };
      if (!clientSecret && v.client_id && v.client_secret) {
        clientSecret = {
          installed: {
            client_id: v.client_id,
            client_secret: v.client_secret,
            redirect_uris: ['http://localhost'],
          },
        };
      }
    } catch (e) {
      console.error('[DriveAuth] Vault fallback error:', e.message);
    }
  }

  if (!tokens || !clientSecret) return null;
  const installed = clientSecret.installed || clientSecret.web || clientSecret;
  if (!installed.client_id || !installed.client_secret) return null;

  const oAuth2Client = new google.auth.OAuth2(
    installed.client_id,
    installed.client_secret,
    (installed.redirect_uris && installed.redirect_uris[0]) || 'http://localhost'
  );
  oAuth2Client.setCredentials(tokens);
  oAuth2Client.on('tokens', (newTokens) => {
    if (IS_CLOUD) return;
    const updated = { ...(store.get('google-tokens', {}) || {}), ...newTokens };
    store.set('google-tokens', updated);
  });

  return {
    drive: google.drive({ version: 'v3', auth: oAuth2Client }),
    oAuth2Client,
  };
}

// ── MONTH FOLDER & DRIVE UPLOAD HELPERS ───────────────────────────────────────
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function getMonthFolderName(dateString) {
  let year, monthNum;
  if (dateString) {
    const m = String(dateString).trim().match(/^(\d{4})[-/.](\d{1,2})/);
    if (m) {
      year = parseInt(m[1], 10);
      monthNum = parseInt(m[2], 10);
    }
  }
  if (!year || !monthNum || monthNum < 1 || monthNum > 12) {
    const d = new Date();
    year = d.getFullYear();
    monthNum = d.getMonth() + 1;
  }
  const mm = String(monthNum).padStart(2, '0');
  return `${year}-${mm} (${MONTH_NAMES[monthNum - 1]} ${year})`;
}

async function getOrCreateMonthFolder(drive, parentFolderId, folderName) {
  const safeName = folderName.replace(/'/g, "\\'");
  const q = `'${parentFolderId}' in parents and name = '${safeName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', pageSize: 5 });
  if (res.data.files && res.data.files.length > 0) return res.data.files[0].id;
  const created = await drive.files.create({
    requestBody: {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId],
    },
    fields: 'id',
  });
  return created.data.id;
}

function buildBillFileName(billData) {
  const padded = String(billData.billNo || '0').padStart(4, '0');
  const safeCust = String(billData.customer || 'Customer').replace(/[\\/:*?"<>|]/g, '_').trim();
  return `Bill_${padded}_${safeCust}.pdf`;
}

async function generatePdfBuffer(htmlContent) {
  const puppeteer = require('puppeteer');
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  let executablePath = candidates.find(p => fs.existsSync(p));
  const launchOpts = {
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  };
  if (executablePath) launchOpts.executablePath = executablePath;

  const browser = await puppeteer.launch(launchOpts);
  try {
    const page = await browser.newPage();
    await page.setContent(htmlContent, { waitUntil: 'networkidle0', timeout: 20000 });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}

async function uploadBillToVaults(drive, billData, pdfBuffer) {
  const monthFolderName = getMonthFolderName(billData.date);
  const fileName = buildBillFileName(billData);
  const billPrefix = `Bill_${String(billData.billNo || '0').padStart(4, '0')}_`;
  const results = [];

  for (const parentId of VAULT_FOLDERS) {
    try {
      const targetFolderId = await getOrCreateMonthFolder(drive, parentId, monthFolderName);
      const q = `'${targetFolderId}' in parents and mimeType = 'application/pdf' and name contains '${billPrefix.replace(/'/g, "\\'")}' and trashed = false`;
      const existing = await drive.files.list({ q, fields: 'files(id, name)', pageSize: 5 });

      const media = { mimeType: 'application/pdf', body: Readable.from([pdfBuffer]) };
      let fileData;
      if (existing.data.files && existing.data.files.length > 0) {
        const res = await drive.files.update({
          fileId: existing.data.files[0].id,
          requestBody: { name: fileName },
          media,
          fields: 'id, webViewLink',
        });
        fileData = res.data;
      } else {
        const res = await drive.files.create({
          requestBody: { name: fileName, parents: [targetFolderId], mimeType: 'application/pdf' },
          media,
          fields: 'id, webViewLink',
        });
        fileData = res.data;
      }

      const webViewLink = fileData.webViewLink || `https://drive.google.com/file/d/${fileData.id}/view?usp=drivesdk`;
      results.push({ folderId: parentId, targetFolderId, monthFolderName, fileId: fileData.id, webViewLink });
    } catch (err) {
      console.warn(`[Vault:${parentId}] Upload failed:`, err.message);
    }
  }
  return { results, monthFolderName, fileName };
}

// ── CLOUD DB SYNC ENGINE ──────────────────────────────────────────────────────
let cloudSyncInFlight = false;
let cloudSyncTimer = null;

async function runCloudDbSync(reason = 'auto', opts = {}) {
  if (cloudSyncInFlight) return { success: true, skipped: true };
  const client = getDriveClient();
  if (!client || !client.oAuth2Client) {
    return { success: false, error: 'Google Drive not authenticated' };
  }
  cloudSyncInFlight = true;
  try {
    const at = await client.oAuth2Client.getAccessToken();
    if (!at || !at.token) return { success: false, error: 'No Drive access token' };

    const reconcileDrivePdfs = opts.reconcileDrivePdfs !== undefined
      ? Boolean(opts.reconcileDrivePdfs)
      : !String(reason).startsWith('store-set:');

    const res = await syncCloudDatabase({
      drive: client.drive,
      folderId: MAIN_BILLS_FOLDER_ID,
      store,
      reconcileDrivePdfs,
      onLocalUpdated: (merged) => {
        mirrorStoreToJarvis('sgc-bills', merged.bills);
        if (merged.customers?.length) mirrorStoreToJarvis('sgc-customers', merged.customers);
        if (merged.countMap?.length) mirrorStoreToJarvis('sgc-countmap', merged.countMap);
        if (merged.company) mirrorStoreToJarvis('sgc-company-profile', merged.company);
      },
    });
    if (res.localChanged || res.remoteChanged || res.importedCount > 0) {
      console.log(`[Mobile-Sync:${reason}] ${res.totalBills} bills (importedPDFs=${res.importedCount || 0}, localChanged=${res.localChanged}, remoteChanged=${res.remoteChanged})`);
    }
    return res;
  } catch (err) {
    console.warn(`[Mobile-Sync:${reason}] Error:`, err.message);
    return { success: false, error: err.message };
  } finally {
    cloudSyncInFlight = false;
  }
}

function scheduleCloudDbSync(reason = 'store-set', delayMs = 1500) {
  if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => {
    cloudSyncTimer = null;
    runCloudDbSync(reason, { reconcileDrivePdfs: false }).catch(() => {});
  }, delayMs);
}

// ── PIN SESSION AUTH MIDDLEWARE ───────────────────────────────────────────────
function signPinToken() {
  return crypto.createHmac('sha256', SESSION_SECRET).update(`sgc_ok_${APP_PIN}`).digest('hex');
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function isAuthenticated(req) {
  if (!APP_PIN) return true;
  const cookies = parseCookies(req);
  return cookies.sgc_auth === signPinToken();
}

function requireAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  return res.status(401).json({ success: false, authRequired: true, error: 'PIN required' });
}

// ── EXPRESS APP ───────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '25mb' }));

// Health check (always public for Render / uptime monitors)
app.get('/api/health', (req, res) => {
  const bills = store.get('sgc-bills', []) || [];
  res.json({
    ok: true,
    mode: IS_CLOUD ? 'cloud' : 'local-tailscale',
    totalBills: bills.length,
    driveConnected: Boolean(getDriveClient()),
    pinProtected: Boolean(APP_PIN),
    timestamp: new Date().toISOString(),
  });
});

// PIN Auth endpoints
app.get('/api/auth/status', (req, res) => {
  res.json({
    pinRequired: Boolean(APP_PIN),
    authenticated: isAuthenticated(req),
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!APP_PIN) return res.json({ success: true, authenticated: true });
  const pin = String((req.body && req.body.pin) || '').trim();
  if (pin !== APP_PIN) {
    return res.status(401).json({ success: false, error: 'Wrong PIN' });
  }
  const token = signPinToken();
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `sgc_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`
  );
  res.json({ success: true, authenticated: true });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sgc_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ success: true });
});

// Protected Store & Drive API
const ALLOWED_KEYS = new Set([
  'sgc-bills',
  'sgc-customers',
  'sgc-countmap',
  'sgc-company-profile',
  'drive-folder-id',
  'sgc-deleted-bills',
]);

app.get('/api/store/:key', requireAuth, (req, res) => {
  const { key } = req.params;
  if (!ALLOWED_KEYS.has(key)) return res.status(403).json({ error: 'Forbidden key' });
  if (key === 'drive-folder-id') return res.json({ value: MAIN_BILLS_FOLDER_ID });
  res.json({ value: store.get(key, null) });
});

app.post('/api/store/:key', requireAuth, (req, res) => {
  const { key } = req.params;
  if (!ALLOWED_KEYS.has(key)) return res.status(403).json({ error: 'Forbidden key' });
  const { value } = req.body || {};

  // Deletion tombstones for bills
  if (key === 'sgc-bills' && Array.isArray(value)) {
    const prevBills = store.get('sgc-bills', []) || [];
    const nextIds = new Set(value.map(b => b && b.id).filter(Boolean));
    const nextBillNos = new Set(value.map(b => b && b.billNo !== undefined && b.billNo !== null ? Number(b.billNo) : null).filter(n => n !== null));
    const deletedMap = { ...(store.get('sgc-deleted-bills', {}) || {}) };
    const nowIso = new Date().toISOString();
    let delChanged = false;
    for (const pb of prevBills) {
      if (pb && pb.id && !nextIds.has(pb.id)) {
        deletedMap[pb.id] = nowIso;
        if (pb.billNo !== undefined && pb.billNo !== null && !nextBillNos.has(Number(pb.billNo))) {
          deletedMap[`billno_${Number(pb.billNo)}`] = nowIso;
        }
        if (pb.driveFileId) deletedMap[`drive_${pb.driveFileId}`] = nowIso;
        delChanged = true;
      }
    }
    for (const b of value) {
      if (!b) continue;
      if (b.id && deletedMap[b.id]) { delete deletedMap[b.id]; delChanged = true; }
      if (b.billNo !== undefined && b.billNo !== null && deletedMap[`billno_${Number(b.billNo)}`]) { delete deletedMap[`billno_${Number(b.billNo)}`]; delChanged = true; }
      if (b.driveFileId && deletedMap[`drive_${b.driveFileId}`]) { delete deletedMap[`drive_${b.driveFileId}`]; delChanged = true; }
    }
    if (delChanged) store.set('sgc-deleted-bills', deletedMap);
  }

  store.set(key, value);
  mirrorStoreToJarvis(key, value);
  if (['sgc-bills', 'sgc-customers', 'sgc-countmap', 'sgc-company-profile'].includes(key)) {
    scheduleCloudDbSync(`store-set:${key}`);
  }
  res.json({ success: true });
});

app.get('/api/google/status', requireAuth, async (req, res) => {
  const client = getDriveClient();
  if (!client) return res.json({ connected: false });
  try {
    const at = await client.oAuth2Client.getAccessToken();
    res.json({ connected: Boolean(at && at.token) });
  } catch (e) {
    res.json({ connected: false, error: e.message });
  }
});

app.post('/api/sync-cloud-db', requireAuth, async (req, res) => {
  const result = await runCloudDbSync('mobile-manual', { reconcileDrivePdfs: true });
  res.json(result);
});

app.post('/api/ensure-month-folder', requireAuth, async (req, res) => {
  const client = getDriveClient();
  if (!client) return res.json({ success: false, error: 'Google Drive not connected' });
  try {
    const folderName = getMonthFolderName(new Date().toISOString());
    const id = await getOrCreateMonthFolder(client.drive, MAIN_BILLS_FOLDER_ID, folderName);
    res.json({ success: true, folderName, folderId: id });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

app.post('/api/save-and-upload-bill', requireAuth, async (req, res) => {
  const client = getDriveClient();
  if (!client) return res.json({ success: false, error: 'Google Drive not connected' });
  try {
    const { billData, htmlContent } = req.body || {};
    const comp = store.get('sgc-company-profile', null);
    const html = htmlContent || generateBillHTML(billData, comp);
    const pdfBuffer = await generatePdfBuffer(html);
    const { results, monthFolderName } = await uploadBillToVaults(client.drive, billData, pdfBuffer);
    const primary = results.find(r => r.folderId === MAIN_BILLS_FOLDER_ID) || results[0];
    if (!primary) return res.json({ success: false, error: 'Upload failed to all vaults' });

    const vaultFiles = {};
    results.forEach(r => { vaultFiles[r.folderId] = { fileId: r.fileId, webViewLink: r.webViewLink }; });

    // Trigger cloud DB push right after PDF upload
    scheduleCloudDbSync('post-bill-upload', 500);

    res.json({
      success: true,
      driveUrl: primary.webViewLink,
      fileId: primary.fileId,
      vaultFiles,
      monthFolderName,
      monthFolderId: primary.targetFolderId,
    });
  } catch (err) {
    console.error('[Mobile Upload Error]:', err);
    res.json({ success: false, error: err.message });
  }
});

app.post('/api/delete-bill-from-drive', requireAuth, async (req, res) => {
  const client = getDriveClient();
  if (!client) return res.json({ success: false, error: 'Google Drive not connected' });
  try {
    const { billData } = req.body || {};
    const fileIds = new Set();
    if (billData?.driveFileId) fileIds.add(billData.driveFileId);
    if (billData?.vaultFiles && typeof billData.vaultFiles === 'object') {
      Object.values(billData.vaultFiles).forEach(v => { if (v?.fileId) fileIds.add(v.fileId); });
    }
    let deleted = 0;
    for (const fid of fileIds) {
      try {
        await client.drive.files.update({ fileId: fid, requestBody: { trashed: true } });
        deleted++;
      } catch (_) {}
    }
    res.json({ success: true, deleted });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.post('/api/organize-drive-bills', requireAuth, async (req, res) => {
  const client = getDriveClient();
  if (!client) return res.json({ success: false, error: 'Google Drive not connected' });
  try {
    const bills = store.get('sgc-bills', []) || [];
    const rootPdfs = await client.drive.files.list({
      q: `'${MAIN_BILLS_FOLDER_ID}' in parents and mimeType = 'application/pdf' and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 100,
    });
    let moved = 0;
    for (const f of (rootPdfs.data.files || [])) {
      const m = f.name.match(/^Bill_0*(\d+)/i);
      const matchBill = m ? bills.find(b => Number(b.billNo) === parseInt(m[1], 10)) : null;
      const monthName = getMonthFolderName(matchBill?.date);
      const monthId = await getOrCreateMonthFolder(client.drive, MAIN_BILLS_FOLDER_ID, monthName);
      await client.drive.files.update({
        fileId: f.id,
        addParents: monthId,
        removeParents: MAIN_BILLS_FOLDER_ID,
      });
      moved++;
    }
    res.json({ success: true, report: { moved, alreadyInPlace: bills.length - moved } });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.post('/api/scan-handwritten-bill', requireAuth, async (req, res) => {
  try {
    const { scanHandwrittenBillImage } = require('./ai_challan_scanner.js');
    const result = await scanHandwrittenBillImage(req.body || {});
    res.json(result);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Direct APK download over local WiFi (for instant phone install — APK is gitignored)
app.get('/SGC-Billing.apk', (req, res) => {
  const apkPath = path.join(__dirname, 'SGC-Billing.apk');
  if (!fs.existsSync(apkPath)) return res.status(404).send('APK not built yet');
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="SGC-Billing.apk"');
  res.sendFile(apkPath);
});

// ── PWA MANIFEST, SERVICE WORKER & STATIC ASSETS ──────────────────────────────
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(PUBLIC_DIR, 'manifest.webmanifest'));
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/javascript');
  res.sendFile(path.join(PUBLIC_DIR, 'sw.js'));
});

app.use(express.static(PUBLIC_DIR, { maxAge: '1h' }));

app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ── START SERVER & BACKGROUND SYNC DAEMON ─────────────────────────────────────
app.listen(PORT, HOST, () => {
  console.log(`\n=============================================================`);
  console.log(`⚡ SGC Billing Mobile & Cloud Server LIVE`);
  console.log(`   Mode   : ${IS_CLOUD ? '24/7 Cloud (Drive-backed)' : 'Local PC + Tailscale'}`);
  console.log(`   Listen : http://${HOST}:${PORT}`);
  console.log(`   DB     : ${DB_PATH}`);
  console.log(`   PIN    : ${APP_PIN ? 'ENABLED (Protected)' : 'OFF (Trusted Private Network)'}`);
  console.log(`=============================================================\n`);

  // Hydrate / reconcile from Google Drive right on startup & every 3 minutes
  setTimeout(() => runCloudDbSync('server-startup', { reconcileDrivePdfs: true }), 1500);
  setInterval(() => runCloudDbSync('server-daemon', { reconcileDrivePdfs: true }), 180000);
});
