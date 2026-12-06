// BitPOS LN edition (2026-12-06). Apply all migrations (incl. 6xx_ln) to a disposable loopback DB (LN_TEST_DATABASE_URL).
import pg from 'pg';import fs from 'node:fs';
// Every migration in order (the current API code needs the candidate ones too), LN 6xx last by name.
// LN_MIGRATIONS_DIR may point at a merged set (e.g. this branch + other editions' files) to mirror the server ledger.
const dir=process.env.LN_MIGRATIONS_DIR??'supabase/migrations';
const m=fs.readdirSync(dir).filter(n=>n.endsWith('.sql')).sort();
if(!/^postgresql:\/\/[^@]*@127\.0\.0\.1:[0-9]+\//.test(process.env.LN_TEST_DATABASE_URL??''))throw Error('Loopback test database only');
const db=new pg.Client({connectionString:process.env.LN_TEST_DATABASE_URL!});await db.connect();
for(const name of m){let sql=fs.readFileSync(dir+'/'+name,'utf8');
 if(name==='029_coffee_copilot.sql'){const assertion="DO $$ BEGIN IF (SELECT count(*) FROM ai_free_requests WHERE purpose='promotion')<3 THEN RAISE EXCEPTION 'Expected at least three historical Gemini starts; reconcile history before rollout'; END IF; END $$;";if(sql.split(assertion).length!==2)throw Error('029 override no longer matches');sql=sql.replace(assertion,'-- empty disposable test DB');}
 try{await db.query('BEGIN');await db.query(sql);await db.query('COMMIT');}catch(e:any){await db.query('ROLLBACK');console.error('FAIL',name,e.message);process.exit(1);}}
console.log('applied',m.length);await db.end();
