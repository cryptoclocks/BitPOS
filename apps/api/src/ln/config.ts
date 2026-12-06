// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// LN settings are read lazily so the Solana edition keeps working without them.
import fs from 'node:fs';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';

const walletEntry=z.object({walletId:z.string().regex(/^[0-9a-f]{32}$/),invoiceKey:z.string().regex(/^[0-9a-f]{32}$/)}).strict();
const walletsFile=z.record(z.string().uuid(),walletEntry);
const env=z.object({
 LNBITS_URL:z.string().url(),
 LN_WALLETS_FILE:z.string().min(1),
 LN_INVOICE_TTL_SEC:z.coerce.number().int().min(60).max(3600).default(600),
 LN_WEBHOOK_BASE_URL:z.string().url().optional(),
 APP_SECRET:z.string().min(32),
});

export interface LnConfig {lnbitsUrl:string;invoiceTtlSec:number;webhookBaseUrl:string|null;appSecret:string;walletKey(merchant:string):{walletId:string;invoiceKey:string}|null;}

/**
 * Private wallets file (mode 600, outside the repository):
 * { "<merchant uuid>": { "walletId": "<32 hex>", "invoiceKey": "<32 hex invoice/read key>" } }
 * Admin keys are never accepted here; the DB keeps only the public wallet id.
 */
export function readLnConfig(source:NodeJS.ProcessEnv=process.env):LnConfig|null{
 if(!source.LNBITS_URL||!source.LN_WALLETS_FILE)return null;
 const e=env.parse(source);
 let cached:{mtime:number;value:z.infer<typeof walletsFile>}|null=null;
 const load=()=>{const stat=fs.statSync(e.LN_WALLETS_FILE);if((stat.mode&0o077)!==0)throw Error('LN wallets file must not be group/world readable');
  if(!cached||cached.mtime!==stat.mtimeMs)cached={mtime:stat.mtimeMs,value:walletsFile.parse(JSON.parse(fs.readFileSync(e.LN_WALLETS_FILE,'utf8')))};return cached.value;};
 return {
  lnbitsUrl:e.LNBITS_URL,invoiceTtlSec:e.LN_INVOICE_TTL_SEC,webhookBaseUrl:e.LN_WEBHOOK_BASE_URL?.replace(/\/+$/,'')??null,appSecret:e.APP_SECRET,
  walletKey(merchant){try{return load()[merchant]??null;}catch{return null;}},
 };
}

/** Per-invoice webhook capability: LNbits does not sign webhooks, so the URL carries an HMAC. */
export function webhookToken(secret:string,merchant:string){return createHmac('sha256',secret).update('bitpos-ln-webhook:'+merchant).digest('base64url');}
export function webhookTokenValid(secret:string,merchant:string,token:string){
 const want=Buffer.from(webhookToken(secret,merchant)),got=Buffer.from(token);
 return want.length===got.length&&timingSafeEqual(want,got);
}
