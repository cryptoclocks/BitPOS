// BitPOS LN edition (2026-12-06). LOCAL FIXTURE ONLY — imitates the two LNbits endpoints
// BitPOS uses, so the pay page can be previewed without the real node. No money moves.
//   POST /api/v1/payments            create an incoming invoice (X-Api-Key must match LN_MOCK_KEY)
//   GET  /api/v1/payments/:hash      status
//   POST /mock/pay/:hash             mark an invoice paid (simulates a customer wallet)
import http from 'node:http';import {randomBytes} from 'node:crypto';
const key=process.env.LN_MOCK_KEY??'c'.repeat(32),wallet=process.env.LN_MOCK_WALLET??'b'.repeat(32),port=Number(process.env.LN_MOCK_PORT??55492);
const invoices=new Map<string,{amount:number;memo:string;bolt11:string;paid:boolean;expiresAt:number}>();
const send=(res:http.ServerResponse,status:number,body:unknown)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body));};
http.createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=c;const url=req.url??'/';
 const pay=url.match(/^\/mock\/pay\/([0-9a-f]{64})$/);
 if(req.method==='POST'&&pay){const i=invoices.get(pay[1]);if(!i)return send(res,404,{detail:'not found'});if(Date.now()>i.expiresAt)return send(res,400,{detail:'expired'});i.paid=true;return send(res,200,{ok:true});}
 if(req.headers['x-api-key']!==key)return send(res,401,{detail:'Invalid key'});
 if(req.method==='POST'&&url==='/api/v1/payments'){const b=JSON.parse(raw||'{}');if(b.out!==false)return send(res,403,{detail:'invoice key cannot pay'});
  const hash=randomBytes(32).toString('hex'),bolt11='lnbc'+b.amount+'n1pmockfixture'+hash.slice(0,40);
  invoices.set(hash,{amount:b.amount*1000,memo:b.memo,bolt11,paid:false,expiresAt:Date.now()+b.expiry*1000});console.log('invoice',b.amount,'sats',hash.slice(0,12));
  return send(res,201,{payment_hash:hash,bolt11,amount:b.amount*1000,wallet_id:wallet});}
 const st=url.match(/^\/api\/v1\/payments\/([0-9a-f]{64})$/);
 if(req.method==='GET'&&st){const i=invoices.get(st[1]);if(!i)return send(res,404,{detail:'not found'});
  return send(res,200,{paid:i.paid,status:i.paid?'success':'pending',details:{payment_hash:st[1],wallet_id:wallet,amount:i.amount,status:i.paid?'success':'pending',bolt11:i.bolt11,memo:i.memo}});}
 send(res,404,{detail:'not found'});
}).listen(port,'127.0.0.1',()=>console.log('MOCK LNbits (fixture) on http://127.0.0.1:'+port));
