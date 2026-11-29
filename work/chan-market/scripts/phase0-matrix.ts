/** Phase 0 task 0.2 matrix runner: cost grid over symbols/timeframes/entry modes.
 *
 * Runs the Phase 0 research engine (lib/forecast-phase0.ts) over the cached
 * two-year Binance snapshots and writes:
 *   work/trade-engine/reports/phase0-cost-grid.json
 *   work/trade-engine/reports/phase0-cost-grid.md
 * plus one raw report per run under outputs/phase0-runs/.
 *
 * Usage:
 *   node --experimental-strip-types scripts/phase0-matrix.ts \
 *     [--cache ../../outputs/phase0-cache] [--runs ../../outputs/phase0-runs] \
 *     [--reports ../trade-engine/reports] [--symbols BTCUSDT,ETHUSDT,SOLUSDT]
 *     [--intervals 1h,4h] [--frictions 5,10,15,20] [--analysis-window 800]
 */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runPhase0Variants,type Phase0Options,type Phase0Result} from '../lib/forecast-phase0.ts';
import type {MarketData} from '../lib/market-types';

const SPOT_FRICTIONS=[5,10,15,20];
const CONTRACT_FEE_BPS=8;

interface Args {cache:string;runs:string;reports:string;symbols:string[];intervals:string[];frictions:number[];window:number}
function parseArgs(argv:string[]):Args {
  const flags=new Map<string,string>();
  for(let i=0;i<argv.length;i++){const arg=argv[i];if(arg.startsWith('--'))flags.set(arg.slice(2),argv[++i]??'');}
  const list=(value:string,fallback:string[])=>value?value.split(',').map(s=>s.trim()).filter(Boolean):fallback;
  return {
    cache:flags.get('cache')??'../../outputs/phase0-cache',
    runs:flags.get('runs')??'../../outputs/phase0-runs',
    reports:flags.get('reports')??'../trade-engine/reports',
    symbols:list(flags.get('symbols')??'',['BTCUSDT','ETHUSDT','SOLUSDT']),
    intervals:list(flags.get('intervals')??'',['1h','4h']),
    frictions:list(flags.get('frictions')??'',SPOT_FRICTIONS.map(String)).map(Number),
    window:Number(flags.get('analysis-window')??'800'),
  };
}

interface RunRow {
  runId:string;symbol:string;interval:string;scenario:'spot'|'contract';
  entryMode:'market'|'limit_mid';frictionBps:number;fundingBps8h:number;
  inSample:{completed:number;meanNetReturnPct:number|null;sharpeAnnualized:number|null;maxDrawdownPct:number|null;winRatePct:number|null};
  outOfSample:{completed:number;meanNetReturnPct:number|null;sharpeAnnualized:number|null;maxDrawdownPct:number|null;winRatePct:number|null;profitFactor:number|null;netReturnPctSum:number|null};
  counts:{skippedChaseLimit:number;limitTtlMissed:number;ambiguousExits:number;published:number;conditionsMet:number};
  gate:Phase0Result['gate'];
  passes:boolean;
}

function row(result:Phase0Result,runId:string,scenario:'spot'|'contract',frictionBps:number,fundingBps8h:number):RunRow {
  const i=result.inSample.stats,o=result.outOfSample.stats;
  return {
    runId,symbol:result.data.symbol,interval:result.data.interval,scenario,
    entryMode:result.method.entryMode,frictionBps,fundingBps8h,
    inSample:{completed:i.completed,meanNetReturnPct:i.meanNetReturnPct,sharpeAnnualized:i.sharpeAnnualized,maxDrawdownPct:i.maxDrawdownPct,winRatePct:i.winRatePct},
    outOfSample:{completed:o.completed,meanNetReturnPct:o.meanNetReturnPct,sharpeAnnualized:o.sharpeAnnualized,maxDrawdownPct:o.maxDrawdownPct,winRatePct:o.winRatePct,profitFactor:o.profitFactor,netReturnPctSum:o.netReturnPctSum},
    counts:{skippedChaseLimit:o.skippedChaseLimit,limitTtlMissed:o.limitTtlMissed,ambiguousExits:o.ambiguousExits,published:o.published,conditionsMet:o.conditionsMet},
    gate:result.gate,passes:result.gate.passes,
  };
}

const pct=(value:number|null|undefined,digits=3)=>value===null||value===undefined||!Number.isFinite(value)?'—':`${value.toFixed(digits)}%`;
const num=(value:number|null|undefined,digits=2)=>value===null||value===undefined||!Number.isFinite(value)?'—':value.toFixed(digits);

