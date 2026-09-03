/**
 * 台股市場指標：雲端每日更新程式
 *
 * 日常只抓當月 TWSE 資料，並與 Drive 的歷史快取合併；因此電腦關機也可執行。
 * 同名日期檔會原檔覆蓋，月檔與年檔則滾動更新。
 */
const CONFIG = Object.freeze({
  ROOT_FOLDER_ID: '1KElXT_6pW8bL-iBdeH7LDBYG2GdlEp_r',
  TIME_ZONE: 'Asia/Taipei',
  TWSE_ENDPOINT: 'https://www.twse.com.tw/indicesReport/MI_5MINS_HIST',
  MARGIN_ENDPOINT: 'https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN',
  CACHE_FILE: 'market_history_cache.json',
  MARGIN_CACHE_FILE: 'margin_financing_history.json',
  RETRIES: 4,
  RETRY_BASE_MS: 800,
});

function runDailyUpdate() {
  return runForDate_(Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyy-MM-dd'));
}

function runForDate_ (asOf) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個市場資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
    const folders = ensureFolders_(root);
    const cache = readJsonByName_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !Array.isArray(cache.records)) {
      throw new Error('缺少 state/market_history_cache.json，請先執行歷史回補');
    }

    const today = parseIsoDate_(asOf);
    const currentRows = fetchMonth_(today.getFullYear(), today.getMonth() + 1)
      .filter(row => row.date <= asOf);
    if (!currentRows.some(row => row.date === asOf)) {
      console.log(JSON.stringify({status: 'skipped', reason: 'non_trading_day', as_of: asOf}));
      return {status: 'skipped', reason: 'non_trading_day', as_of: asOf};
    }

    const merged = mergeRows_(cache.records, currentRows).filter(row => row.date <= asOf);
    const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    const daily = enrichBars_(merged.map(row => ({...row})));
    const monthly = enrichBars_(aggregate_(merged, 'monthly'));
    const yearly = enrichBars_(aggregate_(merged, 'yearly'));
    const dayBar = daily[daily.length - 1];
    const monthBar = monthly[monthly.length - 1];
    const yearBar = yearly[yearly.length - 1];

    const dailyFolder = ensurePath_(folders.daily, [asOf.slice(0, 4), asOf.slice(5, 7)]);
    const dailyDoc=dailyDocument_(daily,dayBar,generatedAt);
    const margin=fetchMargin_(asOf);
    dailyDoc.margin_financing=margin?saveMargin_(folders,margin,generatedAt):{status:'pending',date:asOf,reason:'twse_margin_not_ready',checked_at:generatedAt};
    upsertJson_(dailyFolder,'market_metrics_'+asOf.replace(/-/g,'')+'.json',dailyDoc);
    const monthlyFolder = ensurePath_(folders.monthly, [asOf.slice(0, 4)]);
    upsertJson_(monthlyFolder, `market_metrics_${asOf.slice(0, 7).replace('-', '')}.json`, periodDocument_('monthly', monthBar, asOf, generatedAt));
    upsertJson_(folders.yearly, `market_metrics_${asOf.slice(0, 4)}.json`, periodDocument_('yearly', yearBar, asOf, generatedAt));

    upsertJson_(folders.state, CONFIG.CACHE_FILE, {
      schema_version: 1, updated_at: generatedAt, as_of: asOf, source: source_(), records: merged,
    });
    const result = {status: 'completed', as_of: asOf, daily_file: dayBar.date, cache_records: merged.length};
    console.log(JSON.stringify(result));
    return result;
  } catch (error) {
    writeErrorLog_(error);
    throw error;
  } finally {
    lock.releaseLock();
  }
}

