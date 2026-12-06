// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// DB-backed Lightning settlement test. Runs only against a disposable loopback DB:
//   LN_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/<db> (migrated with tools/ln/apply-test-db.mts)
// The API itself connects as bitpos_app so RLS and grants are exercised.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import pg from 'pg';

const admin=process.env.LN_TEST_DATABASE_URL;
const skip=!admin||!/^postgresql:\/\/[^@]*@127\.0\.0\.1:[0-9]+\//.test(admin)?'set LN_TEST_DATABASE_URL to a disposable loopback database':false;
const MERCHANT='11111111-1111-4111-8111-1111111111aa',WALLET='b'.repeat(32),KEY='c'.repeat(32);

test('Lightning settlement on a real schema',{skip},async t=>{
 const app=new URL(admin!);app.username='bitpos_app';
 Object.assign(process.env,{DOTENV_CONFIG_PATH:'/dev/null',DATABASE_URL:app.href,ADMIN_DATABASE_URL:admin,AUTH_URL:'http://127.0.0.1:9/auth',AUTH_ANON_KEY:'test',APP_SECRET:'s'.repeat(40),PUBLIC_URL:'http://127.0.0.1:4321/',SOLANA_RPC:'https://api.devnet.solana.com',DEVNET_PRIVATE_DIR:'/nonexistent'});
 const {issueInvoice,checkInvoice,settleInvoice}=await import('../apps/api/src/ln/service');
 const {tenant,pool}=await import('../apps/api/src/db');
 const {LnbitsError}=await import('../apps/api/src/ln/lnbits');
 const root=new pg.Client({connectionString:admin,options:'-c search_path=bitpos,public'});await root.connect();
 t.after(async()=>{await root.end();await pool.end();});

 const seed=async()=>{
  const order=randomUUID(),product=randomUUID(),customer=randomUUID(),access='tok_'+randomBytes(8).toString('hex');
  await root.query('BEGIN');try{
  await root.query("SELECT set_config('bitpos.merchant',$1,true)",[MERCHANT]);
  await root.query("INSERT INTO bitpos.merchants(id,name,treasury) VALUES($1,'LN Test Cafe','4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7') ON CONFLICT DO NOTHING",[MERCHANT]);
  await root.query("INSERT INTO bitpos.ln_merchant_wallets(merchant_id,wallet_id,enabled) VALUES($1,$2,true) ON CONFLICT DO NOTHING",[MERCHANT,WALLET]);
  await root.query('INSERT INTO bitpos.customers(id,merchant_id) VALUES($1,$2)',[customer,MERCHANT]);
  await root.query("INSERT INTO bitpos.products(id,merchant_id,name,name_en,emoji,price_minor,stock,reserved) VALUES($1,$2,'ลาเต้','Latte','🥛',8500,10,1)",[product,MERCHANT]);
  await root.query("INSERT INTO bitpos.orders(id,merchant_id,customer_id,access_token,idempotency_key,request_hash,thb_minor,usdg_minor,treasury,quote_expires_at,terminal_id) VALUES($1,$2,$3,$4,$5,'h',8500,2500000,'4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7',now()+interval '15 minutes','term')",[order,MERCHANT,customer,access,randomUUID()]);
  await root.query("INSERT INTO bitpos.order_items(order_id,merchant_id,product_id,name,name_en,qty,unit_minor) VALUES($1,$2,$3,'ลาเต้','Latte',1,8500)",[order,MERCHANT,product]);
  await root.query('COMMIT');}catch(e){await root.query('ROLLBACK');throw e;}
  return {order,product,access};
 };
 const read=async(sql:string,args:unknown[])=>(await root.query(sql,args)).rows[0];

 // Stub LNbits and price feed: 3,500,000.00 THB per BTC.
 let n=0;const created:string[]=[];let status:Record<string,unknown>={};
 const lnbits={
  async createInvoice(key:string,input:{amountSat:number;memo:string;expirySec:number}){assert.equal(key,KEY);n++;const hash=randomBytes(32).toString('hex');created.push(hash);status[hash]={paid:false,paymentHash:hash,walletId:WALLET,amountMsat:input.amountSat*1000,state:'pending',bolt11:'lnbc'+hash.slice(0,20),memo:input.memo};return {paymentHash:hash,bolt11:'lnbc'+hash.slice(0,20)};},
  async invoiceStatus(_key:string,hash:string){return status[hash] as never;},
 };
 const rates={async quote(currency:'THB'|'USD'){assert.equal(currency,'THB');return {currency,minor2PerBtc:350000000n,observedAt:new Date(),sources:[{name:'stub-a',minor2PerBtc:'350000000'},{name:'stub-b',minor2PerBtc:'350000000'}]};}};
 let clock=0;const config={lnbitsUrl:'http://stub',invoiceTtlSec:600,webhookBaseUrl:null,appSecret:'s'.repeat(40),walletKey:(m:string)=>m===MERCHANT?{walletId:WALLET,invoiceKey:KEY}:null};
 const deps={config,lnbits,rates,now:()=>Date.now()+clock};

 await t.test('issue is idempotent and quotes integer sats from the server bill',async()=>{
  const s=await seed();
  const a=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'k1'});
  assert.equal(a.replayed,false);assert.equal(a.invoice.amountSat,'2429');assert.equal(a.invoice.fiat.totalMinor,'8500');assert.equal(a.invoice.status,'PENDING');
  const b=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'k1'});
  const c=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'k2'});
  assert.equal(b.invoice.id,a.invoice.id);assert.equal(c.invoice.id,a.invoice.id);assert.equal(n,1);
  const left=Date.parse(a.invoice.expiresAt)-Date.now();assert.ok(left>590_000&&left<=600_000);
 });

 await t.test('only an exact verified payment settles, exactly once',async()=>{
  const s=await seed();
  const {invoice}=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'p1'});
  assert.equal(await checkInvoice(deps as never,MERCHANT,invoice.id,'status_poll'),'PENDING');
  // A paid answer with the wrong amount is rejected and changes nothing.
  status[invoice.paymentHash]={...status[invoice.paymentHash] as object,paid:true,state:'success',amountMsat:2428000};
  await assert.rejects(checkInvoice(deps as never,MERCHANT,invoice.id,'webhook'),LnbitsError);
  assert.equal((await read('SELECT status FROM bitpos.orders WHERE id=$1',[s.order])).status,'AWAITING_WALLET');
  status[invoice.paymentHash]={...status[invoice.paymentHash] as object,amountMsat:2429000};
  assert.equal(await checkInvoice(deps as never,MERCHANT,invoice.id,'webhook'),'PAID');
  assert.equal(await checkInvoice(deps as never,MERCHANT,invoice.id,'worker'),'PAID');
  await tenant(MERCHANT,db=>settleInvoice(db,MERCHANT,invoice.id,'worker',2429000n));
  const o=await read('SELECT status,reservation_released FROM bitpos.orders WHERE id=$1',[s.order]);
  assert.deepEqual(o,{status:'PAID',reservation_released:true});
  assert.deepEqual(await read('SELECT stock,reserved FROM bitpos.products WHERE id=$1',[s.product]),{stock:9,reserved:0});
  assert.equal((await read('SELECT count(*)::int AS n FROM bitpos.ln_payments WHERE invoice_id=$1',[invoice.id])).n,1);
  assert.equal((await read('SELECT state,verified_via FROM bitpos.ln_payments WHERE invoice_id=$1',[invoice.id])).state,'SETTLED');
  // Paid bill: re-issue returns the paid invoice rather than a new one.
  const again=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'p2'});assert.equal(again.invoice.id,invoice.id);assert.equal(again.invoice.status,'PAID');
 });

 await t.test('payment after the bill closed is kept as RECOVERY, stock untouched',async()=>{
  const s=await seed();
  const {invoice}=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'l1'});
  await root.query('BEGIN');await root.query("SELECT set_config('bitpos.merchant',$1,true)",[MERCHANT]);
  await root.query('UPDATE bitpos.products SET reserved=reserved-1 WHERE id=$1',[s.product]);
  await root.query("UPDATE bitpos.orders SET status='EXPIRED',closure_reason='timeout',reservation_released=true,version=version+1 WHERE id=$1",[s.order]);await root.query('COMMIT');
  status[invoice.paymentHash]={...status[invoice.paymentHash] as object,paid:true,state:'success'};
  assert.equal(await checkInvoice(deps as never,MERCHANT,invoice.id,'worker'),'LATE_PAID');
  assert.equal((await read('SELECT status FROM bitpos.orders WHERE id=$1',[s.order])).status,'RECOVERY');
  assert.deepEqual(await read('SELECT stock,reserved FROM bitpos.products WHERE id=$1',[s.product]),{stock:10,reserved:0});
  assert.equal((await read('SELECT state FROM bitpos.ln_payments WHERE invoice_id=$1',[invoice.id])).state,'RECOVERY');
 });

 await t.test('unpaid invoice past expiry is retired, then a new one can be issued',async()=>{
  const s=await seed();
  const {invoice}=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'e1'});
  clock=640_000;
  try{
   assert.equal(await checkInvoice(deps as never,MERCHANT,invoice.id,'worker'),'EXPIRED');
  }finally{clock=0;}
  const next=await issueInvoice(deps as never,MERCHANT,s.access,{idempotencyKey:'e2'});
  assert.notEqual(next.invoice.id,invoice.id);assert.equal(next.invoice.status,'PENDING');
 });

 await t.test('payment evidence is immutable and tenant-isolated',async()=>{
  await assert.rejects(root.query('UPDATE bitpos.ln_payments SET amount_sat=1'),/IMMUTABLE_PAYMENT_EVIDENCE/);
  await assert.rejects(root.query("UPDATE bitpos.ln_invoices SET amount_sat=1 WHERE status='PAID'"),/IMMUTABLE_PAYMENT_EVIDENCE/);
  const other=await tenant('22222222-2222-4222-8222-2222222222bb',async db=>(await db.query('SELECT count(*)::int AS n FROM ln_invoices')).rows[0].n);
  assert.equal(other,0);
 });

 await t.test('a store without a keyed wallet cannot issue',async()=>{
  const s=await seed();
  const noKey={...deps,config:{...config,walletKey:()=>null}};
  await assert.rejects(issueInvoice(noKey as never,MERCHANT,s.access,{idempotencyKey:'x'}),/CONFIGURATION_REQUIRED/);
 });
});