function renderMarkdown(payload:{
  generatedAt:string;windowBars:number;oosRatio:number;datasets:{symbol:string;interval:string;bars:number;first:string;last:string;rows:RunRow[]}[];
  funding:{symbol:string;meanBps:number;medianBps:number;p10Bps:number;p90Bps:number;count:number}[];
  verdict:{passesAnyGridRun:boolean;bestOosExpectancy:number|null;bestLabel:string|null;conclusionLines:string[]};
}):string {
  const lines:string[]=[];
  lines.push('# Phase 0 · 全成本敏感性回测（成本网格）');
  lines.push('');
  lines.push(`生成时间：${payload.generatedAt}　|　滚动分析窗口：${payload.windowBars} 根　|　OOS 比例：${(payload.oosRatio*100).toFixed(0)}%（按时间顺序切分，前段 IS、后段 OOS）`);
  lines.push('');
  lines.push('## 口径说明');
  lines.push('');
  lines.push('- 摩擦以**单边总成本**计（手续费 + 滑点合并，记 `--fee-bps`，`--slippage-bps 0`）。现货门禁为单边 ≥ 14 bps（双边 28 bps）；合约门禁为单边 8 bps + 真实 8h 资金费率。');
  lines.push('- 入场模型：`market` = 次根开盘市价（含入场偏离度熔断门，超门槛记 `skipped-chase-limit`）；`limit_mid` = 入场区间中轴限价，TTL = 2 根 K 线，严格击穿成交（买 `low < limit`，卖 `high > limit`）。');
  lines.push('- 同 Bar 双触（止损与 T2 同根）一律**悲观按先止损**结算（`--pessimistic-intrabar`）；跳空止盈不给价格改善。');
  lines.push('- 统计为「单笔 1 单位名义、不复利」的事件口径；夏普用逐笔收益按样本年化（`mean/std × sqrt(年交易笔数)`），最大回撤为累计收益曲线的峰谷差。');
  lines.push('- `analyze()` 对输入长度呈二次复杂度，逐 Bar 回放采用 800 根滚动窗口（与工作台默认取数深度一致），`publicationIndex` 仍为绝对索引。');
  lines.push('');
  lines.push('## 数据集');
  lines.push('');
  lines.push('| 标的 | 周期 | 已收盘 K 线 | 起 | 止 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for(const d of payload.datasets)lines.push(`| ${d.symbol} | ${d.interval} | ${d.bars} | ${d.first} | ${d.last} |`);
  lines.push('');
  lines.push('## 真实资金费率（Binance U 本位永续，8h 结算样本）');
  lines.push('');
  lines.push('| 标的 | 样本数 | 均值 bps/8h | 中位数 | P10 | P90 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for(const f of payload.funding)lines.push(`| ${f.symbol} | ${f.count} | ${num(f.meanBps,4)} | ${num(f.medianBps,4)} | ${num(f.p10Bps,4)} | ${num(f.p90Bps,4)} |`);
  lines.push('');
  for(const dataset of payload.datasets){
    lines.push(`## ${dataset.symbol} · ${dataset.interval}`);
    lines.push('');
    lines.push('| 场景 | 摩擦/边 | 入场 | 笔数(IS) | IS 净期望 | 笔数(OOS) | OOS 净期望 | OOS 夏普 | OOS 回撤 | OOS 胜率 | PF | 追单被拦 | TTL 未成 | 门禁 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for(const row of dataset.rows){
      const gate=row.passes?'✅ 通过':(row.gate.oosCompleted<row.gate.oosCompletedThreshold?'样本不足':(row.gate.oosNetExpectancyPositive?'夏普/回撤未过':'OOS 净期望 ≤ 0'));
      lines.push(`| ${row.scenario} | ${row.frictionBps} bps${row.scenario==='contract'?` + ${num(row.fundingBps8h,3)} funding`:''} | ${row.entryMode} | ${row.inSample.completed} | ${pct(row.inSample.meanNetReturnPct)} | ${row.outOfSample.completed} | ${pct(row.outOfSample.meanNetReturnPct)} | ${num(row.outOfSample.sharpeAnnualized)} | ${pct(row.outOfSample.maxDrawdownPct,2)} | ${pct(row.outOfSample.winRatePct,1)} | ${num(row.outOfSample.profitFactor)} | ${row.counts.skippedChaseLimit} | ${row.counts.limitTtlMissed} | ${gate} |`);
    }
    lines.push('');
  }
  lines.push('## Go / No-Go 结论');
  lines.push('');
  lines.push(`- 网格内通过门禁的组合数：**${payload.verdict.passesAnyGridRun?'存在':'0'}**`);
  if(payload.verdict.bestLabel)lines.push(`- OOS 净期望最高的组合：${payload.verdict.bestLabel}（${pct(payload.verdict.bestOosExpectancy)}）`);
  lines.push('');
  for(const line of payload.verdict.conclusionLines)lines.push(`- ${line}`);
  lines.push('');
  lines.push('> 门禁口径：OOS 笔数 ≥ 200（4h 可放宽至 ≥ 80 并标注置信区间）、OOS 净期望 > 0、OOS 年化夏普 ≥ 1.2、最大回撤 ≤ 15%，四项同时满足才算通过。');
  lines.push('');
  return lines.join('\n');
}

export async function runPhase0Matrix(argv:string[]) {
  const args=parseArgs(argv);
  const cacheDir=resolve(args.cache),runsDir=resolve(args.runs),reportsDir=resolve(args.reports);
  await mkdir(runsDir,{recursive:true});await mkdir(reportsDir,{recursive:true});
  const manifest=JSON.parse(await readFile(join(cacheDir,'manifest.json'),'utf8'));
  const fundingBySymbol=new Map<string,{meanBps:number;medianBps:number;p10Bps:number;p90Bps:number;count:number}>(
    (manifest.funding??[]).map((f:{symbol:string;meanBps:number;medianBps:number;p10Bps:number;p90Bps:number;count:number})=>[f.symbol,{meanBps:f.meanBps,medianBps:f.medianBps,p10Bps:f.p10Bps,p90Bps:f.p90Bps,count:f.count}]),
  );
  const datasets:{symbol:string;interval:string;bars:number;first:string;last:string;rows:RunRow[]}[]=[];
  const rawRuns:string[]=[];
  for(const symbol of args.symbols){
    for(const interval of args.intervals){
      const file=join(cacheDir,`${symbol}-${interval}.json`);
      const raw=JSON.parse(await readFile(file,'utf8'));
      const primary:MarketData=raw.primary;
      const funding=fundingBySymbol.get(symbol);
      const base:Phase0Options={
        feeBps:0,slippageBps:0,fundingBps8h:0,entryMode:'market',pessimisticIntrabar:true,oosRatio:.3,
        chaseLimit:true,limitTtlBars:2,warmupFraction:.4,minimumCompleted:30,analysisWindow:args.window,
      };
      const variants:Phase0Options[]=[];
      for(const friction of args.frictions)for(const mode of ['market','limit_mid'] as const)variants.push({...base,feeBps:friction,entryMode:mode});
      if(funding)for(const mode of ['market','limit_mid'] as const)variants.push({...base,feeBps:CONTRACT_FEE_BPS,fundingBps8h:funding.meanBps,entryMode:mode});
      const started=Date.now();
      const results=runPhase0Variants(primary,base,variants);
      const rows:RunRow[]=[];
      let cursor=0;
      for(const friction of args.frictions){
        for(const mode of ['market','limit_mid'] as const){
          const result=results[cursor++];
          const runId=`${symbol}-${interval}-spot-${friction}bps-${mode}`;
          const rowValue=row(result,runId,'spot',friction,0);
          rows.push(rowValue);
          const rawFile=join(runsDir,`${runId}.json`);
          await writeFile(rawFile,JSON.stringify({...result,provenance:{inputSha256:createHash('sha256').update(await readFile(file)).digest('hex')}},null,2));
          rawRuns.push(rawFile);
        }
      }
      if(funding){
        for(const mode of ['market','limit_mid'] as const){
          const result=results[cursor++];
          const runId=`${symbol}-${interval}-contract-${CONTRACT_FEE_BPS}bps-${mode}`;
          rows.push(row(result,runId,'contract',CONTRACT_FEE_BPS,funding.meanBps));
          const rawFile=join(runsDir,`${runId}.json`);
          await writeFile(rawFile,JSON.stringify({...result,provenance:{inputSha256:createHash('sha256').update(await readFile(file)).digest('hex')}},null,2));
          rawRuns.push(rawFile);
        }
      }
      datasets.push({
        symbol,interval,bars:primary.candles.length,
        first:new Date((primary.candles[0]?.time??0)*1000).toISOString().slice(0,10),
        last:new Date((primary.candles.at(-1)?.time??0)*1000).toISOString().slice(0,10),
        rows,
      });
      console.log(JSON.stringify({symbol,interval,bars:primary.candles.length,runs:rows.length,seconds:((Date.now()-started)/1000).toFixed(1)}));
    }
  }
  const allRows=datasets.flatMap(dataset=>dataset.rows);
  const passing=allRows.filter(r=>r.passes);
  const eligible=allRows.filter(r=>r.outOfSample.completed>=r.gate.oosCompletedThreshold&&r.outOfSample.meanNetReturnPct!==null);
  const best=eligible.sort((a,b)=>(b.outOfSample.meanNetReturnPct??-Infinity)-(a.outOfSample.meanNetReturnPct??-Infinity))[0]??null;
  const bestAny=[...allRows].filter(r=>r.outOfSample.meanNetReturnPct!==null).sort((a,b)=>(b.outOfSample.meanNetReturnPct??-Infinity)-(a.outOfSample.meanNetReturnPct??-Infinity))[0]??null;
  const maxOosCompleted=allRows.reduce((acc,r)=>Math.max(acc,r.outOfSample.completed),0);
  const verdict={
    passesAnyGridRun:passing.length>0,
    bestOosExpectancy:best?.outOfSample.meanNetReturnPct??null,
    bestAnyLabel:bestAny?`${bestAny.symbol} ${bestAny.interval} ${bestAny.scenario} ${bestAny.entryMode} @ ${bestAny.frictionBps}bps`:null,
    bestAnyOosExpectancy:bestAny?.outOfSample.meanNetReturnPct??null,
    maxOosCompleted,
    bestLabel:best?`${best.symbol} ${best.interval} ${best.scenario} ${best.entryMode} @ ${best.frictionBps}bps`+(best.scenario==='contract'?` + ${num(best.fundingBps8h,3)} funding`:''):null,
    conclusionLines:[
      `共 ${allRows.length} 组回测（${datasets.length} 个数据集 × 4 档现货摩擦 × 2 种入场模式${datasets.length?` + ${datasets.length*2} 组合约场景（8 bps + 真实 funding）`:''}）。`,
      passing.length?`通过全部四项门禁的组合：${passing.map(r=>`${r.symbol} ${r.interval} ${r.entryMode} @ ${r.frictionBps}bps`).join('；')}`:'**没有任何组合通过四项门禁**（OOS 笔数、OOS 净期望、OOS 年化夏普、最大回撤）。',
      best?`样本够格的组合中 OOS 净期望最高者：${best.symbol} ${best.interval} ${best.entryMode} @ ${best.frictionBps}bps → ${pct(best.outOfSample.meanNetReturnPct)}（OOS ${best.outOfSample.completed} 笔，夏普 ${num(best.outOfSample.sharpeAnnualized)}，回撤 ${pct(best.outOfSample.maxDrawdownPct,2)}）。`:`没有组合达到最小 OOS 样本量（门禁要求 1h ≥ 200 笔 / 4h ≥ 80 笔，实测 OOS 最大仅 ${maxOosCompleted} 笔），因此没有任何组合能取得有统计意义的净期望。`,
      bestAny?`不计样本量时 OOS 净期望最高者：${bestAny.symbol} ${bestAny.interval} ${bestAny.entryMode} @ ${bestAny.frictionBps}bps → ${pct(bestAny.outOfSample.meanNetReturnPct)}（OOS ${bestAny.outOfSample.completed} 笔，夏普 ${num(bestAny.outOfSample.sharpeAnnualized)}），样本量仍远低于门禁，仅作参考。`:'',
      '按契约，若所有品种均未跨过正期望门禁，应立即熔断止损、禁止进入 Phase 1 自动交易开发，仅在用户确认后转入策略调优或纯告警模式。',
    ],
  };
  const payload={schemaVersion:1,phase:'phase0-cost-grid',generatedAt:new Date().toISOString(),
    contract:{spotFrictionBpsPerSide:[14],contractFrictionBpsPerSide:[8],fundingModel:'real 8h funding history, period mean applied over holding time',oosRatio:.3,warmupFraction:.4,windowBars:args.window,pessimisticIntrabar:true},
    datasets,funding:[...fundingBySymbol.entries()].map(([symbol,value])=>({symbol,...value})),verdict,
    rawRuns,
  };
  const jsonFile=join(reportsDir,'phase0-cost-grid.json');
  await writeFile(jsonFile,JSON.stringify(payload,null,2));
  const mdFile=join(reportsDir,'phase0-cost-grid.md');
  await writeFile(mdFile,renderMarkdown({generatedAt:payload.generatedAt,windowBars:args.window,oosRatio:.3,datasets,funding:payload.funding,verdict}));
  console.log(JSON.stringify({ok:true,json:jsonFile,md:mdFile,runs:allRows.length,passing:passing.length}));
  return payload;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)runPhase0Matrix(process.argv.slice(2)).catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});

