/** 台股個股資料收集器：日檔不可變快照、月/年檔滾動更新、READY 供 ChatGPT 優先讀取。 */
const CONFIG = Object.freeze({
  ROOT_FOLDER_ID: '1QV93YURHoB3f82LWmTiA6nAFAkmDuEc6',
  TIME_ZONE: 'Asia/Taipei',
  STOCK_DAY_URL: 'https://www.twse.com.tw/exchangeReport/STOCK_DAY',
  T86_URL: 'https://www.twse.com.tw/rwd/zh/fund/T86',
  CACHE_FILE: 'stock_history_cache.json', RETRIES: 4, RETRY_BASE_MS: 800,
  STOCKS: Object.freeze({
    '2330':'台積電','3231':'緯創','2327':'國巨','2344':'華邦電','2891':'中信金',
    '2610':'華航','2618':'長榮航','2317':'鴻海','3037':'欣興','2303':'聯電'
  })
});

function runDailyStockUpdate() {
  return runForDate_(Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyy-MM-dd'));
}

/** 端到端人工驗證：重新產生最近已確認交易日 2026-08-28 的完整資料。 */
function runEndToEndTest20260828() {
  return runForDate_('2026-08-28');
}

function runForDate_(asOf) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const stockRows = {}, symbols = Object.keys(CONFIG.STOCKS);
    let isTradingDay = false;
    symbols.forEach(symbol => {
      const oldRows = cache.stocks[symbol] || [];
      const fresh = fetchStockMonth_(symbol, asOf.slice(0, 7));
      if (fresh.some(x => x.date === asOf)) isTradingDay = true;
      stockRows[symbol] = mergeRows_(oldRows, fresh).filter(x => x.date <= asOf);
    });
    if (!isTradingDay) return {status:'skipped', reason:'non_trading_day', as_of:asOf};
    const t86 = fetchInstitutions_(asOf), institutional = cache.institutional || {};
    symbols.forEach(symbol => {
      institutional[symbol] = institutional[symbol] || {};
      if (t86[symbol]) institutional[symbol][asOf] = t86[symbol];
    });
    const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    const daily = {}, monthly = {}, yearly = {};
    symbols.forEach(symbol => {
      daily[symbol] = enrichBars_(stockRows[symbol], institutional[symbol]);
      monthly[symbol] = enrichBars_(aggregate_(stockRows[symbol], 'monthly'), {});
      yearly[symbol] = enrichBars_(aggregate_(stockRows[symbol], 'yearly'), {});
    });
    writeOutputs_(folders, asOf, generatedAt, daily, monthly, yearly);
    upsertJson_(folders.state, CONFIG.CACHE_FILE, {schema_version:1, updated_at:generatedAt, as_of:asOf, stocks:stockRows, institutional});
    return {status:'completed', as_of:asOf, stock_count:symbols.length};
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

function installDailyTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runDailyStockUpdate').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('runDailyStockUpdate').timeBased().atHour(20).nearMinute(15).everyDays(1).inTimezone(CONFIG.TIME_ZONE).create();
}

function verifyConfiguration() {
  const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
  const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
  return {root:root.getName(), stock_count:Object.keys(CONFIG.STOCKS).length, cache_loaded:!!cache, as_of:cache && cache.as_of};
}

function fetchStockMonth_(symbol, yearMonth) {
  const url = CONFIG.STOCK_DAY_URL + '?response=json&date=' + yearMonth.replace('-', '') + '01&stockNo=' + symbol;
  const payload = fetchJson_(url); if (payload.stat !== 'OK') return [];
  return (payload.data || []).map(row => ({date:rocToIso_(row[0]), volume:number_(row[1]), turnover:number_(row[2]),
    open:number_(row[3]), high:number_(row[4]), low:number_(row[5]), close:number_(row[6]), source:'TWSE STOCK_DAY'}));
}

