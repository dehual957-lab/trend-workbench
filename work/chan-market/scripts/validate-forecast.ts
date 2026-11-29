import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {validateForecast,type ForecastValidationInput} from '../lib/forecast-validation.ts';
import {runPhase0Backtest,type Phase0EntryMode,type Phase0Options} from '../lib/forecast-phase0.ts';
import type {MarketData} from '../lib/market-types';
import {candleAvailableAt} from '../lib/timeframe-context.ts';
import {fetchHistoricalMinutes} from '../lib/historical-minutes.ts';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const defaultOutput=resolve(repo,'../../outputs/forecast-validation');
const sha256=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const engineFiles=[
  'lib/chan.ts','lib/market-types.ts','lib/trade-plans.ts','lib/forecast.ts','lib/forecast-types.ts','lib/market-regime.ts',
  'lib/confluence.ts','lib/confluence-types.ts','lib/timeframe-context.ts','lib/forecast-journal.ts','lib/forecast-audit.ts',
  'lib/higher-from-primary.ts','lib/equity-four-hour.ts','lib/equity-calendar.ts','lib/equity-calendar-data.ts',
  'lib/commodity-session.ts','lib/commodity-analysis.ts','lib/forecast-validation.ts','lib/forecast-validation-minutes.ts',
  'lib/historical-minutes.ts','lib/forecast-phase0.ts','scripts/validate-forecast.ts',
];
async function engineHashes(){return Object.fromEntries(await Promise.all(engineFiles.map(async p=>[p,sha256(await readFile(resolve(repo,p)))])));}
async function loadJson(path:string){return JSON.parse(await readFile(path,'utf8'));}

async function reviewSample(input:ForecastValidationInput,online:boolean) {
  const preliminary=validateForecast(input);
  const starts=[...new Set(preliminary.windows.flatMap(window=>window.minuteReviewTimes))].sort((a,b)=>a-b);
  const audit={conflictBars:starts.length,lookupAttempts:0,retrievedBars:0,errors:[] as {time:number;message:string}[]};
  if(!online||input.minute||input.primary.instrument.market!=='crypto'||input.primary.interval==='1m')
    return {input,report:preliminary,audit};
  let minute:MarketData|undefined;
  for(const start of starts){
    const end=candleAvailableAt({time:start},'crypto',input.primary.interval);
    audit.lookupAttempts++;
    try{
      const batch=await fetchHistoricalMinutes(input.primary,start,end);
      if(!minute)minute=batch;
      else{minute.candles.push(...batch.candles);minute.asOf=batch.asOf;}
      audit.retrievedBars++;
    }catch(error){audit.errors.push({time:start,message:error instanceof Error?error.message:'Minute history unavailable'});}
  }
  const enriched=minute?{...input,minute}:input;
  return {input:enriched,report:minute?validateForecast(enriched):preliminary,audit};
}

/** Flags that change parse structure rather than add cost assumptions. */
const PHASE0_VALUELESS=new Set(['--pessimistic-intrabar','--no-chase-limit']);
/** Every Phase 0 research flag; presence of any one switches to the Phase 0 engine. */
const PHASE0_VALUED=new Set(['--fee-bps','--slippage-bps','--funding-bps-8h','--entry-mode','--oos-ratio','--output-json','--limit-ttl-bars','--warmup-fraction','--minimum-completed','--analysis-window']);

interface ParsedArgs {positional:string[];flags:Map<string,string|true>;phase0:boolean;online:boolean}

/** Backward compatible parser: unknown positional arguments keep their old meaning. */
export function parseValidationArgs(args:string[]):ParsedArgs {
  const positional:string[]=[];const flags=new Map<string,string|true>();let phase0=false,online=false;
  for(let i=0;i<args.length;i++){
    const raw=args[i];
    if(raw==='--minute-review'){online=true;continue;}
    if(!raw.startsWith('--')){positional.push(raw);continue;}
    const eq=raw.indexOf('='),name=eq>=0?raw.slice(0,eq):raw,inline=eq>=0?raw.slice(eq+1):undefined;
    if(PHASE0_VALUELESS.has(name)){flags.set(name,true);phase0=true;continue;}
    if(PHASE0_VALUED.has(name)){
      const value=inline??args[++i];
      if(value===undefined)throw new Error(`${name} requires a value.`);
      flags.set(name,value);phase0=true;continue;
    }
    throw new Error(`Unknown option ${name}. Phase 0 flags: --fee-bps --slippage-bps --funding-bps-8h --entry-mode --pessimistic-intrabar --oos-ratio --output-json --no-chase-limit --limit-ttl-bars --warmup-fraction --minimum-completed`);
  }
  return {positional,flags,phase0,online};
}

function numberFlag(flags:Map<string,string|true>,name:string,fallback:number):number {
  const value=flags.get(name);
  if(value===undefined)return fallback;
  if(value===true)throw new Error(`${name} requires a numeric value.`);
  const parsed=Number(value);
  if(!Number.isFinite(parsed))throw new Error(`${name} must be a finite number.`);
  return parsed;
}

