// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Lightning-only worker for the hosted LN edition (compose project bitpos-ln).
// The full worker (apps/worker/src/index.ts) also signs Solana refunds, payouts and loyalty badges and is already
// run by bitpos-runtime against the same database; running it twice would duplicate that work. This entry runs
// only the Lightning reconciliation lane, which is safe to run beside it.
import {pool} from '../../../api/src/db';
import {lnDeps} from '../../../api/src/ln/http';
import {runWorkerLanes} from '../lanes';
import {tickLightning} from './lightning';

async function run(){
 if(!lnDeps())throw Error('Lightning is not configured: set LNBITS_URL and LN_WALLETS_FILE');
 const stop=new AbortController(),shutdown=()=>stop.abort();
 process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 console.log('BitPOS LN worker: Lightning reconciliation lane only');
 try{await runWorkerLanes([{tick:tickLightning,unavailable:'Lightning invoice reconciliation unavailable; durable state retained'}],stop.signal);}
 finally{await pool.end();}
}
if(process.argv[1]?.endsWith('/worker/src/ln/main.ts'))void run().catch(error=>{console.error(error instanceof Error?error.message:'LN worker failed');process.exit(1);});
