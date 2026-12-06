// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md. Adapted from tools/near/seed-demo.ts and tools/near/device-credential.ts.
// The hosted Lightning shop "BitPOS Lightning" on the shared BitPOS database. Runs ONLY inside the bitpos-ln api
// container on OCI and only ever touches its own merchant id.
//   docker exec bitpos-ln-api-1 node --import tsx tools/ln/shop-oci.mts shop
//       create the shop once (idempotent): starter menu (owner edits it in the POS), counter register + "Counter screen"
//       device for the BitPOS Mini, and the LN wallet binding taken from the private wallets file (walletId only).
//   docker exec bitpos-ln-api-1 node --import tsx tools/ln/shop-oci.mts members <userId>:<role> ...
//       add staff memberships (user ids from tools/ln/create-staff.sh).
//   docker exec bitpos-ln-api-1 node --import tsx tools/ln/shop-oci.mts table
//       give the counter screen a serving table (idempotent) so its idle tap shows the "Scan to order" QR
//       (the table entry token only exists for a device assigned to a table).
//   docker exec bitpos-ln-api-1 node --import tsx tools/ln/shop-oci.mts credential > <private file>
//       rotate the Mini's device credential and print {ws_url, merchant, terminal} for the firmware provisioning helper.
//       Refused on a terminal; the bearer token is never logged.
// Starter menu prices are USD cents (the core catalog accepts USD/USDG); customers pay the sats equivalent.
import {existsSync,readFileSync} from 'node:fs';

if(!existsSync('/.dockerenv')||process.env.LN_WALLETS_FILE!=='/run/ln/wallets.json')throw Error('shop-oci only runs inside the bitpos-ln api container');
const {pool,tenant}=await import('../../apps/api/src/db');
const {registry}=await import('../../apps/api/src/registry');
const {publishPrices}=await import('../../apps/api/src/catalog');
const {MINT,TOKEN_PROGRAM}=await import('../../packages/domain/src/index');
const pg=(await import('pg')).default;

export const SHOP='4c4e4254-4c4e-4254-8c4e-425400000001';
// Registry calls need an owner actor id for the audit trail; this fixed id marks setup done by this tool.
const SETUP_ACTOR='4c4e4254-4c4e-4254-8c4e-0000000000a1';
const MENU=[
 ['4c4e4254-4c4e-4254-8c4e-000000000001','อเมริกาโน่','Americano','☕',200,100],
 ['4c4e4254-4c4e-4254-8c4e-000000000002','ลาเต้','Latte','🥛',250,100],
 ['4c4e4254-4c4e-4254-8c4e-000000000003','ชาเขียว','Matcha','🍵',250,100],
 ['4c4e4254-4c4e-4254-8c4e-000000000004','ครัวซองต์','Croissant','🥐',200,30],
] as const;
const reg=(path:string,method:string,input?:unknown)=>tenant(SHOP,d=>registry(d,SHOP,SETUP_ACTOR,'owner',path,method,input));
const one=async(sql:string,args:unknown[])=>(await tenant(SHOP,d=>d.query(sql,args))).rows[0] as {id:string}|undefined;

async function shop(){
 const wallet=(JSON.parse(readFileSync('/run/ln/wallets.json','utf8')) as Record<string,{walletId:string}>)[SHOP]?.walletId;
 if(!wallet||!/^[0-9a-f]{32}$/.test(wallet))throw Error('no LN wallet for this shop in the private wallets file');
 await pool.query("INSERT INTO merchants(id,name,treasury) VALUES($1,'BitPOS Lightning','11111111111111111111111111111111') ON CONFLICT(id) DO NOTHING",[SHOP]);
 await tenant(SHOP,async d=>{for(const [id,name,nameEn,emoji,price,stock] of MENU)await d.query('INSERT INTO products(id,merchant_id,name,name_en,emoji,price_minor,stock) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',[id,SHOP,name,nameEn,emoji,price,stock]);});
 const counter=await one("SELECT id FROM devices WHERE merchant_id=$1 AND label='Counter screen' AND revoked_at IS NULL",[SHOP])??await reg('/api/devices','POST',{label:'Counter screen'});
 let register=await one("SELECT id FROM registers WHERE merchant_id=$1 AND label='Counter'",[SHOP]);
 if(!register){register=await reg('/api/registers','POST',{label:'Counter'});await reg('/api/registers/'+register!.id+'/pairing','PUT',{deviceId:counter.id,expectedPairingGeneration:'1'});}
 // The core schema needs a quote anchor asset; this shop's customers pay with Lightning.
 if(!await one('SELECT id FROM catalog_price_versions WHERE merchant_id=$1 LIMIT 1',[SHOP]))
  await tenant(SHOP,d=>publishPrices(d,SHOP,SETUP_ACTOR,'owner',{expectedRevision:'0',catalogCurrency:'USD',provenance:{kind:'owner_configured'},
   prices:MENU.map(([id,,,,price])=>({productId:id,unitMinor:String(price)})),settlement:{asset:'USDG',network:'solana:devnet',mint:MINT,tokenProgram:TOKEN_PROGRAM,decimals:6,quotePolicy:'USD_CENTS_TO_USDG_1_TO_1'}}));
 await tenant(SHOP,d=>d.query('INSERT INTO ln_merchant_wallets(merchant_id,wallet_id,enabled,max_invoice_sat) VALUES($1,$2,true,40000) ON CONFLICT(merchant_id) DO UPDATE SET wallet_id=excluded.wallet_id,enabled=true',[SHOP,wallet]));
 console.log(JSON.stringify({shop:SHOP,register:register!.id,counterDevice:counter.id,lnWallet:wallet.slice(0,8)+'…'}));
}

