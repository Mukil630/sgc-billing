/**
 * SGC Billing — Deterministic Google Drive PDF Bill Reconciler
 *
 * Google Drive Main Bills Vault (11KMBP0HHa2AFl30zjL8-a_-BQk9MgWM9) is the
 * source of truth. Whenever any device (Windows, Linux, or manual upload) adds
 * a new `Bill_XXXX_*.pdf` into Drive (inside any month folder or root), this
 * module automatically detects missing bills, downloads the PDF, extracts every
 * field deterministically via pdfjs-dist coordinate geometry, verifies totals,
 * and merges them into the SGC Billing database + Cloud DB (`sgc_cloud_db.json`).
 */

const crypto = require('crypto');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
const { calcBillTotals } = require('./bill_html.js');

const BILL_PDF_REGEX = /^Bill_0*(\d+)(?:[_\s-]+(.+?))?\.pdf$/i;
const MAIN_BILLS_FOLDER_ID_DEFAULT = '11KMBP0HHa2AFl30zjL8-a_-BQk9MgWM9';

function toTimeMs(iso) {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

function normalizeText(v) {
  return String(v || '').trim().toLowerCase();
}

function deterministicId(prefix, seed) {
  return prefix + crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 10);
}

function normalizeDateToIso(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  // DD/MM/YYYY or DD-MM-YYYY
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return s;
}

