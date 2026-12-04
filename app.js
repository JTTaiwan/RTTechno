import { LANG, translate, prepareDevice, warmClaude, warmGemini, phraseHit, googleBlocked, translatedBy } from "./translate.js";
import { PHRASES } from "./phrases.js";
import * as auth from "./auth.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const other = (l) => (l === "ja" ? "zh" : "ja");

// ---------- 設定 ----------
const DEFAULTS = {
  mode: "talk", engine: "auto", claudeKey: "", geminiKey: "", geminiModel: "", fontSize: 24, rate: 1.1, endMs: "700",
  speakJa: true, speakZh: false, flip: true, liveSpeak: false, liveShowSrc: true,
};
const S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem("rt-jp") || "{}")); } catch {}
const SECRET = ["geminiKey", "claudeKey"];
let vault = null;          // 通過 Face ID 後才有的加密密鑰
let saving = Promise.resolve();
const save = () => {
  try {
    if (!vault) return localStorage.setItem("rt-jp", JSON.stringify(S));
    const plain = { ...S }; SECRET.forEach((k) => delete plain[k]);
    localStorage.setItem("rt-jp", JSON.stringify(plain));
    const secrets = Object.fromEntries(SECRET.map((k) => [k, S[k]]));
    saving = saving.then(() => auth.seal(vault, secrets))
      .then((box) => localStorage.setItem("rt-jp-sec", JSON.stringify(box))).catch(() => {});
  } catch {}
};
const tOpts = (extra) => ({ engine: S.engine, claudeKey: S.claudeKey, geminiKey: S.geminiKey, geminiModel: S.geminiModel, ...extra });

let statusTimer;
function status(msg, ms = 4000) {
  const el = $("#status");
  el.textContent = msg; el.hidden = !msg;
  clearTimeout(statusTimer);
  if (msg && ms) statusTimer = setTimeout(() => (el.hidden = true), ms);
}