function fetchInstitutions_(asOf) {
  const url = CONFIG.T86_URL + '?response=json&date=' + asOf.replace(/-/g, '') + '&selectType=ALLBUT0999';
  const payload = fetchJson_(url), output = {};
  if (payload.stat !== 'OK') return output;
  (payload.data || []).forEach(row => {
    const symbol = row[0]; if (!CONFIG.STOCKS[symbol]) return;
    const foreign = numberOrZero_(row[4]) + numberOrZero_(row[7]);
    const trust = numberOrZero_(row[10]), dealer = numberOrZero_(row[11]);
    output[symbol] = {foreign_net_shares:foreign, investment_trust_net_shares:trust,
      dealer_net_shares:dealer, total_net_shares:row.length > 18 ? numberOrZero_(row[18]) : foreign + trust + dealer};
  });
  return output;
}

function fetchJson_(url) {
  let last;
  for (let i=0;i<CONFIG.RETRIES;i++) {
    try {
      const response = UrlFetchApp.fetch(url,{muteHttpExceptions:true,headers:{Accept:'application/json','User-Agent':'Mozilla/5.0'}});
      if (response.getResponseCode() !== 200) throw new Error('TWSE HTTP ' + response.getResponseCode());
      return JSON.parse(response.getContentText('UTF-8'));
    } catch (error) { last=error; if (i+1<CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS*Math.pow(2,i)); }
  }
  throw new Error('資料下載失敗：' + last.message);
}

