# 台股 Google Apps Script 雲端自動化專案

本儲存庫納管 Google Apps Script 上運作中的台股自動化收集與指標計算專案。

---

## 專案結構

### 1. 台股市場指標 (`project_1_market_indicators`)
* **Script ID**: `1O_B2HsDOxB9Wr2yfagfi0yqCk2GpKyV91ztDAv9FUXKgx_3Oa0xdntpw`
* **功能說明**:
  * 每日收盤後自動抓取臺灣證券交易所（TWSE）當月加權指數歷史數據 (`MI_5MINS_HIST`)。
  * 抓取並滾動更新市場融資融券餘額數據 (`MI_MARGN`)。
  * 滾動計算並產出日、月、年市場技術指標至 Google Drive「股市」資料夾。
  * 支援台北時間平日 08:35～08:55 亞洲盤前行情（韓股 KOSPI、日經 225）收集器。

### 2. 台股個股資料收集 (`project_3_individual_data`)
* **Script ID**: `1LpnIY_JFmQuBBL3n8esFhfj2uWZPKud8PlCAnbe8jNzmnxvp1axSAO87`
* **功能說明**:
  * 每日定時抓取 10 檔追蹤個股（台積電、鴻海、聯電、緯創、欣興、長榮航、華航、中信金、國巨、華邦電）日成交行情 (`STOCK_DAY`)。
  * 每日整合三大法人買賣超數據 (`T86`)。
  * 自動計算 RSI、均線、ATR、歷史波動率、高低價區間等技術指標。
  * 產出日檔、月檔、年檔快照及即時 READY 指標檔供 ChatGPT / 分析服務讀取。

---

## 本地開發與同步說明

本專案使用 Google 官方 CLI 工具 `@google/clasp` 進行本地與雲端程式碼同步：

### 登入認證
```bash
npx @google/clasp login
```

### 拉取雲端最新程式碼 (Pull)
```bash
# 同步市場指標專案
cd project_1_market_indicators
npx @google/clasp pull

# 同步個股資料專案
cd ../project_3_individual_data
npx @google/clasp pull
```

### 推送本地修改至雲端 (Push)
```bash
npx @google/clasp push
```