function backfill2026FromCache() {
  const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
  const folders = ensureFolders_(root);
  const cache = readJsonByName_(folders.state, CONFIG.CACHE_FILE);
  if (!cache || !Array.isArray(cache.records)) throw new Error('缺少歷史快取');
  const asOf = cache.as_of;
  const rows = cache.records.filter(row => row.date <= asOf);
  const daily = enrichBars_(rows.map(row => ({...row})));
  const monthly = enrichBars_(aggregate_(rows, 'monthly'));
  const yearly = enrichBars_(aggregate_(rows, 'yearly'));
  const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
  let count = 0;
  daily.filter(x => x.date >= '2026-01-01' && x.date <= asOf).forEach((bar, index, selected) => {
    const folder = ensurePath_(folders.daily, [bar.date.slice(0, 4), bar.date.slice(5, 7)]);
    upsertJson_(folder, `market_metrics_${bar.date.replace(/-/g, '')}.json`, dailyDocument_(daily, bar, generatedAt));
    count++;
  });
  monthly.filter(x => x.period >= '2026-01' && x.period <= asOf.slice(0, 7)).forEach(bar => {
    const folder = ensurePath_(folders.monthly, [bar.period.slice(0, 4)]);
    upsertJson_(folder, `market_metrics_${bar.period.replace('-', '')}.json`, periodDocument_('monthly', bar, asOf, generatedAt));
  });
  yearly.filter(x => x.period === '2026').forEach(bar => {
    upsertJson_(folders.yearly, 'market_metrics_2026.json', periodDocument_('yearly', bar, asOf, generatedAt));
  });
  return {status: 'completed', daily_files: count, as_of: asOf};
}

function verifyConfiguration() {
  const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
  const folders = ensureFolders_(root);
  const cache = readJsonByName_(folders.state, CONFIG.CACHE_FILE);
  return {root: root.getName(), cache_loaded: !!cache, cache_records: cache && cache.records ? cache.records.length : 0};
}

function installDailyTrigger() {
  // 只在使用者決定啟用排程後，人工執行一次此函式。
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runDailyUpdate').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('runDailyUpdate').timeBased().atHour(21).nearMinute(0).everyDays(1).inTimezone(CONFIG.TIME_ZONE).create();
}

function retryMarginAt2145(){return retryMissingMarginFinancing();}
function retryMarginAt2330(){return retryMissingMarginFinancing();}

function retryMissingMarginFinancing(){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(5000))return{status:'skipped',reason:'another_job_running'};
  try{
    const asOf=Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,'yyyy-MM-dd');
    const root=DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID),folders=ensureFolders_(root);
    const dailyFolder=ensurePath_(folders.daily,[asOf.slice(0,4),asOf.slice(5,7)]);
    const fileName='market_metrics_'+asOf.replace(/-/g,'')+'.json';
    const doc=readJsonByName_(dailyFolder,fileName);
    if(!doc||doc.date!==asOf||doc.status!=='final')return{status:'skipped',reason:'daily_market_file_not_ready',as_of:asOf};
    if(isCompleteMargin_(doc.margin_financing,asOf))return{status:'skipped',reason:'margin_already_complete',as_of:asOf};
    const row=fetchMargin_(asOf),checkedAt=nowIso_();
    if(!row){
      doc.margin_financing={status:'pending',date:asOf,reason:'twse_margin_not_ready',checked_at:checkedAt};
      upsertJson_(dailyFolder,fileName,doc);
      return{status:'pending',reason:'twse_margin_not_ready',as_of:asOf};
    }
    doc.margin_financing=saveMargin_(folders,row,checkedAt);
    upsertJson_(dailyFolder,fileName,doc);
    return{status:'completed',as_of:asOf,margin_financing:doc.margin_financing};
  }catch(error){writeErrorLog_(error);throw error;}finally{lock.releaseLock();}
}

