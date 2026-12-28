// #region 異動紀錄
//20261210 陳威良 規則與邏輯修正 新增stock_order固定順序與逐檔READY日期檢核、法人5日改對齊實際交易日、T86共用解析(.trim/欄名映射/雙端點備援)、修正manual_resume_wait與跨日307解鎖及回補不覆蓋最新檔
//20261208 william 整合新的技術分析規則 新增李永年量價波段與外資訊號，固定11檔並補足20日分析歷史
//20261203 陳威良 線上問題 新增GitHub公開資料同步(publishToGithub_與syncLatestStockToGithub)，供Gemini背景排程讀取最新個股分析JSON
//20261202 陳威良 線上問題 新增2330近6個月連續日線重建入口(rebuildStockHistory2330)修正均線偏差，並強化日常斷層自動填補機制
//20261127 陳威良 線上問題 精簡analysis_input之recent_records解決檔案超過2MB致ChatGPT讀取截斷問題，並於ready/latest.json補齊檔案直連ID與URL及新增快取重產入口
//20261117 陳威良 線上問題 新增00632R、00631L、0050三檔ETF至個股資料收集並支援新標的自動歷史暖機
//20261105 陳威良 線上問題 同步雲端10/02分批續跑版本並補齊TWSE防擋Referer與瀏覽器標頭
//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 分批續跑 20260930 回補；307 熔斷停排與人工恢復；提升每日分批處理效率並改善 307 fallback；新增 20261001 分批回補入口
// #endregion 異動紀錄

/** 台股個股資料收集器：日檔不可變快照、月/年檔滾動更新、READY 供 ChatGPT 優先讀取。 */
const CONFIG = Object.freeze({
  ROOT_FOLDER_ID: '1QV93YURHoB3f82LWmTiA6nAFAkmDuEc6',
  TIME_ZONE: 'Asia/Taipei',

  //20261203 陳威良 線上問題 設定GitHub公開唯讀同步目標（Token存於ScriptProperties之GITHUB_TOKEN）
  GITHUB_OWNER: 'williamchenweiliang',
  GITHUB_REPO: 'taiwan-stock-appsscript',
  GITHUB_BRANCH: 'main',
  STOCK_DAY_URL: 'https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY',
  T86_URL: 'https://www.twse.com.tw/rwd/zh/fund/T86',
  //20261210 陳威良 規則與邏輯修正 新增T86舊端點備援與規則固定標的順序陣列
  T86_FALLBACK_URL: 'https://www.twse.com.tw/fund/T86',
  CACHE_FILE: 'stock_history_cache.json', RETRIES: 4, RETRY_BASE_MS: 800,
  STOCK_ORDER: Object.freeze([
    '2330','3231','2327','2344','2891',
    '2618','2317','3037',
    '00632R','00631L','0050'
  ]),
  STOCKS: Object.freeze({
    //20261117 陳威良 線上問題 新增00632R、00631L、0050三檔ETF
    /*
    '2330':'台積電','3231':'緯創','2327':'國巨','2344':'華邦電','2891':'中信金',
    '2610':'華航','2618':'長榮航','2317':'鴻海','3037':'欣興','2303':'聯電'
    */
    //20261208 william 整合新的技術分析規則 固定8檔個股與3檔ETF，排除聯電及清單外華航
    /*
    '2330':'台積電','3231':'緯創','2327':'國巨','2344':'華邦電','2891':'中信金',
    '2610':'華航','2618':'長榮航','2317':'鴻海','3037':'欣興','2303':'聯電',
    '00632R':'元大台灣50反1','00631L':'元大台灣50正2','0050':'元大台灣50'
    */
    '2330':'台積電','3231':'緯創','2327':'國巨','2344':'華邦電','2891':'中信金',
    '2618':'長榮航','2317':'鴻海','3037':'欣興',
    '00632R':'元大台灣50反1','00631L':'元大台灣50正2','0050':'元大台灣50'
  })
});

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 提升每日分批處理效率並改善 307 fallback
function runDailyStockUpdate() {
  const stateName = 'daily_update_checkpoint.json';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const folders = ensureFolders_(DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID));
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const today = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyy-MM-dd');
    const state = readJson_(folders.state, stateName);
    if (state) deleteDailyContinuation_(state);
    const symbols = CONFIG.STOCK_ORDER.slice();

    //20261117 陳威良 線上問題 若當日已完成但清單有新增未抓取之標的，自動續跑補齊新標的
    //20261210 陳威良 規則與邏輯修正 將manual_resume_wait納入續跑並依as_of隔離跨日checkpoint，避免舊日paused_security_denial永久卡死新交易日
    /*
    const hasMissingToday = state && state.as_of === today && state.status === 'completed' && symbols.some(s => !state.stock_fresh_rows || state.stock_fresh_rows[s] === undefined);
    const active = (state && ['running','batch_cooldown','waiting_307','finalizing','paused_security_denial','failed'].indexOf(state.status) >= 0) || hasMissingToday;
    const asOf = active ? state.as_of : today;
    let checkpoint = active ? state : {schema_version:1,as_of:asOf,status:'running',next_index:0,stock_fresh_rows:{},stock_fetch_results:{},institutions:null,consecutive_307:0,continuation_trigger_id:null};
    if (hasMissingToday) checkpoint.status = 'running';
    */
    const resumableStatuses = ['running','batch_cooldown','waiting_307','finalizing','paused_security_denial','failed'];
    const isManualResume = !!(state && state.status === 'manual_resume_wait');
    const isSameDayActive = !!(state && state.as_of === today && resumableStatuses.indexOf(state.status) >= 0);
    const hasMissingToday = !!(state && state.as_of === today && state.status === 'completed' && symbols.some(s => !state.stock_fresh_rows || state.stock_fresh_rows[s] === undefined));
    if (state && state.as_of && state.as_of < today && !isManualResume && resumableStatuses.indexOf(state.status) >= 0) {
      upsertJson_(folders.state, 'daily_update_checkpoint_' + state.as_of.replace(/-/g, '') + '.json', state);
    }
    const active = isManualResume || isSameDayActive || hasMissingToday;
    const asOf = active ? state.as_of : today;
    let checkpoint = active ? state : {schema_version:1,as_of:asOf,status:'running',next_index:0,stock_fresh_rows:{},stock_fetch_results:{},institutions:null,consecutive_307:0,continuation_trigger_id:null};
    if (hasMissingToday || isManualResume) checkpoint.status = 'running';
    deleteDailyContinuation_(checkpoint);
    if (checkpoint.status === 'paused_security_denial') return {status:'paused',reason:'TWSE_HTTP_307_SECURITY_DENIAL',next_index:checkpoint.next_index,as_of:asOf};
    if (checkpoint.next_allowed_at && Date.now() < checkpoint.next_allowed_at) {
      const remaining = checkpoint.next_allowed_at - Date.now();
      scheduleDailyContinuation_(folders.state,stateName,checkpoint,remaining);
      return {status:'waiting',reason:checkpoint.status==='waiting_307'?'TWSE_HTTP_307':'batch_cooldown',retry_after_minutes:Math.ceil(remaining/60000),next_index:checkpoint.next_index,as_of:asOf};
    }
    checkpoint.next_allowed_at = null;
    checkpoint.stock_fresh_rows = checkpoint.stock_fresh_rows || {};
    checkpoint.stock_fetch_results = checkpoint.stock_fetch_results || {};
    while (checkpoint.next_index < symbols.length && checkpoint.stock_fresh_rows[symbols[checkpoint.next_index]] !== undefined) checkpoint.next_index++;
    let processed = 0;
    while (checkpoint.next_index < symbols.length && processed < 3) {
      const symbol = symbols[checkpoint.next_index], started = Date.now();
      try {
        const result = fetchStockMonthWithFallback_(symbol,asOf.slice(0,7),fetchJson_);
        checkpoint.stock_fresh_rows[symbol] = result.rows;
        checkpoint.stock_fetch_results[symbol] = {status:'success',endpoint:result.endpoint,row_count:result.rows.length,duration_ms:Date.now()-started,finished_at:formatCheckpointTime_()};
        console.log(JSON.stringify({event:'stock_fetch',mode:'daily',symbol,status:'success',endpoint:result.endpoint,duration_ms:Date.now()-started}));
      } catch (error) {
        checkpoint.stock_fetch_results[symbol] = {status:'failed',error_type:error.isTwse307?'TWSE_HTTP_307':'ERROR',message:error.message,duration_ms:Date.now()-started,finished_at:formatCheckpointTime_()};
        console.error(JSON.stringify({event:'stock_fetch',mode:'daily',symbol,status:'failed',error:error.message,duration_ms:Date.now()-started}));
        if (!error.isTwse307) { checkpoint.status='failed'; checkpoint.last_error={symbol,message:error.message,time:formatCheckpointTime_()}; saveDailyState_(folders.state,stateName,checkpoint); throw error; }
        checkpoint.consecutive_307 = (checkpoint.consecutive_307 || 0) + 1;
        if (checkpoint.consecutive_307 >= 5) { checkpoint.status='paused_security_denial'; checkpoint.next_allowed_at=null; saveDailyState_(folders.state,stateName,checkpoint); return {status:'paused',reason:'TWSE_HTTP_307_SECURITY_DENIAL',next_index:checkpoint.next_index,as_of:asOf}; }
        const delayMinutes = Math.pow(2,checkpoint.consecutive_307-1);
        checkpoint.status='waiting_307'; checkpoint.next_allowed_at=Date.now()+delayMinutes*60000;
        scheduleDailyContinuation_(folders.state,stateName,checkpoint,checkpoint.next_allowed_at-Date.now());
        return {status:'deferred',reason:'TWSE_HTTP_307',retry_after_minutes:delayMinutes,next_index:checkpoint.next_index,as_of:asOf};
      }
      checkpoint.next_index++; checkpoint.consecutive_307=0; checkpoint.status='running'; checkpoint.last_error=null; processed++;
      saveDailyState_(folders.state,stateName,checkpoint);
      if (checkpoint.next_index < symbols.length && processed < 3) Utilities.sleep(3000);
    }
    if (checkpoint.next_index < symbols.length) {
      checkpoint.status='batch_cooldown'; checkpoint.next_allowed_at=Date.now()+60000;
      scheduleDailyContinuation_(folders.state,stateName,checkpoint,checkpoint.next_allowed_at-Date.now());
      return {status:'partial',processed,next_index:checkpoint.next_index,retry_after_minutes:1,as_of:asOf};
    }
    if (!symbols.some(symbol => (checkpoint.stock_fresh_rows[symbol]||[]).some(row=>row.date===asOf))) {
      checkpoint.status='skipped'; checkpoint.reason='non_trading_day'; checkpoint.completed_at=formatCheckpointTime_();
      saveDailyState_(folders.state,stateName,checkpoint); scheduleCurrentDateAfterCompletion_(folders.state,stateName,checkpoint,asOf);
      return {status:'skipped',reason:'non_trading_day',as_of:asOf};
    }
    if (!checkpoint.institutions) {
      const started=Date.now();
      try {
        checkpoint.institutions=fetchInstitutions_(asOf);
        checkpoint.institution_fetch_result={status:'success',endpoint:'TWSE T86',symbol_count:Object.keys(checkpoint.institutions).length,duration_ms:Date.now()-started,finished_at:formatCheckpointTime_()};
        checkpoint.consecutive_307=0;
      } catch (error) {
        checkpoint.institution_fetch_result={status:'failed',endpoint:'TWSE T86',error_type:error.isTwse307?'TWSE_HTTP_307':'ERROR',message:error.message,duration_ms:Date.now()-started,finished_at:formatCheckpointTime_()};
        if (!error.isTwse307) { checkpoint.status='failed'; checkpoint.last_error={source:'TWSE T86',message:error.message,time:formatCheckpointTime_()}; saveDailyState_(folders.state,stateName,checkpoint); throw error; }
        checkpoint.consecutive_307=(checkpoint.consecutive_307||0)+1;
        if (checkpoint.consecutive_307>=5) { checkpoint.status='paused_security_denial'; checkpoint.next_allowed_at=null; saveDailyState_(folders.state,stateName,checkpoint); return {status:'paused',reason:'TWSE_HTTP_307_SECURITY_DENIAL',next_index:checkpoint.next_index,as_of:asOf}; }
        const delayMinutes=Math.pow(2,checkpoint.consecutive_307-1);
        checkpoint.status='waiting_307'; checkpoint.next_allowed_at=Date.now()+delayMinutes*60000;
        scheduleDailyContinuation_(folders.state,stateName,checkpoint,checkpoint.next_allowed_at-Date.now());
        return {status:'deferred',reason:'TWSE_HTTP_307',retry_after_minutes:delayMinutes,next_index:checkpoint.next_index,as_of:asOf};
      }
    }
    checkpoint.status='finalizing'; checkpoint.next_allowed_at=null; saveDailyState_(folders.state,stateName,checkpoint);
    const result=runForDate_(asOf,{stockFreshRows:checkpoint.stock_fresh_rows,institutions:checkpoint.institutions},true);
    checkpoint.status='completed'; checkpoint.completed_at=formatCheckpointTime_(); checkpoint.last_error=null;
    saveDailyState_(folders.state,stateName,checkpoint); scheduleCurrentDateAfterCompletion_(folders.state,stateName,checkpoint,asOf);
    return result;
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

