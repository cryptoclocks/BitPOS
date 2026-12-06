// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Lightning payment rail: canonical server quote → BOLT11 invoice → verified settlement.
// No database lock is held across LNbits or price-feed IO.
import type pg from 'pg';
import {z} from 'zod';
import {liveOrder} from '../../../../packages/domain/src/index';
import {fail} from '../authority';
import {audit,tenant,pool} from '../db';
import {emitOrder} from '../orders';
import {selectedQuote} from '../payment-assets';
import {assertOnlinePaymentAuthorization} from '../online-acceptance-policy';
import type {OrderRow} from '../types';
import {invoiceMemo,rateCurrency,satsForFiat,type LnFiat} from './amount';
import {webhookToken,type LnConfig} from './config';
import {LnbitsError,verifyPaid,type LnbitsClient} from './lnbits';
import type {RateFeed} from './rates';

export interface LnDeps {config:LnConfig;lnbits:LnbitsClient;rates:RateFeed;now?:()=>number;}
export type Verifier='status_poll'|'webhook'|'worker';

export interface InvoiceRow {
 merchant_id:string;id:string;order_id:string;order_version:number;idempotency_key:string;wallet_id:string;payment_hash:string;bolt11:string;
 amount_sat:string;fiat_currency:LnFiat;fiat_decimals:number;fiat_total_minor:string;rate_fiat_minor_per_btc:string;rate_sources:unknown;
 rate_observed_at:Date;status:'PENDING'|'PAID'|'LATE_PAID'|'EXPIRED';expires_at:Date;created_at:Date;paid_at:Date|null;
}
export interface InvoiceView {
 id:string;paymentHash:string;bolt11:string;amountSat:string;status:InvoiceRow['status'];expiresAt:string;paidAt:string|null;
 fiat:{currency:LnFiat;decimals:number;totalMinor:string};rate:{currency:'THB'|'USD';minor2PerBtc:string;observedAt:string;sources:unknown};
}
export function invoiceView(r:InvoiceRow):InvoiceView{
 return {id:r.id,paymentHash:r.payment_hash,bolt11:r.bolt11,amountSat:String(r.amount_sat),status:r.status,expiresAt:new Date(r.expires_at).toISOString(),paidAt:r.paid_at?new Date(r.paid_at).toISOString():null,
  fiat:{currency:r.fiat_currency,decimals:Number(r.fiat_decimals),totalMinor:String(r.fiat_total_minor)},
  rate:{currency:rateCurrency(r.fiat_currency),minor2PerBtc:String(r.rate_fiat_minor_per_btc),observedAt:new Date(r.rate_observed_at).toISOString(),sources:r.rate_sources}};
}

const MIN_TTL_SEC=60,EXPIRY_MARGIN_SEC=10,REUSE_MIN_LEFT_MS=20_000,EXPIRE_GRACE_MS=30_000;
const issueInput=z.object({idempotencyKey:z.string().min(1).max(128)}).strict();

async function merchantWallet(db:pg.PoolClient,deps:LnDeps,merchant:string){
 const row=(await db.query<{wallet_id:string;enabled:boolean;max_invoice_sat:string}>('SELECT wallet_id,enabled,max_invoice_sat FROM ln_merchant_wallets WHERE merchant_id=$1',[merchant])).rows[0];
 const key=deps.config.walletKey(merchant);
 // The DB binding and the private key file must name the same wallet.
 if(!row?.enabled||!key||key.walletId!==row.wallet_id)return null;
 return {walletId:row.wallet_id,invoiceKey:key.invoiceKey,maxInvoiceSat:BigInt(row.max_invoice_sat)};
}

async function lockOrder(db:pg.PoolClient,access:string){
 const o=(await db.query<OrderRow>('SELECT * FROM orders WHERE access_token=$1 FOR UPDATE',[access])).rows[0];if(!o)fail('RESOURCE_NOT_FOUND',404);return o;
}
async function solanaInFlight(db:pg.PoolClient,o:OrderRow){
 return (await db.query("SELECT 1 FROM payment_attempts WHERE merchant_id=$1 AND order_id=$2 AND (status IN ('BUILDING','READY','SUBMITTING','SUBMITTED','CONFIRMED') OR (status<>'FINALIZED' AND (signature IS NOT NULL OR signed_base64 IS NOT NULL) AND failure_reconciled_at IS NULL))",[o.merchant_id,o.id])).rowCount!==0;
}
function payable(o:OrderRow,now:number){try{liveOrder(o,now);return true;}catch{return false;}}

