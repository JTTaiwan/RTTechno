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
// 每句是哪個服務翻的（顯示在畫面上，方便確認）
const viaOf = new Map();
export const translatedBy = (from, text) => viaOf.get(ckey(from, text.trim())) || "";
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
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
// 只用「語言包已經在手機裡」的離線翻譯；還沒下載就在背景下載，這次先跳過，絕不卡住
export async function prepareDevice(from, to) {
  if (!("Translator" in self)) return null;
  const k = from + to;
  if (devices[k] !== undefined) return devices[k];
  devices[k] = null;
  try {
    const opts = { sourceLanguage: LANG[from].dev, targetLanguage: LANG[to].dev };
    const a = await withTimeout(self.Translator.availability(opts), 400);
    if (a === "unavailable") return null;
    const job = self.Translator.create(opts).then((t) => (devices[k] = t)).catch(() => {});
    if (a === "available") await withTimeout(job, 1500);
  } catch {}
  return devices[k];
}

// ---- 2. Google 網頁翻譯（非正式介面：請求太多會被暫時封鎖 → 自動改走備援 1 分鐘） ----
let googleBlockedUntil = 0;
export const googleBlocked = () => Date.now() < googleBlockedUntil;
async function viaFree(text, from, to) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t"
    + `&sl=${LANG[from].tr}&tl=${LANG[to].tr}&q=${encodeURIComponent(text)}`;
  let res;
  try { res = await fetch(url); } catch { res = null; }
  if (!res || !res.ok) {
    googleBlockedUntil = Date.now() + 60000;
    throw new Error("Google 翻譯暫時擋下了（請求太多）");
  }
  const j = await res.json();
  return (j[0] || []).map((x) => x[0]).join("").trim();
}

// ---- 2b. MyMemory 公開翻譯（免金鑰，每天約 5000 字，品質普通，當最後備援） ----
async function viaMyMemory(text, from, to) {
  const url = `https://api.mymemory.translated.net/get?langpair=${LANG[from].tr}|${LANG[to].tr}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`備援翻譯失敗（${res.status}）`);
  const j = await res.json();
  if (j.responseStatus && Number(j.responseStatus) !== 200) throw new Error("備援翻譯今日額度已用完");
  return (j.responseData?.translatedText || "").trim();
}

// ---- 2c. Gemini（Google 官方 API，免費額度，速度快、不會被封鎖） ----
// 翻譯一句話不需要「先思考」：關掉思考可省下大半時間。
// 有些模型不接受這個設定（回 400）→ 記住後改用不帶設定的請求。
let geminiNoThinkOK = true;
function geminiBody(text, sys, maxTokens) {
  const g = { temperature: 0, maxOutputTokens: maxTokens };
  if (geminiNoThinkOK) g.thinkingConfig = { thinkingBudget: 0 };
  return JSON.stringify({
    systemInstruction: { parts: [{ text: sys }] },
    contents: [{ role: "user", parts: [{ text }] }],
    generationConfig: g,
  });
}
function geminiFetch(key, model, body) {
  const m = model || "gemini-flash-lite-latest";
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body,
  });
}
// 預熱：先建立加密連線，第一句就不用多等連線時間（只送一個極短請求）
const warmedGemini = new Set();
export function warmGemini(key, model) {
  if (!key || warmedGemini.has(key + model)) return;
  warmedGemini.add(key + model);
  geminiFetch(key, model, geminiBody("はい", "Reply OK.", 4)).then((r) => {
    if (r.status === 400 && geminiNoThinkOK) { geminiNoThinkOK = false; }
  }).catch(() => {});
}
async function viaGemini(text, from, key, model) {
  let res = await geminiFetch(key, model, geminiBody(text, SYSTEM[from], 512));
  if (res.status === 400 && geminiNoThinkOK) {
    geminiNoThinkOK = false;
    res = await geminiFetch(key, model, geminiBody(text, SYSTEM[from], 512));
  }
  if (res.status === 400 || res.status === 403 || res.status === 404) throw new Error("Gemini 金鑰或模型名稱不正確");
  if (res.status === 429) throw new Error("Gemini 免費額度用完，請稍後再試");
  if (!res.ok) throw new Error(`Gemini 錯誤 ${res.status}`);
  const j = await res.json();
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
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
  if (cache.has(k) && !o.fresh) return cache.get(k);
  const hit = phraseHit(text, from);
  if (hit) return hit;
  if (inflight.has(k) && !o.fresh) return inflight.get(k); // 同一句正在翻：共用同一個請求
  const job = run(text, from, to, o).then((out) => { remember(k, out); return out; })
    .finally(() => inflight.delete(k));
  inflight.set(k, job);
  return job;
}

// 依序嘗試，前一個失敗就換下一個
async function run(text, from, to, o) {
  const steps = [];
  const tag = (name, fn) => Object.assign(fn, { via: name });
  const gem = tag("Gemini", () => viaGemini(text, from, o.geminiKey, o.geminiModel));
  const cla = tag("Claude", () => viaClaude(text, from, o.claudeKey));
  if (o.engine === "gemini" && o.geminiKey) steps.push(gem);
  if (o.engine === "claude" && o.claudeKey) steps.push(cla);
  if (o.engine === "auto") steps.push(tag("離線", async () => {
    const dev = await prepareDevice(from, to);
    if (!dev) throw new Error("no device translator");
    return withTimeout(dev.translate(text), 1500);
  }));
  if (!googleBlocked()) steps.push(tag("Google", () => viaFree(text, from, to)));
  // 備援：有金鑰的先用，最後用公開翻譯
  if (o.geminiKey && o.engine !== "gemini") steps.push(gem);
  if (o.claudeKey && o.engine !== "claude") steps.push(cla);
  if (!o.interim) steps.push(tag("MyMemory", () => viaMyMemory(text, from, to)));
  if (o.only) steps.splice(0, steps.length, ...steps.filter((s) => s.via === o.only));
  let lastErr;
  for (const step of steps) {
    try { const out = await step(); if (out) { viaOf.set(ckey(from, text), step.via); return out; } } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("目前沒有可用的翻譯服務");
}
