/**
 * SGC Billing — 2-Way Automatic Google Drive Cloud DB Sync
 * Keeps Windows & Linux SGC Billing apps 100% synchronized via `sgc_cloud_db.json`
 * inside Mukil's Main Bills Drive Vault (11KMBP0HHa2AFl30zjL8-a_-BQk9MgWM9).
 *
 * Security guarantee: NEVER stores OAuth tokens or client secrets in Drive.
 * Only syncs business records: bills, deletedBillIds tombstones, customers, countMap, company profile.
 */

const { Readable } = require('stream');
const os = require('os');
const { reconcileDrivePdfBills } = require('./drive_pdf_reconciler.js');

const CLOUD_DB_FILENAME = 'sgc_cloud_db.json';

function toTimeMs(iso) {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

function normalizeText(v) {
  return String(v || '').trim().toLowerCase();
}

function mergeTwoBills(a, b) {
  const ta = toTimeMs(a.updatedAt);
  const tb = toTimeMs(b.updatedAt);
  const primary = tb > ta ? { ...b } : { ...a };
  const secondary = tb > ta ? a : b;

  // Preserve Drive PDF metadata from whichever side has it
  if (!primary.driveUrl && secondary.driveUrl) primary.driveUrl = secondary.driveUrl;
  if (!primary.driveFileId && secondary.driveFileId) primary.driveFileId = secondary.driveFileId;
  if (!primary.vaultFiles && secondary.vaultFiles) primary.vaultFiles = secondary.vaultFiles;
  if (!primary.monthFolder && secondary.monthFolder) primary.monthFolder = secondary.monthFolder;
  if (!primary.monthFolderId && secondary.monthFolderId) primary.monthFolderId = secondary.monthFolderId;

  // Preserve payments if secondary has payments and primary doesn't
  const pPay = Array.isArray(primary.payments) ? primary.payments : [];
  const sPay = Array.isArray(secondary.payments) ? secondary.payments : [];
  if (pPay.length === 0 && sPay.length > 0) {
    primary.payments = sPay;
  }

  return primary;
}

function mergeCloudStates(localState = {}, remoteState = null) {
  const localBills = Array.isArray(localState.bills) ? localState.bills : [];
  const remoteBills = remoteState && Array.isArray(remoteState.bills) ? remoteState.bills : [];

  // 1. Merge deletion tombstones (keep newest deletion timestamp per id)
  const mergedDeleted = {};
  const addDeletes = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [id, ts] of Object.entries(obj)) {
      if (!id) continue;
      if (!mergedDeleted[id] || toTimeMs(ts) > toTimeMs(mergedDeleted[id])) {
        mergedDeleted[id] = ts || new Date().toISOString();
      }
    }
  };
  addDeletes(localState.deletedBillIds);
  addDeletes(remoteState && remoteState.deletedBillIds);

  // 2. Merge bills by id (and fallback dedup by identical billNo+date+customer)
  const byId = new Map();
  const ingest = (list) => {
    for (const b of list) {
      if (!b || (!b.id && b.billNo === undefined)) continue;
      const key = String(b.id || `billno_${b.billNo}_${b.date || ''}`);
      const billCopy = b.id ? b : { ...b, id: key };
      const delTs = mergedDeleted[billCopy.id];
      if (delTs && toTimeMs(delTs) >= toTimeMs(billCopy.updatedAt)) {
        continue; // Bill was deleted after its last update
      }
      if (byId.has(billCopy.id)) {
        byId.set(billCopy.id, mergeTwoBills(byId.get(billCopy.id), billCopy));
      } else {
        byId.set(billCopy.id, billCopy);
      }
    }
  };
  ingest(localBills);
  ingest(remoteBills);

  // Secondary dedup for bills that might have been imported on both OSes with different IDs
  const bySig = new Map();
  for (const b of byId.values()) {
    const sig = `${Number(b.billNo) || ''}|${b.date || ''}|${normalizeText(b.customer)}`;
    if (b.billNo !== undefined && b.billNo !== null && bySig.has(sig)) {
      bySig.set(sig, mergeTwoBills(bySig.get(sig), b));
    } else {
      bySig.set(sig, b);
    }
  }

  const mergedBills = Array.from(bySig.values()).sort((a, b) => (Number(a.billNo) || 0) - (Number(b.billNo) || 0));

  // 3. Merge customers by lowercase name
  const custMap = new Map();
  const ingestCustomers = (list) => {
    if (!Array.isArray(list)) return;
    for (const c of list) {
      if (!c || !c.name) continue;
      const key = normalizeText(c.name);
      if (!custMap.has(key)) {
        custMap.set(key, { ...c });
      } else {
        const cur = custMap.get(key);
        custMap.set(key, {
          ...cur,
          ...c,
          gst: c.gst || cur.gst || '',
          phone: c.phone || cur.phone || '',
        });
      }
    }
  };
  ingestCustomers(remoteState && remoteState.customers);
  ingestCustomers(localState.customers);
  const mergedCustomers = Array.from(custMap.values());

  // 4. Merge countMap by lowercase count
  const cmMap = new Map();
  const ingestCountMap = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || !item.count) continue;
      cmMap.set(normalizeText(item.count), { ...item });
    }
  };
  ingestCountMap(remoteState && remoteState.countMap);
  ingestCountMap(localState.countMap);
  const mergedCountMap = Array.from(cmMap.values());

  // 5. Merge company profile
  const localComp = localState.company || null;
  const remoteComp = remoteState && remoteState.company ? remoteState.company : null;
  let mergedCompany = localComp || remoteComp || null;
  if (localComp && remoteComp) {
    const lt = toTimeMs(localComp.updatedAt);
    const rt = toTimeMs(remoteComp.updatedAt);
    mergedCompany = rt > lt
      ? { ...localComp, ...remoteComp, signatureImage: remoteComp.signatureImage || localComp.signatureImage || '' }
      : { ...remoteComp, ...localComp, signatureImage: localComp.signatureImage || remoteComp.signatureImage || '' };
  }

  const stripMeta = (st) => ({
    bills: Array.isArray(st?.bills) ? st.bills : [],
    deletedBillIds: st?.deletedBillIds || {},
    customers: Array.isArray(st?.customers) ? st.customers : [],
    countMap: Array.isArray(st?.countMap) ? st.countMap : [],
    company: st?.company || null,
  });

  const mergedCore = {
    bills: mergedBills,
    deletedBillIds: mergedDeleted,
    customers: mergedCustomers,
    countMap: mergedCountMap,
    company: mergedCompany,
  };

  const localChanged = JSON.stringify(stripMeta(localState)) !== JSON.stringify(mergedCore);
  const remoteChanged = !remoteState || JSON.stringify(stripMeta(remoteState)) !== JSON.stringify(mergedCore);

  return {
    merged: {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sourceOs: os.platform(),
      ...mergedCore,
    },
    localChanged,
    remoteChanged,
  };
}

