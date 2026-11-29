/** Phase 0 task 0.3: walk-forward repainting audit (structure-level).
 *
 * Feeds only candles[0..t] into the real strategy chain for every t and compares
 * that live snapshot with a single full-history run of the same series.
 *
 * A "retro plan at t" cannot be rebuilt from the full run: buildForecast()
 * requires a self-consistent analysis snapshot (`analysis.macd.at(-1)` and
 * `matchesInput`; see lib/forecast.ts), and the engine keeps no per-bar
 * snapshots. This audit therefore measures the revisions that produce plan
 * repainting, using index-keyed structures:
 *   M1 stroke confirmation lag      - bars of hindsight a stroke needs
 *   M2 centre revision              - same startIndex: disappeared / drift / status
 *   M3 signal survival              - same index: survived / disappeared
 *   M4 stroke endpoint revision     - same to.index: endpoint price/time rewritten?
 *   M5 plan anchor churn / flips    - consecutive ready plans: anchor or side changed?
 *
 * Usage:
 *   node --experimental-strip-types scripts/audit-repainting.ts INPUT.json OUTPUT.json [--from 500] [--to 719]
 */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {analyze} from '../lib/chan.ts';
import {buildForecast} from '../lib/forecast.ts';
import {deriveHigherFromPrimary} from '../lib/higher-from-primary.ts';
import {candleAvailableAt,higherInterval} from '../lib/timeframe-context.ts';
import type {Analysis,Candle,Center,MarketData,Signal,StructureLine} from '../lib/market-types';

export interface RepaintingOptions {from:number;to:number}

interface LiveSnapshot {
  index:number;time:number;
  direction:'long'|'short'|'neutral'|'unavailable';
  plan:{zoneLow:number;zoneHigh:number;trigger:number;stop:number;tp1:number;tp2:number;anchorTime:number}|null;
  strokes:StructureLine[];centers:Center[];signals:Signal[];
}

function percentile(values:readonly number[],q:number):number|null {
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  const position=(sorted.length-1)*q;
  const low=Math.floor(position),high=Math.ceil(position);
  return sorted[low]+(sorted[high]-sorted[low])*(position-low);
}
const mean=(values:readonly number[])=>values.length?values.reduce((a,b)=>a+b,0)/values.length:null;
const pctOf=(part:number,total:number)=>total?part/total*100:null;

function closedCandles(data:MarketData):Candle[] {
  return data.candles.filter(c=>c.closed!==false&&[c.open,c.high,c.low,c.close].every(Number.isFinite)&&c.high>=Math.max(c.open,c.close)&&c.low<=Math.min(c.open,c.close));
}

function liveAt(data:MarketData,candles:readonly Candle[],index:number):LiveSnapshot {
  const prefix=candles.slice(0,index+1);
  const asOf=candleAvailableAt(candles[index],data.instrument.market,data.interval,data.source);
  const snapshot:MarketData={...data,candles:prefix,asOf:new Date(asOf*1000).toISOString()};
  const higher=deriveHigherFromPrimary(snapshot);
  const expected=higherInterval(data.instrument.market,data.interval);
  const context={market:data.instrument.market,symbol:data.instrument.symbol,interval:data.interval,source:data.source,adjustment:data.adjustment};
  const analysis:Analysis=analyze(prefix,{
    penMode:'new',skipCalibration:true,skipTradePlans:true,
    context:{...context,higher:higher?{interval:higher.interval,status:'ready',data:higher}:{interval:expected??data.interval,status:'none'}},
  } as Parameters<typeof analyze>[1]);
  const forecast=buildForecast(prefix,analysis,{...context,asOf});
  const readySide=forecast.status==='ready'&&forecast.direction!=='neutral'
    ?(forecast.direction==='long'?forecast.long:forecast.short):null;
  const geometry=readySide&&readySide.status==='ready'?readySide:null;
  return {
    index,time:candles[index].time,
    direction:forecast.status==='ready'?forecast.direction:'unavailable',
    plan:geometry?{
      zoneLow:geometry.zoneLow,zoneHigh:geometry.zoneHigh,trigger:geometry.triggerPrice,
      stop:geometry.invalidationPrice,tp1:geometry.targets[0].price,tp2:geometry.targets[1].price,
      anchorTime:geometry.anchor.time??0,
    }:null,
    strokes:analysis.strokes.filter(line=>line.confirmed),centers:analysis.centers,signals:analysis.signals,
  };
}

