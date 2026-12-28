/**
 * 亞洲盤前行情收集器
 *
 * - KOSPI：Naver Finance JSON（含 marketStatus 與 ISO 8601 時間戳）
 * - Nikkei 225：Yahoo Finance Chart 1m（使用最後一根非空分鐘 K 棒時間）
 * - TOPIX：目前沒有通過驗證的穩定免費端點，明確回傳 MISSING，不以錯誤代號補值
 *
 * 正式排程由 runAsiaMarketWindow() 每 5 分鐘喚醒；只有台北時間平日
 * 08:35～08:55 才實際抓取，避免 Apps Script nearMinute() 的時間漂移。
 */
const ASIA_CONFIG = Object.freeze({
  ROOT_FOLDER_ID: '1KElXT_6pW8bL-iBdeH7LDBYG2GdlEp_r',
  TIME_ZONE: 'Asia/Taipei',
  WINDOW_START_HHMM: 835,
  WINDOW_END_HHMM: 855,
  RETRIES: 3,
  RETRY_BASE_MS: 700,
  LATEST_FILE: 'asia_market_latest.json',
  USER_AGENT: 'Mozilla/5.0 (compatible; AsiaMarketCollector/1.0)',
  MARKETS: Object.freeze({
    KOSPI: Object.freeze({weight: 0.70, timezone: 'Asia/Seoul'}),
    NIKKEI225: Object.freeze({weight: 0.18, timezone: 'Asia/Tokyo'}),
    TOPIX: Object.freeze({weight: 0.12, timezone: 'Asia/Tokyo'}),
  }),
});

/** 每 5 分鐘觸發；僅在盤前資料窗口內真正執行。 */
function runAsiaMarketWindow() {
  const now = new Date();
  const localDate = Utilities.formatDate(now, ASIA_CONFIG.TIME_ZONE, 'yyyy-MM-dd');
  const hhmm = Number(Utilities.formatDate(now, ASIA_CONFIG.TIME_ZONE, 'HHmm'));
  const weekday = new Date(localDate + 'T00:00:00Z').getUTCDay();

  if (weekday === 0 || weekday === 6) {
    return {status: 'skipped', reason: 'weekend', taipei_time: asiaIso_(now, ASIA_CONFIG.TIME_ZONE)};
  }
  if (hhmm < ASIA_CONFIG.WINDOW_START_HHMM || hhmm > ASIA_CONFIG.WINDOW_END_HHMM) {
    return {status: 'skipped', reason: 'outside_collection_window', taipei_time: asiaIso_(now, ASIA_CONFIG.TIME_ZONE)};
  }
  return collectAsiaMarketSnapshot();
}

/** 正式收集並寫入 state 與 intraday 歷史快照。 */
function collectAsiaMarketSnapshot() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return {status: 'skipped', reason: 'collector_locked'};
  }

  try {
    const now = new Date();
    const snapshot = asiaBuildSnapshot_(now);
    asiaPersistSnapshot_(snapshot);
    // 20261229 盤前 08:35～08:50 同步發佈整合盤前快照至 GitHub（<= 08:50 鎖定截止基準）
    if (typeof publishPremarketSnapshotToGithub_ === 'function') {
      publishPremarketSnapshotToGithub_(now, snapshot, false);
    }
    console.log(JSON.stringify(snapshot));
    return snapshot;
  } catch (error) {
    asiaWriteError_(error);
    throw error;
  } finally {
    lock.releaseLock();
  }
}

/** 只測試 API 與解析，不寫入 Drive。 */
function testAsiaMarketFetchOnly() {
  const snapshot = asiaBuildSnapshot_(new Date());
  console.log(JSON.stringify(snapshot));
  return snapshot;
}

