// BitPOS LN edition (2026-12-06). Demo shop "BitPOS Lightning Café (fixture)" for LOCAL preview only,
// built with the same application functions the PayPal/NEAR fixtures use. Menu and prices are fixtures.
//   pnpm exec tsx tools/ln/seed-demo.mts shop     create the shop once (idempotent) + bind its LN wallet
//   pnpm exec tsx tools/ln/seed-demo.mts order    new counter bill → prints the /pay link
import {randomUUID} from 'node:crypto';
for(const v of [process.env.DATABASE_URL,process.env.ADMIN_DATABASE_URL]){const u=new URL(v??'');if(u.hostname!=='127.0.0.1'||u.port!=='55491')throw Error('seed-demo only runs against the local LN test database (127.0.0.1:55491)');}
const {pool,tenant}=await import('../../apps/api/src/db');
const {registry}=await import('../../apps/api/src/registry');
const {publishPrices}=await import('../../apps/api/src/catalog');
const {counterQuote,createRoutedOrder}=await import('../../apps/api/src/orders');
const {expireUnpaidOrders}=await import('../../apps/api/src/order-closure');
const {MINT,TOKEN_PROGRAM}=await import('../../packages/domain/src/index');

export const SHOP='a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
const OWNER='a1a1a1a1-a1a1-41a1-81a1-0000000000a1';
const WALLET=process.env.LN_MOCK_WALLET??'b'.repeat(32);
const MENU=[
 ['a1a1a1a1-a1a1-41a1-81a1-000000000001','ลาเต้','Latte','🥛',250,30],
 ['a1a1a1a1-a1a1-41a1-81a1-000000000002','อเมริกาโน่','Americano','☕',200,30],
 ['a1a1a1a1-a1a1-41a1-81a1-000000000003','ครัวซองต์','Croissant','🥐',300,10],
] as const;
const reg=(path:string,method:string,input?:unknown)=>tenant(SHOP,d=>registry(d,SHOP,OWNER,'owner',path,method,input));
const one=async(sql:string,args:unknown[])=>(await tenant(SHOP,d=>d.query(sql,args))).rows[0] as {id:string}|undefined;

async function shop(){
 await pool.query("INSERT INTO merchants(id,name,treasury) VALUES($1,'BitPOS Lightning Café (fixture)','11111111111111111111111111111111') ON CONFLICT(id) DO NOTHING",[SHOP]);
 await tenant(SHOP,async d=>{for(const [id,name,nameEn,emoji,price,stock] of MENU)await d.query('INSERT INTO products(id,merchant_id,name,name_en,emoji,price_minor,stock) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',[id,SHOP,name,nameEn,emoji,price,stock]);});
 const counter=await one("SELECT id FROM devices WHERE merchant_id=$1 AND label='Counter screen'",[SHOP])??await reg('/api/devices','POST',{label:'Counter screen'});
 let register=await one("SELECT id FROM registers WHERE merchant_id=$1 AND label='Counter'",[SHOP]);
 if(!register){register=await reg('/api/registers','POST',{label:'Counter'});await reg('/api/registers/'+register!.id+'/pairing','PUT',{deviceId:counter.id,expectedPairingGeneration:'1'});}
 // The core schema still needs a quote anchor asset; customers of this preview pay with Lightning.
 if(!await one('SELECT id FROM catalog_price_versions WHERE merchant_id=$1 LIMIT 1',[SHOP]))
  await tenant(SHOP,d=>publishPrices(d,SHOP,OWNER,'owner',{expectedRevision:'0',catalogCurrency:'USD',provenance:{kind:'demo_configured',label:'BitPOS Lightning Cafe sample menu (fixture)'},
   prices:MENU.map(([id,,,,price])=>({productId:id,unitMinor:String(price)})),settlement:{asset:'USDG',network:'solana:devnet',mint:MINT,tokenProgram:TOKEN_PROGRAM,decimals:6,quotePolicy:'USD_CENTS_TO_USDG_1_TO_1'}}));
 await tenant(SHOP,d=>d.query('INSERT INTO ln_merchant_wallets(merchant_id,wallet_id,enabled,max_invoice_sat) VALUES($1,$2,true,40000) ON CONFLICT(merchant_id) DO UPDATE SET wallet_id=excluded.wallet_id,enabled=true',[SHOP,WALLET]));
 console.log(JSON.stringify({shop:SHOP,register:register!.id,counterDevice:counter.id,lnWallet:WALLET}));
}
async function order(){
 const register=(await one("SELECT id FROM registers WHERE merchant_id=$1 AND label='Counter'",[SHOP]))?.id;if(!register)throw Error('run "shop" first');
 // Local preview only: mark the counter screen connected (no physical device here).
 await tenant(SHOP,d=>d.query("UPDATE device_presence SET connection_generation=greatest(connection_generation,1),connection_id=coalesce(connection_id,gen_random_uuid()),connected_until=clock_timestamp()+interval '1 hour' WHERE merchant_id=$1",[SHOP]));
 await tenant(SHOP,d=>expireUnpaidOrders(d,SHOP));
 // No real screen clears a settled bill here, so free the counter once its bill is closed.
 await tenant(SHOP,d=>d.query("UPDATE device_screen_state s SET kind='idle',order_id=NULL,session_id=NULL,lease_until=NULL,screen_generation=s.screen_generation+1 FROM orders o WHERE s.merchant_id=$1 AND s.kind='order' AND o.merchant_id=s.merchant_id AND o.id=s.order_id AND o.status NOT IN ('AWAITING_WALLET','AWAITING_PAYMENT','CONFIRMING')",[SHOP]));
 const items=[{productId:MENU[0][0],qty:1},{productId:MENU[2][0],qty:1}];
 const q=await tenant(SHOP,d=>counterQuote(d,SHOP,register,{items,serving:{kind:'counter'}}));
 const created=await tenant(SHOP,d=>createRoutedOrder(d,SHOP,'register',register,{items:q.lines.map(l=>({productId:l.productId,qty:l.qty})),serving:{kind:'counter'},quoteId:q.id,priceVersion:q.priceVersion,idempotencyKey:randomUUID()}));
 const token=(await tenant(SHOP,d=>d.query('SELECT access_token FROM orders WHERE id=$1',[created.order.id]))).rows[0].access_token;
 console.log(JSON.stringify({order:created.order.id,total:q.total,pay:`http://127.0.0.1:4371/pay/${token}`}));
}
const [cmd]=process.argv.slice(2);
try{if(cmd==='shop')await shop();else if(cmd==='order')await order();else console.log('usage: shop | order');}finally{await pool.end();}
