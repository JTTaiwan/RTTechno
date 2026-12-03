// 日文 ↔ 繁體中文翻譯。依速度排序：
// 1. device：Chrome 內建離線翻譯（Translator API，有支援的裝置才用，幾十毫秒、免網路）
// 2. free：Google 網頁翻譯（免金鑰，通常 0.1～0.4 秒）
// 3. claude：Claude Haiku 5.5（最快的 Claude 模型，較懂口語與敬語，需金鑰）

import { PHRASES } from "./phrases.js";

export const LANG = {
  ja: { sr: "ja-JP", tr: "ja", dev: "ja", name: "Japanese" },
  zh: { sr: "zh-TW", tr: "zh-TW", dev: "zh-Hant", name: "Traditional Chinese (Taiwan usage)" },
};

// ---- 快取：同一句話不重翻（暫譯和定稿常常一模一樣） ----
const cache = new Map();
const inflight = new Map();
const ckey = (from, text) => from + "|" + text;
function remember(k, v) { cache.set(k, v); if (cache.size > 300) cache.delete(cache.keys().next().value); }
export const cached = (from, text) => cache.get(ckey(from, text.trim()));

// ---- 0. 常用句：說的話跟常用句一樣，直接用寫好的日文（零延遲） ----
const norm = (t) => t.replace(/（[^）]*）|\([^)]*\)|…|[\s、，。,.!?！？「」]/g, "").toLowerCase();
const PH = { zh: new Map(), ja: new Map() };
for (const list of Object.values(PHRASES)) for (const [zh, ja] of list) {
  if (zh.includes("…") || ja.includes("…")) continue; // 要填名字的句子不自動套用
  PH.zh.set(norm(zh), ja); PH.ja.set(norm(ja), zh.replace(/（[^）]*）/g, ""));
}
// 同義說法
[["多少錢", "いくらですか？"], ["買單", "お会計をお願いします"], ["結帳", "お会計をお願いします"],
 ["我要結帳", "お会計をお願いします"], ["廁所在哪", "トイレはどこですか？"], ["洗手間在哪裡", "トイレはどこですか？"],
 ["這個", "これ"], ["這個謝謝", "これをください"], ["可以刷卡嗎", "カードは使えますか？"], ["能刷卡嗎", "カードは使えますか？"],
 ["可以退稅嗎", "免税できますか？"], ["不用了", "結構です"], ["好的", "はい"], ["一位", "一人です"], ["兩個人", "二人です"],
 ["三位", "三人です"], ["四位", "四人です"]].forEach(([zh, ja]) => PH.zh.set(norm(zh), ja));
export const phraseHit = (text, from) => PH[from].get(norm(text));

// ---- 1. Chrome 內建離線翻譯 ----
const devices = {};
export async function prepareDevice(from, to) {
  if (!("Translator" in self)) return null;
  const k = from + to;
  if (devices[k] !== undefined) return devices[k];
  devices[k] = null;
  try {
    const opts = { sourceLanguage: LANG[from].dev, targetLanguage: LANG[to].dev };
    const a = await self.Translator.availability(opts);
    if (a === "unavailable") return null;
    devices[k] = await self.Translator.create(opts); // 第一次可能需要下載語言包（要使用者點擊觸發）
  } catch { devices[k] = null; }
  return devices[k];
}

// ---- 2. Google 網頁翻譯 ----
async function viaFree(text, from, to) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t"
    + `&sl=${LANG[from].tr}&tl=${LANG[to].tr}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`免費翻譯暫時無法使用（${res.status}），可在設定改用 Claude`);
  const j = await res.json();
  return (j[0] || []).map((x) => x[0]).join("").trim();
}

// ---- 3. Claude Haiku 5.5 ----
const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.10.0/+esm";
let client = null, clientKey = "";
export async function warmClaude(key) {
  if (!key) return null;
  if (client && clientKey === key) return client;
  const { default: Anthropic } = await import(SDK_URL);
  client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 1 });
  clientKey = key;
  return client;
}
const SYSTEM = {
  ja: "You interpret for a Taiwanese tourist in Japan talking with shop, restaurant, hotel and station staff. "
    + "Translate the staff's Japanese (raw speech recognition, may contain errors) into natural Traditional Chinese with Taiwan usage. "
    + "Keep prices, times and numbers exact. Reply with the translation only.",
  zh: "You interpret for a Taiwanese tourist in Japan talking with shop, restaurant, hotel and station staff. "
    + "Translate the tourist's Chinese (raw speech recognition, may contain errors) into short, polite, natural Japanese (です／ます form) that staff understand instantly. "
    + "Reply with the Japanese translation only.",
};
async function viaClaude(text, from, key) {
  if (!key) throw new Error("請先在設定填入 Claude API 金鑰");
  const c = await warmClaude(key);
  const res = await c.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 1024,
    output_config: { effort: "low" },
    system: SYSTEM[from],
    messages: [{ role: "user", content: text }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude 拒絕翻譯這段內容");
  return res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

// ---- 主入口 ----
export async function translate(text, from, o = {}) {
  text = text.trim();
  if (!text) return "";
  const to = from === "ja" ? "zh" : "ja";
  const k = ckey(from, text);
  if (cache.has(k)) return cache.get(k);
  const hit = phraseHit(text, from);
  if (hit) return hit;
  if (inflight.has(k)) return inflight.get(k); // 同一句正在翻：共用同一個請求
  const job = run(text, from, to, o).then((out) => { remember(k, out); return out; })
    .finally(() => inflight.delete(k));
  inflight.set(k, job);
  return job;
}

async function run(text, from, to, o) {
  let out;
  if (o.engine === "claude") {
    out = await viaClaude(text, from, o.claudeKey);
  } else {
    const dev = o.engine === "free" ? null : await prepareDevice(from, to);
    if (dev) {
      try { out = await dev.translate(text); } catch { out = null; }
    }
    if (!out) out = await viaFree(text, from, to);
  }
  return out;
}