// ---------- 語音辨識 ----------
// single=true：講完停頓就自動結束（對話用，不用再按「說完了」）
// single=false：持續收音、斷線自動續接（聽日文用）
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
// onState(state, 說明)：listening 聆聽中｜hearing 收到聲音｜restart 重新連線｜stuck 需要點一下｜quiet 太久沒聽到人聲
class Listener {
  constructor() { this.active = false; this.paused = false; this.rec = null; }
  start(lang, single, handlers) {
    this.stop();
    Object.assign(this, { onInterim: null, onFinal: null, onStop: null, onState: null }, handlers,
      { lang, single, active: true, paused: false, stuck: false, fails: 0, everStarted: false, quietSince: Date.now() });
    this._spawn();
    wakeLock(true);
  }
  _state(st, msg) { this.onState?.(st, msg); }
  _spawn() {
    clearTimeout(this.startTimer); clearTimeout(this.idleTimer);
    const rec = new SR();
    // iPhone 的連續模式常常無聲無息停掉：改成「一句一句」自動接續，比較穩定
    rec.lang = this.lang; rec.continuous = !this.single && !IS_IOS; rec.interimResults = true; rec.maxAlternatives = 1;
    let started = false, gotResult = false;
    const t0 = Date.now();
    rec.onstart = () => {
      if (this.rec !== rec) return;
      started = true; this.everStarted = true; clearTimeout(this.startTimer);
      this._state("listening");
    };
    rec.onspeechstart = rec.onsoundstart = () => { if (this.rec === rec) this._state("hearing"); };
    rec.onresult = (e) => {
      if (this.rec !== rec) return;
      gotResult = true; this.fails = 0; this.quietSince = Date.now();
      this._state("hearing");
      this._armIdle(rec);
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.onFinal?.(r[0].transcript.trim());
        else interim += r[0].transcript;
      }
      if (interim) this.onInterim?.(interim.trim());
    };
    rec.onerror = (e) => {
      if (this.rec !== rec) return;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        // 第一次就被拒：真的沒權限；收音途中才被拒：iPhone 不讓背景自動重開 → 請使用者點一下
        if (this.everStarted) return this._stuck();
        status("沒有麥克風權限：請到「設定 → Safari → 麥克風」允許，或在網址列允許後再試。", 0); this.stop();
      } else if (e.error === "audio-capture") {
        status("麥克風被其他 App（通話、錄音、視訊）占用，請先關掉再試。", 0); this.stop();
      } else if (e.error === "network") status("語音辨識需要網路，請檢查連線。");
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      clearTimeout(this.idleTimer);
      if (this.single) return this.stop();
      if (!this.active || this.paused || this.stuck) return;
      // 一啟動就結束、又沒聽到東西：連續 3 次代表卡住了
      if (!gotResult && Date.now() - t0 < 1000) this.fails++;
      if (this.fails >= 3) return this._stuck();
      if (Date.now() - this.quietSince > 12000) this._state("quiet");
      else this._state("restart");
      setTimeout(() => this.active && !this.paused && !this.stuck && this._spawn(), 60);
    };
    this.rec = rec;
    try { rec.start(); } catch { return this._stuck(); }
    // 2 秒內都沒真的開始收音 → 卡住
    this.startTimer = setTimeout(() => { if (this.rec === rec && !started && !this.single) this._stuck(); }, 2000);
    this._armIdle(rec);
  }
  // 連續模式：20 秒沒有任何結果就重開一次（避免辨識器默默停擺）
  _armIdle(rec) {
    clearTimeout(this.idleTimer);
    if (this.single) return;
    this.idleTimer = setTimeout(() => { if (this.rec === rec) try { rec.stop(); } catch {} }, 20000);
  }
  _stuck() {
    if (!this.active) return;
    this.stuck = true;
    const r = this.rec; this.rec = null;
    try { r?.abort(); } catch {}
    this._state("stuck");
  }
  // 使用者點擊時呼叫：在「有點擊」的情況下重開，iPhone 才會允許
  kick() { this.stuck = false; this.fails = 0; this.quietSince = Date.now(); this._state("restart"); this._spawn(); }
  pause() { if (!this.active || this.single) return; this.paused = true; try { this.rec?.stop(); } catch {} }
  resume() { if (!this.active || !this.paused) return; this.paused = false; if (!this.stuck) this._spawn(); }
  stop() {
    const was = this.active;
    this.active = false; this.paused = false; this.stuck = false;
    clearTimeout(this.startTimer); clearTimeout(this.idleTimer);
    const r = this.rec; this.rec = null;
    try { r?.abort(); } catch {}
    if (was) { wakeLock(false); this.onStop?.(); }
  }
}
const listener = SR ? new Listener() : null;

let lock = null;
async function wakeLock(on) {
  try {
    if (on && "wakeLock" in navigator && !lock) lock = await navigator.wakeLock.request("screen");
    if (!on && lock) { await lock.release(); lock = null; }
  } catch {}
}

// ---------- 朗讀 ----------
let voices = [];
const loadVoices = () => (voices = window.speechSynthesis?.getVoices() || []);
if ("speechSynthesis" in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }
function pickVoice(lang) {
  if (lang === "ja") return voices.find((v) => /^ja/i.test(v.lang));
  return voices.find((v) => /zh[-_]TW/i.test(v.lang)) || voices.find((v) => /^zh/i.test(v.lang));
}
let ttsUnlocked = false;
document.addEventListener("pointerdown", () => {
  // iPhone 需要在使用者點擊時先「解鎖」朗讀，之後非同步才唸得出來
  if (ttsUnlocked || !("speechSynthesis" in window)) return;
  ttsUnlocked = true;
  const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u);
}, { capture: true });
function speak(text, lang, after) {
  if (!("speechSynthesis" in window) || !text) return after?.();
  speechSynthesis.cancel();
  listener?.pause();
  const u = new SpeechSynthesisUtterance(text);
  const v = pickVoice(lang);
  if (v) u.voice = v;
  u.lang = v?.lang || LANG[lang].sr; u.rate = Number(S.rate) || 1;
  u.onend = u.onerror = () => { listener?.resume(); after?.(); };
  speechSynthesis.speak(u);
}