async function findCloudDbFile(drive, folderId) {
  const q = `name = '${CLOUD_DB_FILENAME}' and '${folderId}' in parents and trashed = false`;
  const res = await drive.files.list({
    q,
    fields: 'files(id, name, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 5,
  });
  return (res.data.files && res.data.files.length > 0) ? res.data.files[0] : null;
}

async function readCloudDb(drive, folderId) {
  const file = await findCloudDbFile(drive, folderId);
  if (!file) return { fileId: null, data: null };
  const res = await drive.files.get(
    { fileId: file.id, alt: 'media' },
    { responseType: 'text' }
  );
  let data = res.data;
  if (typeof data === 'string') {
    data = JSON.parse(data);
  }
  return { fileId: file.id, data };
}

async function writeCloudDb(drive, folderId, payload, existingFileId = null) {
  const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  const media = {
    mimeType: 'application/json',
    body: Readable.from([jsonBuf]),
  };
  if (existingFileId) {
    const res = await drive.files.update({
      fileId: existingFileId,
      media,
      fields: 'id, modifiedTime, webViewLink',
    });
    return res.data;
  }
  const res = await drive.files.create({
    requestBody: {
      name: CLOUD_DB_FILENAME,
      parents: [folderId],
      mimeType: 'application/json',
    },
    media,
    fields: 'id, modifiedTime, webViewLink',
  });
  return res.data;
}

async function syncCloudDatabase({ drive, folderId, store, onLocalUpdated, reconcileDrivePdfs = true }) {
  const localState = {
    bills: store.get('sgc-bills', []) || [],
    deletedBillIds: store.get('sgc-deleted-bills', {}) || {},
    customers: store.get('sgc-customers', []) || [],
    countMap: store.get('sgc-countmap', []) || [],
    company: store.get('sgc-company-profile', null),
  };

  let existingFileId = null;
  let remoteState = null;
  try {
    const remote = await readCloudDb(drive, folderId);
    existingFileId = remote.fileId;
    remoteState = remote.data;
  } catch (readErr) {
    console.warn('[Cloud-DB-Sync] Could not read remote cloud DB (will initialize if needed):', readErr.message);
  }

  let { merged, localChanged, remoteChanged } = mergeCloudStates(localState, remoteState);

  // Google Drive Ground-Truth Reconciler:
  // Automatically scan Drive month folders & root for any Bill_XXXX_*.pdf missing from DB
  let importedBillNos = [];
  let updatedLinks = [];
  let reconcileErrors = [];
  if (reconcileDrivePdfs) {
    try {
      const rec = await reconcileDrivePdfBills({
        drive,
        folderId,
        bills: merged.bills,
        deletedBillIds: merged.deletedBillIds,
        customers: merged.customers,
      });
      importedBillNos = rec.importedBills.map(b => b.billNo);
      updatedLinks = rec.updatedLinks;
      reconcileErrors = rec.errors;
      if (rec.changed) {
        merged = {
          ...merged,
          updatedAt: new Date().toISOString(),
          bills: rec.bills,
          customers: rec.customers,
        };
        localChanged = true;
        remoteChanged = true;
      }
    } catch (recErr) {
      console.warn('[Drive-PDF-Reconcile] Error scanning Drive PDFs:', recErr.message);
      reconcileErrors.push({ error: recErr.message });
    }
  }

  if (localChanged) {
    store.set('sgc-bills', merged.bills);
    store.set('sgc-deleted-bills', merged.deletedBillIds);
    if (merged.customers.length > 0) store.set('sgc-customers', merged.customers);
    if (merged.countMap.length > 0) store.set('sgc-countmap', merged.countMap);
    if (merged.company) store.set('sgc-company-profile', merged.company);
    if (typeof onLocalUpdated === 'function') {
      onLocalUpdated(merged);
    }
  }

  let fileMeta = null;
  if (remoteChanged) {
    fileMeta = await writeCloudDb(drive, folderId, merged, existingFileId);
  }

  return {
    success: true,
    totalBills: merged.bills.length,
    importedCount: importedBillNos.length,
    importedBillNos,
    updatedLinks,
    reconcileErrors,
    localChanged,
    remoteChanged,
    fileId: (fileMeta && fileMeta.id) || existingFileId,
    syncedAt: new Date().toISOString(),
  };
}

module.exports = {
  CLOUD_DB_FILENAME,
  mergeCloudStates,
  findCloudDbFile,
  readCloudDb,
  writeCloudDb,
  syncCloudDatabase,
};