function resumeDailyStockUpdate() {
  const stateName='daily_update_checkpoint.json',lock=LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const folders=ensureFolders_(DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID)),state=readJson_(folders.state,stateName);
    if (!state || !state.as_of) throw new Error('找不到每日更新 checkpoint，無法恢復');
    if (state.status!=='paused_security_denial') return {status:'unchanged',reason:'daily_update_not_paused',current_status:state.status,as_of:state.as_of};
    deleteDailyContinuation_(state); state.consecutive_307=0; state.status='manual_resume_wait'; state.next_allowed_at=Date.now()+60000; state.last_error=null;
    scheduleDailyContinuation_(folders.state,stateName,state,state.next_allowed_at-Date.now());
    return {status:'resumed',retry_after_minutes:1,next_index:state.next_index,as_of:state.as_of};
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

/** 端到端人工驗證：重新產生最近已確認交易日 2026-08-28 的完整資料。 */
function runEndToEndTest20260828() {
  return runForDate_('2026-08-28');
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 分批續跑 20260930 回補
function runBackfill20260930() {
  const asOf = '2026-09-30', stateName = 'backfill_20260930_checkpoint.json';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const symbols = Object.keys(CONFIG.STOCKS);
    let state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) state = {schema_version:1,as_of:asOf,status:'running',next_index:0,stock_fresh_rows:{},institutions:null,consecutive_307:0};
    if (state.status === 'completed' || state.status === 'skipped') {
      deleteBackfillTriggers_();
      return {status:state.status, reason:state.reason, as_of:asOf};
    }
    if (state.status === 'paused_security_denial') {
      deleteBackfillTriggers_();
      return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
    }
    const now = Date.now();
    if (state.next_allowed_at && now < state.next_allowed_at) {
      const remainingMs = state.next_allowed_at - now;
      scheduleBackfillContinuation_(remainingMs);
      return {status:'waiting', reason:state.status === 'waiting_307' ? 'TWSE_HTTP_307' : 'batch_cooldown',
        retry_after_minutes:Math.ceil(remainingMs / 60000), next_index:state.next_index, as_of:asOf};
    }
    state.next_allowed_at = null;
    state.stock_fresh_rows = state.stock_fresh_rows || {};
    while (state.next_index < symbols.length && state.stock_fresh_rows[symbols[state.next_index]]) state.next_index++;
    let processed = 0;
    while (state.next_index < symbols.length && processed < 3) {
      const symbol = symbols[state.next_index];
      try {
        /* 原：state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7)); */
        const fetchStartedAt = Date.now();
        try {
          state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7));
          console.log(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'success',duration_ms:Date.now()-fetchStartedAt}));
        } catch (fetchError) {
          console.error(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'failed',error:fetchError.message,duration_ms:Date.now()-fetchStartedAt}));
          throw fetchError;
        }
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_();
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now());
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.next_index++;
      state.consecutive_307 = 0;
      state.status = 'running';
      processed++;
      saveBackfillState_(folders.state, stateName, state);
      if (state.next_index < symbols.length && processed < 3) Utilities.sleep(3000);
    }
    if (state.next_index < symbols.length) {
      state.status = 'batch_cooldown';
      /* 原成功批次等待 15 分鐘；改為 1 分鐘 */
      state.next_allowed_at = Date.now() + 1 * 60 * 1000;
      saveBackfillState_(folders.state, stateName, state);
      scheduleBackfillContinuation_(state.next_allowed_at - Date.now());
      return {status:'partial', processed:processed, next_index:state.next_index, retry_after_minutes:1, as_of:asOf};
    }
    const isTradingDay = symbols.some(symbol => (state.stock_fresh_rows[symbol] || []).some(row => row.date === asOf));
    if (!isTradingDay) {
      state.status = 'skipped'; state.reason = 'non_trading_day';
      saveBackfillState_(folders.state, stateName, state);
      deleteBackfillTriggers_();
      return {status:'skipped', reason:'non_trading_day', as_of:asOf};
    }
    if (!state.institutions) {
      try {
        state.institutions = fetchInstitutionsBackfill_(asOf);
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_();
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now());
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.consecutive_307 = 0;
      saveBackfillState_(folders.state, stateName, state);
    }
    state.status = 'finalizing';
    saveBackfillState_(folders.state, stateName, state);
    const finalizeData = {stockFreshRows:state.stock_fresh_rows, institutions:state.institutions};
    const result = runForDate_(asOf, finalizeData, true);
    state.status = 'completed'; state.completed_at = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    saveBackfillState_(folders.state, stateName, state);
    deleteBackfillTriggers_();
    return result;
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

