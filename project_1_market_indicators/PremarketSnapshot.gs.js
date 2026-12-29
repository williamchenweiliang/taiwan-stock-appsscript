/**
 * 台股盤前整合即時快照收集器（V1.9.4）
 *
 * 每日平日 08:35～08:50（Asia/Taipei）由 runAsiaMarketWindow() 觸發，
 * 一次收集並覆寫發佈單一檔案至 GitHub：data/latest_premarket_snapshot.json
 * （僅在 <= 08:50 覆寫，避免 08:55 資料覆蓋 08:50 截止基準）。
 *
 * 收錄區塊（嚴格分流、不混算）：
 * 1. 美股收盤四指數（SOX 50% / Nasdaq 30% / Dow 15% / S&P500 5%）＋ TSM ADR
 * 2. 美國電子盤期貨（CME NQ=F、ES=F）最新分鐘線
 * 3. 台指期近月夜盤（TAIFEX 盤後 OHLC／量，與一般盤 OI 分開保存）
 * 4. 08:45～08:50 台指期日盤重開盤獨立欄位（絕不混入夜盤 OHLC）
 * 5. 亞洲 08:45～08:50 現貨（KOSPI 70% / Nikkei225 18% / TOPIX 12%）
 */
const PREMARKET_SNAPSHOT_CONFIG = Object.freeze({
  GITHUB_PATH: 'data/latest_premarket_snapshot.json',
  TIME_ZONE: 'Asia/Taipei',
  CUTOFF_HHMM: 850,
  YAHOO_CHART_BASE: 'https://query1.finance.yahoo.com/v8/finance/chart',
  TAIFEX_OPENAPI_FUT: 'https://openapi.taifex.com.tw/v1/DailyMarketReportFut',
  TAIFEX_MIS_TX_URL: 'https://mis.taifex.com.tw/futures/api/getQuoteList',
});

/** 手動執行入口：立即抓取盤前整合快照並同步至 GitHub。 */
function collectAndPublishPremarketSnapshot() {
  const now = new Date();
  const asiaSnapshot = asiaBuildSnapshot_(now);
  return publishPremarketSnapshotToGithub_(now, asiaSnapshot, true);
}

/** 組合完整盤前快照並發佈至 GitHub（非手動時嚴格限制 hhmm <= 850）。 */
function publishPremarketSnapshotToGithub_(now, asiaSnapshot, forcePublish) {
  const localDate = Utilities.formatDate(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE, 'yyyy-MM-dd');
  const hhmm = Number(Utilities.formatDate(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE, 'HHmm'));
  if (!forcePublish && hhmm > PREMARKET_SNAPSHOT_CONFIG.CUTOFF_HHMM) {
    return {status: 'skipped_after_0850_cutoff', taipei_time: asiaIso_(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE)};
  }

  const snapshot = buildPremarketSnapshot_(now, localDate, asiaSnapshot);
  const res = publishToGithub_(
    PREMARKET_SNAPSHOT_CONFIG.GITHUB_PATH,
    snapshot,
    'chore(data): update premarket snapshot ' + localDate + ' ' + Utilities.formatDate(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE, 'HHmm')
  );
  return {publish: res, generated_at: snapshot.generated_at, trade_date: localDate};
}

function buildPremarketSnapshot_(now, tradeDate, asiaSnapshot) {
  const generatedAt = asiaIso_(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE);
  const cutoffIso = tradeDate + 'T08:50:00+08:00';
  const hhmm = Number(Utilities.formatDate(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE, 'HHmm'));

  const usClose = {
    SOX: pmSafeFetch_('SOX', () => pmFetchYahooDaily_('^SOX', now)),
    Nasdaq: pmSafeFetch_('Nasdaq', () => pmFetchYahooDaily_('^IXIC', now)),
    Dow: pmSafeFetch_('Dow', () => pmFetchYahooDaily_('^DJI', now)),
    SP500: pmSafeFetch_('SP500', () => pmFetchYahooDaily_('^GSPC', now)),
    TSM_ADR: pmSafeFetch_('TSM_ADR', () => pmFetchYahooDaily_('TSM', now)),
  };

  const usFutures = {
    NQ_FUT: pmSafeFetch_('NQ=F', () => pmFetchYahooIntraday_('NQ=F', now)),
    ES_FUT: pmSafeFetch_('ES=F', () => pmFetchYahooIntraday_('ES=F', now)),
  };

  const txNight = pmSafeFetch_('TX_NIGHT', () => pmFetchTxNight_(tradeDate));
  const txReopen0845 = (hhmm >= 845 && hhmm <= 855)
    ? pmSafeFetch_('TX_REOPEN_0845', () => pmFetchTxReopen0845_(now))
    : {status: 'NOT_OPEN_YET', note: '台指期日盤 08:45 開盤，目前尚未進入 08:45～08:50 觀察窗'};

  const rawAsia = asiaSnapshot || asiaBuildSnapshot_(now);
  const asiaNormalized = pmAttachFlatAsiaFields_(rawAsia);

  return {
    schema_version: 1,
    version: 'V1.9.4',
    trade_date: tradeDate,
    cutoff_taipei: cutoffIso,
    generated_at: generatedAt,
    within_0850_cutoff: hhmm <= PREMARKET_SNAPSHOT_CONFIG.CUTOFF_HHMM,
    us_close_and_adr: usClose,
    us_electronic_futures: usFutures,
    tx_night_session: txNight,
    tx_reopen_0845: txReopen0845,
    asia_markets: asiaNormalized,
    rules_reminders: [
      'asia_markets.status=READY 僅代表 coverage>=70%，不等於亞洲強訊號，仍須核對韓日同向與漲跌幅門檻',
      'tx_reopen_0845 與 tx_night_session 嚴格分開，禁止混入夜盤 OHLC',
      'tx_night_session.volume（夜盤成交量）與 open_interest（一般盤未平倉）分開判讀',
    ],
  };
}

