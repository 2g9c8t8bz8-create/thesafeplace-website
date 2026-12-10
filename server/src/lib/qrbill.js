// Swiss QR-bill (Swiss Payment Standards, QR-bill implementation guidelines v2.3, version 0200).
import qrcode from 'qrcode-generator';
import { escapeHtml, chfPlain } from './util.js';
import { formatIban } from './settings.js';

// The QR-bill uses UTF-8 encoding
qrcode.stringToBytes = (s) => Array.from(new TextEncoder().encode(s));

export function isQrIban(iban) {
  const iid = Number(iban.slice(4, 9));
  return /^(CH|LI)/.test(iban) && iid >= 30000 && iid <= 31999;
}

/** ISO 11649 structured creditor reference ("RF…"), usable with a normal IBAN. */
export function creditorReference(body) {
  const clean = body.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 21);
  const digits = (clean + 'RF00').replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return 'RF' + String(98 - rem).padStart(2, '0') + clean;
}

export function isValidCreditorReference(ref) {
  const r = ref.replace(/\s/g, '').toUpperCase();
  if (!/^RF\d{2}[A-Z0-9]{1,21}$/.test(r)) return false;
  const digits = (r.slice(4) + r.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
}

/** 27-digit QR reference (only for QR-IBANs), modulo 10 recursive check digit. */
export function qrReference(numericBody) {
  const body = String(numericBody).replace(/\D/g, '').padStart(26, '0').slice(-26);
  const table = [0, 9, 4, 6, 8, 2, 7, 1, 3, 5];
  let carry = 0;
  for (const ch of body) carry = table[(carry + Number(ch)) % 10];
  return body + ((10 - carry) % 10);
}

export function formatReference(ref) {
  if (/^\d{27}$/.test(ref)) return ref.slice(0, 2) + ' ' + ref.slice(2).replace(/(.{5})/g, '$1 ').trim();
  return ref.replace(/(.{4})/g, '$1 ').trim();
}

export function bankDetailsComplete(s) {
  return Boolean(s.bank_iban && s.bank_account_holder && s.creditor_postcode && s.creditor_town);
}

/** Reference to print on the bill for this IBAN. */
export function referenceFor(settings, booking) {
  if (isQrIban(settings.bank_iban || '')) return { type: 'QRR', ref: qrReference(String(booking.id).padStart(8, '0')) };
  return { type: 'SCOR', ref: booking.payment_reference };
}

export function qrPayload(settings, booking, message) {
  const { type, ref } = referenceFor(settings, booking);
  const lines = [
    'SPC', '0200', '1',
    settings.bank_iban,
    'S', settings.bank_account_holder.slice(0, 70), (settings.creditor_street || '').slice(0, 70), (settings.creditor_building || '').slice(0, 16),
    settings.creditor_postcode.slice(0, 16), settings.creditor_town.slice(0, 35), (settings.creditor_country || 'CH').slice(0, 2),
    '', '', '', '', '', '', '',           // ultimate creditor (reserved)
    chfPlain(booking.total_cents), 'CHF',
    '', '', '', '', '', '', '',           // debtor left blank (filled in by the payer's bank app)
    type, ref,
    (message || '').slice(0, 140),
    'EPD',
  ];
  return lines.join('\r\n');
}

/** QR code as SVG (46 × 46 mm) with the Swiss cross in the middle. */
export function qrSvg(payload, sizeMm = 46) {
  const qr = qrcode(0, 'M');
  qr.addData(payload, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
  }
  const crossSize = (7 / sizeMm) * n; // 7 mm Swiss cross
  const o = (n - crossSize) / 2;
  const u = crossSize / 7; // 1 mm in module units
  const arm = 1.17 * u, len = 3.89 * u;
  const cx = n / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${sizeMm}mm" height="${sizeMm}mm" shape-rendering="crispEdges" role="img" aria-label="Swiss QR code">
<rect width="${n}" height="${n}" fill="#fff"/><path d="${path}" fill="#000"/>
<rect x="${o}" y="${o}" width="${crossSize}" height="${crossSize}" fill="#fff"/>
<rect x="${o + 0.5 * u}" y="${o + 0.5 * u}" width="${crossSize - u}" height="${crossSize - u}" fill="#000"/>
<rect x="${cx - arm / 2}" y="${cx - len / 2}" width="${arm}" height="${len}" fill="#fff"/>
<rect x="${cx - len / 2}" y="${cx - arm / 2}" width="${len}" height="${arm}" fill="#fff"/>
</svg>`;
}

/** The payment part + receipt (210 × 105 mm) as HTML. */
export function paymentSlipHtml(settings, booking, message) {
  const payload = qrPayload(settings, booking, message);
  const { ref } = referenceFor(settings, booking);
  const creditorLines = [
    formatIban(settings.bank_iban),
    settings.bank_account_holder,
    [settings.creditor_street, settings.creditor_building].filter(Boolean).join(' '),
    `${settings.creditor_postcode} ${settings.creditor_town}`,
  ].filter(Boolean).map(escapeHtml).join('<br>');
  const amount = chfPlain(booking.total_cents).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const blankBox = (w, h) => `<svg width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}" class="box"><path d="M0 3V0h3M${w - 3} 0h3v3M${w} ${h - 3}v3h-3M3 ${h}H0v-3" fill="none" stroke="#000" stroke-width=".3"/></svg>`;
  return `<div class="qr-slip">
  <div class="receipt">
    <h2>Receipt</h2>
    <h4>Account / Payable to</h4><p>${creditorLines}</p>
    <h4>Reference</h4><p>${escapeHtml(formatReference(ref))}</p>
    <h4>Payable by (name/address)</h4>${blankBox(52, 20)}
    <div class="amt"><div><h4>Currency</h4><p>CHF</p></div><div><h4>Amount</h4><p>${amount}</p></div></div>
    <p class="acc">Acceptance point</p>
  </div>
  <div class="payment">
    <div class="left">
      <h2>Payment part</h2>
      <div class="code">${qrSvg(payload)}</div>
      <div class="amt"><div><h4>Currency</h4><p>CHF</p></div><div><h4>Amount</h4><p>${amount}</p></div></div>
    </div>
    <div class="right">
      <h4>Account / Payable to</h4><p>${creditorLines}</p>
      <h4>Reference</h4><p>${escapeHtml(formatReference(ref))}</p>
      ${message ? `<h4>Additional information</h4><p>${escapeHtml(message)}</p>` : ''}
      <h4>Payable by (name/address)</h4>${blankBox(65, 25)}
    </div>
  </div>
</div>`;
}