function resumeBackfill20260930() {
  const asOf = '2026-09-30', stateName = 'backfill_20260930_checkpoint.json';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) throw new Error('找不到 2026-09-30 回補 checkpoint，無法恢復');
    if (state.status !== 'paused_security_denial') {
      return {status:'unchanged', reason:'backfill_not_paused', current_status:state.status, as_of:asOf};
    }
    state.consecutive_307 = 0;
    state.status = 'manual_resume_wait';
    state.next_allowed_at = Date.now() + 15 * 60 * 1000;
    saveBackfillState_(folders.state, stateName, state);
    scheduleBackfillContinuation_(state.next_allowed_at - Date.now());
    return {status:'resumed', retry_after_minutes:15, next_index:state.next_index, as_of:asOf};
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口
function runBackfill20261001() {
  const asOf = '2026-10-01', stateName = 'backfill_20261001_checkpoint.json', handlerName = 'runBackfill20261001';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const symbols = Object.keys(CONFIG.STOCKS);
    let state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) state = {schema_version:1,as_of:asOf,status:'running',next_index:0,stock_fresh_rows:{},institutions:null,consecutive_307:0};
    if (state.status === 'completed' || state.status === 'skipped') {
      deleteBackfillTriggers_(handlerName);
      return {status:state.status, reason:state.reason, as_of:asOf};
    }
    if (state.status === 'paused_security_denial') {
      deleteBackfillTriggers_(handlerName);
      return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
    }
    const now = Date.now();
    if (state.next_allowed_at && now < state.next_allowed_at) {
      const remainingMs = state.next_allowed_at - now;
      scheduleBackfillContinuation_(remainingMs, handlerName);
      return {status:'waiting', reason:state.status === 'waiting_307' ? 'TWSE_HTTP_307' : 'batch_cooldown',
        retry_after_minutes:Math.ceil(remainingMs / 60000), next_index:state.next_index, as_of:asOf};
    }
    state.next_allowed_at = null;
    state.stock_fresh_rows = state.stock_fresh_rows || {};
    while (state.next_index < symbols.length && state.stock_fresh_rows[symbols[state.next_index]]) state.next_index++;
    let processed = 0;
    while (state.next_index < symbols.length && processed < 3) {
      const symbol = symbols[state.next_index];
      try {
        /* 原：state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7)); */
        const fetchStartedAt = Date.now();
        try {
          state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7));
          console.log(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'success',duration_ms:Date.now()-fetchStartedAt}));
        } catch (fetchError) {
          console.error(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'failed',error:fetchError.message,duration_ms:Date.now()-fetchStartedAt}));
          throw fetchError;
        }
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_(handlerName);
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.next_index++;
      state.consecutive_307 = 0;
      state.status = 'running';
      processed++;
      saveBackfillState_(folders.state, stateName, state);
      if (state.next_index < symbols.length && processed < 3) Utilities.sleep(3000);
    }
    if (state.next_index < symbols.length) {
      state.status = 'batch_cooldown';
      /* 原成功批次等待 15 分鐘；改為 1 分鐘 */
      state.next_allowed_at = Date.now() + 1 * 60 * 1000;
      saveBackfillState_(folders.state, stateName, state);
      scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
      return {status:'partial', processed:processed, next_index:state.next_index, retry_after_minutes:1, as_of:asOf};
    }
    const isTradingDay = symbols.some(symbol => (state.stock_fresh_rows[symbol] || []).some(row => row.date === asOf));
    if (!isTradingDay) {
      state.status = 'skipped'; state.reason = 'non_trading_day';
      saveBackfillState_(folders.state, stateName, state);
      deleteBackfillTriggers_(handlerName);
      return {status:'skipped', reason:'non_trading_day', as_of:asOf};
    }
    if (!state.institutions) {
      try {
        state.institutions = fetchInstitutionsBackfill_(asOf);
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_(handlerName);
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.consecutive_307 = 0;
      saveBackfillState_(folders.state, stateName, state);
    }
    state.status = 'finalizing';
    saveBackfillState_(folders.state, stateName, state);
    const finalizeData = {stockFreshRows:state.stock_fresh_rows, institutions:state.institutions};
    const result = runForDate_(asOf, finalizeData, true);
    state.status = 'completed'; state.completed_at = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    saveBackfillState_(folders.state, stateName, state);
    deleteBackfillTriggers_(handlerName);
    return result;
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口
function resumeBackfill20261001() {
  const asOf = '2026-10-01', stateName = 'backfill_20261001_checkpoint.json', handlerName = 'runBackfill20261001';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) throw new Error('找不到 2026-10-01 回補 checkpoint，無法恢復');
    if (state.status !== 'paused_security_denial') {
      return {status:'unchanged', reason:'backfill_not_paused', current_status:state.status, as_of:asOf};
    }
    state.consecutive_307 = 0;
    state.status = 'manual_resume_wait';
    state.next_allowed_at = Date.now() + 15 * 60 * 1000;
    saveBackfillState_(folders.state, stateName, state);
    scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
    return {status:'resumed', retry_after_minutes:15, next_index:state.next_index, as_of:asOf};
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 分批續跑 20260930 回補
function runForDate_(asOf, preloadedData, lockAlreadyHeld) {
  const lock = LockService.getScriptLock();
  if (!lockAlreadyHeld && !lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const stockRows = {}, symbols = CONFIG.STOCK_ORDER.slice();
    const isHistoricalBackfill = !!(cache.as_of && asOf < cache.as_of);
    let isTradingDay = false;
    symbols.forEach(symbol => {
      //20261117 陳威良 線上問題 若新標的快取歷史筆數不足130筆，自動以Yahoo Finance近1年日線暖機打底再由TWSE官方資料覆蓋
      //20261202 陳威良 線上問題 同步檢查近6個月是否低於100筆交易日（防跨月漏日造成均線偏差），若斷層自動補齊缺日
      /*
      let oldRows = cache.stocks[symbol] || [];
      if (oldRows.length < 130) {
        oldRows = mergeRows_(fetchWarmupHistory_(symbol, asOf), oldRows);
      }
      */
      let oldRows = cache.stocks[symbol] || [];
      const sixMonthsAgo = shiftMonthsIso_(asOf, -6);
      const recent6mCount = oldRows.filter(x => x.date >= sixMonthsAgo && x.date <= asOf).length;
      if (oldRows.length < 130 || recent6mCount < 100) {
        const range = oldRows.length < 130 ? '1y' : '6mo';
        oldRows = mergeRows_(fetchWarmupHistory_(symbol, asOf, range), oldRows);
      }

      const fresh = preloadedData && preloadedData.stockFreshRows && preloadedData.stockFreshRows[symbol] !== undefined
        ? preloadedData.stockFreshRows[symbol] : fetchStockMonth_(symbol, asOf.slice(0, 7));
      if (fresh.some(x => x.date === asOf)) isTradingDay = true;
      const mergedAll = mergeRows_(oldRows, fresh);
      stockRows[symbol] = isHistoricalBackfill ? mergedAll : mergedAll.filter(x => x.date <= asOf);
    });
    if (!isTradingDay) return {status:'skipped', reason:'non_trading_day', as_of:asOf};
    const t86 = preloadedData && preloadedData.institutions !== undefined ? preloadedData.institutions : fetchInstitutions_(asOf);
    const oldInstitutional = cache.institutional || {}, institutional = {};
    symbols.forEach(symbol => {
      institutional[symbol] = Object.assign({}, oldInstitutional[symbol] || {});
      if (t86[symbol]) institutional[symbol][asOf] = t86[symbol];
    });
    const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    const daily = {}, monthly = {}, yearly = {};
    symbols.forEach(symbol => {
      const targetRows = stockRows[symbol].filter(x => x.date <= asOf);
      daily[symbol] = enrichBars_(targetRows, institutional[symbol]);
      monthly[symbol] = enrichBars_(aggregate_(targetRows, 'monthly'), {});
      yearly[symbol] = enrichBars_(aggregate_(targetRows, 'yearly'), {});
    });
    writeOutputs_(folders, asOf, generatedAt, daily, monthly, yearly, isHistoricalBackfill);
    upsertJson_(folders.state, CONFIG.CACHE_FILE, {schema_version:1, updated_at:generatedAt, as_of:isHistoricalBackfill ? cache.as_of : asOf, stocks:stockRows, institutional});
    return {status:'completed', as_of:asOf, stock_count:symbols.length, historical_backfill:isHistoricalBackfill};
  } catch (error) { writeError_(error); throw error; }
  finally { if (!lockAlreadyHeld) lock.releaseLock(); }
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
  return fetchStockMonthWithFallback_(symbol,yearMonth,fetchJson_).rows;
}

//20261117 陳威良 線上問題 新增新標的Yahoo Finance近1年日線自動暖機函式（僅於快取不足130筆時觸發）
//20261202 陳威良 線上問題 支援指定range(如6mo/1y)並新增2330近6個月連續日線重建入口(rebuildStockHistory2330)
function fetchWarmupHistory_(symbol, asOf, range) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol + '.TW') + '?range=' + (range || '1y') + '&interval=1d';
  try {
    const response = UrlFetchApp.fetch(url, {muteHttpExceptions: true, headers: {'User-Agent': 'Mozilla/5.0'}});
    if (response.getResponseCode() !== 200) return [];
    const payload = JSON.parse(response.getContentText('UTF-8'));
    const result = payload && payload.chart && payload.chart.result && payload.chart.result[0];
    if (!result || !Array.isArray(result.timestamp)) return [];
    const quote = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
    const rows = [];
    for (let i = 0; i < result.timestamp.length; i++) {
      const open = quote.open && quote.open[i], high = quote.high && quote.high[i], low = quote.low && quote.low[i], close = quote.close && quote.close[i];
      if (![open, high, low, close].every(v => typeof v === 'number' && Number.isFinite(v))) continue;
      const date = Utilities.formatDate(new Date(result.timestamp[i] * 1000), CONFIG.TIME_ZONE, 'yyyy-MM-dd');
      if (asOf && date > asOf) continue;
      const volume = quote.volume && Number.isFinite(quote.volume[i]) ? Math.round(quote.volume[i]) : 0;
      rows.push({
        date: date,
        volume: volume,
        turnover: Math.round(volume * close),
        open: round_(open, 2),
        high: round_(high, 2),
        low: round_(low, 2),
        close: round_(close, 2),
        source: 'Yahoo Finance warmup'
      });
    }
    return rows;
  } catch (e) {
    console.warn('Yahoo warmup failed for ' + symbol + ': ' + e.message);
    return [];
  }
}