/** 安裝單一 5 分鐘觸發器；時間窗口由 runAsiaMarketWindow() 自行控制。 */
function installAsiaMarketTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(trigger => trigger.getHandlerFunction() === 'runAsiaMarketWindow')
    .forEach(trigger => ScriptApp.deleteTrigger(trigger));

  const trigger = ScriptApp.newTrigger('runAsiaMarketWindow')
    .timeBased()
    .everyMinutes(5)
    .create();

  return {
    status: 'installed',
    handler: trigger.getHandlerFunction(),
    window_taipei: '08:35-08:55',
    frequency_minutes: 5,
  };
}

function verifyAsiaMarketConfiguration() {
  const root = DriveApp.getFolderById(ASIA_CONFIG.ROOT_FOLDER_ID);
  const state = asiaEnsureFolder_(root, 'state');
  const intraday = asiaEnsureFolder_(root, 'intraday');
  const asia = asiaEnsureFolder_(intraday, 'asia');
  const latest = state.getFilesByName(ASIA_CONFIG.LATEST_FILE);
  const triggers = ScriptApp.getProjectTriggers()
    .filter(trigger => trigger.getHandlerFunction() === 'runAsiaMarketWindow');

  return {
    root: root.getName(),
    state_folder: state.getName(),
    history_folder: asia.getName(),
    latest_exists: latest.hasNext(),
    trigger_count: triggers.length,
    trigger_handlers: triggers.map(trigger => trigger.getHandlerFunction()),
  };
}

function asiaBuildSnapshot_(now) {
  const fetchedAt = asiaIso_(now, ASIA_CONFIG.TIME_ZONE);
  const markets = {
    KOSPI: asiaSafeFetch_('KOSPI', () => asiaFetchKospi_(now, fetchedAt), now, fetchedAt),
    NIKKEI225: asiaSafeFetch_('NIKKEI225', () => asiaFetchNikkei_(now, fetchedAt), now, fetchedAt),
    TOPIX: asiaMissing_('TOPIX', fetchedAt,
      '尚未設定通過驗證的 TOPIX 即時端點；Yahoo ^TOPX 無有效資料，禁止以錯誤代號補值。'),
  };

  let coverage = 0;
  let validCount = 0;
  Object.keys(markets).forEach(key => {
    const market = markets[key];
    if (market.validation_status === 'VALID_SPOT') {
      validCount++;
      coverage += Number(market.effective_weight || 0);
    }
  });

  const status = coverage >= 0.70 ? 'READY' : coverage > 0 ? 'PARTIAL' : 'FAILED';
  return {
    schema_version: 1,
    collector_version: 'asia-market-v1',
    status,
    generated_at: fetchedAt,
    generated_epoch_ms: now.getTime(),
    timezone: ASIA_CONFIG.TIME_ZONE,
    collection_window_taipei: '08:35-08:55',
    markets,
    quality: {
      valid_spot_count: validCount,
      asia_coverage: asiaRound_(coverage, 4),
      asia_coverage_pct: asiaRound_(coverage * 100, 2),
      confidence: coverage >= 0.70 ? 'HIGH' : coverage >= 0.40 ? 'MEDIUM' : coverage > 0 ? 'LOW' : 'NONE',
    },
  };
}

function asiaSafeFetch_(marketKey, fetcher, now, fetchedAt) {
  try {
    return fetcher();
  } catch (error) {
    return asiaMissing_(marketKey, fetchedAt, error.message || String(error), now);
  }
}