function parseNumber(str) {
  if (str === undefined || str === null) return NaN;
  const cleaned = String(str).replace(/[₹,\s]/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Extract all non-empty text items with top-down (x, y, w, h) coordinates.
 */
async function extractPdfTextItems(pdfBuffer) {
  const data = pdfBuffer instanceof Uint8Array
    ? new Uint8Array(pdfBuffer.buffer, pdfBuffer.byteOffset, pdfBuffer.byteLength)
    : new Uint8Array(pdfBuffer);

  const loadingTask = pdfjsLib.getDocument({
    data,
    verbosity: 0,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
  });

  const doc = await loadingTask.promise;
  const allItems = [];
  let pageYOffset = 0;

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    for (const it of tc.items) {
      const str = (it.str || '').trim();
      if (!str) continue;
      const x = it.transform[4];
      const yFromBottom = it.transform[5];
      const y = pageYOffset + (vp.height - yFromBottom);
      const w = it.width || 0;
      allItems.push({
        page: p,
        str,
        x,
        y,
        w,
        cx: x + w / 2,
      });
    }
    pageYOffset += vp.height + 20;
  }

  try { await doc.destroy(); } catch (_) {}
  return allItems;
}

/**
 * Group text items into horizontal lines (sorted top-to-bottom, left-to-right).
 */
function groupIntoLines(items, yTolerance = 4.0) {
  const sorted = [...items].sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const lines = [];
  for (const it of sorted) {
    let target = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (Math.abs(lines[i].y - it.y) <= yTolerance) {
        target = lines[i];
        break;
      }
      if (it.y - lines[i].y > yTolerance * 2) break;
    }
    if (!target) {
      target = { y: it.y, items: [it] };
      lines.push(target);
    } else {
      target.items.push(it);
      target.y = target.items.reduce((s, x) => s + x.y, 0) / target.items.length;
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.text = line.items.map(i => i.str).join(' ');
  }
  return lines;
}

/**
 * Deterministically parse an SGC Billing PDF buffer into an SGC bill object.
 */
async function parseSgcBillPdf(pdfBuffer, fileMeta = {}) {
  const items = await extractPdfTextItems(pdfBuffer);
  if (!items || items.length === 0) {
    throw new Error(`No extractable text found in PDF ${fileMeta.name || ''}`);
  }
  const lines = groupIntoLines(items, 4.0);

  // 1. Parse filename fallbacks
  const fileMatch = (fileMeta.name || '').match(BILL_PDF_REGEX);
  const fileBillNo = fileMatch ? parseInt(fileMatch[1], 10) : NaN;
  const fileCustomer = fileMatch && fileMatch[2] ? fileMatch[2].replace(/_/g, ' ').trim() : '';

  // 2. Extract header fields
  let billNo = fileBillNo;
  let date = '';
  let customer = '';
  let partyGst = '';

  for (const line of lines) {
    const t = line.text;
    // Bill No.
    if (/Bill\s*No\.?\s*:/i.test(t)) {
      const m = t.match(/Bill\s*No\.?\s*:\s*#?(\d+)/i);
      if (m) billNo = parseInt(m[1], 10);
    }
    // Date
    if (/\bDate\s*:/i.test(t) && !/PAID\s+IN\s+FULL/i.test(t)) {
      const m = t.match(/\bDate\s*:\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})/i);
      if (m) date = normalizeDateToIso(m[1]);
    }
    // Customer (M/s.)
    if (!customer && /^M\/s\.?\b/i.test(t)) {
      customer = t.replace(/^M\/s\.?\s*/i, '').trim();
    }
    // Party GST
    if (!partyGst && /^Party\s*GST\b/i.test(t)) {
      partyGst = t.replace(/^Party\s*GST\s*:?\s*/i, '').trim();
    }
  }

  if (!customer && fileCustomer) customer = fileCustomer;
  if (!Number.isFinite(billNo)) {
    throw new Error(`Could not determine billNo from PDF ${fileMeta.name || ''}`);
  }
  if (!date && fileMeta.monthFolder) {
    const m = String(fileMeta.monthFolder).match(/^(\d{4}-\d{2})/);
    if (m) date = `${m[1]}-01`;
  }
  if (!date && fileMeta.createdTime) {
    date = String(fileMeta.createdTime).slice(0, 10);
  }

  // 3. Locate table header row (Sl.No ... Del. No. ... PO.No. ... Variety ... Count ... Kattu ... Kazhi ... Rate ... Amount)
  const headerLine = lines.find(l =>
    /Sl\.?\s*No/i.test(l.text) &&
    /Variety/i.test(l.text) &&
    /Amount/i.test(l.text)
  );
  if (!headerLine) {
    throw new Error(`Could not find invoice table header in PDF Bill #${billNo}`);
  }

  const findHeaderItem = (regex) => headerLine.items.find(it => regex.test(it.str));
  const hSl      = findHeaderItem(/^Sl\.?\s*No/i);
  const hDel     = findHeaderItem(/^Del\.?/i);
  const hPo      = findHeaderItem(/^PO\.?/i);
  const hVariety = findHeaderItem(/^Variety$/i);
  const hCount   = findHeaderItem(/^Count$/i);
  const hKattu   = findHeaderItem(/^Kattu$/i);
  const hKazhi   = findHeaderItem(/^Kazhi$/i);
  const hRate    = findHeaderItem(/^Rate$/i);
  const hAmount  = findHeaderItem(/^Amount$/i);

  if (!hSl || !hDel || !hPo || !hVariety || !hCount || !hKattu || !hKazhi || !hRate || !hAmount) {
    throw new Error(`Incomplete table headers in PDF Bill #${billNo}: ${headerLine.text}`);
  }

  // Derive exact column X-boundaries using centered-header cell symmetry
  // (Variety is left-aligned data with a centered header; Amount is right-aligned)
  const b01 = (hSl.cx + hDel.cx) / 2;
  const b12 = (hDel.cx + hPo.cx) / 2;
  const b23 = hPo.cx + (hPo.cx - b12);       // right edge of PO.No. cell = left edge of Variety
  const b45 = (hCount.cx + hKattu.cx) / 2;
  const b34 = hCount.cx - (b45 - hCount.cx); // left edge of Count cell = right edge of Variety
  const b56 = (hKattu.cx + hKazhi.cx) / 2;
  const b67 = (hKazhi.cx + hRate.cx) / 2;
  const b78 = (hRate.cx + hAmount.cx) / 2;

  function getColumnName(cx) {
    if (cx < b01) return 'slNo';
    if (cx < b12) return 'delNo';
    if (cx < b23) return 'poNo';
    if (cx < b34) return 'variety';
    if (cx < b45) return 'count';
    if (cx < b56) return 'kattu';
    if (cx < b67) return 'kazhi';
    if (cx < b78) return 'rate';
    return 'amount';
  }

  // 4. Locate footer boundary (Rupees / TOTAL line)
  const footerLine = lines.find(l =>
    l.y > headerLine.y + 5 &&
    (/\bTOTAL\b/.test(l.text) || /^Rupees\b/i.test(l.text))
  );
  const footerY = footerLine ? footerLine.y : Infinity;

  // 5. Extract line items anchored by Sl.No column
  const tableItems = items.filter(it => it.y > headerLine.y + 5 && it.y < footerY - 3);
  const slAnchors = tableItems
    .filter(it => getColumnName(it.cx) === 'slNo' && /^\d+$/.test(it.str))
    .sort((a, b) => a.y - b.y);

  const parsedItems = [];
  for (let i = 0; i < slAnchors.length; i++) {
    const anchor = slAnchors[i];
    const yMin = i === 0
      ? headerLine.y + 4
      : (slAnchors[i - 1].y + anchor.y) / 2;
    const yMax = i === slAnchors.length - 1
      ? Math.min(footerY - 2, anchor.y + 22)
      : (anchor.y + slAnchors[i + 1].y) / 2;

    const rowCells = {
      delNo: [],
      poNo: [],
      variety: [],
      count: [],
      kattu: [],
      kazhi: [],
      rate: [],
      amount: [],
    };

    const rowTokens = tableItems
      .filter(it => it.y >= yMin && it.y < yMax)
      .sort((a, b) => (a.y - b.y) || (a.x - b.x));

    for (const tok of rowTokens) {
      const col = getColumnName(tok.cx);
      if (col === 'slNo') continue;
      if (rowCells[col]) rowCells[col].push(tok.str);
    }

    const amountNum = parseNumber(rowCells.amount.join(' '));
    const item = {
      id: deterministicId('drv_', `${billNo}_${i + 1}_${rowCells.variety.join(' ')}_${rowCells.amount.join('')}`),
      delNo: rowCells.delNo.join(' ').trim(),
      poNo: rowCells.poNo.join(' ').trim(),
      variety: rowCells.variety.join(' ').trim(),
      count: rowCells.count.join(' ').trim(),
      kattu: rowCells.kattu.join(' ').trim(),
      kazhi: rowCells.kazhi.join(' ').trim(),
      rate: rowCells.rate.join(' ').trim(),
      amount: Number.isFinite(amountNum) ? amountNum.toFixed(2) : '0.00',
    };

    if (item.variety || item.count || Number(item.amount) > 0) {
      parsedItems.push(item);
    }
  }

  // 6. Extract footer totals & payment status from PDF
  let pdfTotal = NaN;
  let pdfCgst = NaN;
  let pdfSgst = NaN;
  let pdfNet = NaN;
  let status = 'pending';
  let paidDate = '';
  let receiptNo = '';
  const payments = [];

  for (const line of lines) {
    if (line.y < footerY - 5) continue;
    const t = line.text;
    const lastTokenNum = () => {
      const rightMost = line.items[line.items.length - 1];
      return rightMost ? parseNumber(rightMost.str) : NaN;
    };

    if (/\bTOTAL\b/.test(t) && !/NET\s+AMOUNT/i.test(t) && !Number.isFinite(pdfTotal)) {
      pdfTotal = lastTokenNum();
    } else if (/CGST/i.test(t) && !Number.isFinite(pdfCgst)) {
      pdfCgst = lastTokenNum();
    } else if (/SGST/i.test(t) && !Number.isFinite(pdfSgst)) {
      pdfSgst = lastTokenNum();
    } else if (/NET\s+AMOUNT/i.test(t) && !Number.isFinite(pdfNet)) {
      pdfNet = lastTokenNum();
    }

    if (/PAID\s+IN\s+FULL/i.test(t)) {
      status = 'paid';
      const dm = t.match(/PAID\s+IN\s+FULL\s*[—–-]\s*([^|]+)/i);
      if (dm) paidDate = normalizeDateToIso(dm[1].trim());
      const rm = t.match(/Ref:\s*(.+)$/i);
      if (rm) receiptNo = rm[1].trim();
    } else if (/PARTIALLY\s+PAID/i.test(t)) {
      status = 'partial';
      const pm = t.match(/PARTIALLY\s+PAID:\s*₹?\s*([\d,]+\.?\d*)/i);
      const paidAmt = pm ? parseNumber(pm[1]) : NaN;
      if (Number.isFinite(paidAmt) && paidAmt > 0) {
        payments.push({
          id: deterministicId('pay_', `${billNo}_partial_${paidAmt}`),
          date: date || new Date().toISOString().slice(0, 10),
          amount: paidAmt,
          mode: 'Imported from Drive PDF',
          receiptNo: `RCP-${billNo}`,
          note: 'Recovered from Drive PDF',
        });
      }
    }
  }

  // 7. Deterministic mathematical verification
  const computed = calcBillTotals(parsedItems);
  const subtotal = Number.isFinite(pdfTotal) ? pdfTotal : computed.sub;
  const cgst = Number.isFinite(pdfCgst) ? pdfCgst : computed.cgst;
  const sgst = Number.isFinite(pdfSgst) ? pdfSgst : computed.sgst;
  const netAmount = Number.isFinite(pdfNet) ? Math.round(pdfNet) : computed.net;

  const itemsSumDiff = Math.abs(computed.sub - subtotal);
  const mathVerified = parsedItems.length > 0 && itemsSumDiff <= 0.05;

  if (status === 'paid' && payments.length === 0 && netAmount > 0) {
    payments.push({
      id: deterministicId('pay_', `${billNo}_full_${netAmount}`),
      date: paidDate || date || new Date().toISOString().slice(0, 10),
      amount: netAmount,
      mode: 'Full Settlement',
      receiptNo: receiptNo || `RCP-${billNo}`,
      note: 'Recovered from Drive PDF',
    });
  }

  const driveFileId = fileMeta.id || '';
  const driveUrl = fileMeta.webViewLink || (driveFileId ? `https://drive.google.com/file/d/${driveFileId}/view?usp=drivesdk` : '');
  const updatedAt = fileMeta.modifiedTime || fileMeta.createdTime || new Date().toISOString();

  const bill = {
    id: deterministicId('drvb_', `${billNo}_${driveFileId || date}`),
    billNo,
    date,
    customer,
    partyGst,
    items: parsedItems,
    status,
    payments,
    subtotal,
    cgst,
    sgst,
    netAmount,
    updatedAt,
    driveUrl,
    driveFileId,
    vaultFiles: driveFileId ? {
      [fileMeta.rootFolderId || MAIN_BILLS_FOLDER_ID_DEFAULT]: {
        fileId: driveFileId,
        webViewLink: driveUrl,
      },
    } : undefined,
    monthFolder: fileMeta.monthFolder || '',
    monthFolderId: fileMeta.monthFolderId || '',
    recoveredFromDrivePdf: true,
    mathVerified,
  };

  if (paidDate) bill.paidDate = paidDate;
  if (receiptNo) bill.receiptNo = receiptNo;

  return bill;
}

