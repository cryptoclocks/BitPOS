// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Pure tests for the Lightning rail: integer conversion, price agreement, LNbits client, proof checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {priceToMinor2,satsForFiat,medianMinor,spreadBps,invoiceMemo} from '../apps/api/src/ln/amount';
import {createRateFeed,type RateSource} from '../apps/api/src/ln/rates';
import {createLnbitsClient,verifyPaid,LnbitsError,type InvoiceStatus} from '../apps/api/src/ln/lnbits';
import {webhookToken,webhookTokenValid} from '../apps/api/src/ln/config';

test('prices parse to integer minor units without rounding up', ()=>{
 assert.equal(priceToMinor2('3512345.678'),351234567n);
 assert.equal(priceToMinor2(98765.4),9876540n);
 assert.equal(priceToMinor2('100'),10000n);
 for(const bad of ['-1','0','1e5','abc','',null,Number.NaN,0])assert.throws(()=>priceToMinor2(bad));
});

test('sats round up so the merchant never receives less than the quote', ()=>{
 // 85.00 THB at 3,500,000.00 THB/BTC = 2428.57… sats → 2429
 assert.equal(satsForFiat(8500n,2,350000000n),2429n);
 // exact: 35.00 THB at 3,500,000 THB/BTC = 1000 sats
 assert.equal(satsForFiat(3500n,2,350000000n),1000n);
 // USD with 4 decimals: 5.0000 USD at 100,000.00 USD/BTC = 5000 sats
 assert.equal(satsForFiat(50000n,4,10000000n),5000n);
 // USDG 6 decimals, 1 micro-unit still costs 1 sat
 assert.equal(satsForFiat(1n,6,10000000n),1n);
 assert.throws(()=>satsForFiat(0n,2,1n));assert.throws(()=>satsForFiat(1n,7,1n));assert.throws(()=>satsForFiat(1n,2,0n));
});

test('median and spread', ()=>{
 assert.equal(medianMinor([300n,100n,200n]),200n);
 assert.equal(medianMinor([100n,200n]),100n);
 assert.equal(spreadBps([100n,101n],100n),100n);
});

const src=(name:string,currency:'THB'|'USD'):RateSource=>({name,currency,url:'stub://'+name+'/'+currency,pick:j=>(j as {p:unknown}).p});
test('rate feed takes the median of agreeing sources and caches it', async()=>{
 let calls=0;
 const feed=createRateFeed({sources:[src('a','THB'),src('b','THB'),src('c','THB')],fetcher:async url=>{calls++;return {p:url.includes('/a/')?'3500000':url.includes('/b/')?'3510000.5':'3490000'};}});
 const q=await feed.quote('THB');
 assert.equal(q.minor2PerBtc,350000000n);assert.equal(q.sources.length,3);
 await feed.quote('THB');assert.equal(calls,3);
});
test('rate feed refuses disagreeing or missing sources', async()=>{
 const far=createRateFeed({sources:[src('a','USD'),src('b','USD')],fetcher:async url=>({p:url.includes('/a/')?'100000':'110000'})});
 await assert.rejects(far.quote('USD'),/RATE_DISAGREEMENT/);
 const one=createRateFeed({sources:[src('a','USD'),src('b','USD')],fetcher:async url=>{if(url.includes('/b/'))throw Error('down');return {p:'100000'};}});
 await assert.rejects(one.quote('USD'),/RATE_UNAVAILABLE/);
});

const HASH='a'.repeat(64),WALLET='b'.repeat(32),BOLT='lnbc10n1pexample';
function stubFetch(responses:Array<{status:number;body:unknown}|'throw'>){
 const seen:{url:string;init:RequestInit}[]=[];
 const f=(async(url:string,init:RequestInit)=>{seen.push({url,init});const r=responses.shift();if(!r||r==='throw')throw TypeError('fetch failed');return new Response(JSON.stringify(r.body),{status:r.status});}) as unknown as typeof fetch;
 return {f,seen};
}
test('createInvoice sends an incoming invoice with the invoice key and retries only transport failures', async()=>{
 const {f,seen}=stubFetch([{status:520,body:{detail:'Unable to connect'}},'throw',{status:201,body:{payment_hash:HASH,bolt11:BOLT}}]);
 const c=createLnbitsClient({baseUrl:'http://lnbits-clean:5000/',fetchImpl:f,retryDelayMs:1});
 const inv=await c.createInvoice('k'.repeat(32),{amountSat:21,memo:invoiceMemo('o1'),expirySec:600,webhook:'http://api/hook'});
 assert.deepEqual(inv,{paymentHash:HASH,bolt11:BOLT});
 assert.equal(seen.length,3);assert.equal(seen[2].url,'http://lnbits-clean:5000/api/v1/payments');
 assert.equal((seen[2].init.headers as Record<string,string>)['X-Api-Key'],'k'.repeat(32));
 assert.deepEqual(JSON.parse(String(seen[2].init.body)),{out:false,amount:21,memo:'BitPOS order o1',expiry:600,webhook:'http://api/hook'});
});
test('createInvoice does not retry a rejection', async()=>{
 const {f,seen}=stubFetch([{status:401,body:{detail:'bad key'}}]);
 const c=createLnbitsClient({baseUrl:'http://x',fetchImpl:f,retryDelayMs:1});
 await assert.rejects(c.createInvoice('k',{amountSat:1,memo:'m',expirySec:60}),(e:unknown)=>e instanceof LnbitsError&&e.kind==='rejected');
 assert.equal(seen.length,1);
});
test('invoiceStatus parses LNbits 1.7 payment details', async()=>{
 const {f}=stubFetch([{status:200,body:{paid:true,status:'success',details:{payment_hash:HASH,wallet_id:WALLET,amount:21000,status:'success',bolt11:BOLT,memo:'BitPOS order o1'}}}]);
 const s=await createLnbitsClient({baseUrl:'http://x',fetchImpl:f}).invoiceStatus('k',HASH);
 assert.deepEqual(s,{paid:true,paymentHash:HASH,walletId:WALLET,amountMsat:21000,state:'success',bolt11:BOLT,memo:'BitPOS order o1'});
});

const expected={payment_hash:HASH,wallet_id:WALLET,amount_sat:'21',bolt11:BOLT,memo:'BitPOS order o1'};
const good:InvoiceStatus={paid:true,paymentHash:HASH,walletId:WALLET,amountMsat:21000,state:'success',bolt11:BOLT,memo:'BitPOS order o1'};
test('verifyPaid accepts only an exact, attributed, settled payment', ()=>{
 assert.equal(verifyPaid(good,expected),true);
 assert.equal(verifyPaid({...good,paid:false},expected),false);
 assert.equal(verifyPaid({...good,state:'pending'},expected),false);
 for(const bad of [{paymentHash:'c'.repeat(64)},{walletId:'d'.repeat(32)},{amountMsat:20999},{amountMsat:21001},{amountMsat:null},{bolt11:'lnbc1other'},{memo:'BitPOS order o2'}])
  assert.throws(()=>verifyPaid({...good,...bad} as InvoiceStatus,expected),LnbitsError);
});

test('webhook token is per merchant and constant-time checked', ()=>{
 const secret='s'.repeat(40),m='11111111-1111-4111-8111-111111111111';
 const t=webhookToken(secret,m);assert.equal(t.length,43);
 assert.equal(webhookTokenValid(secret,m,t),true);
 assert.equal(webhookTokenValid(secret,'22222222-2222-4222-8222-222222222222',t),false);
 assert.equal(webhookTokenValid(secret,m,t.slice(0,-1)+(t.endsWith('A')?'B':'A')),false);
});
