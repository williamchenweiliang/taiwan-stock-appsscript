// #region 異動紀錄
//20261203 陳威良 線上問題 新增GitHub公開資料同步(publishToGithub_與syncLatestMarketToGithub)，供Gemini背景排程讀取最新大盤與籌碼JSON
//20261202 陳威良 線上問題 整合根目錄快取檔與額外籌碼模組(成交值/三大法人/融資/期交所外資TX)，維持RWD雙端點與既有補跑相容；補齊近60日RSI與均線序列、近20日成交金額RelV20與上櫃三大法人
//20261105 陳威良 線上問題 升級大盤TWSE為RWD主端點與舊端點雙備援、補齊防擋標頭與晚間自動補跑機制
// #endregion 異動紀錄

/**
 * 台股市場指標：雲端每日更新程式
 *
 * 日常只抓當月 TWSE 資料，並與 Drive 的歷史快取合併；因此電腦關機也可執行。
 * 同名日期檔會原檔覆蓋，月檔與年檔則滾動更新。
 */
const CONFIG = Object.freeze({
  ROOT_FOLDER_ID: '1KElXT_6pW8bL-iBdeH7LDBYG2GdlEp_r',
  TIME_ZONE: 'Asia/Taipei',

  //20261203 陳威良 線上問題 設定GitHub公開唯讀同步目標（Token存於ScriptProperties之GITHUB_TOKEN）
  GITHUB_OWNER: 'williamchenweiliang',
  GITHUB_REPO: 'taiwan-stock-appsscript',
  GITHUB_BRANCH: 'main',

  //20261105 陳威良 線上問題 升級大盤TWSE為RWD主端點與舊端點雙備援
  //TWSE_ENDPOINT: 'https://www.twse.com.tw/indicesReport/MI_5MINS_HIST',
  TWSE_ENDPOINT: 'https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST',
  TWSE_FALLBACK_ENDPOINT: 'https://www.twse.com.tw/indicesReport/MI_5MINS_HIST',

  //20261202 陳威良 線上問題 新增成交值、上市/上櫃三大法人、融資備援與期交所外資TX官方端點
  TWSE_FMTQIK_ENDPOINT: 'https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK',
  TWSE_FMTQIK_FALLBACK_ENDPOINT: 'https://www.twse.com.tw/exchangeReport/FMTQIK',
  TWSE_BFI82U_ENDPOINT: 'https://www.twse.com.tw/rwd/zh/fund/BFI82U',
  TPEX_INSTI_ENDPOINT: 'https://www.tpex.org.tw/www/zh-tw/insti/summary',
  TPEX_INSTI_FALLBACK_ENDPOINT: 'https://www.tpex.org.tw/web/stock/3insti/3insti_summary/3itrdsum_result.php',
  MARGIN_ENDPOINT: 'https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN',
  MARGIN_FALLBACK_ENDPOINT: 'https://www.twse.com.tw/exchangeReport/MI_MARGN',
  TAIFEX_TX_CSV_ENDPOINT: 'https://www.taifex.com.tw/cht/3/futContractsDateDown',
  TAIFEX_OPENAPI_TX: 'https://openapi.taifex.com.tw/v1/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate',

  CACHE_FILE: 'market_history_cache.json',
  MARGIN_CACHE_FILE: 'margin_financing_history.json',
  RETRIES: 4,

  //20261105 陳威良 線上問題 調整重試基準間隔降低TWSE頻率攔截
  //RETRY_BASE_MS: 800,
  RETRY_BASE_MS: 1200,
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

    //20261202 陳威良 線上問題 同步輸出根目錄最新市場指標檔，便於外部快速讀取
    //20261203 陳威良 線上問題 同步發佈至GitHub公開data/latest_market_metrics.json（失敗不中斷主流程）
    upsertJson_(root, 'latest_market_metrics.json', dailyDoc);
    publishToGithub_('data/latest_market_metrics.json', dailyDoc, `chore(data): update market metrics ${asOf}`);

    const monthlyFolder = ensurePath_(folders.monthly, [asOf.slice(0, 4)]);
    upsertJson_(monthlyFolder, `market_metrics_${asOf.slice(0, 7).replace('-', '')}.json`, periodDocument_('monthly', monthBar, asOf, generatedAt));
    upsertJson_(folders.yearly, `market_metrics_${asOf.slice(0, 4)}.json`, periodDocument_('yearly', yearBar, asOf, generatedAt));

    upsertJson_(folders.state, CONFIG.CACHE_FILE, {
      schema_version: 1, updated_at: generatedAt, as_of: asOf, source: source_(), records: merged,
    });

    //20261202 陳威良 線上問題 獨立補抓成交金額、三大法人、融資融券與外資TX（失敗不中斷主流程）
    //const result = {status: 'completed', as_of: asOf, daily_file: dayBar.date, cache_records: merged.length};
    const chipsStatus = tryUpdateExtraChips_(root, dailyFolder, asOf, generatedAt);
    const result = {status: 'completed', as_of: asOf, daily_file: dayBar.date, cache_records: merged.length, extra_chips: chipsStatus};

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

  //20261202 陳威良 線上問題 歷史回補時同步更新根目錄最新市場指標檔
  /*
  daily.filter(x => x.date >= '2026-01-01' && x.date <= asOf).forEach((bar, index, selected) => {
    const folder = ensurePath_(folders.daily, [bar.date.slice(0, 4), bar.date.slice(5, 7)]);
    upsertJson_(folder, `market_metrics_${bar.date.replace(/-/g, '')}.json`, dailyDocument_(daily, bar, generatedAt));
    count++;
  });
  */
  let lastDoc = null;
  daily.filter(x => x.date >= '2026-01-01' && x.date <= asOf).forEach(bar => {
    const folder = ensurePath_(folders.daily, [bar.date.slice(0, 4), bar.date.slice(5, 7)]);
    lastDoc = dailyDocument_(daily, bar, generatedAt);
    upsertJson_(folder, `market_metrics_${bar.date.replace(/-/g, '')}.json`, lastDoc);
    count++;
  });
  if (lastDoc) upsertJson_(root, 'latest_market_metrics.json', lastDoc);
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
  let lockHeld=true;
  try{
    const asOf=Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,'yyyy-MM-dd');
    const root=DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID),folders=ensureFolders_(root);
    const dailyFolder=ensurePath_(folders.daily,[asOf.slice(0,4),asOf.slice(5,7)]);
    const fileName='market_metrics_'+asOf.replace(/-/g,'')+'.json';
    const doc=readJsonByName_(dailyFolder,fileName);

    //20261105 陳威良 線上問題 若21:00主排程因TWSE阻擋未產生日檔，於21:45/23:30自動補跑完整大盤更新
    //if(!doc||doc.date!==asOf||doc.status!=='final')return{status:'skipped',reason:'daily_market_file_not_ready',as_of:asOf};
    if(!doc||doc.date!==asOf||doc.status!=='final'){
      lock.releaseLock();
      lockHeld=false;
      return runForDate_(asOf);
    }

    if(isCompleteMargin_(doc.margin_financing,asOf)){
      //20261202 陳威良 線上問題 融資已完整時一併確認根目錄快取(含60日records)與當日籌碼檔(含RelV20/TPEx)是否齊全
      const compactDate=asOf.replace(/-/g,'');
      const latestDoc=readJsonByName_(root,'latest_market_metrics.json');
      if(!latestDoc||latestDoc.date!==asOf||!Array.isArray(latestDoc.records)||latestDoc.records.length===0){
        if(!Array.isArray(doc.records)||doc.records.length===0){
          const cache=readJsonByName_(folders.state,CONFIG.CACHE_FILE);
          if(cache&&Array.isArray(cache.records)){
            const daily=enrichBars_(cache.records.filter(r=>r.date<=asOf).map(r=>({...r})));
            const dayBar=daily[daily.length-1];
            if(dayBar&&dayBar.date===asOf)doc.records=buildRecentRecords_(daily,dayBar,60);
          }
        }
        upsertJson_(dailyFolder,fileName,doc);
        upsertJson_(root,'latest_market_metrics.json',doc);
      }
      const existingChips=readJsonByName_(dailyFolder,'chips_'+compactDate+'.json');
      const chipsIncomplete=!existingChips||!existingChips.margin_trading||!existingChips.taifex_foreign_tx
        ||!existingChips.tpex_institutional||!existingChips.turnover||existingChips.turnover.rel_v20===undefined;
      if(chipsIncomplete){
        const chipsStatus=tryUpdateExtraChips_(root,dailyFolder,asOf,nowIso_());
        return{status:'completed_chips_only',as_of:asOf,extra_chips:chipsStatus};
      }
      return{status:'skipped',reason:'margin_already_complete',as_of:asOf};
    }

    const row=fetchMargin_(asOf),checkedAt=nowIso_();
    if(!row){
      doc.margin_financing={status:'pending',date:asOf,reason:'twse_margin_not_ready',checked_at:checkedAt};
      upsertJson_(dailyFolder,fileName,doc);
      return{status:'pending',reason:'twse_margin_not_ready',as_of:asOf};
    }
    doc.margin_financing=saveMargin_(folders,row,checkedAt);
    upsertJson_(dailyFolder,fileName,doc);

    //20261202 陳威良 線上問題 融資補抓完成後同步更新根目錄快取與當日籌碼檔
    //20261203 陳威良 線上問題 同步更新GitHub公開大盤指標JSON
    //return{status:'completed',as_of:asOf,margin_financing:doc.margin_financing};
    upsertJson_(root,'latest_market_metrics.json',doc);
    publishToGithub_('data/latest_market_metrics.json',doc,`chore(data): update market metrics with margin ${asOf}`);
    const chipsStatus=tryUpdateExtraChips_(root,dailyFolder,asOf,checkedAt);
    return{status:'completed',as_of:asOf,margin_financing:doc.margin_financing,extra_chips:chipsStatus};
  }catch(error){writeErrorLog_(error);throw error;}finally{if(lockHeld)lock.releaseLock();}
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
  //20261202 陳威良 線上問題 改為RWD與舊端點雙備援查詢融資融券
  /*
  const url=CONFIG.MARGIN_ENDPOINT+'?response=json&date='+asOf.replace(/-/g,'')+'&selectType=MS';
  let lastError;
  for(let attempt=1;attempt<=CONFIG.RETRIES;attempt++){
    try{
      //20261105 陳威良 線上問題 補齊TWSE防擋請求標頭
      //const response=UrlFetchApp.fetch(url,{muteHttpExceptions:true,headers:{Accept:'application/json','User-Agent':'Mozilla/5.0'}});
      const response=UrlFetchApp.fetch(url,{muteHttpExceptions:true,headers:twseHeaders_()});

      if(response.getResponseCode()!==200)throw new Error('TWSE margin HTTP '+response.getResponseCode());
      const payload=JSON.parse(response.getContentText('UTF-8').replace(/^\uFEFF/,''));
      if(payload.stat&&payload.stat!=='OK')return null;
      return parseMargin_(payload,asOf);
    }catch(error){lastError=error;if(attempt<CONFIG.RETRIES)Utilities.sleep(CONFIG.RETRY_BASE_MS*Math.pow(2,attempt-1));}
  }
  console.warn('融資資料取得失敗：'+(lastError?lastError.message:'unknown'));
  return null;
  */
  const compactDate=asOf.replace(/-/g,'');
  const urls=[CONFIG.MARGIN_ENDPOINT,CONFIG.MARGIN_FALLBACK_ENDPOINT].filter(Boolean)
    .map(ep=>ep+'?response=json&date='+compactDate+'&selectType=MS');
  try{
    const payload=fetchJsonWithFallback_(urls,{referer:'https://www.twse.com.tw/'});
    if(payload.stat&&payload.stat!=='OK')return null;
    return parseMargin_(payload,asOf);
  }catch(error){
    console.warn('融資資料取得失敗：'+(error?error.message:'unknown'));
    return null;
  }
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

