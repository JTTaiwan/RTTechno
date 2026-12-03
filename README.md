# 即時口譯（RTTechno）

在瀏覽器裡用的即時語音翻譯／口譯工具，手機、平板、電腦都能用，不用安裝。

## 兩種模式

| 模式 | 適合 | 怎麼用 |
|---|---|---|
| **同步字幕** | 會議、演講、導覽、看外語影片 | 選「說話語言」與「翻成」，按「開始口譯」。講話時先出現暫譯（灰字），一句講完自動定稿。可勾「朗讀翻譯」、「匯出文字」存成 .txt。 |
| **面對面對話** | 跟外籍住戶、看護、店家溝通 | 手機平放桌上，兩人各坐一邊（上半部會倒轉給對面的人看）。輪到誰講就按自己那一側的「按我說話」，講完按「說完了」，翻譯會顯示在對方那一側並唸出來。 |

## 翻譯引擎（右上角 ⚙︎ 設定）

- **免費**（預設）：Google 網頁翻譯，不用金鑰，速度快；這是非正式介面，偶爾可能被擋。
- **Claude**：理解口語、會修正辨識錯字、可填「口譯情境 / 專有名詞」，品質最好。需要 Anthropic API 金鑰（到 console.anthropic.com 建立）。預設 Claude Opus 5.5，要更快更便宜可在設定改 Haiku 5.5。
- **Gemini**：需要 Google AI Studio 的 API 金鑰，有免費額度。

金鑰只存在該裝置的瀏覽器（localStorage），直接送到翻譯服務。設定裡的「測試翻譯」可確認金鑰能不能用、要幾毫秒。

## 支援的瀏覽器

語音辨識使用瀏覽器內建的 Web Speech API：**Chrome、Edge（電腦與 Android）、iPhone/iPad 的 Safari** 可用；Firefox 不支援。辨識需要網路，第一次使用要允許麥克風。

## 上線（GitHub Pages）

全部是靜態檔案，沒有後端。到倉庫 Settings → Pages → Source 選 `main` 分支根目錄即可，網址會是 `https://<帳號>.github.io/<倉庫名>/`。麥克風只能在 https 或 localhost 使用。

本機試用：在資料夾裡執行 `python3 -m http.server 8000`，開 http://localhost:8000 。

## 檔案

- `index.html`、`style.css`：畫面
- `app.js`：語音辨識（斷線自動續接）、暫譯/定稿、朗讀（朗讀時暫停收音避免回音）、螢幕常亮、兩種模式
- `translate.js`：三種翻譯引擎
- `langs.js`：語言清單（21 種）
- `sw.js`、`manifest.webmanifest`、`icon.svg`：可「加入主畫面」當 App 用
