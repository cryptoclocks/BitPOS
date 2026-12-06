// BitPOS LN edition (2026-12-06). Local preview API on 127.0.0.1:3071 against a disposable
// loopback database and the MOCK LNbits fixture. Never points at the real node or server DB.
const db=new URL(process.env.DATABASE_URL??'');
if(db.hostname!=='127.0.0.1'||db.port!=='55491')throw Error('dev-api only runs against the local LN test database (127.0.0.1:55491)');
if(!/^http:\/\/127\.0\.0\.1:/.test(process.env.LNBITS_URL??''))throw Error('dev-api only talks to a loopback (mock) LNbits');
const port=Number(process.env.BITPOS_LN_DEV_API_PORT??3071);
const {server}=await import('../../apps/api/src/index');
server.listen(port,'127.0.0.1',()=>console.log(`BitPOS API (LN preview) on http://127.0.0.1:${port}`));