/** 保留原 asia_markets.markets 結構，同時補上扁平化 KOSPI / Nikkei225 / TOPIX（統一 change_pct 欄名）避免漏讀。 */
function pmAttachFlatAsiaFields_(rawAsia) {
  const out = Object.assign({}, rawAsia || {});
  const mkts = (rawAsia && rawAsia.markets) ? rawAsia.markets : {};
  const mapOne = (m) => {
    if (!m) return {status: 'MISSING', change_pct: null};
    return {
      status: m.validation_status || m.market_status || 'MISSING',
      current: m.current !== undefined ? m.current : null,
      prev_close: m.previous_close !== undefined ? m.previous_close : null,
      change_pct: m.change_percent !== undefined ? m.change_percent : null,
      taipei_timestamp: m.taipei_timestamp || null,
      age_minutes: m.age_minutes !== undefined ? m.age_minutes : null,
      effective_weight: m.effective_weight !== undefined ? m.effective_weight : 0,
      source: m.source || null,
    };
  };
  out.KOSPI = mapOne(mkts.KOSPI);
  out.Nikkei225 = mapOne(mkts.NIKKEI225);
  out.TOPIX = mapOne(mkts.TOPIX);
  out.coverage_pct = (rawAsia && rawAsia.quality && rawAsia.quality.asia_coverage_pct !== undefined)
    ? rawAsia.quality.asia_coverage_pct : null;
  return out;
}

function pmSafeFetch_(label, fn) {
  try {
    return fn();
  } catch (e) {
    return {status: 'MISSING', label: label, error: e.message || String(e)};
  }
}

function pmFetchYahooDaily_(symbol, now) {
  const url = PREMARKET_SNAPSHOT_CONFIG.YAHOO_CHART_BASE + '/' + encodeURIComponent(symbol) + '?range=5d&interval=1d';
  const resp = asiaFetchText_(url);
  const parsed = JSON.parse(resp.text);
  const result = parsed && parsed.chart && parsed.chart.result && parsed.chart.result[0];
  if (!result) throw new Error('Yahoo 無回傳資料：' + symbol);
  const tsList = result.timestamp || [];
  const closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const valid = [];
  for (let i = 0; i < Math.min(tsList.length, closes.length); i++) {
    if (closes[i] !== null && closes[i] !== undefined && Number.isFinite(Number(closes[i]))) {
      valid.push({ts: Number(tsList[i]) * 1000, close: Number(closes[i])});
    }
  }
  if (valid.length < 2) throw new Error('Yahoo 日線筆數不足：' + symbol);
  const last = valid[valid.length - 1];
  const prev = valid[valid.length - 2];
  const chgPct = prev.close ? asiaRound_(((last.close - prev.close) / prev.close) * 100, 2) : null;
  return {
    status: 'VALID',
    symbol: symbol,
    close: asiaRound_(last.close, 2),
    prev_close: asiaRound_(prev.close, 2),
    change_pct: chgPct,
    market_timestamp: asiaIso_(new Date(last.ts), PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE),
    exchange_timezone: (result.meta && result.meta.exchangeTimezoneName) || 'America/New_York',
    source: 'yahoo_finance',
  };
}