function enrichBars_(bars, institutions) {
  const closes=bars.map(x=>x.close), highs=bars.map(x=>x.high), lows=bars.map(x=>x.low), volumes=bars.map(x=>x.volume||0);
  const ma5=sma_(closes,5),ma20=sma_(closes,20),ma60=sma_(closes,60),ma120=sma_(closes,120);
  const rsi6=wilder_(closes,6),rsi12=wilder_(closes,12), tr=trueRanges_(bars),atr14=atr_(tr,14);
  const vol5=histVol_(closes,5),vol20=histVol_(closes,20),vol60=histVol_(closes,60),v5=sma_(volumes,5),v20=sma_(volumes,20);
  const h5=extreme_(highs,5,true),l5=extreme_(lows,5,false),h20=extreme_(highs,20,true),l20=extreme_(lows,20,false),h60=extreme_(highs,60,true),l60=extreme_(lows,60,false);
  const output=[], instWindow=[];
  bars.forEach((bar,i)=>{
    const prev=i?bars[i-1]:null, metrics={rsi_6:round_(rsi6[i]),rsi_12:round_(rsi12[i]),ma_5:round_(ma5[i]),ma_20:round_(ma20[i]),ma_60:round_(ma60[i]),ma_120:round_(ma120[i])};
    const change=prev?bar.close-prev.close:null, range=bar.high-bar.low, body=Math.abs(bar.close-bar.open), upper=Math.max(0,bar.high-Math.max(bar.open,bar.close)),lower=Math.max(0,Math.min(bar.open,bar.close)-bar.low);
    const price_action={change:round_(change),change_pct:prev?safePct_(change,prev.close):null,range:round_(range),range_pct:prev?safePct_(range,prev.close):null,
      body:round_(body),body_pct:safePct_(body,bar.open),upper_shadow:round_(upper),upper_shadow_pct:safePct_(upper,bar.open),lower_shadow:round_(lower),lower_shadow_pct:safePct_(lower,bar.open),candle_type:bar.close>bar.open?'bullish':bar.close<bar.open?'bearish':'doji'};
    const trend={}; [5,20,60,120].forEach(n=>{const value=metrics['ma_'+n],old=i>=5?({5:ma5,20:ma20,60:ma60,120:ma120}[n][i-5]):null;
      trend['dist_ma'+n+'_pct']=value===null?null:safePct_(bar.close-value,value);trend['above_ma'+n]=value===null?null:bar.close>value;
      trend['ma'+n+'_slope_pct']=old===null||value===null?null:safePct_(value-old,old);});
    trend.ma_alignment=[metrics.ma_5,metrics.ma_20,metrics.ma_60].some(x=>x===null)?null:metrics.ma_5>metrics.ma_20&&metrics.ma_20>metrics.ma_60?'bullish':metrics.ma_5<metrics.ma_20&&metrics.ma_20<metrics.ma_60?'bearish':'mixed';
    const momentum={rsi6_change:i&&metrics.rsi_6!==null&&output[i-1].rsi_6!==null?round_(metrics.rsi_6-output[i-1].rsi_6):null,
      rsi12_change:i&&metrics.rsi_12!==null&&output[i-1].rsi_12!==null?round_(metrics.rsi_12-output[i-1].rsi_12):null,rsi6_zone:rsiZone_(metrics.rsi_6),rsi12_zone:rsiZone_(metrics.rsi_12)};
    [1,3,5,10,20,60].forEach(n=>momentum['return_'+n+'d_pct']=i>=n?safePct_(bar.close-closes[i-n],closes[i-n]):null);
    const volatility={true_range:round_(tr[i]),atr_14:round_(atr14[i]),atr_pct:safePct_(atr14[i],bar.close),volatility_5d_pct:round_(vol5[i]),volatility_20d_pct:round_(vol20[i]),volatility_60d_pct:round_(vol60[i])};
    const levels={high_5d:round_(h5[i]),low_5d:round_(l5[i]),high_20d:round_(h20[i]),low_20d:round_(l20[i]),high_60d:round_(h60[i]),low_60d:round_(l60[i])};
    levels.drawdown_from_20d_high_pct=safePct_(bar.close-levels.high_20d,levels.high_20d);levels.rebound_from_20d_low_pct=safePct_(bar.close-levels.low_20d,levels.low_20d);
    [20,60].forEach(n=>{levels['new_'+n+'d_high']=i>=n-1?bar.high>Math.max.apply(null,highs.slice(i-n+1,i)):null;levels['new_'+n+'d_low']=i>=n-1?bar.low<Math.min.apply(null,lows.slice(i-n+1,i)):null;});
    const current=institutions&&institutions[bar.date]; if(current){instWindow.push(current);if(instWindow.length>5)instWindow.shift();}
    const institutional=!current?null:Object.assign({},current,{five_day:Object.keys(current).reduce((a,k)=>(a[k]=instWindow.reduce((s,x)=>s+x[k],0),a),{})});
    output.push({date:bar.date,open:round_(bar.open,2),high:round_(bar.high,2),low:round_(bar.low,2),close:round_(bar.close,2),
      rsi_6:metrics.rsi_6,rsi_12:metrics.rsi_12,ma_5:metrics.ma_5,ma_20:metrics.ma_20,ma_60:metrics.ma_60,ma_120:metrics.ma_120,
      volume:{shares:bar.volume,turnover:bar.turnover,avg_5d:round_(v5[i]),avg_20d:round_(v20[i]),vs_5d:v5[i]?round_(bar.volume/v5[i]):null,vs_20d:v20[i]?round_(bar.volume/v20[i]):null},
      price_action,trend,momentum,volatility,levels,institutional});
  }); return output;
}