//20261105 陳威良 線上問題 升級大盤TWSE為RWD主端點與舊端點雙備援、補齊防擋標頭
//20261202 陳威良 線上問題 支援依目標站點指定Referer，避免跨站誤送TWSE Referer
function twseHeaders_(referer) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  };
  if (referer !== null) headers.Referer = referer || 'https://www.twse.com.tw/';
  return headers;
}

//20261202 陳威良 線上問題 新增安全HTTP重導向處理與雙端點JSON抓取共用函式
function resolveRelativeUrl_(baseUrl, relativePath) {
  const match = String(baseUrl).match(/^(https?:\/\/[^/]+)/i);
  const origin = match ? match[1] : 'https://www.twse.com.tw';
  return relativePath.startsWith('/') ? `${origin}${relativePath}` : `${origin}/${relativePath}`;
}

function fetchWithRedirect_(url, options) {
  const opts = options || {};
  let currentUrl = url;
  const method = opts.method || 'get';
  const headers = Object.assign(twseHeaders_(opts.referer !== undefined ? opts.referer : 'https://www.twse.com.tw/'), opts.headers || {});

  for (let hop = 0; hop < 5; hop++) {
    const fetchParams = {
      method: hop === 0 ? method : 'get',
      muteHttpExceptions: true,
      followRedirects: false,
      validateHttpsCertificates: true,
      headers: headers,
    };
    if (hop === 0 && opts.payload !== undefined) fetchParams.payload = opts.payload;
    if (hop === 0 && opts.contentType) fetchParams.contentType = opts.contentType;

    const response = UrlFetchApp.fetch(currentUrl, fetchParams);
    const code = response.getResponseCode();
    if (code === 301 || code === 302 || code === 303 || code === 307 || code === 308) {
      const respHeaders = response.getAllHeaders() || {};
      const location = respHeaders.Location || respHeaders.location;
      if (!location) throw new Error(`HTTP ${code}（無 Location）`);
      currentUrl = /^https?:\/\//i.test(location) ? location : resolveRelativeUrl_(currentUrl, location);
      continue;
    }
    return response;
  }
  throw new Error('超過最大重導向次數');
}