function installMarginRetryTriggers(){
  const defs=[{handler:'retryMarginAt2145',hour:21,minute:45},{handler:'retryMarginAt2330',hour:23,minute:30}];
  const triggers=ScriptApp.getProjectTriggers(),created=[],existing=[];
  defs.forEach(def=>{
    if(triggers.some(t=>t.getHandlerFunction()===def.handler)){existing.push(def.handler);return;}
    ScriptApp.newTrigger(def.handler).timeBased().atHour(def.hour).nearMinute(def.minute).everyDays(1).inTimezone(CONFIG.TIME_ZONE).create();
    created.push(def.handler);
  });
  return{status:'completed',created,existing};
}

function fetchMargin_(asOf){
  const url=CONFIG.MARGIN_ENDPOINT+'?response=json&date='+asOf.replace(/-/g,'')+'&selectType=MS';
  let lastError;
  for(let attempt=1;attempt<=CONFIG.RETRIES;attempt++){
    try{
      const response=UrlFetchApp.fetch(url,{muteHttpExceptions:true,headers:{Accept:'application/json','User-Agent':'Mozilla/5.0'}});
      if(response.getResponseCode()!==200)throw new Error('TWSE margin HTTP '+response.getResponseCode());
      const payload=JSON.parse(response.getContentText('UTF-8').replace(/^\uFEFF/,''));
      if(payload.stat&&payload.stat!=='OK')return null;
      return parseMargin_(payload,asOf);
    }catch(error){lastError=error;if(attempt<CONFIG.RETRIES)Utilities.sleep(CONFIG.RETRY_BASE_MS*Math.pow(2,attempt-1));}
  }
  console.warn('融資資料取得失敗：'+(lastError?lastError.message:'unknown'));
  return null;
}

function parseMargin_(payload,asOf){
  const tables=[];
  if(Array.isArray(payload.fields)&&Array.isArray(payload.data))tables.push(payload);
  (payload.tables||[]).forEach(t=>{if(Array.isArray(t.fields)&&Array.isArray(t.data))tables.push(t);});
  for(const table of tables){
    const fields=table.fields.map(x=>String(x).replace(/\s/g,''));
    const p=fields.findIndex(x=>x.indexOf('前日餘額')>=0),c=fields.findIndex(x=>x.indexOf('今日餘額')>=0);
    if(p<0||c<0)continue;
    const row=table.data.find(x=>String(x[0]).replace(/\s/g,'').indexOf('融資金額')>=0);
    if(!row)continue;
    const previous=number_(row[p]),current=number_(row[c]);
    return{date:asOf,previous_balance_thousand_twd:previous,current_balance_thousand_twd:current,daily_change_thousand_twd:current-previous};
  }
  return null;
}

function saveMargin_(folders,current,updatedAt){
  const old=readJsonByName_(folders.state,CONFIG.MARGIN_CACHE_FILE);
  const map=new Map(((old&&old.records)||[]).map(x=>[x.date,x]));
  map.set(current.date,current);
  if(Array.from(map.values()).filter(x=>x.date<=current.date).length<5){
    const cursor=parseIsoDate_(current.date);
    for(let offset=1;offset<=15&&Array.from(map.values()).filter(x=>x.date<=current.date).length<5;offset++){
      const day=new Date(cursor.getFullYear(),cursor.getMonth(),cursor.getDate()-offset);
      const date=Utilities.formatDate(day,CONFIG.TIME_ZONE,'yyyy-MM-dd');
      if(map.has(date))continue;
      const row=fetchMargin_(date);
      if(row)map.set(date,row);
    }
  }
  const records=Array.from(map.values()).sort((a,b)=>a.date.localeCompare(b.date));
  upsertJson_(folders.state,CONFIG.MARGIN_CACHE_FILE,{schema_version:1,updated_at:updatedAt,as_of:current.date,source:marginSource_(),records});
  const recent=records.filter(x=>x.date<=current.date).slice(-5);
  const net=recent.length?recent[recent.length-1].current_balance_thousand_twd-recent[0].current_balance_thousand_twd:0;
  return{status:'final',date:current.date,unit:'thousand_twd',
    previous_balance:current.previous_balance_thousand_twd,current_balance:current.current_balance_thousand_twd,daily_change:current.daily_change_thousand_twd,
    current_balance_billion_twd:round_(current.current_balance_thousand_twd/100000,4),daily_change_billion_twd:round_(current.daily_change_thousand_twd/100000,4),
    recent_5d:{records:recent,net_change:net,net_change_billion_twd:round_(net/100000,4),trend:net>0?'increasing':net<0?'decreasing':'flat'},
    source:marginSource_(),updated_at:updatedAt};
}