function shiftMonthsIso_(isoDate, deltaMonths) {
  const parts = String(isoDate).split('-').map(Number);
  const d = new Date(parts[0], parts[1] - 1 + deltaMonths, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
}

/** 人工執行入口：以近6個月連續無斷層官方日線重建台積電(2330)歷史並重算MA5/20/60與輸出檔。 */
function rebuildStockHistory2330() {
  return rebuildStockHistory_('2330', 6);
}

function rebuildStockHistory_(symbol, months) {
  if (!CONFIG.STOCKS[symbol]) throw new Error('未知股票代號：' + symbol);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json');
    const asOf = cache.as_of || Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyy-MM-dd');
    const totalMonths = Math.max(1, months || 6);
    const parts = asOf.split('-').map(Number);
    const yearMonths = [];
    for (let offset = totalMonths - 1; offset >= 0; offset--) {
      const d = new Date(parts[0], parts[1] - 1 - offset, 1);
      yearMonths.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
    }
    const cutoffDate = yearMonths[0] + '-01';
    const yahooFallbackRows = fetchWarmupHistory_(symbol, asOf, '6mo');
    let rebuiltWindow = [];
    const monthLog = [];
    yearMonths.forEach((ym, idx) => {
      try {
        const fetched = fetchStockMonthWithFallback_(symbol, ym, fetchJson_);
        const valid = (fetched.rows || []).filter(r => r.date <= asOf);
        rebuiltWindow = mergeRows_(rebuiltWindow, valid);
        monthLog.push({month: ym, source: fetched.endpoint, count: valid.length});
      } catch (err) {
        const fallbackMonth = yahooFallbackRows.filter(r => r.date.slice(0, 7) === ym && r.date <= asOf);
        rebuiltWindow = mergeRows_(rebuiltWindow, fallbackMonth);
        monthLog.push({month: ym, source: 'Yahoo Finance fallback', count: fallbackMonth.length, twse_error: err.message});
      }
      if (idx + 1 < yearMonths.length) Utilities.sleep(1500);
    });
    if (rebuiltWindow.length === 0) throw new Error('近 ' + totalMonths + ' 個月資料抓取皆為空，中止重建');

    // 以連續無斷層的新資料取代近N個月視窗，更早歷史仍保留
    const olderRows = (cache.stocks[symbol] || []).filter(r => r.date < cutoffDate);
    const mergedTarget = mergeRows_(olderRows, rebuiltWindow).filter(r => r.date <= asOf);
    const stockRows = Object.assign({}, cache.stocks);
    stockRows[symbol] = mergedTarget;

    const symbols = CONFIG.STOCK_ORDER.slice();
    const institutional = cache.institutional || {};
    const generatedAt = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    const daily = {}, monthly = {}, yearly = {};
    symbols.forEach(s => {
      const rows = (stockRows[s] || []).filter(x => x.date <= asOf);
      daily[s] = enrichBars_(rows, institutional[s] || {});
      monthly[s] = enrichBars_(aggregate_(rows, 'monthly'), {});
      yearly[s] = enrichBars_(aggregate_(rows, 'yearly'), {});
    });
    writeOutputs_(folders, asOf, generatedAt, daily, monthly, yearly);
    upsertJson_(folders.state, CONFIG.CACHE_FILE, {schema_version:1, updated_at:generatedAt, as_of:asOf, stocks:stockRows, institutional});

    const latest = daily[symbol].filter(x => x.date <= asOf).slice(-1)[0];
    const summary = {
      status: 'rebuilt',
      symbol: symbol,
      as_of: asOf,
      rebuilt_window_start: cutoffDate,
      rebuilt_window_rows: rebuiltWindow.length,
      total_cached_rows: mergedTarget.length,
      latest_metrics: latest ? {date: latest.date, close: latest.close, ma_5: latest.ma_5, ma_20: latest.ma_20, ma_60: latest.ma_60, rsi_6: latest.rsi_6, rsi_12: latest.rsi_12} : null,
      months: monthLog
    };
    console.log(JSON.stringify(summary));
    return summary;
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

function fetchStockMonthWithFallback_(symbol, yearMonth, fetcher) {
  const query='?response=json&date='+yearMonth.replace('-','')+'01&stockNo='+symbol;
  const primary=CONFIG.STOCK_DAY_URL+query, fallback='https://www.twse.com.tw/exchangeReport/STOCK_DAY'+query;
  try { return {rows:parseStockMonthPayload_(fetcher(primary)),endpoint:'TWSE RWD STOCK_DAY'}; }
  catch (primaryError) {
    if (!primaryError.isTwse307) throw primaryError;
    try { return {rows:parseStockMonthPayload_(fetcher(fallback)),endpoint:'TWSE exchangeReport STOCK_DAY'}; }
    catch (fallbackError) {
      const error=new Error('TWSE STOCK_DAY primary/fallback 皆失敗：'+primaryError.message+'；'+fallbackError.message);
      error.isTwse307=!!fallbackError.isTwse307; error.primaryError=primaryError.message; error.fallbackError=fallbackError.message; throw error;
    }
  }
}

function parseStockMonthPayload_(payload) {
  if (payload.stat!=='OK') return [];
  return (payload.data||[]).map(row=>({date:rocToIso_(row[0]),volume:number_(row[1]),turnover:number_(row[2]),open:number_(row[3]),high:number_(row[4]),low:number_(row[5]),close:number_(row[6]),source:'TWSE STOCK_DAY'}));
}

//20261210 陳威良 規則與邏輯修正 T86共用解析器(.trim/欄名映射/缺值保留null)與雙端點備援
function fetchInstitutions_(asOf) {
  return fetchInstitutionsWithFallback_(asOf, fetchJson_);
}

function fetchStockMonthBackfill_(symbol, yearMonth) {
  return fetchStockMonthWithFallback_(symbol,yearMonth,fetchJsonBackfill_).rows;
}

function fetchInstitutionsBackfill_(asOf) {
  return fetchInstitutionsWithFallback_(asOf, fetchJsonBackfill_);
}

function fetchInstitutionsWithFallback_(asOf, fetcher) {
  const query = '?response=json&date=' + asOf.replace(/-/g, '') + '&selectType=ALLBUT0999';
  const urls = [CONFIG.T86_URL + query, CONFIG.T86_FALLBACK_URL + query];
  let lastError = null;
  for (let i = 0; i < urls.length; i++) {
    try {
      const payload = fetcher(urls[i]);
      if (!payload || payload.stat !== 'OK' || !Array.isArray(payload.data) || payload.data.length === 0) {
        lastError = new Error('T86 回應無有效資料（stat=' + (payload && payload.stat ? payload.stat : 'unknown') + '）');
        continue;
      }
      const parsed = parseInstitutionsPayload_(payload);
      if (Object.keys(parsed).length > 0) return parsed;
      lastError = new Error('T86 未匹配任何清單標的');
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError && lastError.isTwse307) throw lastError;
  console.warn('T86 抓取回退空值：' + (lastError ? lastError.message : 'unknown'));
  return {};
}

function numberOrNull_(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '--' || s === '-' || s === 'N/A') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseInstitutionsPayload_(payload) {
  const output = {};
  if (!payload || payload.stat !== 'OK' || !Array.isArray(payload.data)) return output;
  const fields = Array.isArray(payload.fields) ? payload.fields.map(f => String(f || '').replace(/\s+/g, '')) : [];
  const findCol = (pred, fallbackIdx) => {
    const idx = fields.findIndex(pred);
    return idx >= 0 ? idx : fallbackIdx;
  };
  const codeCol = findCol(f => f.indexOf('證券代號') >= 0, 0);
  const fExCol = findCol(f => f.indexOf('外陸資買賣超股數') >= 0 && f.indexOf('不含') >= 0, 4);
  const fSelfCol = findCol(f => f.indexOf('外資自營商買賣超股數') >= 0, 7);
  const trustCol = findCol(f => f.indexOf('投信買賣超股數') >= 0, 10);
  const dealerCol = findCol(f => f === '自營商買賣超股數', 11);
  const totalCol = findCol(f => f.indexOf('三大法人買賣超股數') >= 0, 18);
  payload.data.forEach(row => {
    const symbol = String(row[codeCol] == null ? '' : row[codeCol]).trim();
    if (!CONFIG.STOCKS[symbol]) return;
    const fEx = numberOrNull_(row[fExCol]);
    const fSelf = numberOrNull_(row[fSelfCol]);
    const foreign = (fEx === null && fSelf === null) ? null : ((fEx || 0) + (fSelf || 0));
    const trust = numberOrNull_(row[trustCol]);
    const dealer = numberOrNull_(row[dealerCol]);
    const totalFromCol = row.length > totalCol ? numberOrNull_(row[totalCol]) : null;
    const total = totalFromCol !== null ? totalFromCol
      : ([foreign, trust, dealer].every(Number.isFinite) ? foreign + trust + dealer : null);
    output[symbol] = {
      foreign_net_shares: foreign,
      investment_trust_net_shares: trust,
      dealer_net_shares: dealer,
      total_net_shares: total
    };
  });
  return output;
}

//20261105 陳威良 線上問題 補齊TWSE防擋Referer與瀏覽器標頭
function twseHeaders_() {
  return {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://www.twse.com.tw/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
  };
}

function fetchJsonBackfill_(url) {
  let last;
  for (let i=0;i<CONFIG.RETRIES;i++) {
    try {
      //20261105 陳威良 線上問題 補齊TWSE防擋Referer與瀏覽器標頭
      //const response = UrlFetchApp.fetch(url,{muteHttpExceptions:true,followRedirects:false,headers:{Accept:'application/json','User-Agent':'Mozilla/5.0'}});
      const response = UrlFetchApp.fetch(url,{muteHttpExceptions:true,followRedirects:false,headers:twseHeaders_()});

      const code = response.getResponseCode();
      if (code === 307) {
        const error = new Error('TWSE HTTP 307'); error.isTwse307 = true; throw error;
      }
      if (code !== 200) throw new Error('TWSE HTTP ' + code);
      return JSON.parse(response.getContentText('UTF-8').replace(/^\uFEFF/,''));
    } catch (error) {
      if (error.isTwse307) throw error;
      last = error;
      if (i+1<CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS*Math.pow(2,i));
    }
  }
  throw new Error('資料下載失敗：' + last.message);
}

function saveBackfillState_(stateFolder, stateName, state) {
  state.updated_at = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
  upsertJson_(stateFolder, stateName, state);
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口
function scheduleBackfillContinuation_(delayMilliseconds, handlerName) {
  const targetHandler = handlerName || 'runBackfill20260930';
  deleteBackfillTriggers_(targetHandler);
  ScriptApp.newTrigger(targetHandler).timeBased().after(Math.max(1000, delayMilliseconds)).create();
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口
function deleteBackfillTriggers_(handlerName) {
  const targetHandler = handlerName || 'runBackfill20260930';
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === targetHandler).forEach(t => ScriptApp.deleteTrigger(t));
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 提升每日分批處理效率並改善 307 fallback
function fetchJson_(url) {
  let last;
  for (let i=0;i<CONFIG.RETRIES;i++) {
    try {
      //20261105 陳威良 線上問題 補齊TWSE防擋Referer與瀏覽器標頭
      //const response=UrlFetchApp.fetch(url,{muteHttpExceptions:true,followRedirects:false,headers:{Accept:'application/json','User-Agent':'Mozilla/5.0'}});
      const response=UrlFetchApp.fetch(url,{muteHttpExceptions:true,followRedirects:false,headers:twseHeaders_()});

      const code=response.getResponseCode();
      if (code===307) { const error=new Error('TWSE HTTP 307'); error.isTwse307=true; throw error; }
      if (code!==200) throw new Error('TWSE HTTP '+code);
      return JSON.parse(response.getContentText('UTF-8').replace(/^\uFEFF/,''));
    } catch (error) {
      if (error.isTwse307) throw error;
      last=error; if (i+1<CONFIG.RETRIES) Utilities.sleep(CONFIG.RETRY_BASE_MS*Math.pow(2,i));
    }
  }
  throw new Error('資料下載失敗：'+last.message);
}

function enrichBars_(bars, institutions) {
  const closes=bars.map(x=>x.close), highs=bars.map(x=>x.high), lows=bars.map(x=>x.low), volumes=bars.map(x=>x.volume||0);
  const ma5=sma_(closes,5),ma20=sma_(closes,20),ma60=sma_(closes,60),ma120=sma_(closes,120);
  const rsi6=wilder_(closes,6),rsi12=wilder_(closes,12), tr=trueRanges_(bars),atr14=atr_(tr,14);
  const vol5=histVol_(closes,5),vol20=histVol_(closes,20),vol60=histVol_(closes,60),v5=sma_(volumes,5),v20=sma_(volumes,20);
  const h5=extreme_(highs,5,true),l5=extreme_(lows,5,false),h20=extreme_(highs,20,true),l20=extreme_(lows,20,false),h60=extreme_(highs,60,true),l60=extreme_(lows,60,false);
  const output=[];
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
    //20261210 陳威良 規則與邏輯修正 法人近5日累計改依最近5個實際交易日對齊，避免跨缺日湊滿5筆並標記完整度
    /*
    const current=institutions&&institutions[bar.date]; if(current){instWindow.push(current);if(instWindow.length>5)instWindow.shift();}
    const institutional=!current?null:Object.assign({},current,{five_day:Object.keys(current).reduce((a,k)=>(a[k]=instWindow.reduce((s,x)=>s+x[k],0),a),{})});
    */
    const current=institutions&&institutions[bar.date];
    let institutional=null;
    if(current){
      const recent5Bars=bars.slice(Math.max(0,i-4),i+1);
      const valid5=recent5Bars.map(b=>institutions&&institutions[b.date]).filter(Boolean);
      const fiveDay={};
      Object.keys(current).forEach(k=>{
        const vals=valid5.map(x=>x[k]).filter(Number.isFinite);
        fiveDay[k]=vals.length>0?vals.reduce((s,v)=>s+v,0):null;
      });
      institutional=Object.assign({},current,{
        five_day:fiveDay,
        five_day_valid_days:valid5.length,
        five_day_complete:recent5Bars.length===5&&valid5.length===5
      });
    }
    output.push({date:bar.date,open:round_(bar.open,2),high:round_(bar.high,2),low:round_(bar.low,2),close:round_(bar.close,2),
      rsi_6:metrics.rsi_6,rsi_12:metrics.rsi_12,ma_5:metrics.ma_5,ma_20:metrics.ma_20,ma_60:metrics.ma_60,ma_120:metrics.ma_120,
      volume:{shares:bar.volume,turnover:bar.turnover,avg_5d:round_(v5[i]),avg_20d:round_(v20[i]),vs_5d:v5[i]?round_(bar.volume/v5[i]):null,vs_20d:v20[i]?round_(bar.volume/v20[i]):null},
      price_action,trend,momentum,volatility,levels,institutional});
  }); return output;
}

//20261127 陳威良 線上問題 精簡analysis_input之recent_records並於ready/latest.json補齊檔案直連ID與URL及新增快取重產入口
function compactRecentRecord_(r){
  if(!r)return r;
  return{date:r.date,open:r.open,high:r.high,low:r.low,close:r.close,rsi_6:r.rsi_6,rsi_12:r.rsi_12,
    ma_5:r.ma_5,ma_20:r.ma_20,ma_60:r.ma_60,ma_120:r.ma_120,volume:r.volume,
    price_action:r.price_action?{change:r.price_action.change,change_pct:r.price_action.change_pct,candle_type:r.price_action.candle_type}:null,
    institutional:r.institutional};
}

function regenerateLatestOutputs(){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(5000))throw new Error('另一個個股資料工作仍在執行');
  try{
    const root=DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID),folders=ensureFolders_(root);
    const cache=readJson_(folders.state,CONFIG.CACHE_FILE);
    if(!cache||!cache.stocks||!cache.as_of)throw new Error('缺少 state/stock_history_cache.json');
    const asOf=cache.as_of,symbols=CONFIG.STOCK_ORDER.slice(),institutional=cache.institutional||{};
    const generatedAt=Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,"yyyy-MM-dd'T'HH:mm:ssXXX");
    const daily={},monthly={},yearly={};
    symbols.forEach(symbol=>{
      const rows=(cache.stocks[symbol]||[]).filter(x=>x.date<=asOf);
      daily[symbol]=enrichBars_(rows,institutional[symbol]||{});
      monthly[symbol]=enrichBars_(aggregate_(rows,'monthly'),{});
      yearly[symbol]=enrichBars_(aggregate_(rows,'yearly'),{});
    });
    writeOutputs_(folders,asOf,generatedAt,daily,monthly,yearly);
    return{status:'regenerated',as_of:asOf,stock_count:symbols.length};
  }catch(error){writeError_(error);throw error;}
  finally{lock.releaseLock();}
}