// ---------- 邊說邊翻：暫譯先送出，定稿時多半已在快取裡 → 幾乎零等待 ----------
function makeTranslator(from, render) {
  let timer = null, seq = 0, last = "", lastSent = 0;
  const usesKey = () => (S.engine === "gemini" && S.geminiKey) || (S.engine === "claude" && S.claudeKey);
  return {
    interim(text) {
      render.interimSrc(text);
      if (text.length < 2 || text === last) return;
      // Google 被擋、又沒有金鑰時：不送暫譯，留給講完那一句
      if (!usesKey() && googleBlocked() && !S.geminiKey && !S.claudeKey) return;
      clearTimeout(timer);
      // 暫譯最多每 0.7 秒送一次，避免請求太多被封鎖
      const wait = Math.max(usesKey() ? 450 : 150, 700 - (Date.now() - lastSent));
      timer = setTimeout(async () => {
        last = text; lastSent = Date.now();
        const my = ++seq;
        try {
          const out = await translate(text, from, tOpts({ interim: true }));
          if (my === seq) render.interimTgt(out);
        } catch {}
      }, wait);
    },
    async final(text) {
      if (!text) return;
      clearTimeout(timer); last = "";
      ++seq; // 還沒回來的暫譯作廢（但同一句的請求會被定稿共用）
      const node = render.finalize(text);
      const t0 = performance.now();
      try {
        let out;
        try { out = await translate(text, from, tOpts()); }
        catch { await new Promise((r) => setTimeout(r, 800)); out = await translate(text, from, tOpts()); } // 自動重試一次
        render.done(node, out, Math.round(performance.now() - t0));
        render.speak?.(out);
      } catch (e) {
        const hasKey = S.geminiKey || S.claudeKey;
        render.fail(node, (e.message || String(e)) + (hasKey ? "" : "。建議到 ⚙︎ 設定填 Gemini 金鑰（免費）當備援"));
      }
    },
    reset() { clearTimeout(timer); ++seq; last = ""; },
  };
}
const stickBottom = (el) => { el.scrollTop = el.scrollHeight; };

// ---------- 對話模式 ----------
function talkMsg(lang, cls, text) {
  const log = $("#log-" + lang);
  log.querySelector(".hint")?.remove();
  const m = document.createElement("div");
  m.className = "msg " + cls; m.textContent = text;
  if (lang === "ja") m.lang = "ja";
  log.append(m); stickBottom(log);
  return m;
}
const pending = { ja: null, zh: null };
function talkRender(from) {
  const to = other(from);
  return {
    interimSrc(t) {
      if (!pending[from]) pending[from] = { mine: talkMsg(from, "mine interim", t), theirs: talkMsg(to, "theirs interim", "…") };
      pending[from].mine.textContent = t;
    },
    interimTgt(t) { if (pending[from]) pending[from].theirs.textContent = t; },
    finalize(t) {
      const p = pending[from] || { mine: talkMsg(from, "mine", t), theirs: talkMsg(to, "theirs interim", "…") };
      pending[from] = null;
      p.mine.textContent = t; p.mine.classList.remove("interim");
      return p;
    },
    done(p, out, ms) {
      p.theirs.textContent = out; p.theirs.classList.remove("interim");
      const s = document.createElement("span"); s.className = "ms";
      const by = translatedBy(from, p.mine.textContent);
      s.textContent = phraseHit(p.mine.textContent, from) ? "📗 常用句" : `${by ? by + " · " : ""}${ms < 5 ? "⚡ 即時" : ms + " ms"}`;
      p.theirs.append(s); stickBottom(p.theirs.parentElement);
    },
    fail(p, msg) { p.theirs.textContent = "翻譯失敗：" + msg; p.theirs.classList.remove("interim"); },
    speak(out) { if (to === "ja" ? S.speakJa : S.speakZh) speak(out, to); },
  };
}
const talkT = { ja: makeTranslator("ja", talkRender("ja")), zh: makeTranslator("zh", talkRender("zh")) };
const MIC_LABEL = { ja: "🎙 日本語で話す", zh: "🎙 我說中文" };
let talkSide = null, earlyTimer = null;
$$(".mic[data-side]").forEach((btn) => {
  btn.onclick = () => {
    if (!listener) return;
    const side = btn.dataset.side, was = talkSide;
    if (listener.active) listener.stop();
    if (was === side) return;
    speechSynthesis?.cancel();
    talkSide = side;
    btn.classList.add("on"); btn.textContent = side === "ja" ? "👂 聞いています…" : "👂 聽你說…";
    listener.start(LANG[side].sr, true, {
      onInterim: (t) => {
        talkT[side].interim(t);
        clearTimeout(earlyTimer);
        const ms = Number(S.endMs);
        if (ms > 0) earlyTimer = setTimeout(() => { if (talkSide === side) listener.stop(); }, ms);
      },
      onFinal: (t) => talkT[side].final(t),
      onStop: () => {
        clearTimeout(earlyTimer);
        btn.classList.remove("on"); btn.textContent = MIC_LABEL[side]; talkSide = null;
        const p = pending[side];
        if (p) { // 沒有收到定稿就結束：用最後的暫譯當定稿
          const t = p.mine.textContent; p.mine.remove(); p.theirs.remove(); pending[side] = null;
          if (t && t !== "…") talkT[side].final(t);
        }
      },
    });
  };
});
$("#talkClear").onclick = () => {
  $("#log-ja").innerHTML = ""; $("#log-zh").innerHTML = ""; talkT.ja.reset(); talkT.zh.reset();
};
$("#typeForm").onsubmit = (e) => {
  e.preventDefault();
  const t = $("#typeInput").value.trim();
  if (!t) return;
  $("#typeInput").value = "";
  talkT.zh.final(t);
};