function writeOutputs_(folders,asOf,generatedAt,daily,monthly,yearly){
  const symbols=Object.keys(CONFIG.STOCKS),stocks={};
  symbols.forEach(s=>{const latest=daily[s].filter(x=>x.date<=asOf).slice(-1)[0];stocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest};});
  const dayFolder=ensurePath_(folders.daily,[asOf.slice(0,4),asOf.slice(5,7)]);
  upsertJson_(dayFolder,'stock_metrics_'+asOf.replace(/-/g,'')+'.json',Object.assign(baseDoc_('daily',asOf,generatedAt),{stocks}));
  const month=asOf.slice(0,7),monthStocks={};symbols.forEach(s=>{const row=monthly[s].filter(x=>x.date.slice(0,7)===month).slice(-1)[0];monthStocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest:row};});
  upsertJson_(ensurePath_(folders.monthly,[asOf.slice(0,4)]),'stock_metrics_'+month.replace('-','')+'.json',Object.assign(baseDoc_('monthly',asOf,generatedAt),{period:month,stocks:monthStocks}));
  const year=asOf.slice(0,4),yearStocks={};symbols.forEach(s=>{const row=yearly[s].filter(x=>x.date.slice(0,4)===year).slice(-1)[0];yearStocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest:row};});
  upsertJson_(folders.yearly,'stock_metrics_'+year+'.json',Object.assign(baseDoc_('yearly',asOf,generatedAt),{period:year,stocks:yearStocks}));
  const analysis={};symbols.forEach(s=>analysis[s]={symbol:s,name:CONFIG.STOCKS[s],latest:stocks[s].latest,recent_records:daily[s].filter(x=>x.date<=asOf).slice(-60)});
  const analysisName='stock_analysis_input_'+asOf.replace(/-/g,'')+'.json';upsertJson_(folders.analysis_input,analysisName,Object.assign(baseDoc_('analysis_input',asOf,generatedAt),{stocks:analysis}));
  upsertJson_(folders.ready,'latest.json',{status:'READY',as_of:asOf,generated_at:generatedAt,analysis_file:'analysis_input/'+analysisName,stock_count:symbols.length});
}

function baseDoc_(timeframe,asOf,generatedAt){return{schema_version:1,algorithm_version:'stock-metrics-v1',generated_at:generatedAt,as_of:asOf,timeframe,
  source:{prices_primary:'TWSE STOCK_DAY',prices_warmup:'Yahoo Finance (pre-official warm-up only)',prices_backfill:'FinMind TaiwanStockPrice (TWSE-derived)',institutional_daily:'TWSE T86',institutional_backfill:'FinMind TaiwanStockInstitutionalInvestorsBuySell'},
  calculation:{rsi:'Wilder smoothing',moving_average:'SMA including current close',atr:'Wilder ATR14',historical_volatility:'sample stdev annualized sqrt(252)',rounding:4,margin_financing_and_short_sales:'excluded'}};}