/**
 * 李永年量價與波段訊號。dailyBars 為 enrichBars_ 的日 K，依日期由舊到新。
 * instFlows 為同期間的 {date, foreign_net_shares} 陣列；缺值不得補零或跳日。
 * 純記憶體運算，不修改輸入，也不讀取 Drive、快取或外部服務。
 */
function calcLionTechnicalSignals(dailyBars, instFlows) {
  const bars = dailyBars || [], count = bars.length;
  const signals = {
    vol_spike_ref:null, vol_spike_status:'量能資料不足，無法判定爆量',
    rebound_pct:null, recovery_rate_pct:null, rebound_status:'波段資料不足（需近60個交易日）',
    foreign_consec_days:null, foreign_3d_sum:null, chip_divergence_flag:false
  };
  if (!count) return signals;
  const latest = bars[count - 1], recentStart = Math.max(0, count - 5);
  let spikeIndex = -1, completeVolumeWindow = count >= 5;
  for (let i = recentStart; i < count; i++) {
    const bar = bars[i], volume = bar.volume;
    if (!volume || !Number.isFinite(volume.shares) || volume.shares < 0 ||
        !Number.isFinite(volume.avg_20d) || volume.avg_20d <= 0 ||
        !Number.isFinite(bar.high) || !Number.isFinite(bar.low) || !Number.isFinite(bar.close)) {
      completeVolumeWindow = false;
      continue;
    }
    // 均量採用爆量當日既有 V20（包含當日），同量時採較近期的 K 棒。
    if (volume.shares >= volume.avg_20d * 1.8 &&
        (spikeIndex < 0 || volume.shares >= bars[spikeIndex].volume.shares)) spikeIndex = i;
  }
  if (spikeIndex >= 0) {
    const spike = bars[spikeIndex], after = bars.slice(spikeIndex + 1);
    const within3 = after.slice(0, 3), after3 = after.slice(3);
    const elapsed = count - 1 - spikeIndex;
    signals.vol_spike_ref = {
      spike_date:spike.date, spike_high:spike.high, spike_low:spike.low,
      spike_close:spike.close, days_elapsed:elapsed
    };
    if (after.some(bar => Number.isFinite(bar.close) && bar.close < spike.low)) {
      signals.vol_spike_status = '爆量轉出貨量（跌破大量低點，上方形成套牢壓力）';
    } else if (after.some(bar => !Number.isFinite(bar.close))) {
      signals.vol_spike_status = '大量區資料不足，無法確認低點防守與換手結果';
    } else if (within3.some(bar => bar.close > spike.high)) {
      signals.vol_spike_status = '爆量換手成功（三日內站穩大量高點，支撐上移至大量低點）';
    } else if (after3.some(bar => bar.close > spike.high)) {
      signals.vol_spike_status = '爆量區重新站上高點（逾三日後補量突破，支撐上移至大量低點）';
    } else if (elapsed >= 3 && latest.close < spike.close) {
      signals.vol_spike_status = '爆量三日未站穩（動能轉弱，嚴防轉為出貨量）';
    } else {
      signals.vol_spike_status = '大量區消化觀察中（第 ' + elapsed + ' 日，守穩低點 ' + spike.low + '）';
    }
  } else if (completeVolumeWindow) {
    signals.vol_spike_status = '近期無顯著爆量';
  }

  const swing = bars.slice(-60);
  if (swing.length === 60 && Number.isFinite(latest.close) && latest.close > 0 &&
      swing.every(bar => Number.isFinite(bar.high) && Number.isFinite(bar.low) && bar.low > 0 && bar.high >= bar.low)) {
    let highIndex = 0, lowIndex = 0;
    swing.forEach((bar, i) => {
      if (bar.high > swing[highIndex].high) highIndex = i;
      if (bar.low <= swing[lowIndex].low) lowIndex = i;
    });
    const high = swing[highIndex].high, low = swing[lowIndex].low;
    const rebound = (latest.close - low) / low * 100;
    const recovery = highIndex < lowIndex && high > low ? (latest.close - low) / (high - low) * 100 : null;
    signals.rebound_pct = round_(rebound);
    signals.recovery_rate_pct = round_(recovery);
    // 以未四捨五入值比較門檻，只容忍機器浮點誤差；紅／黑 K 依收盤與開盤判定。
    const atLeast = (value, threshold) => value !== null &&
      value >= threshold - Number.EPSILON * Math.max(1, Math.abs(value), threshold) * 8;
    if (!Number.isFinite(latest.open)) {
      signals.rebound_status = '當日開盤資料不足，無法判定反彈轉強或轉弱';
    } else if (atLeast(rebound, 45) || atLeast(recovery, 50)) {
      signals.rebound_status = latest.close < latest.open
        ? '反彈滿足轉回檔（漲多就是最大利空，防技術性修正）'
        : latest.close > latest.open
          ? '反彈已達滿足區（漲幅已大，切忌盲目追高）'
          : '反彈已達滿足區（當日十字線，留意轉折風險）';
    } else if (recovery !== null && !atLeast(recovery, 38.2) && latest.close < latest.open) {
      signals.rebound_status = '弱勢反彈（未達 0.382 即轉弱，結構偏弱易再測底）';
    } else {
      signals.rebound_status = recovery === null ? '波段觀察中（未形成先高後低，回補率不適用）' : '反彈尚未達滿足區（持續觀察量價與支撐）';
    }
  }

  const flowByDate = Object.create(null);
  (instFlows || []).forEach(flow => {
    if (flow && flow.date) flowByDate[flow.date] = flow.foreign_net_shares;
  });
  const currentFlow = flowByDate[latest.date];
  if (Number.isFinite(currentFlow)) {
    const direction = Math.sign(currentFlow);
    let consecutive = 0;
    if (direction) {
      for (let i = count - 1; i >= 0; i--) {
        const value = flowByDate[bars[i].date];
        if (!Number.isFinite(value) || Math.sign(value) !== direction) break;
        consecutive++;
      }
    }
    signals.foreign_consec_days = direction * consecutive;
  }
  const lastThree = bars.slice(-3).map(bar => flowByDate[bar.date]);
  if (lastThree.length === 3 && lastThree.every(Number.isFinite)) {
    signals.foreign_3d_sum = lastThree.reduce((sum, value) => sum + value, 0);
  }
  // 三日報酬採 C[t] 相對 C[t-3]，與既有 momentum.return_3d_pct 定義一致。
  signals.chip_divergence_flag = count >= 4 && Number.isFinite(signals.foreign_consec_days) && signals.foreign_consec_days <= -3 &&
    Number.isFinite(latest.close) && Number.isFinite(bars[count - 4].close) && latest.close > bars[count - 4].close;
  return signals;
}

