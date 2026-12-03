import { LANGS, byCode } from "./langs.js";
import { translate } from "./translate.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------- 設定 ----------
const DEFAULTS = {
  mode: "live", engine: "free", claudeKey: "", claudeModel: "claude-opus-5-5", glossary: "",
  geminiKey: "", geminiModel: "gemini-2.5-flash", interim: "on", fontSize: 22, rate: 1,
  liveSrc: "zh-TW", liveTgt: "en-US", liveSpeak: false, liveShowSrc: true,
  talkA: "zh-TW", talkB: "en-US", talkSpeak: true, talkFlip: true,
};
const S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem("rt-settings") || "{}")); } catch {}
const save = () => { try { localStorage.setItem("rt-settings", JSON.stringify(S)); } catch {} };

function engineOpts(src, tgt, extra = {}) {
  const a = byCode(src), b = byCode(tgt);
  return {
    engine: S.engine, claudeKey: S.claudeKey, claudeModel: S.claudeModel, glossary: S.glossary,
    geminiKey: S.geminiKey, geminiModel: S.geminiModel,
    srcTr: a.tr, tgtTr: b.tr, srcName: a.name, tgtName: b.name, ...extra,
  };
}

// ---------- 狀態列 ----------
let statusTimer;
function status(msg, ms = 4000) {
  const el = $("#status");
  el.textContent = msg; el.hidden = !msg;
  clearTimeout(statusTimer);
  if (msg && ms) statusTimer = setTimeout(() => (el.hidden = true), ms);
}

// ---------- 語音辨識（自動續接） ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
class Listener {
  constructor() { this.active = false; this.paused = false; this.rec = null; }
  start(lang, { onInterim, onFinal, onStop }) {
    this.stop();
    Object.assign(this, { lang, onInterim, onFinal, onStop, active: true, paused: false });
    this._spawn();
    wakeLock(true);
  }
  _spawn() {
    const rec = new SR();
    rec.lang = this.lang; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.onFinal?.(r[0].transcript.trim());
        else interim += r[0].transcript;
      }
      if (interim) this.onInterim?.(interim.trim());
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        status("沒有麥克風權限：請在網址列左側允許使用麥克風後再試。", 0);
        this.stop();
      } else if (e.error === "language-not-supported") {
        status("這個瀏覽器不支援辨識此語言，請換一種語言或改用 Chrome。", 0);
        this.stop();
      } else if (e.error === "network") {
        status("語音辨識需要網路連線，正在重試…");
      }
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      if (this.active && !this.paused) setTimeout(() => this.active && !this.paused && this._spawn(), 150);
    };
    this.rec = rec;
    try { rec.start(); } catch {}
  }
  pause() { if (!this.active) return; this.paused = true; try { this.rec?.stop(); } catch {} }
  resume() { if (!this.active || !this.paused) return; this.paused = false; this._spawn(); }
  stop() {
    const was = this.active;
    this.active = false; this.paused = false;
    const r = this.rec; this.rec = null;
    try { r?.abort(); } catch {}
    if (was) { wakeLock(false); this.onStop?.(); }
  }
}
const listener = SR ? new Listener() : null;

// ---------- 螢幕常亮 ----------
let lock = null;
async function wakeLock(on) {
  try {
    if (on && "wakeLock" in navigator && !lock) lock = await navigator.wakeLock.request("screen");
    if (!on && lock) { await lock.release(); lock = null; }
  } catch {}
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && listener?.active) { lock = null; wakeLock(true); }
});

// ---------- 朗讀 ----------
let voices = [];
const loadVoices = () => (voices = speechSynthesis?.getVoices() || []);
if ("speechSynthesis" in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }
function pickVoice(code) {
  const lc = code.toLowerCase();
  const base = lc.split("-")[0] === "cmn" ? "zh" : lc.split("-")[0];
  return voices.find((v) => v.lang.toLowerCase().replace("_", "-") === lc)
    || (lc === "zh-tw" && voices.find((v) => /zh[-_]tw|taiwan/i.test(v.lang + v.name)))
    || voices.find((v) => v.lang.toLowerCase().startsWith(base));
}
const speakQueue = [];
let speaking = false;
function speak(text, code) {
  if (!("speechSynthesis" in window) || !text) return;
  speakQueue.push({ text, code });
  if (!speaking) nextSpeak();
}
function nextSpeak() {
  const item = speakQueue.shift();
  if (!item) { speaking = false; listener?.resume(); return; }
  speaking = true;
  listener?.pause(); // 朗讀時暫停收音，避免把喇叭的聲音再辨識一次
  const u = new SpeechSynthesisUtterance(item.text);
  const v = pickVoice(item.code);
  if (v) u.voice = v;
  u.lang = v?.lang || item.code; u.rate = Number(S.rate) || 1;
  u.onend = u.onerror = () => nextSpeak();
  speechSynthesis.speak(u);
}
function stopSpeaking() { speakQueue.length = 0; speaking = false; try { speechSynthesis.cancel(); } catch {} }

