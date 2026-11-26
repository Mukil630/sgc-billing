/**
 * SGC & Bleaching Enterprise — Auditor Sales Register & Consolidated Monthly Book
 * Compiles all monthly invoices into a single unified, auditor-ready PDF with:
 * 1. Executive Auditor Cover Page & Chronological Sales Register Table
 * 2. Complete, signed GST Tax Invoices for each transaction in sequential order
 * 3. Direct Telegram bot dispatch & Google Drive Vault backup
 */

const { fmt, numWords, getBillFinancials, getEffective, SIGNATURE_SVGS } = require('./bill_html.js');

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

/**
 * Returns formatted month name, e.g. "November 2026"
 */
function getMonthLabel(monthKey) {
  if (!monthKey) return 'All Months';
  const parts = String(monthKey).split('-');
  const y = parts[0];
  const m = parseInt(parts[1], 10);
  return `${MONTH_NAMES[m - 1] || parts[1]} ${y}`;
}

/**
 * Renders the inner HTML of a single GST Tax Invoice for inclusion in the consolidated book
 */
function renderSingleBillWrap(bill, comp) {
  const resolved = (bill.items || []).map((it, idx) => ({
    ...it,
    _delNo: getEffective(bill.items, idx, 'delNo'),
    _poNo:  getEffective(bill.items, idx, 'poNo'),
  }));
  const sub    = resolved.reduce((s, i) => s + Number(i.amount || 0), 0);
  const cgst   = sub * 0.025;
  const sgst   = sub * 0.025;
  const rawNet = sub + cgst + sgst;
  const net    = Math.round(rawNet);
  const rounded = net - rawNet;
  const ROWS   = 18;

  const rowsHTML = resolved.map((it, i) => `
    <tr style="background:${i % 2 === 0 ? '#fff' : '#f0f5ff'}">
      <td style="border:1px solid #bbd;padding:4px 3px;text-align:center">${i+1}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it._delNo||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it._poNo||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:left">${it.variety||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it.count||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it.kattu||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it.kazhi||''}</td>
      <td style="border:1px solid #bbd;padding:4px 4px;text-align:center">${it.rate||''}</td>
      <td style="border:1px solid #bbd;padding:4px 6px;text-align:right;font-weight:bold">${fmt(it.amount)}</td>
    </tr>`).join('');

  const emptyRows = Array.from({ length: Math.max(0, ROWS - resolved.length) })
    .map(() => `<tr>${Array(9).fill('<td style="border:1px solid #bbd;height:20px">&nbsp;</td>').join('')}</tr>`)
    .join('');

  const fin = getBillFinancials(bill);
  let paidLine = '';
  if (fin.computedStatus === 'paid') {
    paidLine = `<div style="font-size:11px;color:#1a6b2a;margin-top:6px;font-weight:bold">✓ PAID IN FULL — ${bill.paidDate||'Completed'} | Ref: ${bill.receiptNo||'Received'}</div>`;
  } else if (fin.computedStatus === 'partial') {
    paidLine = `<div style="font-size:11px;color:#c05621;margin-top:6px;font-weight:bold">● PARTIALLY PAID: ₹${fin.totalPaid.toFixed(2)} | Balance Due: ₹${fin.balance.toFixed(2)}</div>`;
  }

  return `
<div class="bill-page-container">
  <div class="bill-wrap">
    <table style="width:100%;border-collapse:collapse"><tbody><tr>
      <td style="padding:10px 14px;vertical-align:top;width:62%">
        <div style="font-size:20px;font-weight:bold;letter-spacing:1px;color:#1a3a6b">${comp.name}</div>
        <div style="font-size:11px;margin-top:3px">${comp.address}</div>
        <div style="font-size:11px">${comp.contact}</div>
        <div style="font-size:11px;margin-top:2px"><b>GSTIN : ${comp.gstin}</b>&nbsp;&nbsp;<b>HSN / SAC : ${comp.hsn}</b></div>
      </td>
      <td style="padding:10px 14px;vertical-align:top;text-align:center;border-left:2px solid #1a3a6b">
        <div style="background:#1a3a6b;color:#fff;font-weight:bold;font-size:11px;letter-spacing:2px;padding:4px 8px;margin-bottom:6px">GST TAX INVOICE</div>
        <table style="width:100%;border-collapse:collapse;font-size:11.5px"><tbody>
          <tr><td style="text-align:left;padding:3px 6px;font-weight:bold">Bill No. :</td><td style="text-align:right;padding:3px 6px;font-weight:bold;font-size:15px;color:#1a3a6b">#${bill.billNo}</td></tr>
          <tr><td style="text-align:left;padding:3px 6px;font-weight:bold;border-top:1px solid #ccc">Date :</td><td style="text-align:right;padding:3px 6px;border-top:1px solid #ccc">${bill.date}</td></tr>
        </tbody></table>
      </td>
    </tr></tbody></table>
    <div style="text-align:center;background:#1a3a6b;color:#fff;font-weight:bold;letter-spacing:3px;font-size:11.5px;padding:4px;border-top:2px solid #1a3a6b;border-bottom:2px solid #1a3a6b">${comp.title}</div>
    <div style="padding:6px 14px;border-bottom:1px solid #1a3a6b">
      <div style="display:flex;align-items:baseline;gap:4px">
        <span style="font-weight:bold;font-size:11.5px">M/s.</span>
        <span style="flex:1;border-bottom:1px solid #999;padding-left:4px;font-size:12px;font-weight:bold">${bill.customer||''}</span>
      </div>
      <div style="margin-top:4px;display:flex;align-items:baseline;gap:4px">
        <span style="font-weight:bold;font-size:11px">Party GST:</span>
        <span style="flex:1;border-bottom:1px solid #999;padding-left:4px;font-size:11px;letter-spacing:1px">${bill.partyGst||'UNREGISTERED'}</span>
      </div>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:11px">
      <thead><tr style="background:#1a3a6b;color:#fff">
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 3px;text-align:center;width:5%">Sl.No</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:9%">Del. No.</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:9%">PO.No.</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:24%">Variety</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:8%">Count</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:8%">Kattu</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:8%">Kazhi</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 4px;text-align:center;width:10%">Rate</th>
        <th style="border:1px solid rgba(255,255,255,0.3);padding:5px 6px;text-align:right;width:13%">Amount</th>
      </tr></thead>
      <tbody>${rowsHTML}${emptyRows}</tbody>
    </table>
    <table style="width:100%;border-collapse:collapse;border-top:2px solid #1a3a6b"><tbody><tr>
      <td style="padding:8px 12px;vertical-align:top;width:55%;border-right:2px solid #1a3a6b">
        <div style="font-size:11.5px;margin-bottom:4px"><b>Rupees</b> ${numWords(net)} Only</div>
        ${paidLine}
        <div style="margin-top:8px;font-size:10.5px">
          <b>Bank Details :</b><br/><b>${comp.bankName}</b><br/>
          A/c No. : ${comp.accountNo}<br/>IFSC : ${comp.ifsc}
        </div>
      </td>
      <td style="padding:0;vertical-align:top">
        <table style="width:100%;border-collapse:collapse;font-size:11.5px"><tbody>
          <tr><td style="border:1px solid #bbd;padding:5px 8px">TOTAL</td><td style="border:1px solid #bbd;padding:5px 8px;text-align:right">${fmt(sub)}</td></tr>
          <tr><td style="border:1px solid #bbd;padding:5px 8px">CGST 2.50 %</td><td style="border:1px solid #bbd;padding:5px 8px;text-align:right">${fmt(cgst)}</td></tr>
          <tr><td style="border:1px solid #bbd;padding:5px 8px">SGST 2.50 %</td><td style="border:1px solid #bbd;padding:5px 8px;text-align:right">${fmt(sgst)}</td></tr>
          ${rounded !== 0 ? `<tr><td style="border:1px solid #bbd;padding:5px 8px">ROUND OFF</td><td style="border:1px solid #bbd;padding:5px 8px;text-align:right">${fmt(rounded)}</td></tr>` : ''}
          <tr style="background:#1a3a6b;color:#fff;font-weight:bold;font-size:13px">
            <td style="padding:6px 8px">NET AMOUNT</td>
            <td style="padding:6px 8px;text-align:right">₹ ${fmt(net)}</td>
          </tr>
        </tbody></table>
        <div style="padding:10px 8px 6px;text-align:right">
          ${comp.signatureImage ? `
            <img src="${comp.signatureImage}" style="max-height:42px;max-width:130px;display:block;margin-left:auto;object-fit:contain" alt="Authorised Signature" />
          ` : (comp.signatureStyle && SIGNATURE_SVGS[comp.signatureStyle] ? SIGNATURE_SVGS[comp.signatureStyle] : SIGNATURE_SVGS.style1)}
          <div style="font-size:9.5px;font-weight:bold;margin-top:2px">For ${comp.name}</div>
        </div>
      </td>
    </tr></tbody></table>
  </div>
</div>`;
}

