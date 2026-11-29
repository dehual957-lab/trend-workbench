/** Phase 0 data acquisition: paginated Binance spot klines + real funding history.
 * Research only: no credentials, no order endpoints, no state changes.
 *
 * Usage:
 *   node --experimental-strip-types scripts/phase0-fetch.ts --symbols BTCUSDT,ETHUSDT,SOLUSDT --intervals 1h,4h --years 2 --out ../../outputs/phase0-cache
 */
import {writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Candle,Instrument,Interval,MarketData} from '../lib/market-types';

const SPOT='https://api.binance.com/api/v3/klines';
const FUNDING='https://fapi.binance.com/fapi/v1/fundingRate';
const DAY=86400;
const INTERVAL_SECONDS:Record<string,number>={'1h':3600,'4h':14400,'1d':DAY};
const NAMES:Record<string,string>={BTCUSDT:'比特币 Bitcoin',ETHUSDT:'以太坊 Ethereum',SOLUSDT:'Solana'};

type Args={symbols:string[];intervals:string[];years:number;out:string;sleepMs:number};

function parseArgs(argv:string[]):Args {
  const values=new Map<string,string>();
  for(let i=0;i<argv.length;i++){
    const arg=argv[i];
    if(!arg.startsWith('--'))continue;
    values.set(arg.slice(2),argv[++i]??'');
  }
  const symbols=(values.get('symbols')??'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s=>s.trim()).filter(Boolean);
  const intervals=(values.get('intervals')??'1h,4h').split(',').map(s=>s.trim()).filter(Boolean);
  const years=Number(values.get('years')??'2');
  const out=values.get('out')??'../../outputs/phase0-cache';
  const sleepMs=Number(values.get('sleep-ms')??'250');
  if(!symbols.length||!intervals.length||!Number.isFinite(years)||years<=0)throw new Error('Invalid --symbols/--intervals/--years.');
  for(const interval of intervals)if(!INTERVAL_SECONDS[interval])throw new Error(`Unsupported interval ${interval}.`);
  return {symbols,intervals,years,out,sleepMs};
}

const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function getJson(url:string,attempt=1):Promise<unknown> {
  const response=await fetch(url,{headers:{'User-Agent':'trend-workbench-phase0/1.0'}});
  if(response.status===429||response.status===418){
    const retry=Number(response.headers.get('retry-after')??'5');
    if(attempt>5)throw new Error(`Binance rate limit persists for ${url}`);
    await sleep(Math.max(1000,retry*1000));
    return getJson(url,attempt+1);
  }
  if(!response.ok)throw new Error(`Binance ${response.status} for ${url}`);
  return response.json();
}

/** Forward pagination from an explicit start so the window is reproducible. */
async function fetchKlines(symbol:string,interval:string,startMs:number,endMs:number,sleepMs:number):Promise<Candle[]> {
  const candles:Candle[]=[];
  let cursor=startMs;
  const step=INTERVAL_SECONDS[interval]*1000;
  for(let page=0;page<400;page++){
    const url=`${SPOT}?symbol=${symbol}&interval=${interval}&limit=1000&startTime=${cursor}&endTime=${endMs}`;
    const rows=await getJson(url) as unknown[][];
    if(!Array.isArray(rows)||!rows.length)break;
    for(const row of rows){
      const openTime=Number(row[0]),closeTime=Number(row[6]);
      // A bar is only retained once its close time has passed.
      if(closeTime>=Date.now())continue;
      candles.push({
        time:Math.floor(openTime/1000),
        open:Number(row[1]),high:Number(row[2]),low:Number(row[3]),close:Number(row[4]),
        volume:Number(row[5]),closed:true,
      });
    }
    const lastOpen=Number(rows.at(-1)![0]);
    if(rows.length<1000||lastOpen+step>endMs)break;
    cursor=lastOpen+step;
    await sleep(sleepMs);
  }
  candles.sort((a,b)=>a.time-b.time);
  return candles;
}

/** Real funding history (8h cadence on USDT-M perpetuals). */
async function fetchFunding(symbol:string,startMs:number,endMs:number,sleepMs:number):Promise<{count:number;meanBps:number;medianBps:number;p10Bps:number;p90Bps:number;samples:{time:number;bps:number}[]}> {
  const samples:{time:number;bps:number}[]=[];
  let cursor=startMs;
  for(let page=0;page<50;page++){
    const url=`${FUNDING}?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const rows=await getJson(url) as {fundingTime:number;fundingRate:string}[];
    if(!Array.isArray(rows)||!rows.length)break;
    for(const row of rows)samples.push({time:Math.floor(row.fundingTime/1000),bps:Number(row.fundingRate)*10000});
    const last=rows.at(-1)!.fundingTime;
    if(rows.length<1000)break;
    cursor=last+1;
    await sleep(sleepMs);
  }
  samples.sort((a,b)=>a.time-b.time);
  const values=samples.map(s=>s.bps).filter(Number.isFinite);
  const mean=values.length?values.reduce((a,b)=>a+b,0)/values.length:0;
  const sorted=[...values].sort((a,b)=>a-b);
  const pick=(q:number)=>sorted.length?sorted[Math.min(sorted.length-1,Math.max(0,Math.round((sorted.length-1)*q)))]:0;
  const median=sorted.length?(sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2:0;
  return {count:samples.length,meanBps:mean,medianBps:median,p10Bps:pick(.1),p90Bps:pick(.9),samples};
}

function instrument(symbol:string):Instrument {
  return {id:`crypto:${symbol}`,market:'crypto',symbol,name:NAMES[symbol]??symbol,exchange:'Binance',currency:'USDT'};
}

export async function fetchPhase0Data(args:Args) {
  const endMs=Date.now(),startMs=endMs-args.years*365*DAY*1000;
  const outDir=resolve(args.out);
  await mkdir(outDir,{recursive:true});
  const manifest:{generatedAt:string;years:number;window:{start:string;end:string};files:{file:string;symbol:string;interval:string;bars:number;firstTime:number;lastTime:number;sha256:string;bytes:number}[];funding:{symbol:string;count:number;meanBps:number;medianBps:number;p10Bps:number;p90Bps:number;file:string}[]}={generatedAt:new Date().toISOString(),years:args.years,window:{start:new Date(startMs).toISOString(),end:new Date(endMs).toISOString()},files:[],funding:[]};
  for(const symbol of args.symbols){
    for(const interval of args.intervals){
      const candles=await fetchKlines(symbol,interval,startMs,endMs,args.sleepMs);
      const data:MarketData={
        instrument:instrument(symbol),interval:interval as Interval,candles,
        source:'Binance 现货',asOf:new Date().toISOString(),
        delayNotice:'Phase 0 research snapshot: closed Binance spot klines only.',
        adjustment:'不复权',warnings:[],availableIntervals:['1h','4h','1d'] as Interval[],
      };
      const json=JSON.stringify({primary:data});
      const file=join(outDir,`${symbol}-${interval}.json`);
      await writeFile(file,json);
      manifest.files.push({file,symbol,interval,bars:candles.length,firstTime:candles[0]?.time??0,lastTime:candles.at(-1)?.time??0,sha256:createHash('sha256').update(json).digest('hex'),bytes:Buffer.byteLength(json)});
      console.log(JSON.stringify({symbol,interval,bars:candles.length,first:new Date((candles[0]?.time??0)*1000).toISOString().slice(0,10),last:new Date((candles.at(-1)?.time??0)*1000).toISOString().slice(0,10)}));
      await sleep(args.sleepMs);
    }
    const funding=await fetchFunding(symbol,startMs,endMs,args.sleepMs);
    const fundingFile=join(outDir,`${symbol}-funding.json`);
    await writeFile(fundingFile,JSON.stringify(funding,null,2));
    manifest.funding.push({symbol,count:funding.count,meanBps:funding.meanBps,medianBps:funding.medianBps,p10Bps:funding.p10Bps,p90Bps:funding.p90Bps,file:fundingFile});
    console.log(JSON.stringify({symbol,fundingSamples:funding.count,meanBps:Number(funding.meanBps.toFixed(4))}));
  }
  const manifestFile=join(outDir,'manifest.json');
  await writeFile(manifestFile,JSON.stringify(manifest,null,2));
  console.log(JSON.stringify({manifest:manifestFile,files:manifest.files.length}));
  return {manifest,manifestFile};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  fetchPhase0Data(parseArgs(process.argv.slice(2))).then(result=>{
    console.log(JSON.stringify({ok:true,manifest:result.manifestFile}));
  }).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
}