export function phase0OptionsFromArgs(parsed:ParsedArgs):Phase0Options {
  const entryMode=String(parsed.flags.get('--entry-mode')??'market');
  if(entryMode!=='market'&&entryMode!=='limit_mid')throw new Error('--entry-mode must be market or limit_mid.');
  const options:Phase0Options={
    feeBps:numberFlag(parsed.flags,'--fee-bps',0),
    slippageBps:numberFlag(parsed.flags,'--slippage-bps',0),
    fundingBps8h:numberFlag(parsed.flags,'--funding-bps-8h',0),
    entryMode:entryMode as Phase0EntryMode,
    pessimisticIntrabar:parsed.flags.has('--pessimistic-intrabar'),
    oosRatio:numberFlag(parsed.flags,'--oos-ratio',.3),
    chaseLimit:!parsed.flags.has('--no-chase-limit'),
    limitTtlBars:numberFlag(parsed.flags,'--limit-ttl-bars',2),
    warmupFraction:numberFlag(parsed.flags,'--warmup-fraction',.4),
    minimumCompleted:numberFlag(parsed.flags,'--minimum-completed',30),
    analysisWindow:numberFlag(parsed.flags,'--analysis-window',0),
  };
  return options;
}

/** Phase 0 path: one input snapshot in, one all-cost IS/OOS report out. */
async function runPhase0Cli(parsed:ParsedArgs,outputJson:string|undefined):Promise<unknown> {
  const [inputArg]=parsed.positional;
  if(!inputArg)throw new Error('Usage: node --experimental-strip-types scripts/validate-forecast.ts INPUT.json [REPORT.json] --fee-bps N --slippage-bps N --entry-mode market|limit_mid --oos-ratio 0.3 --output-json PATH');
  const options=phase0OptionsFromArgs(parsed);
  const path=resolve(inputArg),raw=await loadJson(path);
  if(!raw.primary)throw new Error('Phase 0 mode needs {"primary": MarketData}.');
  const primary:MarketData=raw.primary;
  const before=await engineHashes();
  const result=runPhase0Backtest(primary,options);
  const after=await engineHashes();
  if(JSON.stringify(before)!==JSON.stringify(after))throw new Error('Source changed during the Phase 0 backtest. Re-run.');
  const payload={...result,provenance:{inputSha256:sha256(await readFile(path)),engineSha256:before}};
  const target=resolve(outputJson??parsed.positional[1]??`${path}.phase0-report.json`);
  await mkdir(dirname(target),{recursive:true});
  await writeFile(target,JSON.stringify(payload,null,2));
  console.log(JSON.stringify({
    output:target,symbol:result.data.symbol,interval:result.data.interval,
    entryMode:result.method.entryMode,fees:result.method.fees,
    inSample:{completed:result.inSample.stats.completed,meanNetReturnPct:result.inSample.stats.meanNetReturnPct},
    outOfSample:{completed:result.outOfSample.stats.completed,meanNetReturnPct:result.outOfSample.stats.meanNetReturnPct,sharpe:result.outOfSample.stats.sharpeAnnualized},
    gate:result.gate,
  }));
  return payload;
}

/** Defaults to offline reproduction. --minute-review looks up original-venue minutes only for ambiguous bars. */
export async function runForecastValidationCli(args:string[]):Promise<unknown> {
  const parsed=parseValidationArgs(args),online=parsed.online;
  if(parsed.phase0){
    const outputJson=typeof parsed.flags.get('--output-json')==='string'?String(parsed.flags.get('--output-json')):undefined;
    return runPhase0Cli(parsed,outputJson);
  }
  const [inputArg,outputArg]=parsed.positional;
  if(!inputArg)throw new Error('Usage: node --experimental-strip-types scripts/validate-forecast.ts INPUT.json REPORT.json [--minute-review]');
  const before=await engineHashes();
  const path=resolve(inputArg),raw=await loadJson(path);
  if(Array.isArray(raw.samples)) {
    const output=resolve(outputArg??defaultOutput);await mkdir(output,{recursive:true});
    const results=[];
    for(const sample of raw.samples) {
      if(typeof sample.name!=='string'||!/^[a-zA-Z0-9._-]+$/.test(sample.name)||typeof sample.inputPath!=='string')throw new Error('Manifest sample needs a simple name and inputPath.');
      results.push(await runForecastValidationCli([resolve(dirname(path),sample.inputPath),resolve(output,`${sample.name}.report.json`),...(online?['--minute-review']:[])]));
    }
    return results;
  }
  const input:ForecastValidationInput=raw.primary?raw:{primary:raw};
  const reviewed=await reviewSample(input,online),report=reviewed.report,after=await engineHashes();
  if(JSON.stringify(before)!==JSON.stringify(after))throw new Error('Source changed during validation. Re-run.');
  const output=resolve(outputArg??`${path}.forecast-report.json`);await mkdir(dirname(output),{recursive:true});
  const evidence=reviewed.input!==input?JSON.stringify(reviewed.input,null,2):null;
  if(evidence)await writeFile(output+'.input.json',evidence);
  const result={...report,minuteReview:reviewed.audit,provenance:{inputSha256:sha256(await readFile(path)),...(evidence?{normalizedSourceFile:output+'.input.json',normalizedSourceSha256:sha256(evidence)}:{})},engineSha256:before};
  await writeFile(output,JSON.stringify(result,null,2));
  console.log(JSON.stringify({output,baseline:report.baseline,shadow:report.shadow,windows:report.windows.length}));
  return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)runForecastValidationCli(process.argv.slice(2)).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