function isCompleteMargin_(margin,asOf){
  return !!margin&&margin.status==='final'&&margin.date===asOf&&Number.isFinite(margin.current_balance)&&Number.isFinite(margin.daily_change);
}
function marginSource_(){return{provider:'Taiwan Stock Exchange (TWSE)',dataset:'上市融資融券彙總',url:CONFIG.MARGIN_ENDPOINT,select_type:'MS'};}
function nowIso_(){return Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,"yyyy-MM-dd'T'HH:mm:ssXXX");}

function fetchMonth_(year, month) {
  const dateParam = `${year}${String(month).padStart(2, '0')}01`;
  const url = `${CONFIG.TWSE_ENDPOINT}?response=json&date=${dateParam}`;
  let lastError;
  for (let attempt = 1; attempt <= CONFIG.RETRIES; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, {muteHttpExceptions: true, headers: {Accept: 'application/json', 'User-Agent': 'Mozilla/5.0'}});
      if (response.getResponseCode() !== 200) throw new Error(`TWSE HTTP ${response.getResponseCode()}`);
      const payload = JSON.parse(response.getContentText('UTF-8'));
      if (payload.stat !== 'OK' || !Array.isArray(payload.fields) || !Array.isArray(payload.data)) throw new Error(`TWSE 格式錯誤：${payload.stat || 'unknown'}`);
      const names = ['日期', '開盤指數', '最高指數', '最低指數', '收盤指數'];
      const pos = Object.fromEntries(names.map(name => [name, payload.fields.indexOf(name)]));
      if (Object.values(pos).some(x => x < 0)) throw new Error('TWSE 回應缺少必要欄位');
      return payload.data.map(row => ({
        date: rocToIso_(row[pos['日期']]), open: number_(row[pos['開盤指數']]), high: number_(row[pos['最高指數']]),
        low: number_(row[pos['最低指數']]), close: number_(row[pos['收盤指數']]),
      }));
    } catch (error) {
      lastError = error;
      if (attempt < CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS * Math.pow(2, attempt - 1));
    }
  }
  throw new Error(`取得 ${year}-${String(month).padStart(2, '0')} 失敗：${lastError.message}`);
}

function mergeRows_(oldRows, newRows) {
  const map = new Map(oldRows.map(row => [row.date, row]));
  newRows.forEach(row => map.set(row.date, row));
  return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function enrichBars_(bars) {
  const closes = bars.map(x => x.close);
  const rsi6 = wilder_(closes, 6), rsi12 = wilder_(closes, 12);
  const ma5 = movingAverage_(closes, 5), ma20 = movingAverage_(closes, 20), ma60 = movingAverage_(closes, 60);
  return bars.map((bar, i) => ({...bar, metrics: {
    rsi_6: round_(rsi6.values[i]), rsi_12: round_(rsi12.values[i]), ma_5: round_(ma5[i]), ma_20: round_(ma20[i]), ma_60: round_(ma60[i]),
  }, state: {rsi_6: rsi6.states[i], rsi_12: rsi12.states[i]}}));
}

function movingAverage_(values, period) {
  let total = 0;
  return values.map((value, i) => {
    total += value;
    if (i >= period) total -= values[i - period];
    return i >= period - 1 ? total / period : null;
  });
}

function wilder_(values, period) {
  const result = Array(values.length).fill(null), states = Array(values.length).fill(null);
  if (values.length <= period) return {values: result, states};
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    avgGain += Math.max(change, 0) / period;
    avgLoss += Math.max(-change, 0) / period;
  }
  for (let i = period; i < values.length; i++) {
    if (i > period) {
      const change = values[i] - values[i - 1];
      avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
    }
    result[i] = avgGain === 0 && avgLoss === 0 ? 50 : avgLoss === 0 ? 100 : avgGain === 0 ? 0 : 100 - 100 / (1 + avgGain / avgLoss);
    states[i] = {average_gain: round_(avgGain, 12), average_loss: round_(avgLoss, 12)};
  }
  return {values: result, states};
}