function writeOutputs_(folders,asOf,generatedAt,daily,monthly,yearly,skipLatestPublish){
  const symbols=CONFIG.STOCK_ORDER.slice(),stocks={};
  symbols.forEach(s=>{const latest=daily[s].filter(x=>x.date<=asOf).slice(-1)[0];stocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest};});
  const missingTodaySymbols=symbols.filter(s=>!stocks[s].latest||stocks[s].latest.date!==asOf);
  const dayFolder=ensurePath_(folders.daily,[asOf.slice(0,4),asOf.slice(5,7)]);
  const dailyName='stock_metrics_'+asOf.replace(/-/g,'')+'.json';
  const dailyFile=upsertJson_(dayFolder,dailyName,Object.assign(baseDoc_('daily',asOf,generatedAt),{stock_order:symbols.slice(),all_symbols_updated:missingTodaySymbols.length===0,missing_today_symbols:missingTodaySymbols,stocks}));
  const month=asOf.slice(0,7),monthStocks={};symbols.forEach(s=>{const row=monthly[s].filter(x=>x.date.slice(0,7)===month).slice(-1)[0];monthStocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest:row};});
  upsertJson_(ensurePath_(folders.monthly,[asOf.slice(0,4)]),'stock_metrics_'+month.replace('-','')+'.json',Object.assign(baseDoc_('monthly',asOf,generatedAt),{period:month,stock_order:symbols.slice(),stocks:monthStocks}));
  const year=asOf.slice(0,4),yearStocks={};symbols.forEach(s=>{const row=yearly[s].filter(x=>x.date.slice(0,4)===year).slice(-1)[0];yearStocks[s]={symbol:s,name:CONFIG.STOCKS[s],latest:row};});
  upsertJson_(folders.yearly,'stock_metrics_'+year+'.json',Object.assign(baseDoc_('yearly',asOf,generatedAt),{period:year,stock_order:symbols.slice(),stocks:yearStocks}));

  //20261208 william 整合新的技術分析規則 使用完整日線純運算並合併訊號，保留既有欄位及20日繪圖資料
  //20261210 陳威良 規則與邏輯修正 新增頂層stock_order、逐檔當日行情完整度檢核，且歷史回補不覆蓋較新latest檔
  const analysis = {};
  symbols.forEach(s => {
    const dailyBars = daily[s].filter(bar => bar.date <= asOf);
    const instFlows = dailyBars.map(bar => ({date:bar.date,
      foreign_net_shares:bar.institutional ? bar.institutional.foreign_net_shares : null}));
    analysis[s] = Object.assign({symbol:s,name:CONFIG.STOCKS[s],latest:stocks[s].latest,
      recent_records:dailyBars.slice(-20).map(compactRecentRecord_)}, calcLionTechnicalSignals(dailyBars, instFlows));
  });

  const analysisName='stock_analysis_input_'+asOf.replace(/-/g,'')+'.json';
  const analysisDoc=Object.assign(baseDoc_('analysis_input',asOf,generatedAt),{
    stock_order:symbols.slice(),
    all_symbols_updated:missingTodaySymbols.length===0,
    missing_today_symbols:missingTodaySymbols,
    stocks:analysis
  });
  const analysisFile=upsertJson_(folders.analysis_input,analysisName,analysisDoc);
  if (skipLatestPublish) return;
  const analysisFileId=analysisFile&&analysisFile.getId?analysisFile.getId():null;
  const dailyFileId=dailyFile&&dailyFile.getId?dailyFile.getId():null;
  const readyDoc={status:missingTodaySymbols.length===0?'READY':'PARTIAL',as_of:asOf,generated_at:generatedAt,
    stock_order:symbols.slice(),
    all_symbols_updated:missingTodaySymbols.length===0,
    missing_today_symbols:missingTodaySymbols,
    analysis_file:'analysis_input/'+analysisName,
    analysis_file_id:analysisFileId,
    analysis_file_url:analysisFileId?'https://drive.google.com/file/d/'+analysisFileId+'/view':null,
    daily_file:'daily/'+asOf.slice(0,4)+'/'+asOf.slice(5,7)+'/'+dailyName,
    daily_file_id:dailyFileId,
    daily_file_url:dailyFileId?'https://drive.google.com/file/d/'+dailyFileId+'/view':null,
    stock_count:symbols.length};
  upsertJson_(folders.ready,'latest.json',readyDoc);

  //20261203 陳威良 線上問題 同步發佈至GitHub公開data/latest_stock_analysis.json與latest_stock_ready.json（失敗不中斷主流程）
  publishToGithub_('data/latest_stock_analysis.json',analysisDoc,'chore(data): update stock analysis '+asOf);
  publishToGithub_('data/latest_stock_ready.json',readyDoc,'chore(data): update stock ready '+asOf);
  //20261229 盤前分析同步發佈精簡個股檔（僅 2330、00632R、00631L）供 Gemini 網頁版穩定讀取
  publishToGithub_('data/latest_premarket_stocks.json',buildPremarketStocksDoc_(analysisDoc),'chore(data): update premarket stocks '+asOf);
}