function pmFetchYahooIntraday_(symbol, now) {
  const url = PREMARKET_SNAPSHOT_CONFIG.YAHOO_CHART_BASE + '/' + encodeURIComponent(symbol) + '?range=1d&interval=5m';
  const resp = asiaFetchText_(url);
  const parsed = JSON.parse(resp.text);
  const result = parsed && parsed.chart && parsed.chart.result && parsed.chart.result[0];
  if (!result) throw new Error('Yahoo 電子盤無回傳資料：' + symbol);
  const meta = result.meta || {};
  const prevClose = asiaFirstFinite_(meta.chartPreviousClose, meta.previousClose);
  const tsList = result.timestamp || [];
  const closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  let lastPt = null;
  for (let i = Math.min(tsList.length, closes.length) - 1; i >= 0; i--) {
    if (closes[i] !== null && closes[i] !== undefined && Number.isFinite(Number(closes[i]))) {
      lastPt = {ts: Number(tsList[i]) * 1000, price: Number(closes[i])};
      break;
    }
  }
  if (!lastPt || !prevClose) throw new Error('Yahoo 電子盤無有效分鐘報價：' + symbol);
  return {
    status: 'VALID',
    symbol: symbol,
    current: asiaRound_(lastPt.price, 2),
    prev_close: asiaRound_(prevClose, 2),
    change_pct: asiaRound_(((lastPt.price - prevClose) / prevClose) * 100, 2),
    market_timestamp: asiaIso_(new Date(lastPt.ts), PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE),
    age_minutes: asiaRound_(Math.max(0, (now.getTime() - lastPt.ts) / 60000), 1),
    source: 'yahoo_finance_5m',
  };
}

function pmFetchTxNight_(tradeDate) {
  const resp = asiaFetchText_(PREMARKET_SNAPSHOT_CONFIG.TAIFEX_OPENAPI_FUT);
  const rows = JSON.parse(resp.text);
  if (!Array.isArray(rows)) throw new Error('TAIFEX OpenAPI 格式異常');
  const txRows = rows.filter(r => String(r.Contract || '').trim() === 'TX' && /^\d{6}$/.test(String(r['ContractMonth(Week)'] || '').trim()));
  if (!txRows.length) throw new Error('TAIFEX 查無近月 TX 資料');
  const months = Array.from(new Set(txRows.map(r => String(r['ContractMonth(Week)']).trim()))).sort();
  const nearMonth = months[0];
  const night = txRows.find(r => String(r['ContractMonth(Week)']).trim() === nearMonth && r.TradingSession === '盤後');
  const regular = txRows.find(r => String(r['ContractMonth(Week)']).trim() === nearMonth && r.TradingSession === '一般');
  if (!night) throw new Error('TAIFEX 查無近月 TX 盤後資料：' + nearMonth);
  const rawDate = String(night.Date || '').trim();
  const isoDate = rawDate.length === 8 ? (rawDate.slice(0, 4) + '-' + rawDate.slice(4, 6) + '-' + rawDate.slice(6, 8)) : rawDate;
  return {
    status: 'VALID',
    contract: 'TX',
    contract_month: nearMonth,
    trading_session: '盤後',
    attribution_date: isoDate,
    open: asiaNumberOrNull_(night.Open),
    high: asiaNumberOrNull_(night.High),
    low: asiaNumberOrNull_(night.Low),
    last: asiaNumberOrNull_(night.Last),
    change: asiaNumberOrNull_(night.Change),
    change_pct: asiaNumberOrNull_(String(night['%'] || '').replace('%', '')),
    volume: asiaNumberOrNull_(night.Volume),
    open_interest: regular ? asiaNumberOrNull_(regular.OpenInterest) : null,
    open_interest_session: '一般（與夜盤成交量分開判讀）',
    source: 'taifex_openapi',
  };
}

function pmFetchTxReopen0845_(now) {
  const payload = {MarketType: '0', SymbolType: 'F', KindID: '1', CID: 'TXF', ExpireMonth: '', RowSize: '全部', PageNo: '', SortColumn: '', AscDesc: 'A'};
  const response = UrlFetchApp.fetch(PREMARKET_SNAPSHOT_CONFIG.TAIFEX_MIS_TX_URL, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    payload: JSON.stringify(payload),
    headers: {'User-Agent': ASIA_CONFIG.USER_AGENT},
  });
  if (response.getResponseCode() !== 200) throw new Error('TAIFEX MIS HTTP ' + response.getResponseCode());
  const parsed = JSON.parse(response.getContentText('UTF-8'));
  const list = (parsed && parsed.RtData && parsed.RtData.QuoteList) || [];
  const near = list.find(x => x && x.SymbolID && /^TXF[A-Z]\d-F$/.test(String(x.SymbolID)) && x.CLastPrice);
  if (!near) throw new Error('TAIFEX MIS 尚無 08:45 近月 TXF 即時成交價');
  return {
    status: 'VALID',
    symbol_id: near.SymbolID,
    last: asiaNumberOrNull_(near.CLastPrice),
    open: asiaNumberOrNull_(near.COpenPrice),
    high: asiaNumberOrNull_(near.CHighPrice),
    low: asiaNumberOrNull_(near.CLowPrice),
    change: asiaNumberOrNull_(near.CDiff),
    change_pct: asiaNumberOrNull_(near.CDiffRate),
    total_volume: asiaNumberOrNull_(near.CTotalVolume),
    market_timestamp: asiaIso_(now, PREMARKET_SNAPSHOT_CONFIG.TIME_ZONE),
    source: 'taifex_mis_realtime',
  };
}
