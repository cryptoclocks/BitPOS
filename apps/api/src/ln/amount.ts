// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Integer-only money helpers for the Lightning rail. No floating point touches an amount.

/** Fiat currency of a BitPOS quote, mapped to the price feed it needs. USDG is priced as USD. */
export type LnFiat='THB'|'USD'|'USDG';
export function rateCurrency(currency:LnFiat):'THB'|'USD'{return currency==='THB'?'THB':'USD';}

const DECIMAL=/^(0|[1-9][0-9]{0,15})(?:\.([0-9]{1,12}))?$/;

/**
 * Parse a positive decimal price (string or JSON number) into integer minor units
 * at 2 decimals (satang / cents per 1 BTC). Extra digits are truncated, never rounded up.
 */
export function priceToMinor2(value:unknown):bigint{
 let text:string;
 if(typeof value==='number'){if(!Number.isFinite(value)||value<=0)throw Error('Invalid price');text=value.toFixed(8).replace(/0+$/,'').replace(/\.$/,'');}
 else if(typeof value==='string')text=value.trim();
 else throw Error('Invalid price');
 const m=DECIMAL.exec(text);if(!m)throw Error('Invalid price');
 const minor=BigInt(m[1])*100n+BigInt(((m[2]??'')+'00').slice(0,2));
 if(minor<=0n)throw Error('Invalid price');
 return minor;
}

/**
 * sats = ceil(total / 10^decimals / (rate / 100) * 1e8)
 *      = ceil(total * 100 * 1e8 / (10^decimals * rate))
 * Rounds up so the merchant never receives less than the quoted fiat amount.
 */
export function satsForFiat(totalMinor:bigint,decimals:number,rateMinor2PerBtc:bigint):bigint{
 if(totalMinor<=0n)throw Error('Invalid total');
 if(!Number.isInteger(decimals)||decimals<0||decimals>6)throw Error('Invalid decimals');
 if(rateMinor2PerBtc<=0n)throw Error('Invalid rate');
 const num=totalMinor*100n*100_000_000n,den=10n**BigInt(decimals)*rateMinor2PerBtc;
 return (num+den-1n)/den;
}

/** Median of positive bigints (lower median for even counts keeps it conservative for the customer). */
export function medianMinor(values:readonly bigint[]):bigint{
 if(!values.length)throw Error('No values');
 const sorted=[...values].sort((a,b)=>a<b?-1:a>b?1:0);
 return sorted[Math.floor((sorted.length-1)/2)];
}

/** Largest relative spread between any value and the median, in basis points. */
export function spreadBps(values:readonly bigint[],median:bigint):bigint{
 let worst=0n;for(const v of values){const d=v>median?v-median:median-v;const bps=d*10_000n/median;if(bps>worst)worst=bps;}
 return worst;
}

/** Deterministic memo that binds an invoice to its order (checked again at verification). */
export function invoiceMemo(orderId:string){return 'BitPOS order '+orderId;}