/**
 * Generates the complete consolidated HTML document containing:
 * - Page 1: Sales Register & Tax Summary (Auditor Cover Sheet)
 * - Pages 2..N+1: Individual sequentially ordered GST Invoices with page breaks
 */
function generateAuditorBookHTML(monthKey, bills, company) {
  const comp = company || {
    name: "SRI GANAPATHI COLOURS",
    address: "# 14/1, P.Vellalapatti, Puliyur (P.o), Karur - 639114.",
    contact: "Tamilnadu. Cell : 9655527062",
    gstin: "33HKSPS1735K1ZH",
    hsn: "9988",
    bankName: "CSB BANK",
    accountNo: "003204157368195001",
    ifsc: "CSBK0000032",
    title: "DYEING COOLIE CHARGES",
    jurisdiction: "KARUR",
  };

  const monthName = getMonthLabel(monthKey);
  const sortedBills = [...bills].sort((a, b) => (Number(a.billNo) || 0) - (Number(b.billNo) || 0));

  let totalSub = 0;
  let totalCgst = 0;
  let totalSgst = 0;
  let totalNet = 0;
  let totalPaid = 0;
  let totalPending = 0;

  const customerMap = {};

  sortedBills.forEach(b => {
    const net = Number(b.netAmount || 0);
    const sub = Number(b.subtotal || (net / 1.05));
    const cgst = Number(b.cgst || (sub * 0.025));
    const sgst = Number(b.sgst || (sub * 0.025));

    totalSub += sub;
    totalCgst += cgst;
    totalSgst += sgst;
    totalNet += net;

    const fin = getBillFinancials(b);
    totalPaid += fin.totalPaid;
    totalPending += fin.balance;

    const c = b.customer || 'Unknown';
    if (!customerMap[c]) customerMap[c] = { name: c, count: 0, sub: 0, cgst: 0, sgst: 0, net: 0, paid: 0, pending: 0 };
    customerMap[c].count++;
    customerMap[c].sub += sub;
    customerMap[c].cgst += cgst;
    customerMap[c].sgst += sgst;
    customerMap[c].net += net;
    customerMap[c].paid += fin.totalPaid;
    customerMap[c].pending += fin.balance;
  });

  const totalGst = totalCgst + totalSgst;

  // Build Register Rows
  const registerRows = sortedBills.map((b, idx) => {
    const net = Number(b.netAmount || 0);
    const sub = Number(b.subtotal || (net / 1.05));
    const cgst = Number(b.cgst || (sub * 0.025));
    const sgst = Number(b.sgst || (sub * 0.025));
    const fin = getBillFinancials(b);
    const statusColor = fin.computedStatus === 'paid' ? '#166534' : (fin.computedStatus === 'partial' ? '#b45309' : '#b91c1c');
    const statusLabel = fin.computedStatus === 'paid' ? 'PAID' : (fin.computedStatus === 'partial' ? 'PARTIAL' : 'PENDING');

    return `
      <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#f8fafc'}">
        <td style="border:1px solid #cbd5e1;padding:6px 4px;text-align:center">${idx + 1}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:center;font-weight:bold;color:#1e3a8a">#${b.billNo}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:center">${b.date || ''}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:left;font-weight:bold">${b.customer || ''}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:center;font-size:10px;letter-spacing:0.5px">${b.partyGst || 'UNREGISTERED'}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right">${fmt(sub)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:right">${fmt(cgst)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:right">${fmt(sgst)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:right;font-weight:bold">${fmt(cgst + sgst)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;font-weight:bold;color:#0f172a">₹${fmt(net)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 6px;text-align:center;font-weight:bold;color:${statusColor}">${statusLabel}</td>
      </tr>
    `;
  }).join('');

  // Customer Summary Rows
  const customerRows = Object.values(customerMap).map(c => `
    <tr>
      <td style="border:1px solid #cbd5e1;padding:5px 8px;font-weight:bold">${c.name}</td>
      <td style="border:1px solid #cbd5e1;padding:5px 6px;text-align:center">${c.count}</td>
      <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:right">₹${fmt(c.sub)}</td>
      <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:right">₹${fmt(c.cgst + c.sgst)}</td>
      <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:right;font-weight:bold">₹${fmt(c.net)}</td>
      <td style="border:1px solid #cbd5e1;padding:5px 8px;text-align:right;color:${c.pending > 0 ? '#b91c1c' : '#166534'};font-weight:bold">₹${fmt(c.pending)}</td>
    </tr>
  `).join('');

  // Bills HTML
  const billsHTML = sortedBills.map(b => `
    <div class="auditor-page bill-page-break">
      <div class="auditor-page-header">
        <span class="auditor-page-badge">AUDITOR COPY • PAGE ATTACHMENT</span>
        <span class="auditor-page-title">${comp.name} — ${monthName} Sales Book (Bill #${b.billNo})</span>
      </div>
      ${renderSingleBillWrap(b, comp)}
    </div>
  `).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>${comp.name} — Auditor Sales Register & Invoices — ${monthName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Times New Roman', serif;
    font-size: 11.5px;
    background: #fff;
    color: #0f172a;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  @page {
    size: A4 portrait;
    margin: 8mm 8mm 8mm 8mm;
  }
  .auditor-page {
    position: relative;
    box-sizing: border-box;
    width: 100%;
  }
  .cover-page {
    padding: 10px 6px;
    min-height: 960px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .bill-page-break {
    page-break-before: always;
    break-before: page;
    padding-top: 14px;
  }
  .auditor-page-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px dashed #94a3b8;
    padding-bottom: 4px;
    margin-bottom: 8px;
    font-size: 9.5px;
    color: #475569;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .auditor-page-badge {
    background: #1e3a8a;
    color: #fff;
    padding: 2px 6px;
    font-weight: bold;
    border-radius: 2px;
  }
  .bill-wrap {
    width: 740px;
    margin: 0 auto;
    border: 2px solid #1a3a6b;
  }

  /* Cover Sheet Styles */
  .header-box {
    border: 2px solid #1a3a6b;
    padding: 12px 18px;
    background: linear-gradient(180deg, #f8faff 0%, #ffffff 100%);
    text-align: center;
    margin-bottom: 12px;
  }
  .comp-title {
    font-size: 24px;
    font-weight: 800;
    color: #1a3a6b;
    letter-spacing: 1.5px;
  }
  .comp-meta {
    font-size: 11px;
    color: #334155;
    margin-top: 3px;
  }
  .register-banner {
    background: #1a3a6b;
    color: #fff;
    font-size: 13px;
    font-weight: bold;
    letter-spacing: 2px;
    padding: 6px;
    text-align: center;
    margin-top: 8px;
    text-transform: uppercase;
  }
  .period-badge {
    display: inline-block;
    background: #f1f5f9;
    border: 1px solid #cbd5e1;
    color: #1e293b;
    font-weight: bold;
    font-size: 11px;
    padding: 3px 10px;
    border-radius: 4px;
    margin-top: 6px;
  }
  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 8px;
    margin-bottom: 12px;
  }
  .metric-card {
    border: 1px solid #cbd5e1;
    background: #f8fafc;
    padding: 8px 10px;
    border-radius: 4px;
    text-align: center;
  }
  .metric-lbl {
    font-size: 9.5px;
    text-transform: uppercase;
    font-weight: bold;
    color: #64748b;
    letter-spacing: 0.5px;
  }
  .metric-val {
    font-size: 15px;
    font-weight: 800;
    color: #1e3a8a;
    margin-top: 3px;
  }
  .reg-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
    margin-bottom: 12px;
  }
  .reg-table th {
    background: #1a3a6b;
    color: #fff;
    padding: 6px 4px;
    border: 1px solid #1a3a6b;
    font-size: 10px;
    text-align: center;
  }
  .reg-total-row td {
    background: #e2e8f0;
    font-weight: bold;
    border-top: 2px solid #1a3a6b;
    border-bottom: 2px solid #1a3a6b;
  }
  .cust-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
    margin-bottom: 14px;
  }
  .cust-table th {
    background: #334155;
    color: #fff;
    padding: 5px 6px;
    border: 1px solid #334155;
    font-size: 10px;
  }
  .sign-section {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    border-top: 1px solid #cbd5e1;
    padding-top: 10px;
    margin-top: 8px;
  }
  .cert-note {
    font-size: 10px;
    color: #475569;
    max-width: 60%;
    line-height: 1.4;
  }
