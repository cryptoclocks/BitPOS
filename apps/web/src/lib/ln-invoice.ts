// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Customer-side Lightning invoice helpers. The server decides payment; this only displays it.
export interface LnInvoiceView {
  id:string;paymentHash:string;bolt11:string;amountSat:string;status:'PENDING'|'PAID'|'LATE_PAID'|'EXPIRED';expiresAt:string;paidAt:string|null;
  fiat:{currency:'THB'|'USD'|'USDG';decimals:number;totalMinor:string};rate:{currency:'THB'|'USD';minor2PerBtc:string;observedAt:string;sources:unknown};
}
export interface LnState {available:boolean;invoice:LnInvoiceView|null;}

const STATUSES=new Set(['PENDING','PAID','LATE_PAID','EXPIRED']);
export function decodeLnState(value:unknown):LnState{
  if(!value||typeof value!=='object')throw Error('Lightning status unavailable');
  const v=value as Record<string,unknown>;if(typeof v.available!=='boolean')throw Error('Lightning status unavailable');
  if(v.invoice===null||v.invoice===undefined)return {available:v.available,invoice:null};
  const i=v.invoice as LnInvoiceView;
  if(typeof i.bolt11!=='string'||!/^ln(bc|tb|bcrt)[0-9a-z]+$/.test(i.bolt11)||!/^[1-9][0-9]*$/.test(i.amountSat)||!STATUSES.has(i.status)||Number.isNaN(Date.parse(i.expiresAt)))throw Error('Lightning invoice unavailable');
  return {available:v.available,invoice:i};
}

/** Integer-only display of a fiat minor amount. */
export function fiatText(currency:string,decimals:number,minor:string){
  const digits=minor.padStart(decimals+1,'0'),whole=decimals?digits.slice(0,-decimals):digits,frac=decimals?digits.slice(-decimals):'';
  const shown=frac.replace(/0+$/,'').padEnd(Math.min(2,decimals),'0');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')}${shown?'.'+shown:''} ${currency==='USDG'?'USD':currency}`;
}
export function satsText(sats:string){return sats.replace(/\B(?=(\d{3})+(?!\d))/g,',');}

const keyName=(access:string)=>'bitpos.ln.idempotency.'+access;
/** One idempotency key per bill and invoice round, so reloads return the same invoice. */
export function invoiceKey(access:string,fresh=false){
  try{let k=fresh?null:sessionStorage.getItem(keyName(access));if(!k){k=crypto.randomUUID();sessionStorage.setItem(keyName(access),k);}return k;}
  catch{return crypto.randomUUID();}
}