/** Availability for the pay page: the merchant has an enabled, keyed wallet. */
export async function lnAvailability(db:pg.PoolClient,deps:LnDeps,merchant:string){return (await merchantWallet(db,deps,merchant))!==null;}

export async function currentInvoice(db:pg.PoolClient,merchant:string,orderId:string){
 return (await db.query<InvoiceRow>("SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 ORDER BY CASE status WHEN 'PAID' THEN 0 WHEN 'LATE_PAID' THEN 0 WHEN 'PENDING' THEN 1 ELSE 2 END,created_at DESC LIMIT 1",[merchant,orderId])).rows[0]??null;
}

/** Issue (or return) the order's Lightning invoice. Replays with the same key return the same invoice. */
export async function issueInvoice(deps:LnDeps,merchant:string,access:string,input:unknown):Promise<{invoice:InvoiceView;replayed:boolean}>{
 const data=issueInput.parse(input),now=deps.now??Date.now;
 // Phase 1: read the canonical quote under the order lock, then release it.
 const plan=await tenant(merchant,async db=>{
  const o=await lockOrder(db,access);
  const replay=(await db.query<InvoiceRow>('SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 AND idempotency_key=$3',[merchant,o.id,data.idempotencyKey])).rows[0];
  if(replay)return {replay};
  const paid=(await db.query<InvoiceRow>("SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 AND status IN ('PAID','LATE_PAID')",[merchant,o.id])).rows[0];
  if(paid)return {replay:paid};
  if(!payable(o,now()))fail('ORDER_NOT_PAYABLE');
  await assertOnlinePaymentAuthorization(db,o);
  if(await solanaInFlight(db,o))fail('PAYMENT_PENDING');
  const pending=(await db.query<InvoiceRow>("SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 AND status='PENDING'",[merchant,o.id])).rows[0];
  if(pending&&new Date(pending.expires_at).getTime()-now()>REUSE_MIN_LEFT_MS)return {replay:pending};
  if(pending)fail('PAYMENT_PENDING');// Let the worker confirm the old invoice expired unpaid first.
  const wallet=await merchantWallet(db,deps,merchant);if(!wallet)fail('CONFIGURATION_REQUIRED',503);
  const quote=await selectedQuote(db,o);
  const currency=String(quote.price_currency) as LnFiat;if(!['THB','USD','USDG'].includes(currency))fail('INVALID_CURRENCY',422);
  const decimals=Number(quote.price_decimals??(currency==='USDG'?6:2));
  const totalMinor=BigInt(String(quote.price_total_minor));
  const leftSec=Math.floor((new Date(o.quote_expires_at).getTime()-now())/1000)-EXPIRY_MARGIN_SEC;
  const ttl=Math.min(deps.config.invoiceTtlSec,leftSec);if(ttl<MIN_TTL_SEC)fail('QUOTE_EXPIRED');
  return {order:{id:o.id,version:o.version},wallet,currency,decimals,totalMinor,ttl};
 });
 if('replay' in plan&&plan.replay)return {invoice:invoiceView(plan.replay),replayed:true};
 const p=plan as Exclude<typeof plan,{replay:InvoiceRow}>;
 // Phase 2: price and create the invoice with no lock held.
 let rate;try{rate=await deps.rates.quote(rateCurrency(p.currency));}catch{fail('PAYMENT_UNAVAILABLE',503,{reason:'RATE_UNAVAILABLE'});}
 const sats=satsForFiat(p.totalMinor,p.decimals,rate.minor2PerBtc);
 if(sats>p.wallet.maxInvoiceSat)fail('PAYMENT_ASSET_UNAVAILABLE',422,{reason:'LN_INVOICE_LIMIT',maxSat:p.wallet.maxInvoiceSat.toString(),amountSat:sats.toString()});
 if(sats>BigInt(Number.MAX_SAFE_INTEGER))fail('INVALID_PRICE',422);
 const memo=invoiceMemo(p.order.id);
 let created;
 try{
  created=await deps.lnbits.createInvoice(p.wallet.invoiceKey,{amountSat:Number(sats),memo,expirySec:p.ttl,webhook:webhookUrl(deps.config,merchant)});
 }catch(error){if(error instanceof LnbitsError)fail(error.kind==='unreachable'?'PAYMENT_UNAVAILABLE':'PROVIDER_REJECTED',503);throw error;}
 const issuedAt=now();
 // Phase 3: bind it only if the order is still the same payable bill.
 return tenant(merchant,async db=>{
  const o=await lockOrder(db,access);
  const replay=(await db.query<InvoiceRow>('SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 AND idempotency_key=$3',[merchant,o.id,data.idempotencyKey])).rows[0];
  if(replay)return {invoice:invoiceView(replay),replayed:true};
  const winner=(await db.query<InvoiceRow>("SELECT * FROM ln_invoices WHERE merchant_id=$1 AND order_id=$2 AND status IN ('PENDING','PAID','LATE_PAID')",[merchant,o.id])).rows[0];
  if(winner)return {invoice:invoiceView(winner),replayed:true};// Ours is never stored, so it can never be paid into an order.
  if(o.id!==p.order.id||!payable(o,now()))fail('ORDER_NOT_PAYABLE');
  if(await solanaInFlight(db,o))fail('PAYMENT_PENDING');
  const row=(await db.query<InvoiceRow>(`INSERT INTO ln_invoices(merchant_id,order_id,order_version,idempotency_key,wallet_id,payment_hash,bolt11,amount_sat,fiat_currency,fiat_decimals,fiat_total_minor,rate_fiat_minor_per_btc,rate_sources,rate_observed_at,expires_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
   [merchant,o.id,o.version,data.idempotencyKey,p.wallet.walletId,created.paymentHash,created.bolt11,sats.toString(),p.currency,p.decimals,p.totalMinor.toString(),rate.minor2PerBtc.toString(),JSON.stringify(rate.sources),rate.observedAt,new Date(issuedAt+p.ttl*1000)])).rows[0];
  await audit(db,merchant,'ln-rail','ln.invoice.issued',row.id);
  return {invoice:invoiceView(row),replayed:false};
 });
}

/**
 * Apply a verified payment exactly once. Mirrors the Solana settlement effects:
 * on time → stock consumed, order PAID; late (expired/closed/already paid) → RECOVERY
 * for staff follow-up, reservation released but stock untouched.
 */
export async function settleInvoice(db:pg.PoolClient,merchant:string,invoiceId:string,via:Verifier,verifiedAmountMsat:bigint){
 const inv0=(await db.query<InvoiceRow>('SELECT * FROM ln_invoices WHERE merchant_id=$1 AND id=$2',[merchant,invoiceId])).rows[0];if(!inv0)fail('RESOURCE_NOT_FOUND',404);
 // Same lock order as the Solana path: order first, then payment evidence.
 const o=(await db.query<OrderRow>('SELECT * FROM orders WHERE merchant_id=$1 AND id=$2 FOR UPDATE',[merchant,inv0.order_id])).rows[0];if(!o)fail('RESOURCE_NOT_FOUND',404);
 const inv=(await db.query<InvoiceRow>('SELECT * FROM ln_invoices WHERE merchant_id=$1 AND id=$2 FOR UPDATE',[merchant,invoiceId])).rows[0];
 if((await db.query('SELECT 1 FROM ln_payments WHERE merchant_id=$1 AND invoice_id=$2',[merchant,invoiceId])).rowCount)return {settled:false,order:o};
 if(verifiedAmountMsat!==BigInt(inv.amount_sat)*1000n)throw Error('LN amount mismatch');
 const accepted=(await db.query<{ended:boolean}>('SELECT bitpos.online_acceptance_ended($1,$2) AS ended',[merchant,o.id])).rows[0]?.ended===true;
 const late=o.reservation_released||!['AWAITING_WALLET','AWAITING_PAYMENT','CONFIRMING'].includes(o.status)||accepted;
 if(!o.reservation_released){
  await db.query('SELECT p.id FROM products p JOIN order_items i ON i.merchant_id=p.merchant_id AND i.product_id=p.id WHERE p.merchant_id=$1 AND i.order_id=$2 ORDER BY p.id FOR UPDATE OF p',[merchant,o.id]);
  await db.query('UPDATE products p SET stock=p.stock-CASE WHEN $3 THEN 0 ELSE i.qty END,reserved=p.reserved-i.qty FROM order_items i WHERE p.merchant_id=$1 AND i.merchant_id=$1 AND i.order_id=$2 AND p.id=i.product_id',[merchant,o.id,late]);
 }
 await db.query('INSERT INTO ln_payments(merchant_id,order_id,invoice_id,payment_hash,amount_sat,state,verified_via) VALUES($1,$2,$3,$4,$5,$6,$7)',[merchant,o.id,inv.id,inv.payment_hash,inv.amount_sat,late?'RECOVERY':'SETTLED',via]);
 await db.query('UPDATE ln_invoices SET status=$3,paid_at=clock_timestamp(),verified_amount_msat=$4,last_checked_at=clock_timestamp() WHERE merchant_id=$1 AND id=$2',[merchant,inv.id,late?'LATE_PAID':'PAID',verifiedAmountMsat.toString()]);
 const updated=(await db.query<OrderRow>("UPDATE orders SET status=$3,version=version+1,paid_at=now(),reservation_released=true WHERE merchant_id=$1 AND id=$2 RETURNING *",[merchant,o.id,late?'RECOVERY':'PAID'])).rows[0];
 await audit(db,merchant,'ln-rail',late?'ln.payment.recovery':'ln.payment.settled',inv.id);
 await emitOrder(db,updated);
 return {settled:true,order:updated};
}

/**
 * Read LNbits for one invoice and act on the verified answer. A webhook or a
 * customer poll only triggers this read; neither is ever treated as proof.
 */
export async function checkInvoice(deps:LnDeps,merchant:string,invoiceId:string,via:Verifier):Promise<InvoiceRow['status']>{
 const now=deps.now??Date.now;
 const inv=await tenant(merchant,async db=>(await db.query<InvoiceRow>('SELECT * FROM ln_invoices WHERE merchant_id=$1 AND id=$2',[merchant,invoiceId])).rows[0]);
 if(!inv)fail('RESOURCE_NOT_FOUND',404);if(inv.status!=='PENDING')return inv.status;
 const key=deps.config.walletKey(merchant);
 if(!key||key.walletId!==inv.wallet_id){await touch(merchant,invoiceId,true);fail('CONFIGURATION_REQUIRED',503);}
 let st;
 try{st=await deps.lnbits.invoiceStatus(key.invoiceKey,inv.payment_hash);}
 catch(error){await touch(merchant,invoiceId,true);throw error;}
 if(verifyPaid(st,{payment_hash:inv.payment_hash,wallet_id:inv.wallet_id,amount_sat:inv.amount_sat,bolt11:inv.bolt11,memo:invoiceMemo(inv.order_id)})){
  await tenant(merchant,db=>settleInvoice(db,merchant,invoiceId,via,BigInt(st.amountMsat!)));
  return (await tenant(merchant,async db=>(await db.query<InvoiceRow>('SELECT status FROM ln_invoices WHERE merchant_id=$1 AND id=$2',[merchant,invoiceId])).rows[0].status));
 }
 // Unpaid and past expiry (+grace for in-flight HTLCs): LND refuses late payments, so retire it.
 const expired=now()>new Date(inv.expires_at).getTime()+EXPIRE_GRACE_MS;
 await tenant(merchant,async db=>{await db.query("UPDATE ln_invoices SET status=CASE WHEN $3 THEN 'EXPIRED' ELSE status END,last_checked_at=clock_timestamp(),check_failures=0 WHERE merchant_id=$1 AND id=$2 AND status='PENDING'",[merchant,invoiceId,expired]);});
 return expired?'EXPIRED':'PENDING';
}
async function touch(merchant:string,invoiceId:string,failed:boolean){
 await tenant(merchant,db=>db.query("UPDATE ln_invoices SET last_checked_at=clock_timestamp(),check_failures=check_failures+$3 WHERE merchant_id=$1 AND id=$2 AND status='PENDING'",[merchant,invoiceId,failed?1:0]));
}

/**
 * Webhook entry. The URL carries a per-merchant HMAC (LNbits does not sign webhooks);
 * the body's payment hash is only a hint, resolved inside that merchant and then
 * verified by an independent status read.
 */
export async function webhookHint(deps:LnDeps,merchant:string,paymentHash:unknown){
 if(typeof paymentHash!=='string'||!/^[0-9a-f]{64}$/.test(paymentHash))return;
 const row=(await pool.query<{merchant_id:string;invoice_id:string}>('SELECT * FROM bitpos.ln_resolve_invoice($1)',[paymentHash])).rows[0];
 if(row&&row.merchant_id===merchant)await checkInvoice(deps,row.merchant_id,row.invoice_id,'webhook');
}
export function webhookUrl(config:LnConfig,merchant:string){
 return config.webhookBaseUrl?config.webhookBaseUrl+'/api/ln/webhook/'+merchant+'/'+webhookToken(config.appSecret,merchant):undefined;
}

/** Worker lane: check due pending invoices across merchants. */
export async function reconcileLnInvoices(deps:LnDeps){
 const due=(await pool.query<{merchant_id:string;invoice_id:string}>('SELECT * FROM bitpos.ln_work_queue()')).rows;
 for(const d of due){try{await checkInvoice(deps,d.merchant_id,d.invoice_id,'worker');}catch{console.error('LN invoice check unavailable; durable state retained');}}
}
