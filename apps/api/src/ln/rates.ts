// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// BTC price feed for THB→sats and USD→sats quotes. LNbits itself has no internet
// by design, so BitPOS fetches prices and freezes the result on each invoice.
import {medianMinor,priceToMinor2,spreadBps} from './amount';

export interface RateSource {name:string;currency:'THB'|'USD';url:string;pick:(json:unknown)=>unknown;}
export interface RateQuote {currency:'THB'|'USD';minor2PerBtc:bigint;observedAt:Date;sources:{name:string;minor2PerBtc:string}[];}
type Fetcher=(url:string,signal:AbortSignal)=>Promise<unknown>;

const at=(json:unknown,...path:string[]):unknown=>path.reduce<unknown>((v,k)=>v&&typeof v==='object'?(v as Record<string,unknown>)[k]:undefined,json);

/** Public, keyless endpoints. Each currency needs at least two agreeing sources. */
export const DEFAULT_SOURCES:readonly RateSource[]=[
 {name:'coingecko',currency:'THB',url:'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=thb',pick:j=>at(j,'bitcoin','thb')},
 {name:'coinbase',currency:'THB',url:'https://api.coinbase.com/v2/prices/BTC-THB/spot',pick:j=>at(j,'data','amount')},
 {name:'bitkub',currency:'THB',url:'https://api.bitkub.com/api/market/ticker?sym=THB_BTC',pick:j=>at(j,'THB_BTC','last')},
 {name:'coingecko',currency:'USD',url:'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',pick:j=>at(j,'bitcoin','usd')},
 {name:'coinbase',currency:'USD',url:'https://api.coinbase.com/v2/prices/BTC-USD/spot',pick:j=>at(j,'data','amount')},
 {name:'kraken',currency:'USD',url:'https://api.kraken.com/0/public/Ticker?pair=XBTUSD',pick:j=>{const r=at(j,'result');const first=r&&typeof r==='object'?Object.values(r as Record<string,unknown>)[0]:undefined;return at(first,'c','0');}},
];

const defaultFetcher:Fetcher=async(url,signal)=>{
 const res=await fetch(url,{signal,headers:{accept:'application/json','user-agent':'bitpos-ln-rates/1'}});
 if(!res.ok)throw Error('Rate source HTTP '+res.status);
 const text=await res.text();if(text.length>65536)throw Error('Rate source response too large');
 return JSON.parse(text);
};

export interface RateFeedOptions {sources?:readonly RateSource[];fetcher?:Fetcher;cacheMs?:number;maxSpreadBps?:number;minSources?:number;timeoutMs?:number;now?:()=>number;}

/** Median of agreeing sources, cached briefly. Refuses to quote if sources disagree or are missing. */
export function createRateFeed(options:RateFeedOptions={}){
 const sources=options.sources??DEFAULT_SOURCES,fetcher=options.fetcher??defaultFetcher;
 const cacheMs=options.cacheMs??30_000,maxSpread=BigInt(options.maxSpreadBps??150),minSources=options.minSources??2;
 const timeoutMs=options.timeoutMs??4_000,now=options.now??Date.now;
 const cache=new Map<string,{at:number;quote:RateQuote}>();
 const inflight=new Map<string,Promise<RateQuote>>();
 async function load(currency:'THB'|'USD'):Promise<RateQuote>{
  const picked=sources.filter(s=>s.currency===currency);
  const results=await Promise.all(picked.map(async s=>{
   const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),timeoutMs);
   try{return {name:s.name,minor2PerBtc:priceToMinor2(s.pick(await fetcher(s.url,ctrl.signal)))};}
   catch{return null;}finally{clearTimeout(timer);}
  }));
  const ok=results.filter((r):r is {name:string;minor2PerBtc:bigint}=>r!==null);
  if(ok.length<minSources)throw Error('RATE_UNAVAILABLE');
  const median=medianMinor(ok.map(r=>r.minor2PerBtc));
  if(spreadBps(ok.map(r=>r.minor2PerBtc),median)>maxSpread)throw Error('RATE_DISAGREEMENT');
  return {currency,minor2PerBtc:median,observedAt:new Date(now()),sources:ok.map(r=>({name:r.name,minor2PerBtc:r.minor2PerBtc.toString()}))};
 }
 return {
  async quote(currency:'THB'|'USD'):Promise<RateQuote>{
   const hit=cache.get(currency);if(hit&&now()-hit.at<cacheMs)return hit.quote;
   let p=inflight.get(currency);
   if(!p){p=load(currency).then(q=>{cache.set(currency,{at:now(),quote:q});return q;}).finally(()=>inflight.delete(currency));inflight.set(currency,p);}
   return p;
  },
 };
}
export type RateFeed=ReturnType<typeof createRateFeed>;