function fetchJsonWithFallback_(urls, options) {
  const errors = [];
  for (const url of urls) {
    for (let attempt = 1; attempt <= CONFIG.RETRIES; attempt++) {
      try {
        const response = fetchWithRedirect_(url, options);
        const code = response.getResponseCode();
        if (code !== 200) throw new Error(`HTTP ${code}`);
        const text = response.getContentText('UTF-8').replace(/^\uFEFF/, '').trim();
        if (!text || text.startsWith('<')) throw new Error('回應非JSON（可能遭阻擋或端點無效）');
        return JSON.parse(text);
      } catch (error) {
        errors.push(`${url.split('?')[0]}: ${error.message}`);
        if (attempt < CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS * Math.pow(2, attempt - 1));
      }
    }
  }
  throw new Error(errors.slice(-2).join('；'));
}

//20261202 陳威良 線上問題 獨立補抓成交金額(含20日RelV20)、上市/上櫃三大法人、融資融券與期交所外資TX（失敗不影響主檔）
function tryUpdateExtraChips_(root, dailyFolder, asOf, generatedAt) {
  const compactDate = asOf.replace(/-/g, '');
  const doc = {
    schema_version: 1,
    generated_at: generatedAt,
    date: asOf,
    as_of: asOf,
    status: 'final',
    turnover: null,
    institutional_investors: null,
    tpex_institutional: null,
    margin_trading: null,
    taifex_foreign_tx: null,
    errors: [],
  };

  // 1. 成交金額（FMTQIK：合併當月與上個月，補足最近20個交易日並計算avg_5d/avg_20d/rel_v5/rel_v20）
  try {
    const recent20 = fetchRecentFmtqikRows_(asOf, 20);
    const target = recent20.find(r => r.date === asOf);
    if (target) {
      const amounts = recent20.map(r => r.amount_twd);
      const avg5Twd = amounts.length >= 5 ? amounts.slice(-5).reduce((s, x) => s + x, 0) / 5 : null;
      const avg20Twd = amounts.length >= 20 ? amounts.slice(-20).reduce((s, x) => s + x, 0) / 20 : null;
      const avg5Billion = avg5Twd !== null ? round_(avg5Twd / 1e8, 2) : null;
      const avg20Billion = avg20Twd !== null ? round_(avg20Twd / 1e8, 2) : null;
      doc.turnover = {
        shares: target.shares,
        amount_twd: target.amount_twd,
        amount_billion_twd: target.amount_billion_twd,
        transactions: target.transactions,
        taiex_close: target.taiex_close,
        change: target.change,
        avg_5d: avg5Billion,
        avg_20d: avg20Billion,
        avg_5d_twd: avg5Twd !== null ? Math.round(avg5Twd) : null,
        avg_20d_twd: avg20Twd !== null ? Math.round(avg20Twd) : null,
        rel_v5: avg5Twd ? round_(target.amount_twd / avg5Twd, 4) : null,
        rel_v20: avg20Twd ? round_(target.amount_twd / avg20Twd, 4) : null,
        recent_20d: recent20.map(r => ({
          date: r.date,
          amount_twd: r.amount_twd,
          amount_billion_twd: r.amount_billion_twd,
          shares: r.shares,
          taiex_close: r.taiex_close,
        })),
      };
    }
  } catch (e) {
    doc.errors.push(`turnover: ${e.message}`);
  }

  // 2. 上市三大法人（BFI82U）
  try {
    const bfi = fetchJsonWithFallback_(
      [`${CONFIG.TWSE_BFI82U_ENDPOINT}?response=json&dayDate=${compactDate}&type=day`],
      {referer: 'https://www.twse.com.tw/'}
    );
    if (bfi && bfi.stat === 'OK' && Array.isArray(bfi.data)) {
      doc.institutional_investors = bfi.data.map(r => ({
        item: r[0],
        buy_twd: number_(r[1]),
        sell_twd: number_(r[2]),
        net_twd: number_(r[3]),
        net_billion_twd: round_(number_(r[3]) / 1e8, 2),
      }));
    }
  } catch (e) {
    doc.errors.push(`institutional: ${e.message}`);
  }

  // 3. 上櫃（櫃買）三大法人買賣金額彙總（TPEx）
  try {
    doc.tpex_institutional = fetchTpexInstitutional_(asOf);
  } catch (e) {
    doc.errors.push(`tpex_institutional: ${e.message}`);
  }

  // 4. 上市融資融券（MI_MARGN：RWD為主、舊端點備援）
  try {
    const marginUrls = [CONFIG.MARGIN_ENDPOINT, CONFIG.MARGIN_FALLBACK_ENDPOINT]
      .filter(Boolean).map(ep => `${ep}?response=json&date=${compactDate}&selectType=MS`);
    const margin = fetchJsonWithFallback_(marginUrls, {referer: 'https://www.twse.com.tw/'});
    if (margin && margin.stat === 'OK' && Array.isArray(margin.tables) && margin.tables.length > 0) {
      doc.margin_trading = margin.tables[0].data || null;
    } else if (margin && margin.stat === 'OK' && Array.isArray(margin.creditList)) {
      doc.margin_trading = margin.creditList;
    }
  } catch (e) {
    doc.errors.push(`margin: ${e.message}`);
  }

  // 5. 期交所外資臺指期（TX）多空與未平倉淨額（官方指定日期CSV為主、OpenAPI為備援）
  try {
    doc.taifex_foreign_tx = fetchTaifexForeignTx_(asOf);
  } catch (e) {
    doc.errors.push(`taifex_tx: ${e.message}`);
  }

  try {
    upsertJson_(dailyFolder, `chips_${compactDate}.json`, doc);
    upsertJson_(root, 'latest_chips.json', doc);

    //20261203 陳威良 線上問題 同步發佈至GitHub公開data/latest_chips.json
    publishToGithub_('data/latest_chips.json', doc, `chore(data): update market chips ${asOf}`);

    return doc.errors.length === 0 ? 'ok' : `partial (${doc.errors.length} errors)`;
  } catch (e) {
    return `write_failed: ${e.message}`;
  }
}