function asiaFetchKospi_(now, fetchedAt) {
  const url = 'https://m.stock.naver.com/api/index/KOSPI/basic?t=' + now.getTime();
  const response = asiaFetchText_(url);
  const data = JSON.parse(response.text);
  const current = asiaNumber_(data.closePrice);
  const ratio = asiaNumberOrNull_(data.fluctuationsRatio);
  const sourceTimestamp = data.localTradedAt;
  const sourceDate = sourceTimestamp ? new Date(sourceTimestamp) : null;
  const previousClose = ratio === null || ratio === -100 ? null : current / (1 + ratio / 100);
  const marketStatus = String(data.marketStatus || 'UNKNOWN').toUpperCase();

  return asiaFinalizeQuote_({
    market: 'KOSPI',
    symbol: data.symbolCode || data.itemCode || 'KOSPI',
    source: 'Naver Finance KOSPI basic JSON',
    source_url: 'https://m.stock.naver.com/api/index/KOSPI/basic',
    source_timezone: data.stockExchangeType && data.stockExchangeType.zoneId
      ? data.stockExchangeType.zoneId : ASIA_CONFIG.MARKETS.KOSPI.timezone,
    source_timestamp: sourceTimestamp || null,
    source_date_object: sourceDate,
    fetched_at: fetchedAt,
    current,
    previous_close: previousClose,
    open: null,
    high: null,
    low: null,
    source_change_percent: ratio,
    market_status: marketStatus,
    provider_delay_minutes: asiaNumberOrNull_(data.delayTime),
    raw_response_hash: asiaHash_(response.text),
    http_status: response.httpStatus,
    base_weight: ASIA_CONFIG.MARKETS.KOSPI.weight,
  }, now);
}