export function auditRepainting(data:MarketData,options:RepaintingOptions) {
  const candles=closedCandles(data);
  const from=options.from,to=options.to;
  if(!Number.isInteger(from)||!Number.isInteger(to)||from<60||to>=candles.length||to<=from)throw new Error('Need 60 <= from < to < closedBars.');
  const full:Analysis=analyze(candles,{penMode:'new',skipCalibration:true,skipTradePlans:true} as Parameters<typeof analyze> [1]);
  const fullCenters=new Map<number,Center>();
  for(const center of full.centers)if(!fullCenters.has(center.startIndex))fullCenters.set(center.startIndex,center);
  const fullSignals=new Map<number,Signal>();
  for(const signal of full.signals)if(!fullSignals.has(signal.index))fullSignals.set(signal.index,signal);
  const fullStrokesByTo=new Map<number,StructureLine>();
  for(const stroke of full.strokes)if(!fullStrokesByTo.has(stroke.to.index))fullStrokesByTo.set(stroke.to.index,stroke);

  const centerRows:{matched:number;disappeared:number;drifts:number[];statusChanged:number}[]=[];
  const signalRows:{total:number;survived:number;disappeared:number}[]=[];
  const strokeRows:{checked:number;missing:number;priceRewritten:number;maxDriftPct:number}[]=[];
  const planRows:{index:number;time:number;side:string;anchorTime:number;anchorChanged:boolean;sideFlipped:boolean;directionKey:string}[]=[];
  const liveAtCache=new Map<number,LiveSnapshot>();
  let directionalPlans=0;

  for(let index=from;index<=to;index++){
    const live=liveAt(data,candles,index);
    liveAtCache.set(index,live);

    let matched=0,missing=0,statusChanged=0;const drifts:number[]=[];
    for(const center of live.centers){
      const retro=fullCenters.get(center.startIndex);
      if(!retro){missing++;continue;}
      matched++;
      const reference=Math.max(Math.abs(center.high),1e-9);
      drifts.push(Math.abs(retro.high-center.high)/reference*100);
      if(retro.status!==center.status)statusChanged++;
    }
    centerRows.push({matched,disappeared:missing,drifts,statusChanged});

    let survived=0,disappeared=0;
    for(const signal of live.signals){if(fullSignals.has(signal.index))survived++;else disappeared++;}
    signalRows.push({total:live.signals.length,survived,disappeared});

    let checked=0,strokeMissing=0,priceRewritten=0,maxDrift=0;
    for(const stroke of live.strokes){
      const retro=fullStrokesByTo.get(stroke.to.index);
      checked++;
      if(!retro){strokeMissing++;continue;}
      const drift=Math.abs(retro.to.price-stroke.to.price)/Math.max(Math.abs(stroke.to.price),1e-9)*100;
      if(drift>1e-9)priceRewritten++;
      if(drift>maxDrift)maxDrift=drift;
    }
    strokeRows.push({checked,missing:strokeMissing,priceRewritten,maxDriftPct:maxDrift});

    if(live.plan){
      directionalPlans++;
      const previous=planRows.at(-1);
      const anchorChanged=previous?previous.anchorTime!==live.plan.anchorTime:false;
      const sideFlipped=previous?previous.side!==live.direction:false;
      planRows.push({index,time:live.time,side:live.direction,anchorTime:live.plan.anchorTime,anchorChanged,sideFlipped,directionKey:live.direction});
    }
  }

  const centerTotals=centerRows.reduce((acc,row)=>({matched:acc.matched+row.matched,disappeared:acc.disappeared+row.disappeared,statusChanged:acc.statusChanged+row.statusChanged}),{matched:0,disappeared:0,statusChanged:0});
  const allDrifts=centerRows.flatMap(row=>row.drifts);
  const signalTotals=signalRows.reduce((acc,row)=>({total:acc.total+row.total,survived:acc.survived+row.survived,disappeared:acc.disappeared+row.disappeared}),{total:0,survived:0,disappeared:0});
  const strokeTotals=strokeRows.reduce((acc,row)=>acc+row.checked,0);
  const strokeMissing=strokeRows.reduce((acc,row)=>acc+row.missing,0);
  const strokeRewritten=strokeRows.reduce((acc,row)=>acc+row.priceRewritten,0);
  const lagValues=full.strokes.filter(line=>line.confirmed).map(line=>line.confirmedAt-line.to.index);
  const lagHistogram:Record<string,number>={};
  for(const lag of lagValues){const key=lag<=0?'0':lag===1?'1':lag===2?'2':lag<=4?'3-4':lag<=8?'5-8':'>8';lagHistogram[key]=(lagHistogram[key]??0)+1;}

  // Hindsight comparison at the measured confirmation lag: how much the entry
  // trigger and stop move once the structures that a plan relies on are final.
  const lagBars=Math.max(1,Math.round(percentile(lagValues,.5)??0));
  const planByIndex=new Map(planRows.map(row=>[row.index,row]));
  const lagLevels:{index:number;triggerOffsetPct:number;stopOffsetPct:number;sideSame:boolean}[]=[];
  for(const row of planRows){
    const later=planByIndex.get(row.index+lagBars);
    if(!later)continue;
    const current=liveAtCache.get(row.index),ahead=liveAtCache.get(row.index+lagBars);
    if(!current?.plan||!ahead?.plan)continue;
    lagLevels.push({
      index:row.index,
      triggerOffsetPct:Math.abs(ahead.plan.trigger-current.plan.trigger)/Math.max(Math.abs(current.plan.trigger),1e-9)*100,
      stopOffsetPct:Math.abs(ahead.plan.stop-current.plan.stop)/Math.max(Math.abs(current.plan.stop),1e-9)*100,
      sideSame:row.side===later.side,
    });
  }
  const lagComparison={
    lagBars,pairs:lagLevels.length,
    directionDriftPct:pctOf(lagLevels.filter(row=>!row.sideSame).length,lagLevels.length),
    triggerOffsetPct:{mean:mean(lagLevels.map(r=>r.triggerOffsetPct)),median:percentile(lagLevels.map(r=>r.triggerOffsetPct),.5),p90:percentile(lagLevels.map(r=>r.triggerOffsetPct),.9)},
    stopOffsetPct:{mean:mean(lagLevels.map(r=>r.stopOffsetPct)),median:percentile(lagLevels.map(r=>r.stopOffsetPct),.5),p90:percentile(lagLevels.map(r=>r.stopOffsetPct),.9)},
    note:'Plan at t compared with the plan at t+lagBars, where lagBars is the median stroke confirmation lag. A non-zero offset means the plan geometry that a decision at t relied on was still moving when the structures finalised.',
  };
  return {
    schemaVersion:2,phase:'phase0-repainting',
    generatedAt:new Date().toISOString(),
    dataset:{
      market:data.instrument.market,symbol:data.instrument.symbol,interval:data.interval,source:data.source,
      closedBars:candles.length,windowStart:new Date(candles[from].time*1000).toISOString(),
      windowEnd:new Date(candles[to].time*1000).toISOString(),samples:to-from+1,
    },
    methodology:[
      'Every t in [from..to] runs the production chain on candles[0..t] only: deriveHigherFromPrimary -> analyze -> buildForecast, with asOf set to the production availability time of bar t.',
      'A single full-history analyze(candles[0..last]) run is the reference. Because buildForecast() needs a self-consistent snapshot and the engine stores no per-bar snapshot, "retro plan at t" cannot be rebuilt; the audit measures the structure revisions that cause plan repainting instead.',
      'M1 counts confirmedAt - to.index for every confirmed stroke: how many bars of hindsight a stroke needed before the engine could use it.',
      'M2/M3/M4 match structures by their raw index (centre.startIndex, signal.index, stroke.to.index) between the live snapshot and the full run.',
      'M5 tracks consecutive ready plans: whether the anchor bar identified by the forecast changed, or the side flipped, between adjacent bars.',
      'M6 compares the ready plan at t with the ready plan at t + median stroke confirmation lag, which quantifies 信号方向漂移 / 入场与止损点位偏移 over the hindsight window.',
    ],
    strokeConfirmationLag:{strokes:lagValues.length,meanBars:mean(lagValues),medianBars:percentile(lagValues,.5),p90Bars:percentile(lagValues,.9),histogram:lagHistogram,confirmedLaterThanEndpointPct:pctOf(lagValues.filter(lag=>lag>0).length,lagValues.length)},
    centerRevision:{matched:centerTotals.matched,disappeared:centerTotals.disappeared,statusChanged:centerTotals.statusChanged,disappearanceRatePct:pctOf(centerTotals.disappeared,centerTotals.matched+centerTotals.disappeared),priceDriftPct:{mean:mean(allDrifts),median:percentile(allDrifts,.5),p90:percentile(allDrifts,.9),max:allDrifts.length?Math.max(...allDrifts):null,samples:allDrifts.length}},
    signalSurvival:{liveSignals:signalTotals.total,survived:signalTotals.survived,disappeared:signalTotals.disappeared,disappearanceRatePct:pctOf(signalTotals.disappeared,signalTotals.total)},
    strokeEndpointRevision:{checked:strokeTotals,missing:strokeMissing,priceRewritten:strokeRewritten,rewriteRatePct:pctOf(strokeRewritten,strokeTotals),missingRatePct:pctOf(strokeMissing,strokeTotals),maxDriftPct:strokeRows.reduce((acc,row)=>Math.max(acc,row.maxDriftPct),0)},
    planStability:{readyPlans:directionalPlans,windowBars:to-from+1,anchorChurnPct:pctOf(planRows.filter(row=>row.anchorChanged).length,Math.max(0,planRows.length-1)),sideFlipPct:pctOf(planRows.filter(row=>row.sideFlipped).length,Math.max(0,planRows.length-1))},
    lagComparison:lagComparison,
    samples:{plans:planRows.slice(0,20)},
  };
}