function aggregate_(rows, timeframe) {
  const groups = new Map();
  rows.forEach(row => {
    const key = timeframe === 'monthly' ? row.date.slice(0, 7) : row.date.slice(0, 4);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  return Array.from(groups.entries()).map(([period, items]) => ({
    period, period_start: items[0].date, period_end: items[items.length - 1].date,
    open: items[0].open, high: Math.max(...items.map(x => x.high)), low: Math.min(...items.map(x => x.low)),
    close: items[items.length - 1].close, trading_days: items.length,
  }));
}

function dailyDocument_(allDaily, bar, generatedAt) {
  const index = allDaily.findIndex(x => x.date === bar.date);
  return {...baseDocument_('daily', 'final', generatedAt), date: bar.date,
    previous_trading_date: index > 0 ? allDaily[index - 1].date : null,
    price: price_(bar), metrics: bar.metrics, state_after_close: bar.state};
}

function periodDocument_(timeframe, bar, asOf, generatedAt) {
  const final = timeframe === 'monthly' ? bar.period < asOf.slice(0, 7) : Number(bar.period) < Number(asOf.slice(0, 4));
  return {...baseDocument_(timeframe, final ? 'final' : 'provisional', generatedAt), period: bar.period,
    period_start: bar.period_start, period_end: bar.period_end, trading_days: bar.trading_days,
    price: price_(bar), metrics: bar.metrics, state_after_period: bar.state};
}

function baseDocument_(timeframe, status, generatedAt) {
  return {schema_version: 1, algorithm_version: 'wilder-rsi-v1', generated_at: generatedAt,
    symbol: 'TAIEX', name: '臺灣證券交易所發行量加權股價指數', timeframe, status, source: source_(),
    calculation: {price_field: 'close', rsi: 'Wilder smoothing; initial average uses the first N period changes',
      moving_average: 'simple moving average including the current close', rounding_decimal_places: 4}};
}

function source_() { return {provider: 'Taiwan Stock Exchange (TWSE)', dataset: '發行量加權股價指數歷史資料', url: CONFIG.TWSE_ENDPOINT}; }
function price_(bar) { return {open: round_(bar.open, 2), high: round_(bar.high, 2), low: round_(bar.low, 2), close: round_(bar.close, 2)}; }
function number_(value) { const n = Number(String(value).replace(/,/g, '').trim()); if (!Number.isFinite(n)) throw new Error(`無效數值：${value}`); return n; }
function round_(value, places) { if (value === null || value === undefined) return null; const p = Math.pow(10, places === undefined ? 4 : places); return Math.round((value + Number.EPSILON) * p) / p; }
function rocToIso_(value) { const [y, m, d] = String(value).split('/').map(Number); return `${y + 1911}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
function parseIsoDate_(value) { const [y, m, d] = value.split('-').map(Number); return new Date(y, m - 1, d); }

function ensureFolders_(root) {
  return {daily: ensureFolder_(root, 'daily'), monthly: ensureFolder_(root, 'monthly'), yearly: ensureFolder_(root, 'yearly'),
    state: ensureFolder_(root, 'state'), logs: ensureFolder_(root, 'logs')};
}
function ensurePath_(root, names) { return names.reduce((folder, name) => ensureFolder_(folder, name), root); }
function ensureFolder_(parent, name) { const found = parent.getFoldersByName(name); return found.hasNext() ? found.next() : parent.createFolder(name); }
function readJsonByName_(folder, name) { const files = folder.getFilesByName(name); return files.hasNext() ? JSON.parse(files.next().getBlob().getDataAsString('UTF-8')) : null; }
function upsertJson_(folder, name, value) {
  const content = JSON.stringify(value, null, 2) + '\n';
  const files = folder.getFilesByName(name);
  if (files.hasNext()) {
    const file = files.next(); file.setContent(content);
    while (files.hasNext()) files.next().setTrashed(true);
    return file;
  }
  return folder.createFile(name, content, MimeType.PLAIN_TEXT);
}
function writeErrorLog_(error) {
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), logs = ensureFolder_(root, 'logs');
    const stamp = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyyMMdd_HHmmss');
    logs.createFile(`error_${stamp}.json`, JSON.stringify({time: stamp, message: error.message, stack: error.stack}, null, 2), MimeType.PLAIN_TEXT);
  } catch (ignored) { console.error(ignored); }
}


function initializeSeedHistoryBatch() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個市場資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
    const folders = ensureFolders_(root);
    const cache = readJsonByName_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !Array.isArray(cache.records)) throw new Error('缺少歷史快取');
    const props = PropertiesService.getScriptProperties();
    let cursor = props.getProperty('SEED_CURSOR') || '2013-01';
    const end = cache.as_of.slice(0, 7);
    let rows = cache.records;
    let processed = 0;
    while (cursor <= end && processed < 12) {
      const [year, month] = cursor.split('-').map(Number);
      rows = mergeSeedRows_(rows, fetchSeedMonth_(year, month));
      cursor = nextMonth_(cursor);
      props.setProperty('SEED_CURSOR', cursor);
      processed++;
    }
    const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    upsertJson_(folders.state, CONFIG.CACHE_FILE, {...cache, updated_at: generatedAt, records: rows});
    const result = {status: cursor > end ? 'completed' : 'continue', processed_months: processed, next_month: cursor, cache_records: rows.length};
    if (cursor > end) props.deleteProperty('SEED_CURSOR');
    console.log(JSON.stringify(result));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function fetchSeedMonth_(year, month) {
  const dateParam = `${year}${String(month).padStart(2, '0')}01`;
  const url = `https://www.twse.com.tw/exchangeReport/FMTQIK?response=json&date=${dateParam}`;
  let lastError;
  for (let attempt = 1; attempt <= CONFIG.RETRIES; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, {muteHttpExceptions: true, headers: {Accept: 'application/json', 'User-Agent': 'Mozilla/5.0'}});
      if (response.getResponseCode() !== 200) throw new Error(`TWSE HTTP ${response.getResponseCode()}`);
      const payload = JSON.parse(response.getContentText('UTF-8'));
      const datePos = payload.fields.indexOf('日期');
      const closePos = payload.fields.indexOf('發行量加權股價指數');
      if (datePos < 0 || closePos < 0) throw new Error('TWSE 回應缺少日期或加權指數欄位');
      return payload.data.map(raw => {
        const close = number_(raw[closePos]);
        return {date: rocToIso_(raw[datePos]), open: close, high: close, low: close, close};
      });
    } catch (error) {
      lastError = error;
      if (attempt < CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS * Math.pow(2, attempt - 1));
    }
  }
  throw new Error(`取得暖機資料 ${year}-${String(month).padStart(2, '0')} 失敗：${lastError.message}`);
}

function mergeSeedRows_(existing, seeds) {
  const map = new Map(seeds.map(row => [row.date, row]));
  existing.forEach(row => map.set(row.date, row));
  return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function nextMonth_(value) {
  const [year, month] = value.split('-').map(Number);
  const next = month === 12 ? [year + 1, 1] : [year, month + 1];
  return `${next[0]}-${String(next[1]).padStart(2, '0')}`;
}


initializeSeedHistoryBatch