function asiaFetchNikkei_(now, fetchedAt) {
  let lastError;
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  for (let i = 0; i < hosts.length; i++) {
    try {
      const url = 'https://' + hosts[i]
        + '/v8/finance/chart/%5EN225?interval=1m&range=1d&includePrePost=false&t=' + now.getTime();
      const response = asiaFetchText_(url);
      const payload = JSON.parse(response.text);
      if (payload.chart && payload.chart.error) {
        throw new Error('Yahoo chart error: ' + JSON.stringify(payload.chart.error));
      }
      const result = payload.chart && payload.chart.result && payload.chart.result[0];
      if (!result || !result.meta || !Array.isArray(result.timestamp)) {
        throw new Error('Yahoo ^N225 回應缺少 meta 或 timestamp');
      }

      const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
      if (!quote || !Array.isArray(quote.close)) {
        throw new Error('Yahoo ^N225 回應缺少分鐘線 close');
      }

      let lastIndex = -1;
      for (let j = quote.close.length - 1; j >= 0; j--) {
        if (quote.close[j] !== null && Number.isFinite(Number(quote.close[j]))) {
          lastIndex = j;
          break;
        }
      }
      if (lastIndex < 0) throw new Error('Yahoo ^N225 沒有非空分鐘 K 棒');

      const validCloses = quote.close.slice(0, lastIndex + 1).filter(value => value !== null && Number.isFinite(Number(value))).map(Number);
      const validOpens = (quote.open || []).slice(0, lastIndex + 1).filter(value => value !== null && Number.isFinite(Number(value))).map(Number);
      const validHighs = (quote.high || []).slice(0, lastIndex + 1).filter(value => value !== null && Number.isFinite(Number(value))).map(Number);
      const validLows = (quote.low || []).slice(0, lastIndex + 1).filter(value => value !== null && Number.isFinite(Number(value))).map(Number);
      const sourceDate = new Date(Number(result.timestamp[lastIndex]) * 1000);
      const meta = result.meta;

      return asiaFinalizeQuote_({
        market: 'NIKKEI225',
        symbol: meta.symbol || '^N225',
        source: 'Yahoo Finance Chart 1m (' + hosts[i] + ')',
        source_url: 'https://' + hosts[i] + '/v8/finance/chart/%5EN225',
        source_timezone: meta.exchangeTimezoneName || ASIA_CONFIG.MARKETS.NIKKEI225.timezone,
        source_timestamp: sourceDate.toISOString(),
        source_date_object: sourceDate,
        fetched_at: fetchedAt,
        current: validCloses[validCloses.length - 1],
        previous_close: asiaFirstFinite_(meta.chartPreviousClose, meta.previousClose),
        open: validOpens.length ? validOpens[0] : null,
        high: validHighs.length ? Math.max.apply(null, validHighs) : null,
        low: validLows.length ? Math.min.apply(null, validLows) : null,
        source_change_percent: null,
        market_status: asiaSessionStatus_('NIKKEI225', now),
        provider_delay_minutes: null,
        raw_response_hash: asiaHash_(response.text),
        http_status: response.httpStatus,
        base_weight: ASIA_CONFIG.MARKETS.NIKKEI225.weight,
        bar_count: result.timestamp.length,
      }, now);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error('Yahoo ^N225 query1/query2 皆失敗：' + (lastError ? lastError.message : 'unknown'));
}

function asiaFinalizeQuote_(quote, now) {
  const sourceDate = quote.source_date_object;
  const timezone = quote.source_timezone;
  const current = asiaNumberOrNull_(quote.current);
  const previousClose = asiaNumberOrNull_(quote.previous_close);
  const timestampValid = sourceDate instanceof Date && !isNaN(sourceDate.getTime());
  const valuesValid = current !== null && previousClose !== null && previousClose !== 0;
  const ageMinutes = timestampValid ? (now.getTime() - sourceDate.getTime()) / 60000 : null;
  const taipeiTimestamp = timestampValid ? asiaIso_(sourceDate, ASIA_CONFIG.TIME_ZONE) : null;
  const sourceLocalDate = timestampValid ? Utilities.formatDate(sourceDate, timezone, 'yyyy-MM-dd') : null;
  const expectedLocalDate = Utilities.formatDate(now, timezone, 'yyyy-MM-dd');
  const changePercent = valuesValid ? (current / previousClose - 1) * 100 : null;
  const sourceDiff = changePercent !== null && quote.source_change_percent !== null
    ? Math.abs(changePercent - Number(quote.source_change_percent)) : null;
  const ohlcComplete = [quote.open, quote.high, quote.low].every(value => value !== null && Number.isFinite(Number(value)));
  const rangeValid = !ohlcComplete || (current >= Number(quote.low) && current <= Number(quote.high));

  let freshnessGrade = 'INVALID';
  let freshnessCoefficient = 0;
  if (ageMinutes !== null && ageMinutes >= -2 && ageMinutes <= 10) {
    freshnessGrade = 'A'; freshnessCoefficient = 1;
  } else if (ageMinutes !== null && ageMinutes >= -2 && ageMinutes <= 30) {
    freshnessGrade = 'B'; freshnessCoefficient = 0.75;
  } else if (ageMinutes !== null && ageMinutes >= -2 && ageMinutes <= 45) {
    freshnessGrade = 'C'; freshnessCoefficient = 0.5;
  } else if (ageMinutes !== null) {
    freshnessGrade = 'STALE';
  }

  const providerOpen = ['OPEN', 'REGULAR'].indexOf(String(quote.market_status).toUpperCase()) >= 0;
  let validationStatus = 'VALID_SPOT';
  let validationReason = 'current、previous_close、來源時間戳與新鮮度均通過';

  if (!timestampValid || !valuesValid) {
    validationStatus = 'MISSING';
    validationReason = '缺少有效 Current、Previous Close 或 source_timestamp';
  } else if (sourceLocalDate !== expectedLocalDate || freshnessCoefficient === 0) {
    validationStatus = 'STALE';
    validationReason = sourceLocalDate !== expectedLocalDate ? '行情日期不是當地今日' : '行情時間超過45分鐘或在未來';
  } else if (!providerOpen) {
    validationStatus = 'MARKET_CLOSED';
    validationReason = '來源市場狀態不是 OPEN／REGULAR：' + quote.market_status;
  } else if (!rangeValid) {
    validationStatus = 'CONFLICT';
    validationReason = 'Current 不在當日 High／Low 內';
  } else if (sourceDiff !== null && sourceDiff > 0.15) {
    validationStatus = 'CONFLICT';
    validationReason = '來源漲跌幅與重算值差異超過0.15個百分點';
  }

  const effectiveWeight = validationStatus === 'VALID_SPOT'
    ? Number(quote.base_weight) * freshnessCoefficient : 0;

  return {
    market: quote.market,
    symbol: quote.symbol,
    market_status: quote.market_status,
    source: quote.source,
    source_url: quote.source_url,
    source_timezone: timezone,
    source_timestamp: quote.source_timestamp,
    taipei_timestamp: taipeiTimestamp,
    fetched_at: quote.fetched_at,
    age_minutes: ageMinutes === null ? null : asiaRound_(ageMinutes, 2),
    current: asiaRound_(current, 4),
    previous_close: asiaRound_(previousClose, 4),
    change: valuesValid ? asiaRound_(current - previousClose, 4) : null,
    change_percent: changePercent === null ? null : asiaRound_(changePercent, 4),
    source_change_percent: quote.source_change_percent,
    change_percent_diff: sourceDiff === null ? null : asiaRound_(sourceDiff, 4),
    open: quote.open === null ? null : asiaRound_(Number(quote.open), 4),
    high: quote.high === null ? null : asiaRound_(Number(quote.high), 4),
    low: quote.low === null ? null : asiaRound_(Number(quote.low), 4),
    ohlc_complete: ohlcComplete,
    current_within_high_low: ohlcComplete ? rangeValid : null,
    freshness_grade: freshnessGrade,
    freshness_coefficient: freshnessCoefficient,
    base_weight: quote.base_weight,
    effective_weight: asiaRound_(effectiveWeight, 4),
    validation_status: validationStatus,
    validation_reason: validationReason,
    provider_delay_minutes: quote.provider_delay_minutes,
    http_status: quote.http_status,
    bar_count: quote.bar_count || null,
    raw_response_hash: quote.raw_response_hash,
  };
}

function asiaMissing_(marketKey, fetchedAt, reason) {
  const config = ASIA_CONFIG.MARKETS[marketKey];
  return {
    market: marketKey,
    symbol: marketKey,
    market_status: 'UNKNOWN',
    source: null,
    source_url: null,
    source_timezone: config.timezone,
    source_timestamp: null,
    taipei_timestamp: null,
    fetched_at: fetchedAt,
    age_minutes: null,
    current: null,
    previous_close: null,
    change: null,
    change_percent: null,
    open: null,
    high: null,
    low: null,
    ohlc_complete: false,
    freshness_grade: 'INVALID',
    freshness_coefficient: 0,
    base_weight: config.weight,
    effective_weight: 0,
    validation_status: 'MISSING',
    validation_reason: reason,
  };
}

function asiaSessionStatus_(marketKey, now) {
  const timezone = ASIA_CONFIG.MARKETS[marketKey].timezone;
  const localDate = Utilities.formatDate(now, timezone, 'yyyy-MM-dd');
  const weekday = new Date(localDate + 'T00:00:00Z').getUTCDay();
  if (weekday === 0 || weekday === 6) return 'CLOSED';
  const hhmm = Number(Utilities.formatDate(now, timezone, 'HHmm'));

  if (marketKey === 'NIKKEI225' || marketKey === 'TOPIX') {
    if (hhmm < 900) return 'PREOPEN';
    if (hhmm >= 900 && hhmm <= 1130) return 'OPEN';
    if (hhmm > 1130 && hhmm < 1230) return 'LUNCH_BREAK';
    if (hhmm >= 1230 && hhmm <= 1530) return 'OPEN';
    return 'CLOSED';
  }
  if (hhmm < 900) return 'PREOPEN';
  if (hhmm <= 1530) return 'OPEN';
  return 'CLOSED';
}

function asiaFetchText_(url) {
  let lastError;
  for (let attempt = 1; attempt <= ASIA_CONFIG.RETRIES; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: {
          Accept: 'application/json,text/plain,*/*',
          'User-Agent': ASIA_CONFIG.USER_AGENT,
          'Cache-Control': 'no-cache, no-store, max-age=0',
          Pragma: 'no-cache',
        },
      });
      const httpStatus = response.getResponseCode();
      const text = response.getContentText('UTF-8');
      if (httpStatus !== 200) throw new Error('HTTP ' + httpStatus + ': ' + text.slice(0, 200));
      if (!text) throw new Error('空白回應');
      return {text, httpStatus};
    } catch (error) {
      lastError = error;
      if (attempt < ASIA_CONFIG.RETRIES) {
        Utilities.sleep(ASIA_CONFIG.RETRY_BASE_MS * Math.pow(2, attempt - 1));
      }
    }
  }
  throw new Error('資料下載失敗：' + (lastError ? lastError.message : 'unknown'));
}