function parseCli(argv:string[]):{input:string;output:string;from:number;to:number} {
  const positional:string[]=[];const flags=new Map<string,string>();
  for(let i=0;i<argv.length;i++){const arg=argv[i];if(arg.startsWith('--')){flags.set(arg.slice(2),argv[++i]??'');continue;}positional.push(arg);}
  const input=positional[0],output=positional[1];
  if(!input||!output)throw new Error('Usage: node --experimental-strip-types scripts/audit-repainting.ts INPUT.json OUTPUT.json [--from 500] [--to 719]');
  return {input,output,from:Number(flags.get('from')??'500'),to:Number(flags.get('to')??'719')};
}

export async function runRepaintingAudit(argv:string[]) {
  const args=parseCli(argv);
  const raw=JSON.parse(await readFile(resolve(args.input),'utf8'));
  const data:MarketData=(raw.primary??raw) as MarketData;
  const result=auditRepainting(data,{from:args.from,to:args.to});
  const payload={...result,provenance:{inputSha256:createHash('sha256').update(await readFile(resolve(args.input))).digest('hex'),script:'scripts/audit-repainting.ts'}};
  const output=resolve(args.output);
  await mkdir(dirname(output),{recursive:true});
  await writeFile(output,JSON.stringify(payload,null,2));
  console.log(JSON.stringify({output,strokeConfirmationLag:payload.strokeConfirmationLag,centerRevision:payload.centerRevision,signalSurvival:payload.signalSurvival,strokeEndpointRevision:payload.strokeEndpointRevision,planStability:payload.planStability}));
  return payload;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)runRepaintingAudit(process.argv.slice(2)).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