</style>
</head>
<body>

  <!-- PAGE 1: AUDITOR SALES REGISTER & TAX SUMMARY -->
  <div class="auditor-page cover-page">
    <div>
      <div class="header-box">
        <div class="comp-title">${comp.name}</div>
        <div class="comp-meta">${comp.address} | ${comp.contact}</div>
        <div class="comp-meta" style="margin-top:2px;">
          <b>GSTIN : ${comp.gstin}</b> &nbsp;&nbsp;|&nbsp;&nbsp; <b>HSN / SAC : ${comp.hsn}</b> &nbsp;&nbsp;|&nbsp;&nbsp; <b>STATE : TAMIL NADU (33)</b>
        </div>
        <div class="register-banner">MONTHLY SALES REGISTER & AUDITOR REPORT</div>
        <div class="period-badge">TAX PERIOD: ${monthName.toUpperCase()} &nbsp;•&nbsp; ${sortedBills.length} TAX INVOICES ISSUED</div>
      </div>

      <!-- Financial Metrics Cards -->
      <div class="metrics-grid">
        <div class="metric-card">
          <div class="metric-lbl">Total Invoices</div>
          <div class="metric-val">${sortedBills.length} Bills</div>
          <div style="font-size:9px;color:#64748b;margin-top:2px">Bill #${sortedBills[0]?.billNo || ''} to #${sortedBills[sortedBills.length-1]?.billNo || ''}</div>
        </div>
        <div class="metric-card">
          <div class="metric-lbl">Gross Taxable Value</div>
          <div class="metric-val">₹${fmt(totalSub)}</div>
          <div style="font-size:9px;color:#64748b;margin-top:2px">Pre-Tax Coolie Charges</div>
        </div>
        <div class="metric-card">
          <div class="metric-lbl">Total GST Output (5%)</div>
          <div class="metric-val">₹${fmt(totalGst)}</div>
          <div style="font-size:9px;color:#64748b;margin-top:2px">₹${fmt(totalCgst)} CGST + ₹${fmt(totalSgst)} SGST</div>
        </div>
        <div class="metric-card" style="border-color:#1e3a8a;background:#eff6ff">
          <div class="metric-lbl" style="color:#1e3a8a">Net Invoiced Turnover</div>
          <div class="metric-val" style="color:#1e3a8a">₹${fmt(totalNet)}</div>
          <div style="font-size:9px;color:#1e3a8a;margin-top:2px">Rounded Total Billing</div>
        </div>
      </div>

      <!-- Sales Register Table -->
      <div style="font-size:11px;font-weight:bold;color:#1a3a6b;margin-bottom:4px;letter-spacing:0.5px">CHRONOLOGICAL INVOICE REGISTER (${monthName}):</div>
      <table class="reg-table">
        <thead>
          <tr>
            <th style="width:4%">Sl</th>
            <th style="width:8%">Bill #</th>
            <th style="width:9%">Date</th>
            <th style="width:23%">Customer / Party Name</th>
            <th style="width:13%">Party GSTIN</th>
            <th style="width:11%">Taxable (₹)</th>
            <th style="width:8%">CGST (₹)</th>
            <th style="width:8%">SGST (₹)</th>
            <th style="width:8%">GST (₹)</th>
            <th style="width:10%">Net Total (₹)</th>
            <th style="width:8%">Status</th>
          </tr>
        </thead>
        <tbody>
          ${registerRows}
          <tr class="reg-total-row">
            <td colspan="5" style="border:1px solid #94a3b8;padding:7px 8px;text-align:right">MONTHLY TOTAL (${sortedBills.length} Invoices):</td>
            <td style="border:1px solid #94a3b8;padding:7px 8px;text-align:right">₹${fmt(totalSub)}</td>
            <td style="border:1px solid #94a3b8;padding:7px 6px;text-align:right">₹${fmt(totalCgst)}</td>
            <td style="border:1px solid #94a3b8;padding:7px 6px;text-align:right">₹${fmt(totalSgst)}</td>
            <td style="border:1px solid #94a3b8;padding:7px 6px;text-align:right">₹${fmt(totalGst)}</td>
            <td style="border:1px solid #94a3b8;padding:7px 8px;text-align:right;color:#1e3a8a">₹${fmt(totalNet)}</td>
            <td style="border:1px solid #94a3b8;padding:7px 6px;text-align:center">-</td>
          </tr>
        </tbody>
      </table>

      <!-- Customer Summary Table -->
      <div style="font-size:11px;font-weight:bold;color:#1a3a6b;margin-bottom:4px;letter-spacing:0.5px">PARTY-WISE SALES BREAKDOWN:</div>
      <table class="cust-table">
        <thead>
          <tr>
            <th style="text-align:left;width:35%">Customer / Party Name</th>
            <th style="text-align:center;width:10%">Bills</th>
            <th style="text-align:right;width:15%">Taxable Value (₹)</th>
            <th style="text-align:right;width:12%">GST 5.0% (₹)</th>
            <th style="text-align:right;width:15%">Net Invoiced (₹)</th>
            <th style="text-align:right;width:13%">Receivable Due (₹)</th>
          </tr>
        </thead>
        <tbody>
          ${customerRows}
        </tbody>
      </table>
    </div>

    <!-- Sign-off & Auditor Declaration -->
    <div class="sign-section">
      <div class="cert-note">
        <b>AUDITOR COMPLIANCE DECLARATION:</b><br/>
        We hereby declare and certify that this sales register accurately presents all dyeing coolie service invoices generated during the tax month of <b>${monthName}</b> in accordance with the Central Goods and Services Tax Act. The complete, sequentially numbered original invoices (Bill #${sortedBills[0]?.billNo} to #${sortedBills[sortedBills.length-1]?.billNo}) are appended hereto.
        <br/><br/>
        <b>Bank Details :</b> ${comp.bankName} | A/c: ${comp.accountNo} | IFSC: ${comp.ifsc}
      </div>
      <div style="text-align:right">
        ${comp.signatureImage ? `
          <img src="${comp.signatureImage}" style="max-height:50px;max-width:145px;display:block;margin-left:auto;object-fit:contain" alt="Authorised Signature" />
        ` : (comp.signatureStyle && SIGNATURE_SVGS[comp.signatureStyle] ? SIGNATURE_SVGS[comp.signatureStyle] : SIGNATURE_SVGS.style1)}
        <div style="font-size:10.5px;font-weight:bold;margin-top:4px">For ${comp.name}</div>
        <div style="font-size:9.5px;color:#64748b">Authorised Signatory</div>
      </div>
    </div>
  </div>

  <!-- INDIVIDUAL INVOICE PAGES -->
  ${billsHTML}

</body>
</html>
  `;
}

/**
 * Builds the executive Tanglish + English summary message caption for Telegram
 */
function buildAuditorTelegramCaption({ monthKey, bills, company, driveUrl }) {
  const monthName = getMonthLabel(monthKey);
  const compName = company?.name || 'SRI GANAPATHI COLOURS';
  const sortedBills = [...bills].sort((a, b) => (Number(a.billNo) || 0) - (Number(b.billNo) || 0));

  let totalSub = 0;
  let totalCgst = 0;
  let totalSgst = 0;
  let totalNet = 0;
  let totalPaid = 0;
  let totalPending = 0;

  const customerMap = {};

  sortedBills.forEach(b => {
    const net = Number(b.netAmount || 0);
    const sub = Number(b.subtotal || (net / 1.05));
    const cgst = Number(b.cgst || (sub * 0.025));
    const sgst = Number(b.sgst || (sub * 0.025));
    totalSub += sub;
    totalCgst += cgst;
    totalSgst += sgst;
    totalNet += net;

    const fin = getBillFinancials(b);
    totalPaid += fin.totalPaid;
    totalPending += fin.balance;

    const c = b.customer || 'Unknown';
    customerMap[c] = (customerMap[c] || 0) + net;
  });

  const totalGst = totalCgst + totalSgst;
  const topCustomers = Object.entries(customerMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([c, amt]) => `• ${c}: ₹${amt.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`)
    .join('\n');

  const billRange = sortedBills.length > 0
    ? `#${sortedBills[0].billNo} to #${sortedBills[sortedBills.length - 1].billNo}`
    : 'None';

  return `📑 *${compName} — ${monthName.toUpperCase()} AUDITOR BOOK*

Vanakkam Boss! Month-end all bills single consolidated PDF file ready aayiduchu!

📊 *Executive Tax & Turnover Summary:*
• *Billing Month:* ${monthName} (${monthKey})
• *Total Invoices:* ${sortedBills.length} Bills (${billRange})
• *Gross Coolie Charges (Subtotal):* ₹${totalSub.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *CGST Output (2.5%):* ₹${totalCgst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *SGST Output (2.5%):* ₹${totalSgst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *Total GST (5.0%):* ₹${totalGst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *NET INVOICED TURNOVER:* ₹${totalNet.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *Amount Cleared:* ₹${totalPaid.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
• *Outstanding Due:* ₹${totalPending.toLocaleString('en-IN', { minimumFractionDigits: 2 })}

🏢 *Top Customer Billing:*
${topCustomers}

☁ *Google Drive Vault:* ${driveUrl ? `[View in Drive](${driveUrl})` : 'Backed up in Month Folder'}
📁 *File Content:* Sales Register Index + All sequentially signed GST Tax Invoices.

Boss, intha single PDF-ah apdiye unga auditor-ku forward pannidalam! 🚀`;
}

/**
 * Sends a PDF buffer as a document to Telegram using native Node fetch
 */
async function sendAuditorPdfToTelegram({
  pdfBuffer,
  fileName,
  caption,
  botToken = '8738700204:AAG3nMuf4R9vXHxeijk7BNMjj7w1Lkg6Ptg',
  chatId = '6233907249'
}) {
  try {
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', caption || '📑 Consolidated Monthly Auditor Invoices Book');
    formData.append('parse_mode', 'Markdown');
    formData.append('document', new Blob([pdfBuffer], { type: 'application/pdf' }), fileName);

    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      body: formData
    });

    const data = await res.json();
    if (!data.ok) {
      console.error('Telegram sendDocument failed:', data);
      return { success: false, error: data.description || 'Telegram API returned not ok' };
    }
    return { success: true, messageId: data.result?.message_id };
  } catch (err) {
    console.error('sendAuditorPdfToTelegram error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Uploads (or updates) the consolidated Auditor Book PDF to Google Drive in the monthly folder
 */
async function uploadAuditorBookToVaults({ drive, vaultFolders, monthKey, pdfBuffer, fileName, getOrCreateMonthFolder }) {
  const { Readable } = require('stream');
  const monthName = getMonthLabel(monthKey);
  const monthFolderName = `${monthKey} (${monthName})`;
  const results = [];
  const errors = [];

  for (const parentFolderId of vaultFolders) {
    try {
      const targetFolderId = await getOrCreateMonthFolder(drive, parentFolderId, monthFolderName);

      // Search for existing auditor book in month folder
      let existingFileId = null;
      let existingWebViewLink = null;
      try {
        const q = `'${targetFolderId}' in parents and trashed=false and mimeType='application/pdf' and name contains 'Auditor_Book'`;
        const res = await drive.files.list({ q, fields: 'files(id, name, webViewLink)' });
        if (res.data.files && res.data.files.length > 0) {
          existingFileId = res.data.files[0].id;
          existingWebViewLink = res.data.files[0].webViewLink;
        }
      } catch (searchErr) {
        console.warn('Search existing auditor book error:', searchErr.message);
      }

      const media = { mimeType: 'application/pdf', body: Readable.from(pdfBuffer) };
      let driveRes;
      let updated = false;

      if (existingFileId) {
        driveRes = await drive.files.update({
          fileId: existingFileId,
          media,
          fields: 'id, webViewLink, name'
        });
        updated = true;
      } else {
        driveRes = await drive.files.create({
          requestBody: { name: fileName, mimeType: 'application/pdf', parents: [targetFolderId] },
          media,
          fields: 'id, webViewLink, name'
        });
      }

      const fileId = driveRes.data.id;
      const webViewLink = driveRes.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
      results.push({
        folderId: parentFolderId,
        targetFolderId,
        monthFolderName,
        fileId,
        webViewLink,
        updated
      });
    } catch (folderErr) {
      console.error(`Error uploading auditor book to ${parentFolderId}:`, folderErr.message);
      errors.push(`${parentFolderId}: ${folderErr.message}`);
    }
  }

  const primary = results.find(r => r.folderId === vaultFolders[0]) || results[0];
  return {
    primaryUrl: primary ? primary.webViewLink : null,
    primaryFileId: primary ? primary.fileId : null,
    monthFolderName,
    results,
    errors
  };
}

module.exports = {
  getMonthLabel,
  renderSingleBillWrap,
  generateAuditorBookHTML,
  buildAuditorTelegramCaption,
  sendAuditorPdfToTelegram,
  uploadAuditorBookToVaults
};

// ── STANDALONE CLI RUNNER ─────────────────────────────────────────────────────
if (require.main === module) {
  (async () => {
    try {
      const fs = require('fs');
      const path = require('path');
      const puppeteer = require('puppeteer');

      const args = process.argv.slice(2);
      let targetMonth = args.find(a => /^\d{4}-\d{2}$/.test(a));
      if (!targetMonth) {
        const now = new Date();
        targetMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      }

      const shouldTelegram = args.includes('--telegram') || args.includes('-t');
      const shouldSaveLocal = !args.includes('--no-local');

      const dataPath = path.join(process.env.APPDATA, 'sgc-billing', 'sgc-billing-data.json');
      if (!fs.existsSync(dataPath)) {
        console.error(JSON.stringify({ success: false, error: 'Data file not found: ' + dataPath }));
        process.exit(1);
      }

      const raw = fs.readFileSync(dataPath, 'utf8');
      const storeData = JSON.parse(raw);
      const bills = storeData['sgc-bills'] || [];
      const company = storeData['sgc-company-profile'] || {};

      const monthBills = bills
        .filter(b => b.date && b.date.startsWith(targetMonth))
        .sort((a, b) => (Number(a.billNo) || 0) - (Number(b.billNo) || 0));

      if (monthBills.length === 0) {
        console.log(JSON.stringify({ success: false, error: `No bills found for ${targetMonth}` }));
        process.exit(0);
      }

      const monthName = getMonthLabel(targetMonth);
      const safeMonthName = monthName.replace(/[^a-zA-Z0-9]/g, '_');
      const fileName = `SGC_Auditor_Book_${targetMonth}_${safeMonthName}.pdf`;
      const monthFolderName = `${targetMonth} (${monthName})`;

      // 1. Generate consolidated HTML
      const fullHtml = generateAuditorBookHTML(targetMonth, monthBills, company);

      // 2. Render PDF via Puppeteer
      const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
      const page = await browser.newPage();
      await page.setContent(fullHtml, { waitUntil: 'networkidle0' });
      const pdfBuffer = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '8mm', bottom: '8mm', left: '8mm', right: '8mm' }
      });
      await browser.close();

      // 3. Save locally
      let savedPath = null;
      if (shouldSaveLocal) {
        const docsBase = path.join(process.env.USERPROFILE || 'C:\\Users\\mukil', 'OneDrive', 'Documents', 'SGC Bills', monthFolderName);
        const fallbackDocs = path.join(process.env.USERPROFILE || 'C:\\Users\\mukil', 'Documents', 'SGC Bills', monthFolderName);
        const targetDir = fs.existsSync(path.dirname(docsBase)) ? docsBase : fallbackDocs;
        if (!fs.existsSync(targetDir)) {
          try { fs.mkdirSync(targetDir, { recursive: true }); } catch (_) {}
        }
        savedPath = path.join(targetDir, fileName);
        fs.writeFileSync(savedPath, pdfBuffer);

        // Also mirror to jarvis reports
        const repDir = path.join(process.env.USERPROFILE || 'C:\\Users\\mukil', 'jarvis-core', 'storage', 'reports');
        if (!fs.existsSync(repDir)) {
          try { fs.mkdirSync(repDir, { recursive: true }); } catch (_) {}
        }
        fs.writeFileSync(path.join(repDir, fileName), pdfBuffer);
      }

      // 4. Send to Telegram
      let telegramResult = null;
      if (shouldTelegram) {
        const caption = buildAuditorTelegramCaption({
          monthKey: targetMonth,
          bills: monthBills,
          company,
          driveUrl: null
        });
        telegramResult = await sendAuditorPdfToTelegram({
          pdfBuffer,
          fileName,
          caption
        });
      }

      console.log(JSON.stringify({
        success: true,
        monthKey: targetMonth,
        monthName,
        totalBills: monthBills.length,
        fileName,
        filePath: savedPath,
        fileSize: pdfBuffer.length,
        telegramSent: telegramResult ? telegramResult.success : false,
        telegramMessageId: telegramResult ? telegramResult.messageId : null
      }, null, 2));
    } catch (err) {
      console.error(JSON.stringify({ success: false, error: err.message }));
      process.exit(1);
    }
  })();
}
