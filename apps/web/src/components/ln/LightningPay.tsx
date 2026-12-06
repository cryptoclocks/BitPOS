// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Pay a bill with a Lightning invoice. "Paid" is shown only after the server has
// verified the invoice with LNbits; the wallet or this page never decides it.
import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api, errorMessage } from '../../lib/api';
import { decodeLnState, fiatText, invoiceKey, satsText, type LnInvoiceView, type LnState } from '../../lib/ln-invoice';
import '../../styles/ln.css';

export default function LightningPay({ accessToken, language, final, orderVersion, onPaid, autoStart = false }: { accessToken: string; language: 'th' | 'en'; final: boolean; orderVersion: number; onPaid?: (invoice: LnInvoiceView | null) => void; autoStart?: boolean }) {
  const text = (th: string, en: string) => language === 'th' ? th : en;
  const [state, setState] = useState<LnState>();
  const [qr, setQr] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  const path = `/pay/${encodeURIComponent(accessToken)}/ln`;
  const reading = useRef(false);

  const refresh = async () => {
    if (reading.current) return; reading.current = true;
    try { setState(decodeLnState(await api<unknown>(path))); setError(''); }
    catch (e) { setError(errorMessage(e)); }
    finally { reading.current = false; }
  };
  useEffect(() => { void refresh(); }, [accessToken, orderVersion]);
  const invoice = state?.invoice ?? null;
  const pending = invoice?.status === 'PENDING';
  const settled = invoice && (invoice.status === 'PAID' || invoice.status === 'LATE_PAID') ? invoice : null;
  useEffect(() => { onPaid?.(settled); }, [settled?.id, settled?.status]);
  // The order stream can flip to PAID before this panel's next read; refresh once when the bill closes.
  useEffect(() => { if (final && !settled) void refresh(); }, [final]);
  useEffect(() => {
    if (!pending) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => void refresh(), 2500);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [pending, invoice?.id]);
  useEffect(() => {
    if (!invoice || !pending) { setQr(''); return; }
    // Upper-case BOLT11 encodes in the compact alphanumeric QR mode.
    void QRCode.toDataURL('LIGHTNING:' + invoice.bolt11.toUpperCase(), { errorCorrectionLevel: 'M', margin: 1, width: 320 }).then(setQr).catch(() => setQr(''));
  }, [invoice?.bolt11, pending]);

  const create = (fresh: boolean) => {
    if (busy) return; setBusy(true); setError('');
    void api<{ invoice: unknown }>(`${path}/invoice`, { idempotencyKey: invoiceKey(accessToken, fresh) })
      .then(() => refresh())
      .catch(e => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };
  // Default rail: request the invoice once as soon as the bill is payable. Same idempotency key as the button, so a reload reuses it.
  const started = useRef(false);
  useEffect(() => { if (autoStart && !started.current && state?.available && !state.invoice && !final) { started.current = true; create(false); } }, [autoStart, state?.available, state?.invoice, final]);
  const copy = () => { if (!invoice) return; void navigator.clipboard?.writeText(invoice.bolt11).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined); };

  if (!state?.available && !invoice) return null;
  const paidInvoice = invoice && (invoice.status === 'PAID' || invoice.status === 'LATE_PAID') ? invoice : null;
  if (final && !paidInvoice) return null;
  const left = invoice ? Math.max(0, Math.floor((Date.parse(invoice.expiresAt) - now) / 1000)) : 0;
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

  return <section className="ln-pay" aria-label={text('ชำระด้วย Lightning', 'Pay with Lightning')}>
    <div className="ln-pay-head"><span className="ln-bolt" aria-hidden="true">⚡</span><div><strong>{text('จ่ายด้วยบิตคอยน์ (Lightning)', 'Pay with bitcoin (Lightning)')}</strong><small>{text('สแกนด้วยกระเป๋า Lightning เช่น Wallet of Satoshi, Phoenix, Blink', 'Scan with any Lightning wallet, e.g. Wallet of Satoshi, Phoenix, Blink')}</small></div></div>
    {paidInvoice && <div className={`ln-pay-paid ${paidInvoice.status === 'LATE_PAID' ? 'is-late' : ''}`} role="status">
      <strong>{paidInvoice.status === 'PAID' ? text('ได้รับเงินแล้ว', 'Payment received') : text('ได้รับเงินหลังบิลปิด ร้านจะตรวจสอบให้', 'Paid after the bill closed; the cafe will review it')}</strong>
      <span>⚡ {satsText(paidInvoice.amountSat)} sats · {fiatText(paidInvoice.fiat.currency, paidInvoice.fiat.decimals, paidInvoice.fiat.totalMinor)}</span>
    </div>}
    {!paidInvoice && !invoice && <button className="checkout-primary ln-pay-start" disabled={busy || final} onClick={() => create(false)}>{busy ? text('กำลังสร้าง invoice…', 'Creating invoice…') : text('สร้าง QR Lightning', 'Show Lightning QR')}</button>}
    {pending && invoice && <div className="ln-pay-invoice">
      {qr ? <a href={`lightning:${invoice.bolt11}`} className="ln-pay-qr" aria-label={text('เปิดในกระเป๋า Lightning', 'Open in Lightning wallet')}><img src={qr} alt={text('QR invoice Lightning', 'Lightning invoice QR')} width="320" height="320" /></a> : <div className="ln-pay-qr is-loading" role="status">{text('กำลังสร้าง QR…', 'Drawing QR…')}</div>}
      <p className="ln-pay-amount"><strong>{satsText(invoice.amountSat)} sats</strong><span>= {fiatText(invoice.fiat.currency, invoice.fiat.decimals, invoice.fiat.totalMinor)}</span></p>
      <p className="ln-pay-rate">{text('เรท', 'Rate')} 1 BTC = {fiatText(invoice.rate.currency, 2, invoice.rate.minor2PerBtc)} · {text('ล็อกราคาไว้', 'locked')} <time dateTime={invoice.rate.observedAt}>{new Date(invoice.rate.observedAt).toLocaleTimeString(language === 'th' ? 'th-TH' : 'en-GB')}</time></p>
      <p className={`ln-pay-timer ${left < 60 ? 'is-low' : ''}`} role="timer">{left > 0 ? text(`หมดอายุใน ${clock}`, `Expires in ${clock}`) : text('invoice หมดอายุแล้ว กำลังตรวจสอบ…', 'Invoice expired, checking…')}</p>
      <div className="ln-pay-actions"><a className="button secondary" href={`lightning:${invoice.bolt11}`}>{text('เปิดกระเป๋า', 'Open wallet')}</a><button className="secondary" onClick={copy}>{copied ? text('คัดลอกแล้ว', 'Copied') : text('คัดลอก invoice', 'Copy invoice')}</button></div>
      <p className="ln-pay-wait" role="status" aria-live="polite">{text('รอการชำระ… หน้านี้จะเปลี่ยนเองเมื่อเซิร์ฟเวอร์ยืนยันแล้ว', 'Waiting for payment… this page updates once the server verifies it.')}</p>
    </div>}
    {invoice?.status === 'EXPIRED' && !final && <div className="ln-pay-expired"><p>{text('invoice หมดอายุโดยไม่มีการชำระ', 'The invoice expired unpaid.')}</p><button className="checkout-primary" disabled={busy} onClick={() => create(true)}>{text('สร้าง invoice ใหม่ (คิดเรทใหม่)', 'New invoice (new rate)')}</button></div>}
    {error && <p className="error" role="alert">{error}</p>}
    <p className="ln-pay-note">{text('ระบบตรวจยอด sats กระเป๋าปลายทาง และรหัสออร์เดอร์กับโหนด Lightning ของร้านก่อนยืนยัน การกดจ่ายในแอปไม่ถือเป็นหลักฐาน', 'The server checks the sats amount, destination wallet and order with the cafe\'s Lightning node before confirming. A wallet "sent" screen is not proof.')}</p>
  </section>;
}
