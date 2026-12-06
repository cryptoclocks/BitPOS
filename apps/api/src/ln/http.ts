// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// HTTP surface of the Lightning rail. Returns undefined for paths it does not own.
import type pg from 'pg';
import {z} from 'zod';
import {fail,requireRole} from '../authority';
import {pool,tenant,audit} from '../db';
import {readLnConfig,webhookTokenValid} from './config';
import {createLnbitsClient} from './lnbits';
import {createRateFeed} from './rates';
import {checkInvoice,currentInvoice,invoiceView,issueInvoice,lnAvailability,webhookHint,type LnDeps} from './service';

let deps:LnDeps|null|undefined;
/** Lazily built from env; null when the LN rail is not configured (Solana-only deployments). */
export function lnDeps():LnDeps|null{
 if(deps!==undefined)return deps;
 const config=readLnConfig();
 deps=config?{config,lnbits:createLnbitsClient({baseUrl:config.lnbitsUrl}),rates:createRateFeed()}:null;
 return deps;
}
/** Test seam only. */
export function setLnDeps(value:LnDeps|null|undefined){deps=value;}

const STATUS_POLL_MIN_MS=2_000;
const uuid=z.string().uuid();

async function resolveAccess(access:string){
 const merchant=(await pool.query('SELECT bitpos.resolve_access($1) AS merchant',[access])).rows[0]?.merchant as string|undefined;
 if(!merchant)fail('RESOURCE_NOT_FOUND',404);return merchant;
}

/** Public pay-page routes (capability = the bill's opaque access token) and the LNbits webhook. */
export async function lnRequest(path:string,method:string,input:unknown):Promise<unknown|undefined>{
 const hook=path.match(/^\/api\/ln\/webhook\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/);
 if(hook){
  if(method!=='POST')fail('RESOURCE_NOT_FOUND',404);
  const d=lnDeps();if(!d||!uuid.safeParse(hook[1]).success||!webhookTokenValid(d.config.appSecret,hook[1],hook[2]))fail('RESOURCE_NOT_FOUND',404);
  const hint=input&&typeof input==='object'?(input as Record<string,unknown>).payment_hash:undefined;
  try{await webhookHint(d,hook[1],hint);}catch{/* The worker re-reads every pending invoice; a failed hint loses nothing. */}
  return {ok:true};
 }
 const m=path.match(/^\/api\/pay\/([A-Za-z0-9_-]+)\/ln(?:\/(invoice))?$/);
 if(!m)return undefined;
 const merchant=await resolveAccess(m[1]);
 const d=lnDeps();
 if(!m[2]&&method==='GET'){
  if(!d)return {available:false,invoice:null};
  const state=await tenant(merchant,async db=>{
   const o=(await db.query('SELECT id FROM orders WHERE access_token=$1',[m[1]])).rows[0];if(!o)fail('RESOURCE_NOT_FOUND',404);
   return {available:await lnAvailability(db,d,merchant),invoice:await currentInvoice(db,merchant,o.id),orderId:o.id as string};
  });
  // A customer poll may trigger a verified status read, at most every 2 s per invoice.
  if(state.invoice?.status==='PENDING'){
   const due=await tenant(merchant,async db=>(await db.query("UPDATE ln_invoices SET last_checked_at=clock_timestamp() WHERE merchant_id=$1 AND id=$2 AND status='PENDING' AND (last_checked_at IS NULL OR last_checked_at<clock_timestamp()-make_interval(secs=>$3)) RETURNING id",[merchant,state.invoice!.id,STATUS_POLL_MIN_MS/1000])).rowCount);
   if(due){try{await checkInvoice(d,merchant,state.invoice.id,'status_poll');}catch{/* keep showing the durable state */}}
   state.invoice=await tenant(merchant,db=>currentInvoice(db,merchant,state.orderId));
  }
  return {available:state.available,invoice:state.invoice?invoiceView(state.invoice):null};
 }
 if(m[2]==='invoice'&&method==='POST'){
  if(!d)fail('CONFIGURATION_REQUIRED',503);
  return issueInvoice(d,merchant,m[1],input);
 }
 fail('RESOURCE_NOT_FOUND',404);
}

const settingsInput=z.object({walletId:z.string().regex(/^[0-9a-f]{32}$/),enabled:z.boolean(),maxInvoiceSat:z.number().int().min(1).max(10_000_000),expectedVersion:z.number().int().nonnegative()}).strict();

/** Owner/manager settings: bind the store to its LNbits wallet (public id only). */
export async function lnSettings(db:pg.PoolClient,merchant:string,actor:string,role:string,method:string,input:unknown){
 requireRole(role);
 const d=lnDeps();
 const key=d?.config.walletKey(merchant)??null;
 const read=async()=>{const r=(await db.query('SELECT wallet_id,enabled,max_invoice_sat,version FROM ln_merchant_wallets WHERE merchant_id=$1',[merchant])).rows[0];
  return {configured:d!==null,keyFileWalletId:key?.walletId??null,walletId:r?.wallet_id??null,enabled:r?.enabled??false,maxInvoiceSat:r?Number(r.max_invoice_sat):40000,version:r?.version??0,ready:!!(r?.enabled&&key&&key.walletId===r.wallet_id)};};
 if(method==='GET')return read();
 if(method!=='PUT')fail('RESOURCE_NOT_FOUND',404);
 const data=settingsInput.parse(input);
 // An enabled binding must match the private key file, so a typo cannot route money elsewhere.
 if(data.enabled&&(!key||key.walletId!==data.walletId))fail('CONFIGURATION_REQUIRED',422,{reason:'WALLET_KEY_MISSING'});
 await db.query('SELECT id FROM merchants WHERE id=$1 FOR NO KEY UPDATE',[merchant]);
 const old=(await db.query('SELECT version FROM ln_merchant_wallets WHERE merchant_id=$1 FOR UPDATE',[merchant])).rows[0];
 if((old?.version??0)!==data.expectedVersion)fail('VERSION_CONFLICT');
 await db.query('INSERT INTO ln_merchant_wallets(merchant_id,wallet_id,enabled,max_invoice_sat) VALUES($1,$2,$3,$4) ON CONFLICT(merchant_id) DO UPDATE SET wallet_id=excluded.wallet_id,enabled=excluded.enabled,max_invoice_sat=excluded.max_invoice_sat,version=ln_merchant_wallets.version+1,updated_at=clock_timestamp()',[merchant,data.walletId,data.enabled,data.maxInvoiceSat]);
 await audit(db,merchant,actor,'ln.wallet.configure',data.walletId);
 return read();
}