function asiaPersistSnapshot_(snapshot) {
  const root = DriveApp.getFolderById(ASIA_CONFIG.ROOT_FOLDER_ID);
  const state = asiaEnsureFolder_(root, 'state');
  const intraday = asiaEnsureFolder_(root, 'intraday');
  const asia = asiaEnsureFolder_(intraday, 'asia');
  const date = Utilities.formatDate(new Date(snapshot.generated_epoch_ms), ASIA_CONFIG.TIME_ZONE, 'yyyy-MM-dd');
  const time = Utilities.formatDate(new Date(snapshot.generated_epoch_ms), ASIA_CONFIG.TIME_ZONE, 'HHmmss');
  const historyFolder = asiaEnsurePath_(asia, [date.slice(0, 4), date.slice(5, 7)]);
  const historyName = 'asia_market_' + date.replace(/-/g, '') + '_' + time + '.json';

  asiaUpsertJson_(state, ASIA_CONFIG.LATEST_FILE, snapshot);
  asiaUpsertJson_(historyFolder, historyName, snapshot);
}

function asiaWriteError_(error) {
  try {
    const root = DriveApp.getFolderById(ASIA_CONFIG.ROOT_FOLDER_ID);
    const logs = asiaEnsureFolder_(root, 'logs');
    const stamp = Utilities.formatDate(new Date(), ASIA_CONFIG.TIME_ZONE, 'yyyyMMdd_HHmmss');
    asiaUpsertJson_(logs, 'asia_error_' + stamp + '.json', {
      generated_at: asiaIso_(new Date(), ASIA_CONFIG.TIME_ZONE),
      message: error.message || String(error),
      stack: error.stack || null,
    });
  } catch (ignored) {
    console.error(ignored);
  }
}