/**
 * List all `Bill_XXXX_*.pdf` files inside Drive root folder and all month subfolders.
 */
async function listDriveBillPdfs(drive, rootFolderId) {
  const found = [];

  // 1. Fetch all subfolders (e.g., "2026-11 (November 2026)", "2026-12 (December 2026)")
  const folderRes = await drive.files.list({
    q: `'${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 100,
  });
  const folders = folderRes.data.files || [];

  const scanTargets = [
    { id: rootFolderId, name: '' },
    ...folders.map(f => ({ id: f.id, name: f.name })),
  ];

  for (const target of scanTargets) {
    let pageToken = null;
    do {
      const res = await drive.files.list({
        q: `'${target.id}' in parents and mimeType = 'application/pdf' and trashed = false`,
        fields: 'nextPageToken, files(id, name, webViewLink, createdTime, modifiedTime)',
        pageSize: 200,
        pageToken: pageToken || undefined,
      });
      for (const f of (res.data.files || [])) {
        const m = (f.name || '').match(BILL_PDF_REGEX);
        if (!m) continue; // Strictly ignore SGC_Auditor_Book_* and non-bill PDFs
        found.push({
          id: f.id,
          name: f.name,
          billNo: parseInt(m[1], 10),
          webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view?usp=drivesdk`,
          createdTime: f.createdTime,
          modifiedTime: f.modifiedTime,
          monthFolder: target.name,
          monthFolderId: target.id,
          rootFolderId,
        });
      }
      pageToken = res.data.nextPageToken;
    } while (pageToken);
  }

  // Deduplicate by billNo (keep the newest modifiedTime if duplicate PDFs exist in Drive)
  const byBillNo = new Map();
  for (const pdf of found) {
    const existing = byBillNo.get(pdf.billNo);
    if (!existing || toTimeMs(pdf.modifiedTime) > toTimeMs(existing.modifiedTime)) {
      byBillNo.set(pdf.billNo, pdf);
    }
  }

  return Array.from(byBillNo.values()).sort((a, b) => a.billNo - b.billNo);
}

