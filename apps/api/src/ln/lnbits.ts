// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Minimal LNbits client that only ever uses a wallet's invoice/read key:
// it can create incoming invoices and read their status, never pay out.
import {z} from 'zod';

export class LnbitsError extends Error {constructor(readonly kind:'unreachable'|'rejected'|'invalid',message:string){super(message);}}
type Fetch=typeof fetch;

const created=z.object({payment_hash:z.string().regex(/^[0-9a-f]{64}$/),bolt11:z.string().optional(),payment_request:z.string().optional()}).passthrough();
const status=z.object({
 paid:z.boolean(),
 details:z.object({payment_hash:z.string(),wallet_id:z.string(),amount:z.number().int(),status:z.string().optional(),bolt11:z.string().optional(),memo:z.string().nullable().optional()}).passthrough().optional(),
}).passthrough();

export interface CreatedInvoice {paymentHash:string;bolt11:string;}
export interface InvoiceStatus {paid:boolean;paymentHash:string|null;walletId:string|null;amountMsat:number|null;state:string|null;bolt11:string|null;memo:string|null;}

export interface LnbitsClientOptions {baseUrl:string;fetchImpl?:Fetch;timeoutMs?:number;createAttempts?:number;retryDelayMs?:number;}

export function createLnbitsClient(options:LnbitsClientOptions){
 const base=options.baseUrl.replace(/\/+$/,''),f=options.fetchImpl??fetch,timeoutMs=options.timeoutMs??8_000;
 const attempts=Math.max(1,options.createAttempts??3),retryDelayMs=options.retryDelayMs??400;
 async function call(method:'GET'|'POST',path:string,key:string,body?:unknown){
  const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),timeoutMs);
  let res:Response;
  try{res=await f(base+path,{method,signal:ctrl.signal,headers:{'X-Api-Key':key,'Content-Type':'application/json',accept:'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});}
  catch{throw new LnbitsError('unreachable','LNbits unreachable');}
  finally{clearTimeout(timer);}
  const text=await res.text();
  // LNbits answers 520 when its funding source (LND) could not be reached.
  if(res.status===520||res.status===502||res.status===503||res.status===504)throw new LnbitsError('unreachable','LNbits funding source unreachable');
  if(!res.ok)throw new LnbitsError('rejected','LNbits rejected request ('+res.status+')');
  try{return JSON.parse(text) as unknown;}catch{throw new LnbitsError('invalid','LNbits response is not JSON');}
 }
 return {
  /**
   * Create an incoming invoice. Only transport failures are retried; an invoice
   * created by a lost response is never stored, so it can never be shown or bound.
   */
  async createInvoice(key:string,input:{amountSat:number;memo:string;expirySec:number;webhook?:string}):Promise<CreatedInvoice>{
   const body={out:false,amount:input.amountSat,memo:input.memo,expiry:input.expirySec,...(input.webhook?{webhook:input.webhook}:{})};
   let last:unknown;
   for(let i=0;i<attempts;i++){
    try{
     const parsed=created.safeParse(await call('POST','/api/v1/payments',key,body));
     if(!parsed.success)throw new LnbitsError('invalid','LNbits invoice response invalid');
     const bolt11=parsed.data.bolt11??parsed.data.payment_request;
     if(!bolt11||!/^ln(bc|tb|bcrt)[0-9a-z]+$/.test(bolt11))throw new LnbitsError('invalid','LNbits invoice response invalid');
     return {paymentHash:parsed.data.payment_hash,bolt11};
    }catch(error){last=error;if(!(error instanceof LnbitsError&&error.kind==='unreachable'))throw error;if(i+1<attempts)await new Promise(r=>setTimeout(r,retryDelayMs*(i+1)));}
   }
   throw last;
  },
  async invoiceStatus(key:string,paymentHash:string):Promise<InvoiceStatus>{
   if(!/^[0-9a-f]{64}$/.test(paymentHash))throw new LnbitsError('invalid','Invalid payment hash');
   const parsed=status.safeParse(await call('GET','/api/v1/payments/'+paymentHash,key));
   if(!parsed.success)throw new LnbitsError('invalid','LNbits status response invalid');
   const d=parsed.data.details;
   return {paid:parsed.data.paid,paymentHash:d?.payment_hash??null,walletId:d?.wallet_id??null,amountMsat:d?.amount??null,state:d?.status??null,bolt11:d?.bolt11??null,memo:d?.memo??null};
  },
 };
}
export type LnbitsClient=ReturnType<typeof createLnbitsClient>;

export interface ExpectedInvoice {payment_hash:string;wallet_id:string;amount_sat:string|number|bigint;bolt11:string;memo:string;}

/**
 * A status read proves payment only if every bound fact matches what BitPOS issued:
 * paid flag and settled state, the same hash, the merchant's wallet, the exact
 * quoted msat amount (incoming, so positive), the stored bolt11 and the order memo.
 */
export function verifyPaid(s:InvoiceStatus,expected:ExpectedInvoice):boolean{
 if(!s.paid)return false;
 if(s.state!==null&&s.state!=='success')return false;
 if(s.paymentHash!==expected.payment_hash)throw new LnbitsError('invalid','Payment hash mismatch');
 if(s.walletId!==expected.wallet_id)throw new LnbitsError('invalid','Wallet mismatch');
 if(s.amountMsat===null||BigInt(s.amountMsat)!==BigInt(expected.amount_sat)*1000n)throw new LnbitsError('invalid','Amount mismatch');
 if(s.bolt11!==null&&s.bolt11!==expected.bolt11)throw new LnbitsError('invalid','Invoice mismatch');
 if(s.memo!==null&&s.memo!==undefined&&s.memo!==expected.memo)throw new LnbitsError('invalid','Order attribution mismatch');
 return true;
}