// ---------- 聽日文模式 ----------
const liveLog = $("#liveLog");
let liveCur = null;
function liveEnsure() {
  liveLog.querySelector(".empty")?.remove();
  if (!liveCur) {
    liveCur = document.createElement("div");
    liveCur.className = "seg interim";
    liveCur.innerHTML = '<div class="src" lang="ja"></div><div class="tgt"></div>';
    liveLog.append(liveCur);
  }
  return liveCur;
}
const live = makeTranslator("ja", {
  interimSrc(t) { liveEnsure().querySelector(".src").textContent = t; stickBottom(liveLog); },
  interimTgt(t) { if (liveCur) { liveCur.querySelector(".tgt").textContent = t; stickBottom(liveLog); } },
  finalize(t) {
    const n = liveEnsure(); liveCur = null;
    n.querySelector(".src").textContent = t;
    n.dataset.src = t; n.dataset.time = new Date().toLocaleTimeString("zh-TW", { hour12: false });
    return n;
  },
  done(n, out) { n.classList.remove("interim"); n.querySelector(".tgt").textContent = out; n.dataset.tgt = out; stickBottom(liveLog); },
  fail(n, msg) { n.classList.remove("interim"); n.querySelector(".tgt").textContent = "翻譯失敗：" + msg; },
  speak(out) { if (S.liveSpeak) speak(out, "zh"); },
});
function setLiveMic(on) {
  const b = $("#liveMic"); b.classList.toggle("on", on); b.classList.remove("stuck");
  b.textContent = on ? "⏹ 停止" : "🎙 開始聽";
  $("#liveState").hidden = !on;
}
const LIVE_STATE = {
  listening: ["●", "聆聽中…把手機下方的麥克風朝向喇叭"],
  hearing: ["●", "收到聲音，辨識中"],
  restart: ["●", "聆聽中…"],
  quiet: ["●", "還沒聽到日文：靠近喇叭一點，或等下一段廣播"],
  stuck: ["⏸", "收音已暫停（iPhone 需要你點一下才能繼續）"],
};
function liveState(st) {
  const [dot, msg] = LIVE_STATE[st] || LIVE_STATE.listening;
  const el = $("#liveState");
  el.dataset.st = st; el.querySelector(".dot").textContent = dot; el.querySelector(".msg").textContent = msg;
  const b = $("#liveMic");
  b.classList.toggle("stuck", st === "stuck");
  b.textContent = st === "stuck" ? "▶ 點一下繼續聽" : "⏹ 停止";
}
$("#liveMic").onclick = () => {
  if (!listener) return;
  if (listener.active && listener.stuck) return listener.kick();
  if (listener.active) return listener.stop();
  listener.start(LANG.ja.sr, false, {
    onState: liveState,
    onInterim: (t) => live.interim(t),
    onFinal: (t) => live.final(t),
    onStop: () => { setLiveMic(false); if (liveCur && !liveCur.dataset.src) { liveCur.remove(); liveCur = null; } },
  });
  setLiveMic(true);
};
$("#liveClear").onclick = () => { live.reset(); liveCur = null; liveLog.innerHTML = '<p class="empty">已清除。</p>'; };
$("#liveExport").onclick = () => {
  const segs = $$("#liveLog .seg").filter((s) => s.dataset.src);
  if (!segs.length) return status("還沒有內容可以匯出。");
  const txt = segs.map((s) => `[${s.dataset.time}]\n${s.dataset.src}\n→ ${s.dataset.tgt || ""}`).join("\n\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([txt], { type: "text/plain;charset=utf-8" }));
  a.download = `日文字幕-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.txt`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ---------- 常用句 ----------
$("#phraseList").innerHTML = Object.entries(PHRASES).map(([cat, list]) =>
  `<h3>${cat}</h3><div class="grid">${list.map(([zh, ja], i) =>
    `<button data-cat="${cat}" data-i="${i}">${zh}<small lang="ja">${ja}</small></button>`).join("")}</div>`).join("");
let cardJa = "";
$("#phraseList").onclick = (e) => {
  const b = e.target.closest("button[data-cat]");
  if (!b) return;
  const [zh, ja] = PHRASES[b.dataset.cat][b.dataset.i];
  cardJa = ja;
  $("#cardJa").textContent = ja; $("#cardZh").textContent = zh;
  $("#showCard").showModal();
  speak(ja, "ja");
};
$("#cardSpeak").onclick = () => speak(cardJa, "ja");

// ---------- 開關、模式、設定 ----------
const toggles = {
  speakJa: () => {}, speakZh: () => {}, liveSpeak: () => {},
  flip: () => $("#mode-talk").classList.toggle("flip", S.flip),
  liveShowSrc: () => liveLog.classList.toggle("hide-src", !S.liveShowSrc),
};
Object.entries(toggles).forEach(([id, apply]) => {
  const el = $("#" + id); el.checked = !!S[id]; apply();
  el.onchange = () => { S[id] = el.checked; save(); apply(); };
});
function setMode(m) {
  S.mode = m; save();
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === m));
  ["talk", "live", "phrase"].forEach((k) => ($("#mode-" + k).hidden = k !== m));
  listener?.stop(); window.speechSynthesis?.cancel();
}
$$(".tab").forEach((t) => (t.onclick = () => setMode(t.dataset.mode)));