/** 產出盤前分析專用精簡個股檔：僅保留 2330（權值確認）與條件式 ETF 00632R、00631L。 */
function buildPremarketStocksDoc_(analysisDoc) {
  const keep = ['2330', '00632R', '00631L'];
  const srcStocks = (analysisDoc && analysisDoc.stocks) ? analysisDoc.stocks : {};
  const filtered = {};
  keep.forEach(sym => {
    if (srcStocks[sym]) filtered[sym] = srcStocks[sym];
  });
  return {
    schema_version: analysisDoc.schema_version || 1,
    algorithm_version: analysisDoc.algorithm_version || 'stock-metrics-v1',
    generated_at: analysisDoc.generated_at,
    as_of: analysisDoc.as_of,
    timeframe: 'premarket_stocks',
    stock_order: keep.filter(sym => !!filtered[sym]),
    source: analysisDoc.source,
    calculation: analysisDoc.calculation,
    stocks: filtered
  };
}

//20261203 陳威良 線上問題 新增GitHub公開唯讀JSON同步工具與手動立即同步入口
function publishToGithub_(repoPath, contentObj, commitMessage) {
  try {
    const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
    if (!token) return {status: 'skipped_no_token', path: repoPath};
    const apiUrl = 'https://api.github.com/repos/' + CONFIG.GITHUB_OWNER + '/' + CONFIG.GITHUB_REPO + '/contents/' + repoPath;
    const headers = {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'taiwan-stock-appsscript'
    };
    const jsonText = JSON.stringify(contentObj, null, 2) + '\n';
    const contentBase64 = Utilities.base64Encode(Utilities.newBlob(jsonText, 'application/json', 'payload.json').getBytes());

    for (let attempt = 0; attempt < 2; attempt++) {
      let sha = null;
      const getResp = UrlFetchApp.fetch(apiUrl + '?ref=' + encodeURIComponent(CONFIG.GITHUB_BRANCH), {
        method: 'get',
        muteHttpExceptions: true,
        headers: headers
      });
      if (getResp.getResponseCode() === 200) {
        sha = JSON.parse(getResp.getContentText('UTF-8')).sha || null;
      }
      const body = {
        message: commitMessage || ('chore(data): update ' + repoPath),
        content: contentBase64,
        branch: CONFIG.GITHUB_BRANCH
      };
      if (sha) body.sha = sha;
      const putResp = UrlFetchApp.fetch(apiUrl, {
        method: 'put',
        contentType: 'application/json',
        muteHttpExceptions: true,
        headers: headers,
        payload: JSON.stringify(body)
      });
      const code = putResp.getResponseCode();
      if (code === 200 || code === 201) {
        return {status: 'published', path: repoPath, http_code: code};
      }
      if (code === 409 && attempt === 0) {
        Utilities.sleep(800);
        continue;
      }
      console.warn('GitHub 同步失敗 (' + repoPath + '): HTTP ' + code + ' ' + putResp.getContentText('UTF-8').slice(0, 200));
      return {status: 'failed', path: repoPath, http_code: code};
    }
  } catch (e) {
    console.warn('GitHub 同步例外 (' + repoPath + '): ' + e.message);
    return {status: 'error', path: repoPath, message: e.message};
  }
}

/** 人工執行入口：立即將Drive現有最新個股分析輸入檔與ready檔同步至GitHub。 */
function syncLatestStockToGithub() {
  const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
  const ready = readJson_(folders.ready, 'latest.json');
  if (!ready || !ready.analysis_file) throw new Error('找不到 ready/latest.json');
  const analysisName = String(ready.analysis_file).split('/').pop();
  const analysis = readJson_(folders.analysis_input, analysisName);
  const result = {
    stock_analysis: analysis ? publishToGithub_('data/latest_stock_analysis.json', analysis, 'chore(data): sync stock analysis ' + (ready.as_of || '')) : {status: 'missing_analysis_file'},
    premarket_stocks: analysis ? publishToGithub_('data/latest_premarket_stocks.json', buildPremarketStocksDoc_(analysis), 'chore(data): sync premarket stocks ' + (ready.as_of || '')) : {status: 'missing_analysis_file'},
    stock_ready: publishToGithub_('data/latest_stock_ready.json', ready, 'chore(data): sync stock ready ' + (ready.as_of || ''))
  };
  console.log(JSON.stringify(result));
  return result;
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


function saveDailyState_(stateFolder,stateName,state) {
  state.updated_at=formatCheckpointTime_(); upsertJson_(stateFolder,stateName,state);
}

function formatCheckpointTime_() {
  return Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,"yyyy-MM-dd'T'HH:mm:ssXXX");
}

function deleteDailyContinuation_(state) {
  const id=state&&state.continuation_trigger_id; if (!id) return;
  ScriptApp.getProjectTriggers().filter(trigger=>trigger.getUniqueId()===id).forEach(trigger=>ScriptApp.deleteTrigger(trigger));
  state.continuation_trigger_id=null;
}

function scheduleDailyContinuation_(stateFolder,stateName,state,delayMilliseconds) {
  deleteDailyContinuation_(state);
  const trigger=ScriptApp.newTrigger('runDailyStockUpdate').timeBased().after(Math.max(1000,delayMilliseconds)).create();
  state.continuation_trigger_id=trigger.getUniqueId(); saveDailyState_(stateFolder,stateName,state);
}