//20261203 陳威良 線上問題 新增GitHub公開唯讀JSON同步工具與手動立即同步入口
function publishToGithub_(repoPath, contentObj, commitMessage) {
  try {
    const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
    if (!token) return {status: 'skipped_no_token', path: repoPath};
    const apiUrl = `https://api.github.com/repos/${CONFIG.GITHUB_OWNER}/${CONFIG.GITHUB_REPO}/contents/${repoPath}`;
    const headers = {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'taiwan-stock-appsscript',
    };
    const jsonText = JSON.stringify(contentObj, null, 2) + '\n';
    const contentBase64 = Utilities.base64Encode(Utilities.newBlob(jsonText, 'application/json', 'payload.json').getBytes());

    for (let attempt = 0; attempt < 2; attempt++) {
      let sha = null;
      const getResp = UrlFetchApp.fetch(`${apiUrl}?ref=${encodeURIComponent(CONFIG.GITHUB_BRANCH)}`, {
        method: 'get',
        muteHttpExceptions: true,
        headers: headers,
      });
      if (getResp.getResponseCode() === 200) {
        sha = JSON.parse(getResp.getContentText('UTF-8')).sha || null;
      }
      const body = {
        message: commitMessage || `chore(data): update ${repoPath}`,
        content: contentBase64,
        branch: CONFIG.GITHUB_BRANCH,
      };
      if (sha) body.sha = sha;
      const putResp = UrlFetchApp.fetch(apiUrl, {
        method: 'put',
        contentType: 'application/json',
        muteHttpExceptions: true,
        headers: headers,
        payload: JSON.stringify(body),
      });
      const code = putResp.getResponseCode();
      if (code === 200 || code === 201) {
        return {status: 'published', path: repoPath, http_code: code};
      }
      if (code === 409 && attempt === 0) {
        Utilities.sleep(800);
        continue;
      }
      console.warn(`GitHub 同步失敗 (${repoPath}): HTTP ${code} ${putResp.getContentText('UTF-8').slice(0, 200)}`);
      return {status: 'failed', path: repoPath, http_code: code};
    }
  } catch (e) {
    console.warn(`GitHub 同步例外 (${repoPath}): ${e.message}`);
    return {status: 'error', path: repoPath, message: e.message};
  }
}