function applyLook() { document.documentElement.style.setProperty("--fs", S.fontSize + "px"); }
function showEngineFields() { $$("[data-engine]").forEach((f) => (f.hidden = f.dataset.engine !== S.engine)); }
["engine", "claudeKey", "geminiKey", "geminiModel", "fontSize", "rate", "endMs"].forEach((id) => {
  const el = $("#" + id); el.value = S[id];
  el.addEventListener("input", () => { S[id] = el.value; save(); applyLook(); showEngineFields(); warm(); });
});
$("#btnSettings").onclick = () => { $("#testResult").textContent = ""; $("#settings").showModal(); };
$("#testEngine").onclick = async () => {
  const r = $("#testResult");
  r.textContent = "測試中…";
  r.scrollIntoView({ block: "nearest" });
  const time = async (text, from) => {
    const t0 = performance.now();
    const out = await translate(text, from, tOpts({ fresh: true }));
    return [Math.round(performance.now() - t0), out, translatedBy(from, text)];
  };
  try {
    const [c1] = await time("我想找附近好吃的拉麵店", "zh");               // 第一次：含建立連線
    const [w1, o1, v1] = await time("這件外套有黑色的嗎", "zh");            // 之後：實際使用的速度
    const [w2, o2, v2] = await time("こちらは税込み千五百円です。", "ja");
    const keyNote = S.engine === "gemini" && !S.geminiKey ? "⚠️ 選了 Gemini 但沒有填金鑰，目前用的是 Google。" : "";
    r.textContent = `${keyNote}第一次 ${c1} ms（含連線）｜之後：中→日 ${w1} ms〔${v1}〕「${o1}」、日→中 ${w2} ms〔${v2}〕「${o2}」`;
  } catch (e) { r.textContent = "失敗：" + (e.message || e); }
  r.scrollIntoView({ block: "nearest" });
};