function scheduleCurrentDateAfterCompletion_(stateFolder,stateName,state,completedAsOf) {
  const today=Utilities.formatDate(new Date(),CONFIG.TIME_ZONE,'yyyy-MM-dd');
  if (today<=completedAsOf) return;
  state.next_scheduled_as_of=today; scheduleDailyContinuation_(stateFolder,stateName,state,60000);
}

// #region REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題
/*
function runBackfill20260930() {
  return runForDate_('2026-09-30');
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

*/
// #endregion REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題


// #region REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 提升每日分批處理效率並改善 307 fallback
/*
function runDailyStockUpdate() {
  return runForDate_(Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'yyyy-MM-dd'));
}

function fetchStockMonth_(symbol, yearMonth) {
  const url = CONFIG.STOCK_DAY_URL + '?response=json&date=' + yearMonth.replace('-', '') + '01&stockNo=' + symbol;
  const payload = fetchJson_(url); if (payload.stat !== 'OK') return [];
  return (payload.data || []).map(row => ({date:rocToIso_(row[0]), volume:number_(row[1]), turnover:number_(row[2]),
    open:number_(row[3]), high:number_(row[4]), low:number_(row[5]), close:number_(row[6]), source:'TWSE STOCK_DAY'}));
}

function fetchStockMonthBackfill_(symbol, yearMonth) {
  const url = CONFIG.STOCK_DAY_URL + '?response=json&date=' + yearMonth.replace('-', '') + '01&stockNo=' + symbol;
  const payload = fetchJsonBackfill_(url); if (payload.stat !== 'OK') return [];
  return (payload.data || []).map(row => ({date:rocToIso_(row[0]), volume:number_(row[1]), turnover:number_(row[2]),
    open:number_(row[3]), high:number_(row[4]), low:number_(row[5]), close:number_(row[6]), source:'TWSE STOCK_DAY'}));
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
*/
// #endregion REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 提升每日分批處理效率並改善 307 fallback


// #region REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口
/*
function scheduleBackfillContinuation_(delayMilliseconds) {
  deleteBackfillTriggers_();
  ScriptApp.newTrigger('runBackfill20260930').timeBased().after(Math.max(1000, delayMilliseconds)).create();
}

function deleteBackfillTriggers_() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'runBackfill20260930').forEach(t => ScriptApp.deleteTrigger(t));
}
*/
// #endregion REMARK 20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261001 分批回補入口


function runBackfill20261002() {
  const asOf = '2026-10-02', stateName = 'backfill_20261002_checkpoint.json', handlerName = 'runBackfill20261002';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const cache = readJson_(folders.state, CONFIG.CACHE_FILE);
    if (!cache || !cache.stocks) throw new Error('缺少 state/stock_history_cache.json，請先上傳回補快取');
    const symbols = Object.keys(CONFIG.STOCKS);
    let state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) state = {schema_version:1,as_of:asOf,status:'running',next_index:0,stock_fresh_rows:{},institutions:null,consecutive_307:0};
    if (state.status === 'completed' || state.status === 'skipped') {
      deleteBackfillTriggers_(handlerName);
      return {status:state.status, reason:state.reason, as_of:asOf};
    }
    if (state.status === 'paused_security_denial') {
      deleteBackfillTriggers_(handlerName);
      return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
    }
    const now = Date.now();
    if (state.next_allowed_at && now < state.next_allowed_at) {
      const remainingMs = state.next_allowed_at - now;
      scheduleBackfillContinuation_(remainingMs, handlerName);
      return {status:'waiting', reason:state.status === 'waiting_307' ? 'TWSE_HTTP_307' : 'batch_cooldown',
        retry_after_minutes:Math.ceil(remainingMs / 60000), next_index:state.next_index, as_of:asOf};
    }
    state.next_allowed_at = null;
    state.stock_fresh_rows = state.stock_fresh_rows || {};
    while (state.next_index < symbols.length && state.stock_fresh_rows[symbols[state.next_index]]) state.next_index++;
    let processed = 0;
    while (state.next_index < symbols.length && processed < 3) {
      const symbol = symbols[state.next_index];
      try {
        /* 原：state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7)); */
        const fetchStartedAt = Date.now();
        try {
          state.stock_fresh_rows[symbol] = fetchStockMonthBackfill_(symbol, asOf.slice(0, 7));
          console.log(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'success',duration_ms:Date.now()-fetchStartedAt}));
        } catch (fetchError) {
          console.error(JSON.stringify({event:'stock_fetch',mode:'backfill',symbol,status:'failed',error:fetchError.message,duration_ms:Date.now()-fetchStartedAt}));
          throw fetchError;
        }
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_(handlerName);
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.next_index++;
      state.consecutive_307 = 0;
      state.status = 'running';
      processed++;
      saveBackfillState_(folders.state, stateName, state);
      if (state.next_index < symbols.length && processed < 3) Utilities.sleep(3000);
    }
    if (state.next_index < symbols.length) {
      state.status = 'batch_cooldown';
      /* 原成功批次等待 15 分鐘；改為 1 分鐘 */
      state.next_allowed_at = Date.now() + 1 * 60 * 1000;
      saveBackfillState_(folders.state, stateName, state);
      scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
      return {status:'partial', processed:processed, next_index:state.next_index, retry_after_minutes:1, as_of:asOf};
    }
    const isTradingDay = symbols.some(symbol => (state.stock_fresh_rows[symbol] || []).some(row => row.date === asOf));
    if (!isTradingDay) {
      state.status = 'skipped'; state.reason = 'non_trading_day';
      saveBackfillState_(folders.state, stateName, state);
      deleteBackfillTriggers_(handlerName);
      return {status:'skipped', reason:'non_trading_day', as_of:asOf};
    }
    if (!state.institutions) {
      try {
        state.institutions = fetchInstitutionsBackfill_(asOf);
      } catch (error) {
        if (!error.isTwse307) throw error;
        state.consecutive_307 = (state.consecutive_307 || 0) + 1;
        if (state.consecutive_307 >= 5) {
          state.status = 'paused_security_denial'; state.next_allowed_at = null;
          saveBackfillState_(folders.state, stateName, state);
          deleteBackfillTriggers_(handlerName);
          return {status:'paused', reason:'TWSE_HTTP_307_SECURITY_DENIAL', next_index:state.next_index, as_of:asOf};
        }
        state.status = 'waiting_307';
        const delay = Math.min(120, 15 * Math.pow(2, state.consecutive_307 - 1));
        state.next_allowed_at = Date.now() + delay * 60 * 1000;
        saveBackfillState_(folders.state, stateName, state);
        scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
        return {status:'deferred', reason:'TWSE_HTTP_307', retry_after_minutes:delay, next_index:state.next_index, as_of:asOf};
      }
      state.consecutive_307 = 0;
      saveBackfillState_(folders.state, stateName, state);
    }
    state.status = 'finalizing';
    saveBackfillState_(folders.state, stateName, state);
    const finalizeData = {stockFreshRows:state.stock_fresh_rows, institutions:state.institutions};
    const result = runForDate_(asOf, finalizeData, true);
    state.status = 'completed'; state.completed_at = Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
    saveBackfillState_(folders.state, stateName, state);
    deleteBackfillTriggers_(handlerName);
    return result;
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

//20261002 陳威良 線上問題-排除`WSE HTTP 307` 的問題 新增 20261002 分批回補入口
function resumeBackfill20261002() {
  const asOf = '2026-10-02', stateName = 'backfill_20261002_checkpoint.json', handlerName = 'runBackfill20261002';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('另一個個股資料工作仍在執行');
  try {
    const root = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID), folders = ensureFolders_(root);
    const state = readJson_(folders.state, stateName);
    if (!state || state.as_of !== asOf) throw new Error('找不到 2026-10-02 回補 checkpoint，無法恢復');
    if (state.status !== 'paused_security_denial') {
      return {status:'unchanged', reason:'backfill_not_paused', current_status:state.status, as_of:asOf};
    }
    state.consecutive_307 = 0;
    state.status = 'manual_resume_wait';
    state.next_allowed_at = Date.now() + 15 * 60 * 1000;
    saveBackfillState_(folders.state, stateName, state);
    scheduleBackfillContinuation_(state.next_allowed_at - Date.now(), handlerName);
    return {status:'resumed', retry_after_minutes:15, next_index:state.next_index, as_of:asOf};
  } catch (error) { writeError_(error); throw error; }
  finally { lock.releaseLock(); }
}

// #region REMARK 20261127 陳威良 線上問題 精簡analysis_input之recent_records並於ready/latest.json補齊檔案直連ID與URL
/*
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
*/
// #endregion REMARK 20261127 陳威良 線上問題 精簡analysis_input之recent_records並於ready/latest.json補齊檔案直連ID與URL