/** 人工執行入口：立即將Drive根目錄現有最新大盤指標與籌碼檔同步至GitHub。 */
function syncLatestMarketToGithub() {
  const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
  const metrics = readJsonByName_(root, 'latest_market_metrics.json');
  const chips = readJsonByName_(root, 'latest_chips.json');
  const result = {
    market_metrics: metrics ? publishToGithub_('data/latest_market_metrics.json', metrics, `chore(data): sync market metrics ${metrics.date || ''}`) : {status: 'missing_local_file'},
    chips: chips ? publishToGithub_('data/latest_chips.json', chips, `chore(data): sync market chips ${chips.date || ''}`) : {status: 'missing_local_file'},
  };
  console.log(JSON.stringify(result));
  return result;
}

//20261202 陳威良 線上問題 合併當月與上個月FMTQIK資料（不足20日再往前補1個月）以計算RelV20
function fetchRecentFmtqikRows_(asOf, targetDays) {
  const baseDate = parseIsoDate_(asOf);
  const byDate = new Map();
  for (let offset = 0; offset < 3; offset++) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - offset, 1);
    const monthParam = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}01`;
    const fmtUrls = [CONFIG.TWSE_FMTQIK_ENDPOINT, CONFIG.TWSE_FMTQIK_FALLBACK_ENDPOINT]
      .filter(Boolean).map(ep => `${ep}?response=json&date=${monthParam}`);
    const fmtqik = fetchJsonWithFallback_(fmtUrls, {referer: 'https://www.twse.com.tw/'});
    if (fmtqik && fmtqik.stat === 'OK' && Array.isArray(fmtqik.data)) {
      fmtqik.data.forEach(r => {
        const iso = rocToIso_(r[0]);
        if (iso > asOf) return;
        const amountTwd = number_(r[2]);
        byDate.set(iso, {
          date: iso,
          shares: number_(r[1]),
          amount_twd: amountTwd,
          amount_billion_twd: round_(amountTwd / 1e8, 2),
          transactions: number_(r[3]),
          taiex_close: number_(r[4]),
          change: number_(r[5]),
        });
      });
    }
    if (offset >= 1 && byDate.size >= (targetDays || 20)) break;
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date)).slice(-(targetDays || 20));
}

//20261202 陳威良 線上問題 抓取上櫃（櫃買中心 TPEx）三大法人買賣金額彙總
function fetchTpexInstitutional_(asOf) {
  const [y, m, d] = asOf.split('-').map(Number);
  const slashDate = `${y}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const rocDate = `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const urls = [
    `${CONFIG.TPEX_INSTI_ENDPOINT}?date=${slashDate}&type=Daily&response=json`,
    `${CONFIG.TPEX_INSTI_FALLBACK_ENDPOINT}?l=zh-tw&o=json&se=EW&t=D&d=${rocDate}`,
  ];
  const payload = fetchJsonWithFallback_(urls, {referer: 'https://www.tpex.org.tw/'});
  if (!payload || String(payload.stat || '').toUpperCase() !== 'OK') {
    throw new Error(`TPEx 回應異常：${payload && payload.stat ? payload.stat : 'unknown'}`);
  }
  const table = Array.isArray(payload.tables) && payload.tables[0];
  const rawRows = (table && Array.isArray(table.data) ? table.data : payload.aaData) || [];
  if (rawRows.length === 0) return null;

  const rawDate = String((table && table.date) || payload.date || payload.reportDate || '').trim();
  const isoDate = /^\d{3}\/\d{2}\/\d{2}$/.test(rawDate)
    ? rocToIso_(rawDate)
    : /^\d{8}$/.test(rawDate) ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : asOf;

  const items = rawRows.map(r => {
    const netTwd = number_(r[3]);
    return {
      item: String(r[0] || '').replace(/[\s\u3000]+/g, ' ').trim(),
      buy_twd: number_(r[1]),
      sell_twd: number_(r[2]),
      net_twd: netTwd,
      net_billion_twd: round_(netTwd / 1e8, 2),
    };
  });

  const pick = pred => items.find(x => pred(x.item)) || null;
  const foreign = pick(name => name.includes('外資及陸資合計')) || pick(name => name.includes('外資'));
  const trust = pick(name => name === '投信' || name.includes('投信'));
  const dealer = pick(name => name.includes('自營商合計')) || pick(name => name.includes('自營商'));
  const total = pick(name => name.includes('三大法人合計')) || pick(name => name.includes('合計') && !name.includes('外資') && !name.includes('自營'));

  return {
    provider: 'TPEx',
    dataset: '上櫃三大法人買賣金額彙總表',
    date: isoDate,
    matches_as_of: isoDate === asOf,
    summary: {
      foreign_net_twd: foreign ? foreign.net_twd : null,
      foreign_net_billion_twd: foreign ? foreign.net_billion_twd : null,
      trust_net_twd: trust ? trust.net_twd : null,
      trust_net_billion_twd: trust ? trust.net_billion_twd : null,
      dealer_net_twd: dealer ? dealer.net_twd : null,
      dealer_net_billion_twd: dealer ? dealer.net_billion_twd : null,
      total_net_twd: total ? total.net_twd : null,
      total_net_billion_twd: total ? total.net_billion_twd : null,
    },
    items: items,
  };
}

function fetchTaifexForeignTx_(asOf) {
  const slashDate = asOf.replace(/-/g, '/');
  const compactDate = asOf.replace(/-/g, '');
  let csvError = null;

  // 第一順位：TAIFEX 官方指定日期 CSV 下載（盤後即有當日資料）
  try {
    const response = fetchWithRedirect_(CONFIG.TAIFEX_TX_CSV_ENDPOINT, {
      method: 'post',
      referer: 'https://www.taifex.com.tw/cht/3/futContractsDate',
      headers: {Accept: 'text/csv, text/plain, */*'},
      payload: {queryStartDate: slashDate, queryEndDate: slashDate, commodityId: 'TXF'},
    });
    if (response.getResponseCode() !== 200) throw new Error(`TAIFEX CSV HTTP ${response.getResponseCode()}`);
    const csvText = response.getBlob().getDataAsString('Big5');
    const lines = csvText.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (lines.length >= 2) {
      const headers = lines[0].split(',').map(x => x.trim());
      const rows = lines.slice(1).map(line => line.split(',').map(x => x.trim()));
      const matched = rows.find(r =>
        String(r[1] || '').includes('臺股期貨') && String(r[2] || '').includes('外資')
      );
      if (matched) {
        const oiLong = number_(matched[9]);
        const oiShort = number_(matched[11]);
        const oiNet = number_(matched[13]);
        return {
          provider: 'TAIFEX',
          source: 'futContractsDateDown_csv',
          date: asOf,
          matches_as_of: String(matched[0] || '') === slashDate,
          contract: matched[1],
          identity: matched[2],
          trading_volume_long: number_(matched[3]),
          trading_volume_short: number_(matched[5]),
          trading_volume_net: number_(matched[7]),
          open_interest_long: oiLong,
          open_interest_short: oiShort,
          open_interest_net: oiNet,
          math_verified: (oiLong - oiShort) === oiNet,
        };
      }
    }
    csvError = 'CSV 無外資臺股期貨資料';
  } catch (e) {
    csvError = e.message;
  }

  // 第二順位備援：TAIFEX OpenAPI 正確端點（嚴格核對 Date，不誤把 D-1 當 D）
  const txAll = fetchJsonWithFallback_([CONFIG.TAIFEX_OPENAPI_TX], {referer: 'https://openapi.taifex.com.tw/'});
  if (Array.isArray(txAll)) {
    const matched = txAll.find(row =>
      String(row.ContractCode || '').includes('臺股期貨') && String(row.Item || '').includes('外資')
    );
    if (matched) {
      const rawDate = String(matched.Date || '').replace(/[^0-9]/g, '');
      const isoDate = rawDate.length === 8 ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : null;
      const oiLong = number_(matched['OpenInterest(Long)']);
      const oiShort = number_(matched['OpenInterest(Short)']);
      const oiNet = number_(matched['OpenInterest(Net)']);
      return {
        provider: 'TAIFEX',
        source: 'openapi_fallback',
        date: isoDate,
        matches_as_of: rawDate === compactDate,
        contract: matched.ContractCode,
        identity: matched.Item,
        trading_volume_long: number_(matched['TradingVolume(Long)']),
        trading_volume_short: number_(matched['TradingVolume(Short)']),
        trading_volume_net: number_(matched['TradingVolume(Net)']),
        open_interest_long: oiLong,
        open_interest_short: oiShort,
        open_interest_net: oiNet,
        math_verified: (oiLong - oiShort) === oiNet,
        csv_fallback_reason: csvError,
      };
    }
  }
  throw new Error(`無法取得外資TX資料（CSV: ${csvError}）`);
}

function fetchMonth_(year, month) {
  const dateParam = `${year}${String(month).padStart(2, '0')}01`;
  const endpoints = [CONFIG.TWSE_ENDPOINT, CONFIG.TWSE_FALLBACK_ENDPOINT].filter(Boolean);
  const errors = [];
  for (const endpoint of endpoints) {
    const url = `${endpoint}?response=json&date=${dateParam}`;
    for (let attempt = 1; attempt <= CONFIG.RETRIES; attempt++) {
      try {
        //20261202 陳威良 線上問題 改走安全重導向抓取函式並過濾非JSON回應
        //const response = UrlFetchApp.fetch(url, {muteHttpExceptions: true, headers: twseHeaders_()});
        const response = fetchWithRedirect_(url, {referer: 'https://www.twse.com.tw/'});

        if (response.getResponseCode() !== 200) throw new Error(`TWSE HTTP ${response.getResponseCode()}`);
        const text = response.getContentText('UTF-8').replace(/^\uFEFF/, '').trim();
        if (!text || text.startsWith('<')) throw new Error('TWSE 回應非JSON');
        const payload = JSON.parse(text);
        if (payload.stat !== 'OK' || !Array.isArray(payload.fields) || !Array.isArray(payload.data)) throw new Error(`TWSE 格式錯誤：${payload.stat || 'unknown'}`);
        const names = ['日期', '開盤指數', '最高指數', '最低指數', '收盤指數'];
        const pos = Object.fromEntries(names.map(name => [name, payload.fields.indexOf(name)]));
        if (Object.values(pos).some(x => x < 0)) throw new Error('TWSE 回應缺少必要欄位');
        return payload.data.map(row => ({
          date: rocToIso_(row[pos['日期']]), open: number_(row[pos['開盤指數']]), high: number_(row[pos['最高指數']]),
          low: number_(row[pos['最低指數']]), close: number_(row[pos['收盤指數']]),
        }));
      } catch (error) {
        errors.push(`${endpoint}: ${error.message}`);
        if (attempt < CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS * Math.pow(2, attempt - 1));
      }
    }
  }
  throw new Error(`取得 ${year}-${String(month).padStart(2, '0')} 失敗：${errors.slice(-2).join('；')}`);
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

  //20261202 陳威良 線上問題 在每日指標檔與latest_market_metrics.json補齊最近60個交易日精簡線型與RSI序列
  /*
  return {...baseDocument_('daily', 'final', generatedAt), date: bar.date,
    previous_trading_date: index > 0 ? allDaily[index - 1].date : null,
    price: price_(bar), metrics: bar.metrics, state_after_close: bar.state};
  */
  return {...baseDocument_('daily', 'final', generatedAt), date: bar.date, as_of: bar.date,
    previous_trading_date: index > 0 ? allDaily[index - 1].date : null,
    price: price_(bar), metrics: bar.metrics, state_after_close: bar.state,
    records: buildRecentRecords_(allDaily, bar, 60)};
}

//20261202 陳威良 線上問題 擷取截至指定日期最近N個交易日之精簡OHLC/RSI/MA序列
function buildRecentRecords_(allDaily, bar, limit) {
  const index = allDaily.findIndex(x => x.date === bar.date);
  if (index < 0) return [];
  const start = Math.max(0, index - (limit || 60) + 1);
  return allDaily.slice(start, index + 1).map(item => ({
    date: item.date,
    open: round_(item.open, 2),
    high: round_(item.high, 2),
    low: round_(item.low, 2),
    close: round_(item.close, 2),
    rsi_6: item.metrics ? item.metrics.rsi_6 : null,
    rsi_12: item.metrics ? item.metrics.rsi_12 : null,
    ma_5: item.metrics ? item.metrics.ma_5 : null,
    ma_20: item.metrics ? item.metrics.ma_20 : null,
    ma_60: item.metrics ? item.metrics.ma_60 : null,
  }));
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
    //20261105 陳威良 線上問題 僅針對text/plain直接覆寫，避免外部上傳之application/json觸發DriveApp錯誤
    /*
    const file = files.next(); file.setContent(content);
    while (files.hasNext()) files.next().setTrashed(true);
    return file;
    */
    const file = files.next(), contentType = file.getBlob().getContentType();
    if (contentType === 'text/plain') {
      file.setContent(content);
      while (files.hasNext()) files.next().setTrashed(true);
      return file;
    }
    file.setTrashed(true);
    while (files.hasNext()) files.next().setTrashed(true);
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

// #region REMARK 20261105 陳威良 線上問題
/*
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
*/
// #endregion REMARK 20261105 陳威良 線上問題