/**
 * Reconcile Google Drive Bill PDFs into the current bills & customers arrays.
 * - Never overwrites existing bill payments/status/items (only backfills Drive link if missing).
 * - Automatically downloads, parses, and adds any Drive PDF bill missing from DB.
 * - Respects deletion tombstones newer than the PDF's modifiedTime.
 */
async function reconcileDrivePdfBills({ drive, folderId, bills = [], deletedBillIds = {}, customers = [] }) {
  const drivePdfs = await listDriveBillPdfs(drive, folderId);

  const nextBills = bills.map(b => ({ ...b }));
  const nextCustomers = Array.isArray(customers) ? customers.map(c => ({ ...c })) : [];
  const custByKey = new Map();
  for (const c of nextCustomers) {
    if (c && c.name) custByKey.set(normalizeText(c.name), c);
  }

  const byBillNo = new Map();
  const byDriveFileId = new Map();
  for (const b of nextBills) {
    if (b.billNo !== undefined && b.billNo !== null) byBillNo.set(Number(b.billNo), b);
    if (b.driveFileId) byDriveFileId.set(String(b.driveFileId), b);
  }

  const importedBills = [];
  const updatedLinks = [];
  const errors = [];

  for (const pdf of drivePdfs) {
    const existing = byDriveFileId.get(pdf.id) || byBillNo.get(pdf.billNo);
    if (existing) {
      // Backfill missing Drive link/folder metadata without touching business data
      let linkFixed = false;
      if (!existing.driveUrl && pdf.webViewLink) { existing.driveUrl = pdf.webViewLink; linkFixed = true; }
      if (!existing.driveFileId && pdf.id) { existing.driveFileId = pdf.id; linkFixed = true; }
      if (!existing.monthFolder && pdf.monthFolder) { existing.monthFolder = pdf.monthFolder; linkFixed = true; }
      if (!existing.monthFolderId && pdf.monthFolderId) { existing.monthFolderId = pdf.monthFolderId; linkFixed = true; }
      if (linkFixed) updatedLinks.push(pdf.billNo);
      continue;
    }

    // Check deletion tombstones (skip only if deleted AFTER this PDF was last modified)
    const pdfTs = Math.max(toTimeMs(pdf.modifiedTime), toTimeMs(pdf.createdTime));
    const billNoTomb = deletedBillIds && deletedBillIds[`billno_${pdf.billNo}`];
    const fileIdTomb = deletedBillIds && deletedBillIds[`drive_${pdf.id}`];
    if ((billNoTomb && toTimeMs(billNoTomb) >= pdfTs) || (fileIdTomb && toTimeMs(fileIdTomb) >= pdfTs)) {
      continue;
    }

    // Download & deterministically parse the new bill PDF from Google Drive
    try {
      const res = await drive.files.get(
        { fileId: pdf.id, alt: 'media' },
        { responseType: 'arraybuffer' }
      );
      const buf = Buffer.from(res.data);
      const parsedBill = await parseSgcBillPdf(buf, pdf);

      // Final check against ID-based tombstone
      const idTomb = deletedBillIds && deletedBillIds[parsedBill.id];
      if (idTomb && toTimeMs(idTomb) >= pdfTs) {
        continue;
      }

      nextBills.push(parsedBill);
      byBillNo.set(parsedBill.billNo, parsedBill);
      byDriveFileId.set(pdf.id, parsedBill);
      importedBills.push(parsedBill);

      // Auto-register customer if not already in customer directory
      if (parsedBill.customer) {
        const ck = normalizeText(parsedBill.customer);
        if (!custByKey.has(ck)) {
          const newCust = {
            name: parsedBill.customer,
            gst: parsedBill.partyGst || '',
            phone: '',
          };
          nextCustomers.push(newCust);
          custByKey.set(ck, newCust);
        } else if (parsedBill.partyGst && !custByKey.get(ck).gst) {
          custByKey.get(ck).gst = parsedBill.partyGst;
        }
      }
    } catch (err) {
      errors.push({ billNo: pdf.billNo, file: pdf.name, error: err.message });
    }
  }

  nextBills.sort((a, b) => (Number(a.billNo) || 0) - (Number(b.billNo) || 0));

  return {
    bills: nextBills,
    customers: nextCustomers,
    importedBills,
    updatedLinks,
    errors,
    changed: importedBills.length > 0 || updatedLinks.length > 0,
  };
}

module.exports = {
  BILL_PDF_REGEX,
  extractPdfTextItems,
  parseSgcBillPdf,
  listDriveBillPdfs,
  reconcileDrivePdfBills,
};