export const QR_SLIP_CSS = `
.qr-slip{width:210mm;height:105mm;display:flex;font-family:Arial,Helvetica,sans-serif;color:#000;border-top:.2mm dashed #000;position:relative;background:#fff;box-sizing:border-box}
.qr-slip::before{content:"✂";position:absolute;top:-3.2mm;left:8mm;font-size:4mm;background:#fff}
.qr-slip h2{font-size:11pt;font-weight:bold;margin:0 0 3mm}
.qr-slip h4{font-size:6pt;font-weight:bold;margin:0 0 .5mm}
.qr-slip p{font-size:8pt;line-height:9pt;margin:0 0 2.5mm}
.qr-slip .receipt{width:62mm;padding:5mm;border-right:.2mm dashed #000;box-sizing:border-box;position:relative}
.qr-slip .payment{width:148mm;padding:5mm;display:flex;box-sizing:border-box}
.qr-slip .payment .left{width:51mm}
.qr-slip .payment .right{flex:1}
.qr-slip .payment h4{font-size:8pt}
.qr-slip .payment p{font-size:10pt;line-height:11pt}
.qr-slip .code{margin:0 0 5mm}
.qr-slip .amt{display:flex;gap:6mm}
.qr-slip .receipt .acc{position:absolute;right:5mm;bottom:8mm;font-size:6pt;font-weight:bold}
.qr-slip .box{display:block;margin-bottom:3mm}
`;