// ---------- 共用：一段話的翻譯（暫譯 + 定稿） ----------
function makeSegmentTranslator(getLangs, render) {
  let ctrl = null, timer = null, seq = 0, lastInterim = "";
  const context = [];
  return {
    interim(text) {
      render.interimSrc(text);
      if (S.interim !== "on" || text.length < 4 || text === lastInterim) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        lastInterim = text;
        const my = ++seq;
        ctrl?.abort(); ctrl = new AbortController();
        const [src, tgt] = getLangs();
        try {
          const out = await translate(text, engineOpts(src, tgt, { signal: ctrl.signal, context: context.slice(-3) }));
          if (my === seq) render.interimTgt(out);
        } catch {}
      }, 650);
    },
    async final(text) {
      if (!text) return;
      clearTimeout(timer); lastInterim = "";
      ctrl?.abort(); ctrl = null;
      ++seq; // 讓還在跑的暫譯結果作廢
      const node = render.finalize(text);
      const [src, tgt] = getLangs();
      try {
        const out = await translate(text, engineOpts(src, tgt, { context: context.slice(-3) }));
        render.done(node, out);
        context.push(text);
        render.speak?.(out, tgt);
      } catch (e) {
        render.fail(node, e.message || String(e));
      }
    },
    reset() { clearTimeout(timer); ctrl?.abort(); context.length = 0; lastInterim = ""; },
  };
}

// ---------- 同步字幕模式 ----------
const liveLog = $("#liveLog");
let liveCur = null; // 目前正在說的那一段（暫存）
function liveEnsureCur() {
  liveLog.querySelector(".empty")?.remove();
  if (!liveCur) {
    liveCur = document.createElement("div");
    liveCur.className = "seg interim";
    liveCur.innerHTML = '<div class="src"></div><div class="tgt"></div>';
    liveLog.append(liveCur);
  }
  return liveCur;
}
const stickBottom = (el) => { el.scrollTop = el.scrollHeight; };
const live = makeSegmentTranslator(() => [S.liveSrc, S.liveTgt], {
  interimSrc(t) { liveEnsureCur().querySelector(".src").textContent = t; stickBottom(liveLog); },
  interimTgt(t) { if (liveCur) { liveCur.querySelector(".tgt").textContent = t; stickBottom(liveLog); } },
  finalize(t) {
    const n = liveEnsureCur(); liveCur = null;
    n.querySelector(".src").textContent = t;
    n.dataset.src = t; n.dataset.time = new Date().toLocaleTimeString("zh-TW", { hour12: false });
    return n;
  },
  done(n, out) { n.classList.remove("interim"); n.querySelector(".tgt").textContent = out; n.dataset.tgt = out; stickBottom(liveLog); },
  fail(n, msg) { n.classList.remove("interim"); n.querySelector(".tgt").innerHTML = ""; const e = document.createElement("div"); e.className = "err"; e.textContent = "翻譯失敗：" + msg; n.append(e); },
  speak(out, tgt) { if (S.liveSpeak) speak(out, tgt); },
});

