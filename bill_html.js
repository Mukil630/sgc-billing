function fmt(n) { return Number(n || 0).toFixed(2); }

function fmtDate(iso) {
  if (!iso) return '';
  const str = String(iso).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return str;
}

function numWords(n) {
  const a = ['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
  const b = ['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
  n = Math.round(n);
  if (n === 0) return 'Zero';
  if (n < 20)  return a[n];
  if (n < 100) return b[Math.floor(n/10)] + (n%10 ? ' '+a[n%10] : '');
  if (n < 1000) return a[Math.floor(n/100)]+' Hundred'+(n%100 ? ' '+numWords(n%100) : '');
  if (n < 100000) return numWords(Math.floor(n/1000))+' Thousand'+(n%1000 ? ' '+numWords(n%1000) : '');
  if (n < 10000000) return numWords(Math.floor(n/100000))+' Lakh'+(n%100000 ? ' '+numWords(n%100000) : '');
  return numWords(Math.floor(n/10000000))+' Crore'+(n%10000000 ? ' '+numWords(n%10000000) : '');
}

function getEffective(items, idx, field) {
  for (let i = idx; i >= 0; i--) {
    if ((items[i][field] || '').toString().trim() !== '') return items[i][field];
  }
  return '';
}

function calcBillTotals(items) {
  const subPaise = (items || []).reduce((s, i) => s + Math.round((parseFloat(i.amount) || 0) * 100), 0);
  const sub = subPaise / 100;
  const cgstPaise = Math.round((subPaise * 25) / 1000);
  const sgstPaise = Math.round((subPaise * 25) / 1000);
  const cgst = cgstPaise / 100;
  const sgst = sgstPaise / 100;
  const rawNetPaise = subPaise + cgstPaise + sgstPaise;
  const rawNet = rawNetPaise / 100;
  const net = Math.floor(rawNetPaise / 100);
  const roundedPaise = (net * 100) - rawNetPaise;
  const rounded = roundedPaise === 0 ? 0 : roundedPaise / 100;
  return { sub, cgst, sgst, rawNet, net, rounded };
}

function getBillFinancials(bill) {
  const net = Number(bill.netAmount || 0);
  let totalPaid = 0;
  if (bill.payments && Array.isArray(bill.payments) && bill.payments.length > 0) {
    totalPaid = bill.payments.reduce((s, p) => s + Number(p.amount || 0), 0);
  } else if (bill.status === 'paid') {
    totalPaid = net;
  }
  const balance = Math.max(0, net - totalPaid);
  let computedStatus = 'pending';
  if (totalPaid >= net && net > 0) computedStatus = 'paid';
  else if (totalPaid > 0) computedStatus = 'partial';
  return { totalPaid, balance, computedStatus };
}

const SIGNATURE_SVGS = {
  style1: `<svg viewBox="0 0 170 65" width="145" height="50" xmlns="http://www.w3.org/2000/svg" style="display:block;margin-left:auto">
    <path d="M 12 50 C 8 36, 10 18, 16 10 C 22 4, 28 20, 31 38 C 34 20, 42 6, 48 8 C 54 10, 52 30, 53 46" fill="none" stroke="#0f2b5c" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M 59 34 C 61 44, 70 46, 73 38 L 73 32 C 73 20, 83 14, 85 24 C 86 34, 76 38, 87 46" fill="none" stroke="#0f2b5c" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M 96 30 L 96 46" fill="none" stroke="#0f2b5c" stroke-width="2.2" stroke-linecap="round"/>
    <circle cx="96" cy="22" r="2.4" fill="#1e40af"/>
    <path d="M 105 8 C 103 24, 104 42, 107 46 C 112 50, 126 44, 136 32" fill="none" stroke="#0f2b5c" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M 6 56 C 50 48, 115 48, 164 42" fill="none" stroke="#0f2b5c" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M 148 38 L 165 42 L 152 48" fill="none" stroke="#1e40af" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`
};

function generateBillHTML(bill, company) {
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

  const resolved = (bill.items || []).map((it, idx) => ({
    ...it,
    _delNo: getEffective(bill.items, idx, 'delNo'),
    _poNo:  getEffective(bill.items, idx, 'poNo'),
  }));
  const { sub, cgst, sgst, rawNet, net, rounded } = calcBillTotals(resolved);
  const ROWS   = 18;

  const rowsHTML = resolved.map((it, i) => `
    <tr style="background:${i % 2 === 0 ? '#fff' : '#f0f5ff'}">
      <td style="border:1px solid #bbd;padding:5px 3px;text-align:center">${i+1}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it._delNo||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it._poNo||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:left">${it.variety||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it.count||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it.kattu||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it.kazhi||''}</td>
      <td style="border:1px solid #bbd;padding:5px 4px;text-align:center">${it.rate||''}</td>
      <td style="border:1px solid #bbd;padding:5px 6px;text-align:right;font-weight:bold">${fmt(it.amount)}</td>
    </tr>`).join('');

  const emptyRows = Array.from({ length: Math.max(0, ROWS - resolved.length) })
    .map(() => `<tr>${Array(9).fill('<td style="border:1px solid #bbd;height:22px">&nbsp;</td>').join('')}</tr>`)
    .join('');

  const fin = getBillFinancials(bill);
  let paidLine = '';
  if (fin.computedStatus === 'paid') {
    paidLine = `<div style="font-size:11px;color:#1a6b2a;margin-top:6px;font-weight:bold">✓ PAID IN FULL — ${bill.paidDate||'Completed'} | Ref: ${bill.receiptNo||'Received'}</div>`;
  } else if (fin.computedStatus === 'partial') {
    paidLine = `<div style="font-size:11px;color:#c05621;margin-top:6px;font-weight:bold">● PARTIALLY PAID: ₹${fin.totalPaid.toFixed(2)} | Balance Due: ₹${fin.balance.toFixed(2)}</div>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Bill #${bill.billNo} — ${bill.customer||'Customer'}</title>
<style>
  * { box-sizing:border-box; margin:0; padding:0; }
  body { font-family:'Times New Roman',serif; font-size:12px; background:#fff; color:#000; }
  @media print { body { margin:0; } }
  .bill-wrap { width:750px; margin:10px auto; border:2px solid #1a3a6b; }
</style>
</head>
<body>
<div class="bill-wrap">
  <table style="width:100%;border-collapse:collapse"><tbody><tr>
    <td style="padding:10px 14px;vertical-align:top;width:62%">
      <div style="font-size:22px;font-weight:bold;letter-spacing:1px;color:#1a3a6b">${comp.name}</div>
      <div style="font-size:11.5px;margin-top:3px">${comp.address}</div>
      <div style="font-size:11.5px">${comp.contact}</div>
      <div style="font-size:11.5px;margin-top:2px"><b>GSTIN : ${comp.gstin}</b>&nbsp;&nbsp;<b>HSN / SAC : ${comp.hsn}</b></div>
    </td>
    <td style="padding:10px 14px;vertical-align:top;text-align:center;border-left:2px solid #1a3a6b">
      <div style="background:#1a3a6b;color:#fff;font-weight:bold;font-size:12px;letter-spacing:2px;padding:5px 8px;margin-bottom:8px">GST TAX INVOICE</div>
      <table style="width:100%;border-collapse:collapse;font-size:12px"><tbody>
        <tr><td style="text-align:left;padding:4px 6px;font-weight:bold">Bill No. :</td><td style="text-align:right;padding:4px 6px;font-weight:bold;font-size:16px">${bill.billNo}</td></tr>
        <tr><td style="text-align:left;padding:4px 6px;font-weight:bold;border-top:1px solid #ccc">Date :</td><td style="text-align:right;padding:4px 6px;border-top:1px solid #ccc">${fmtDate(bill.date)}</td></tr>
      </tbody></table>
    </td>
  </tr></tbody></table>
  <div style="text-align:center;background:#1a3a6b;color:#fff;font-weight:bold;letter-spacing:3px;font-size:12px;padding:5px;border-top:2px solid #1a3a6b;border-bottom:2px solid #1a3a6b">${comp.title}</div>
  <div style="padding:8px 14px;border-bottom:1px solid #1a3a6b">
    <div style="display:flex;align-items:baseline;gap:4px">
      <span style="font-weight:bold">M/s.</span>
      <span style="flex:1;border-bottom:1px solid #999;padding-left:4px">${bill.customer||''}</span>
    </div>
    <div style="margin-top:6px;display:flex;align-items:baseline;gap:4px">
      <span style="font-weight:bold">Party GST</span>
      <span style="flex:1;border-bottom:1px solid #999;padding-left:4px">${bill.partyGst||''}</span>
    </div>
  </div>
  <table style="width:100%;border-collapse:collapse;font-size:11.5px">
    <thead><tr style="background:#1a3a6b;color:#fff">
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:5%">Sl.No</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:9%">Del. No.</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:9%">PO.No.</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:24%">Variety</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:8%">Count</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:8%">Kattu</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:8%">Kazhi</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:10%">Rate</th>
      <th style="border:1px solid rgba(255,255,255,0.3);padding:6px 4px;text-align:center;width:13%">Amount</th>
    </tr></thead>
    <tbody>${rowsHTML}${emptyRows}</tbody>
  </table>
  <table style="width:100%;border-collapse:collapse;border-top:2px solid #1a3a6b"><tbody><tr>
    <td style="padding:10px 14px;vertical-align:top;width:55%;border-right:2px solid #1a3a6b">
      <div style="font-size:12px;margin-bottom:6px"><b>Rupees</b> ${numWords(net)} Only</div>
      ${paidLine}
      <div style="margin-top:10px;font-size:11px">
        <b>Bank Details :</b><br/><b>${comp.bankName}</b><br/>
        A/c No. : ${comp.accountNo}<br/>IFSC : ${comp.ifsc}
      </div>
    </td>
    <td style="padding:0;vertical-align:top">
      <table style="width:100%;border-collapse:collapse;font-size:12px"><tbody>
        <tr><td style="border:1px solid #bbd;padding:6px 10px">TOTAL</td><td style="border:1px solid #bbd;padding:6px 10px;text-align:right">${fmt(sub)}</td></tr>
        <tr><td style="border:1px solid #bbd;padding:6px 10px">CGST 2.50 %</td><td style="border:1px solid #bbd;padding:6px 10px;text-align:right">${fmt(cgst)}</td></tr>
        <tr><td style="border:1px solid #bbd;padding:6px 10px">SGST 2.50 %</td><td style="border:1px solid #bbd;padding:6px 10px;text-align:right">${fmt(sgst)}</td></tr>
        <tr><td style="border:1px solid #bbd;padding:6px 10px">ROUNDED OFF</td><td style="border:1px solid #bbd;padding:6px 10px;text-align:right">${fmt(rounded)}</td></tr>
        <tr style="background:#1a3a6b;color:#fff;font-weight:bold;font-size:14px">
          <td style="padding:8px 10px">NET AMOUNT</td>
          <td style="padding:8px 10px;text-align:right">₹ ${fmt(net)}</td>
        </tr>
      </tbody></table>
      <div style="padding:16px 10px 8px;text-align:right">
        ${comp.signatureImage ? `
          <img src="${comp.signatureImage}" style="max-height:48px;max-width:140px;display:block;margin-left:auto;object-fit:contain" alt="Authorised Signature" />
        ` : (comp.signatureStyle && SIGNATURE_SVGS[comp.signatureStyle] ? SIGNATURE_SVGS[comp.signatureStyle] : SIGNATURE_SVGS.style1)}
        <div style="font-size:10px;font-weight:bold;margin-top:4px">For ${comp.name}</div>
      </div>
    </td>
  </tr></tbody></table>
</div>
</body>
</html>`;
}

module.exports = {
  fmt,
  fmtDate,
  numWords,
  getEffective,
  calcBillTotals,
  getBillFinancials,
  generateBillHTML
};