function mergeRows_(oldRows,newRows){const m={};(oldRows||[]).forEach(x=>m[x.date]=x);newRows.forEach(x=>m[x.date]=x);return Object.keys(m).sort().map(k=>m[k]);}
function aggregate_(rows,timeframe){const g={};rows.forEach(x=>{const k=timeframe==='monthly'?x.date.slice(0,7):x.date.slice(0,4);(g[k]=g[k]||[]).push(x);});return Object.keys(g).sort().map(k=>{const a=g[k];return{date:a[a.length-1].date,period:k,period_start:a[0].date,period_end:a[a.length-1].date,open:a[0].open,high:Math.max.apply(null,a.map(x=>x.high)),low:Math.min.apply(null,a.map(x=>x.low)),close:a[a.length-1].close,volume:a.reduce((s,x)=>s+(x.volume||0),0),turnover:a.reduce((s,x)=>s+(x.turnover||0),0),source:'aggregate'};});}
function sma_(v,n){const o=Array(v.length).fill(null);let s=0;v.forEach((x,i)=>{s+=x;if(i>=n)s-=v[i-n];if(i>=n-1)o[i]=s/n;});return o;}
function wilder_(v,n){const o=Array(v.length).fill(null);if(v.length<=n)return o;let g=0,l=0;for(let i=1;i<=n;i++){const c=v[i]-v[i-1];g+=Math.max(c,0)/n;l+=Math.max(-c,0)/n;}for(let i=n;i<v.length;i++){if(i>n){const c=v[i]-v[i-1];g=(g*(n-1)+Math.max(c,0))/n;l=(l*(n-1)+Math.max(-c,0))/n;}o[i]=g===0&&l===0?50:l===0?100:g===0?0:100-100/(1+g/l);}return o;}
function trueRanges_(bars){return bars.map((b,i)=>i===0?b.high-b.low:Math.max(b.high-b.low,Math.abs(b.high-bars[i-1].close),Math.abs(b.low-bars[i-1].close)));}
function atr_(tr,n){const o=Array(tr.length).fill(null);if(tr.length<n)return o;let a=tr.slice(0,n).reduce((s,x)=>s+x,0)/n;o[n-1]=a;for(let i=n;i<tr.length;i++){a=(a*(n-1)+tr[i])/n;o[i]=a;}return o;}
function histVol_(closes,n){const r=[null];for(let i=1;i<closes.length;i++)r.push(closes[i]/closes[i-1]-1);const o=Array(closes.length).fill(null);for(let i=n;i<closes.length;i++){const w=r.slice(i-n+1,i+1),mean=w.reduce((s,x)=>s+x,0)/n,variance=w.reduce((s,x)=>s+Math.pow(x-mean,2),0)/(n-1);o[i]=Math.sqrt(variance)*Math.sqrt(252)*100;}return o;}
function extreme_(v,n,max){const o=Array(v.length).fill(null);for(let i=n-1;i<v.length;i++)o[i]=(max?Math.max:Math.min).apply(null,v.slice(i-n+1,i+1));return o;}
function rsiZone_(v){if(v===null)return null;if(v>=80)return'extreme_overbought';if(v>=70)return'overbought';if(v>=55)return'bullish';if(v>=45)return'neutral';if(v>=30)return'bearish';if(v>=20)return'oversold';return'extreme_oversold';}
function round_(v,d){if(v===null||v===undefined||!Number.isFinite(v))return null;const p=Math.pow(10,d===undefined?4:d);return Math.round((v+Number.EPSILON)*p)/p;}
function safePct_(n,d){return n===null||d===null||d===0||!Number.isFinite(n)||!Number.isFinite(d)?null:round_(n/d*100);}
function number_(v){const n=Number(String(v).replace(/,/g,'').trim());if(!Number.isFinite(n))throw new Error('無效數值：'+v);return n;}
function numberOrZero_(v){const n=Number(String(v||'0').replace(/,/g,'').trim());return Number.isFinite(n)?n:0;}
function rocToIso_(v){const a=String(v).split('/').map(Number);return(a[0]+1911)+'-'+String(a[1]).padStart(2,'0')+'-'+String(a[2]).padStart(2,'0');}
function ensureFolders_(root){return{daily:ensureFolder_(root,'daily'),monthly:ensureFolder_(root,'monthly'),yearly:ensureFolder_(root,'yearly'),analysis_input:ensureFolder_(root,'analysis_input'),ready:ensureFolder_(root,'ready'),state:ensureFolder_(root,'state'),logs:ensureFolder_(root,'logs'),config:ensureFolder_(root,'config'),program:ensureFolder_(root,'程式')}};
function ensurePath_(root,names){return names.reduce((f,n)=>ensureFolder_(f,n),root);}function ensureFolder_(p,n){const f=p.getFoldersByName(n);return f.hasNext()?f.next():p.createFolder(n);}
function readJson_(f,n){const x=f.getFilesByName(n);return x.hasNext()?JSON.parse(x.next().getBlob().getDataAsString('UTF-8')):null;}
function upsertJson_(f,n,v){const c=JSON.stringify(v,null,2)+'\n',x=f.getFilesByName(n);if(x.hasNext()){const file=x.next(),contentType=file.getBlob().getContentType();if(contentType==='text/plain'){file.setContent(c);while(x.hasNext())x.next().setTrashed(true);return file;}file.setTrashed(true);while(x.hasNext())x.next().setTrashed(true);}return f.createFile(n,c,MimeType.PLAIN_TEXT);}
function writeError_(e){try{const logs=ensureFolder_(DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID),'logs'),stamp=Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,'yyyyMMdd_HHmmss');logs.createFile('error_'+stamp+'.json',JSON.stringify({time:stamp,message:e.message,stack:e.stack},null,2),MimeType.PLAIN_TEXT);}catch(ignored){console.error(ignored);}}