// ---------- 預熱：先建好連線與離線翻譯，第一句就快 ----------
function warm() {
  if (S.geminiKey.length > 30) warmGemini(S.geminiKey, S.geminiModel);
  if (S.claudeKey) warmClaude(S.claudeKey).catch(() => {});
  else if (S.engine === "auto") { prepareDevice("ja", "zh"); prepareDevice("zh", "ja"); }
  if (S.engine === "auto") fetch("https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=ja&tl=zh-TW&q=%E3%81%AF%E3%81%84").catch(() => {});
}
document.addEventListener("pointerdown", warm, { once: true });
// iPhone 的 Safari 會關掉閒置約一分鐘的連線，下一句就得重新連線（4G 上多 0.3～1 秒）。
// 網頁開著時每 25 秒「敲一下」翻譯主機，讓連線保持熱著；只連主機首頁，不耗翻譯額度。
const HOSTS = { Google: "https://translate.googleapis.com/", Gemini: "https://generativelanguage.googleapis.com/" };
const activeHosts = () => {
  const h = [];
  if (S.engine === "auto") h.push(HOSTS.Google);
  if (S.geminiKey && S.geminiKey.length > 30) h.push(HOSTS.Gemini);
  return h;
};
const knock = (url) => fetch(url, { mode: "no-cors", cache: "no-store" }).catch(() => {});
setInterval(() => {
  if (document.visibilityState === "visible" && $("#lock").hidden) activeHosts().forEach(knock);
}, 25000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") activeHosts().forEach(knock);
});

// ---------- 網路診斷：分開量「網路來回」與「翻譯」，判斷是誰在慢 ----------
const SAMPLES = ["我想找附近好吃的拉麵店", "這件外套有黑色的嗎", "請問最近的便利商店在哪裡", "明天早上幾點開門", "這班電車會停新宿嗎"];
const stats = (xs) => { const s = [...xs].sort((a, b) => a - b); return { min: s[0], med: s[Math.floor(s.length / 2)], max: s[s.length - 1] }; };
async function timeIt(fn) { const t0 = performance.now(); await fn(); return Math.round(performance.now() - t0); }
$("#diagBtn").onclick = async () => {
  const out = $("#diagResult"), btn = $("#diagBtn");
  const engines = [];
  if (S.engine === "auto" || !S.geminiKey) engines.push("Google");
  if (S.geminiKey && S.geminiKey.length > 30) engines.push("Gemini");
  btn.disabled = true;
  const lines = [];
  try {
    for (const eng of engines) {
      const pings = [], trs = [];
      out.textContent = lines.concat(`測試 ${eng} 中…`).join("\n");
      await knock(HOSTS[eng]); // 先連上，下面量的是「連好之後」的速度
      for (let i = 0; i < SAMPLES.length; i++) {
        pings.push(await timeIt(() => knock(HOSTS[eng])));
        trs.push(await timeIt(() => translate(SAMPLES[i] + "。", "zh", tOpts({ fresh: true, only: eng }))));
        out.textContent = lines.concat(`測試 ${eng} 中…（${i + 1}/${SAMPLES.length}）`).join("\n");
      }
      const p = stats(pings), t = stats(trs);
      const serverMed = Math.max(0, t.med - p.med);
      const netSpread = p.max - p.min, trSpread = t.max - t.min;
      let verdict;
      if (p.med > 400 || netSpread > 400) verdict = "👉 網路慢或不穩（訊號、4G 擁塞），不是程式問題。換個位置或用 Wi-Fi 會改善。";
      else if (trSpread > 2 * Math.max(netSpread, 100)) verdict = `👉 網路穩定，忽快忽慢的是 ${eng} 伺服器本身的處理時間，不是程式問題。`;
      else verdict = "👉 網路和翻譯都穩定。";
      lines.push(`【${eng}】`,
        `  網路來回：最快 ${p.min}／一般 ${p.med}／最慢 ${p.max} ms`,
        `  整句翻譯：最快 ${t.min}／一般 ${t.med}／最慢 ${t.max} ms`,
        `  其中伺服器處理約 ${serverMed} ms`,
        `  ${verdict}`);
    }
    if (!engines.length) lines.push("沒有可以測的翻譯服務。");
  } catch (e) { lines.push("診斷失敗：" + (e.message || e)); }
  out.textContent = lines.join("\n");
  btn.disabled = false;
  out.scrollIntoView({ block: "nearest" });
};