function setLiveMic(on) {
  const b = $("#liveMic");
  b.classList.toggle("on", on);
  b.textContent = on ? "⏹ 停止口譯" : "🎙 開始口譯";
}
$("#liveMic").onclick = () => {
  if (!listener) return;
  if (listener.active) { listener.stop(); return; }
  stopTalk();
  listener.start(S.liveSrc, {
    onInterim: (t) => live.interim(t),
    onFinal: (t) => live.final(t),
    onStop: () => { setLiveMic(false); if (liveCur && !liveCur.dataset.src) { liveCur.remove(); liveCur = null; } },
  });
  setLiveMic(true);
};
$("#liveSwap").onclick = () => {
  [S.liveSrc, S.liveTgt] = [S.liveTgt, S.liveSrc]; save(); syncSelects();
  if (listener?.active && $("#liveMic").classList.contains("on")) { listener.stop(); $("#liveMic").click(); }
};
$("#liveClear").onclick = () => {
  live.reset(); liveCur = null;
  liveLog.innerHTML = '<p class="empty">已清除。按「開始口譯」繼續。</p>';
};
$("#liveExport").onclick = () => {
  const segs = $$("#liveLog .seg").filter((s) => s.dataset.src);
  if (!segs.length) return status("還沒有內容可以匯出。");
  const txt = segs.map((s) => `[${s.dataset.time}]\n${s.dataset.src}\n→ ${s.dataset.tgt || "（未翻譯）"}`).join("\n\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([txt], { type: "text/plain;charset=utf-8" }));
  a.download = `口譯紀錄-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.txt`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ---------- 面對面對話模式 ----------
let talkSide = null;
const other = (s) => (s === "A" ? "B" : "A");
function talkMsg(side, cls, text) {
  const log = $("#log" + side);
  const m = document.createElement("div");
  m.className = "msg " + cls; m.textContent = text;
  log.append(m); stickBottom(log);
  return m;
}
const talkPending = { A: null, B: null };
function talkTranslator(side) {
  return makeSegmentTranslator(() => [S["talk" + side], S["talk" + other(side)]], {
    interimSrc(t) {
      if (!talkPending[side]) talkPending[side] = { mine: talkMsg(side, "mine interim", t), theirs: talkMsg(other(side), "theirs interim", "…") };
      talkPending[side].mine.textContent = t;
    },
    interimTgt(t) { if (talkPending[side]) talkPending[side].theirs.textContent = t; },
    finalize(t) {
      const p = talkPending[side] || { mine: talkMsg(side, "mine", t), theirs: talkMsg(other(side), "theirs interim", "…") };
      talkPending[side] = null;
      p.mine.textContent = t; p.mine.classList.remove("interim");
      return p;
    },
    done(p, out) { p.theirs.textContent = out; p.theirs.classList.remove("interim"); stickBottom(p.theirs.parentElement); },
    fail(p, msg) { p.theirs.textContent = "翻譯失敗：" + msg; p.theirs.classList.remove("interim"); },
    speak(out, tgt) { if (S.talkSpeak) speak(out, tgt); },
  });
}
const talkT = { A: talkTranslator("A"), B: talkTranslator("B") };
function stopTalk() { if (talkSide) listener?.stop(); }
$$(".mic[data-side]").forEach((btn) => {
  btn.onclick = () => {
    if (!listener) return;
    const side = btn.dataset.side;
    const wasSide = talkSide;
    if (listener.active) listener.stop();
    if (wasSide === side) return;
    stopSpeaking();
    talkSide = side;
    btn.classList.add("on"); btn.textContent = "⏹ 說完了";
    listener.start(S["talk" + side], {
      onInterim: (t) => talkT[side].interim(t),
      onFinal: (t) => talkT[side].final(t),
      onStop: () => {
        btn.classList.remove("on"); btn.textContent = "🎙 按我說話"; talkSide = null;
        const p = talkPending[side];
        if (p) { p.mine.remove(); p.theirs.remove(); talkPending[side] = null; }
      },
    });
  };
});
$("#talkClear").onclick = () => { $("#logA").innerHTML = ""; $("#logB").innerHTML = ""; talkT.A.reset(); talkT.B.reset(); };

// ---------- 語言選單、開關 ----------
function fillSelect(sel) {
  sel.innerHTML = LANGS.map((l) => `<option value="${l.code}">${l.label}</option>`).join("");
}
const selIds = ["liveSrc", "liveTgt", "talkA", "talkB"];
selIds.forEach((id) => {
  const el = $("#" + id); fillSelect(el);
  el.onchange = () => { S[id] = el.value; save(); if (listener?.active) { listener.stop(); status("語言已更換，請重新按麥克風。"); } };
});
function syncSelects() { selIds.forEach((id) => ($("#" + id).value = S[id])); }

const toggles = {
  liveSpeak: () => {}, liveShowSrc: () => liveLog.classList.toggle("hide-src", !S.liveShowSrc),
  talkSpeak: () => {}, talkFlip: () => $("#mode-talk").classList.toggle("flip", S.talkFlip),
};
Object.entries(toggles).forEach(([id, apply]) => {
  const el = $("#" + id); el.checked = !!S[id]; apply();
  el.onchange = () => { S[id] = el.checked; save(); apply(); if (!S.liveSpeak && !S.talkSpeak) stopSpeaking(); };
});

// ---------- 模式切換 ----------
function setMode(m) {
  S.mode = m; save();
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === m));
  $("#mode-live").hidden = m !== "live";
  $("#mode-talk").hidden = m !== "talk";
  listener?.stop(); stopSpeaking();
}
$$(".tab").forEach((t) => (t.onclick = () => setMode(t.dataset.mode)));

// ---------- 設定視窗 ----------
const fields = ["engine", "claudeKey", "claudeModel", "glossary", "geminiKey", "geminiModel", "interim", "fontSize", "rate"];
function applyLook() { document.documentElement.style.setProperty("--fs", S.fontSize + "px"); }
function showEngineFields() { $$("fieldset[data-engine]").forEach((f) => (f.hidden = f.dataset.engine !== S.engine)); }
fields.forEach((id) => {
  const el = $("#" + id); el.value = S[id];
  el.addEventListener("input", () => { S[id] = el.value; save(); applyLook(); showEngineFields(); });
});
$("#btnSettings").onclick = () => { $("#testResult").textContent = ""; $("#settings").showModal(); };
$("#testEngine").onclick = async () => {
  const r = $("#testResult");
  r.textContent = "測試中…";
  const t0 = performance.now();
  try {
    const out = await translate("早安，今天的會議九點開始。", engineOpts("zh-TW", "en-US"));
    r.textContent = `成功（${Math.round(performance.now() - t0)} 毫秒）：${out}`;
  } catch (e) { r.textContent = "失敗：" + (e.message || e); }
};

// ---------- 啟動 ----------
if (!SR) { $("#unsupported").hidden = false; $$(".mic").forEach((b) => (b.disabled = true)); }
syncSelects(); applyLook(); showEngineFields(); setMode(S.mode);
if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});
