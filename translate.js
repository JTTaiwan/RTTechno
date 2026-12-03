// 翻譯引擎：free（Google 網頁翻譯）、claude（Anthropic SDK）、gemini（REST）
// 每個引擎回傳 Promise<string>。

const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.10.0/+esm";
let claudeClient = null;
let claudeClientKey = "";

async function getClaude(key) {
  if (claudeClient && claudeClientKey === key) return claudeClient;
  const { default: Anthropic } = await import(SDK_URL);
  // 金鑰由使用者在自己裝置輸入，請求直接從瀏覽器送到 Anthropic。
  claudeClient = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 1 });
  claudeClientKey = key;
  return claudeClient;
}

function systemPrompt(srcName, tgtName, glossary) {
  return [
    `You are a professional simultaneous interpreter. Translate the speaker's words from ${srcName} into ${tgtName}.`,
    "The input is raw speech-recognition output: it may lack punctuation, contain filler words, or have recognition errors. Infer the intended meaning and produce natural, fluent spoken-style translation with proper punctuation.",
    "If the target is Chinese, use Traditional Chinese with Taiwan usage (繁體中文、台灣用語).",
    "Reply with the translation only — no quotes, notes, explanations, or the original text.",
    glossary ? `Context and terminology from the user:\n${glossary}` : "",
  ].filter(Boolean).join("\n\n");
}

async function viaClaude(text, o) {
  if (!o.claudeKey) throw new Error("請先在設定填入 Claude API 金鑰");
  const client = await getClaude(o.claudeKey);
  const ctx = o.context?.length
    ? `Earlier in this conversation (for context only, do not translate again):\n${o.context.join("\n")}\n\nTranslate this:\n`
    : "";
  const params = {
    model: o.claudeModel,
    max_tokens: 2048,
    output_config: { effort: "low" },
    system: systemPrompt(o.srcName, o.tgtName, o.glossary),
    messages: [{ role: "user", content: ctx + text }],
  };
  let res;
  if (o.claudeModel === "claude-haiku-5-5") {
    res = await client.messages.create(params, { signal: o.signal });
  } else {
    // 被安全分類器拒絕時，伺服器自動改用備援模型。
    res = await client.beta.messages.create(
      { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
      { signal: o.signal },
    );
  }
  if (res.stop_reason === "refusal") throw new Error("Claude 拒絕翻譯這段內容");
  return res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

async function viaGemini(text, o) {
  if (!o.geminiKey) throw new Error("請先在設定填入 Gemini API 金鑰");
  const model = o.geminiModel || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    signal: o.signal,
    headers: { "Content-Type": "application/json", "x-goog-api-key": o.geminiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt(o.srcName, o.tgtName, o.glossary) }] },
      contents: [{ role: "user", parts: [{ text }] }],
    }),
  });
  if (!res.ok) throw new Error(`Gemini 錯誤 ${res.status}`);
  const j = await res.json();
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
}

async function viaFree(text, o) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t"
    + `&sl=${encodeURIComponent(o.srcTr)}&tl=${encodeURIComponent(o.tgtTr)}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal: o.signal });
  if (!res.ok) throw new Error(`免費翻譯暫時無法使用（${res.status}），可改用 Claude 或 Gemini`);
  const j = await res.json();
  return (j[0] || []).map((x) => x[0]).join("").trim();
}

export async function translate(text, o) {
  if (!text.trim()) return "";
  if (o.srcTr === o.tgtTr) return text;
  if (o.engine === "claude") return viaClaude(text, o);
  if (o.engine === "gemini") return viaGemini(text, o);
  return viaFree(text, o);
}