function asiaUpsertJson_(folder, name, value) {
  const content = JSON.stringify(value, null, 2) + '\n';
  const files = folder.getFilesByName(name);
  if (files.hasNext()) {
    const file = files.next();
    file.setContent(content);
    while (files.hasNext()) files.next().setTrashed(true);
    return file;
  }
  return folder.createFile(name, content, MimeType.PLAIN_TEXT);
}

function asiaEnsurePath_(root, names) {
  return names.reduce((folder, name) => asiaEnsureFolder_(folder, name), root);
}

function asiaEnsureFolder_(parent, name) {
  const folders = parent.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : parent.createFolder(name);
}

function asiaIso_(date, timezone) {
  return Utilities.formatDate(date, timezone, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

function asiaNumber_(value) {
  const number = Number(String(value).replace(/,/g, '').trim());
  if (!Number.isFinite(number)) throw new Error('無效數值：' + value);
  return number;
}

function asiaNumberOrNull_(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(number) ? number : null;
}

function asiaFirstFinite_() {
  for (let i = 0; i < arguments.length; i++) {
    if (arguments[i] === null || arguments[i] === undefined || arguments[i] === '') continue;
    const value = Number(arguments[i]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function asiaHash_(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.map(byte => ('0' + ((byte + 256) % 256).toString(16)).slice(-2)).join('');
}

function asiaRound_(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const power = Math.pow(10, digits === undefined ? 4 : digits);
  return Math.round((Number(value) + Number.EPSILON) * power) / power;
}