// ---------- Face ID 鎖 ----------
let hiddenAt = 0;
const RELOCK_MS = 30 * 60 * 1000; // 離開 30 分鐘以上再回來要重新解鎖
function lockApp() {
  if (!auth.ownerSet()) return;
  listener?.stop(); window.speechSynthesis?.cancel();
  if (vault) SECRET.forEach((k) => (S[k] = "")); // 加密模式：鎖上時把金鑰從記憶體清掉
  vault = null;
  $("#lockErr").textContent = "";
  $("#lock").hidden = false;
}
async function doUnlock() {
  const err = $("#lockErr");
  err.textContent = "";
  try {
    vault = await auth.unlock();
    if (vault) {
      const box = localStorage.getItem("rt-jp-sec");
      if (box) Object.assign(S, await auth.open(vault, JSON.parse(box)));
      save(); // 舊的明文金鑰改成加密存放
    }
    SECRET.forEach((k) => ($("#" + k).value = S[k] || ""));
    $("#lock").hidden = true;
    renderLockSetting();
    warm();
  } catch (e) {
    vault = null;
    err.textContent = e?.name === "NotAllowedError" ? "已取消，或這支手機沒有本人的 Face ID 鑰匙。" : "無法解鎖：" + (e.message || e);
  }
}
$("#unlockBtn").onclick = doUnlock;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > RELOCK_MS && $("#lock").hidden) lockApp();
});
function renderLockSetting() {
  const box = $("#lockSetting");
  if (!auth.supported()) { box.innerHTML = '<p class="note">這個瀏覽器不支援 Face ID 鎖。</p>'; return; }
  if (auth.ownerSet()) {
    box.innerHTML = `<p class="note">已啟用：只有你的 Face ID 能打開。${vault ? "API 金鑰已用 Face ID 加密保存。" : "（這台裝置不支援金鑰加密，金鑰照一般方式保存）"}</p>
      <div class="row-end"><button type="button" id="lockNow" class="btn">立即上鎖</button></div>`;
    $("#lockNow").onclick = () => { $("#settings").close(); lockApp(); };
    return;
  }
  box.innerHTML = `<p class="note">還沒啟用。按下面按鈕用 Face ID 建立鑰匙，再把產生的代碼傳給 Claude 寫進網站，之後只有你能打開。</p>
    <div class="row-end"><button type="button" id="makeKey" class="btn primary">建立 Face ID 鑰匙</button></div>
    <div id="ownerCode" hidden><textarea readonly rows="4"></textarea>
    <div class="row-end"><button type="button" id="copyCode" class="btn">複製代碼</button></div></div>`;
  $("#makeKey").onclick = async () => {
    try {
      const o = await auth.register();
      const code = JSON.stringify(o);
      $("#ownerCode").hidden = false;
      $("#ownerCode textarea").value = code;
      try { localStorage.setItem("rt-owner-code", code); } catch {}
      $("#makeKey").textContent = "已建立 ✓（要重建再按一次）";
    } catch (e) {
      status(e?.name === "NotAllowedError" ? "已取消。" : "建立失敗：" + (e.message || e), 6000);
    }
  };
  $("#copyCode").onclick = async () => {
    try { await navigator.clipboard.writeText($("#ownerCode textarea").value); status("已複製，貼給 Claude 就好。"); }
    catch { $("#ownerCode textarea").select(); status("請長按代碼手動複製。"); }
  };
  try {
    const saved = localStorage.getItem("rt-owner-code");
    if (saved) { $("#ownerCode").hidden = false; $("#ownerCode textarea").value = saved; }
  } catch {}
}
renderLockSetting();
if (auth.ownerSet()) {
  if (!auth.supported()) { $("#lockErr").textContent = "這個瀏覽器不支援 Face ID，請用 iPhone 的 Safari 開啟。"; $("#unlockBtn").disabled = true; }
  $("#lock").hidden = false;
}

if (!SR) { $("#unsupported").hidden = false; $$(".mic").forEach((b) => (b.disabled = true)); }
applyLook(); showEngineFields(); setMode(S.mode);
if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});