async function table(){
 const counter=await tenant(SHOP,d=>d.query("SELECT id,table_id,assignment_generation::text AS g FROM devices WHERE merchant_id=$1 AND label='Counter screen' AND revoked_at IS NULL",[SHOP])).then(r=>r.rows[0] as {id:string;table_id:string|null;g:string}|undefined);
 if(!counter)throw Error('run "shop" first');
 const t=await one("SELECT id FROM merchant_tables WHERE merchant_id=$1 AND label='Counter' AND retired_at IS NULL",[SHOP])??await reg('/api/tables','POST',{label:'Counter'});
 if(counter.table_id!==t.id)await reg('/api/devices/'+counter.id,'PATCH',{tableId:t.id,expectedAssignmentGeneration:counter.g});
 const entry=await one('SELECT e.id FROM table_entries e JOIN devices d ON d.merchant_id=e.merchant_id AND d.id=e.device_id AND e.table_id=d.table_id AND e.assignment_generation=d.assignment_generation AND e.auth_generation=d.auth_generation WHERE d.id=$1',[counter.id]);
 console.log(JSON.stringify({table:t.id,counterDevice:counter.id,entryReady:!!entry}));
}

async function members(pairs:string[]){
 for(const p of pairs){const [user,role]=p.split(':');
  if(!/^[0-9a-f-]{36}$/.test(user??'')||!['owner','manager','staff'].includes(role??''))throw Error('usage: members <userId>:<owner|manager|staff> ...');
  const a=new pg.Client({connectionString:process.env.ADMIN_DATABASE_URL});await a.connect();
  try{await a.query('INSERT INTO bitpos.members(user_id,merchant_id,role) VALUES($1,$2,$3) ON CONFLICT(user_id,merchant_id) DO UPDATE SET role=EXCLUDED.role',[user,SHOP,role]);}finally{await a.end();}}
 console.log('memberships: '+pairs.length);
}

async function credential(){
 if(process.stdout.isTTY)throw Error('refusing to print a device token to a terminal; redirect stdout to a private file');
 const origin='wss://ln-pos.cashlessthailand.com';
 const device=await one("SELECT id FROM devices WHERE merchant_id=$1 AND label='Counter screen' AND revoked_at IS NULL",[SHOP]);
 if(!device)throw Error('run "shop" first');
 const issued=await tenant(SHOP,d=>registry(d,SHOP,SETUP_ACTOR,'owner',`/api/devices/${device.id}/credential`,'POST',{})) as {deviceId:string;deviceToken:string};
 process.stdout.write(JSON.stringify({ws_url:`${origin}/api/device?terminalId=${issued.deviceId}&token=${issued.deviceToken}`,merchant:SHOP,terminal:issued.deviceId})+'\n');
 console.error(`issued a new credential for the counter screen (${issued.deviceId}); previous credential revoked`);
}

const [cmd,...rest]=process.argv.slice(2);
try{if(cmd==='shop')await shop();else if(cmd==='table')await table();else if(cmd==='members')await members(rest);else if(cmd==='credential')await credential();else console.log('usage: shop | table | members <userId>:<role>... | credential');}
finally{await pool.end();}
