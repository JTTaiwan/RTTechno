// Face ID 鎖：用 iPhone 的通行密鑰（WebAuthn / Passkey）確認是本人。
// - 只接受 owner.js 裡登記的那一把鑰匙（存在本人的 iCloud 鑰匙圈）
// - 解鎖時在手機上驗證簽章，並用 PRF 擴充取得一把只有通過 Face ID 才拿得到的密鑰，
//   拿它加密 API 金鑰（iOS 18 以上支援；不支援時金鑰維持原本的存法）
import { OWNER } from "./owner.js";

export const ownerSet = () => !!(OWNER && OWNER.id && OWNER.pk);
export const supported = () => !!(window.PublicKeyCredential && navigator.credentials);

const enc = new TextEncoder();
const SALT = enc.encode("rttechno-vault-v1");
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0)),
};
const sha256 = async (buf) => new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
const concat = (a, b) => { const r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---- 第一次設定：建立鑰匙，回傳要寫進 owner.js 的代碼（只有公開資料，沒有祕密） ----
export async function register() {
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: "日本旅遊口譯" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "owner", displayName: "日本旅遊口譯（本人）" },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" },
      timeout: 120000,
      extensions: { prf: {} },
    },
  });
  const pk = cred.response.getPublicKey?.();
  if (!pk) throw new Error("瀏覽器版本太舊，請更新 iOS 後再試");
  const prf = !!cred.getClientExtensionResults?.().prf?.enabled;
  return { id: b64u.enc(cred.rawId), pk: b64u.enc(pk), alg: cred.response.getPublicKeyAlgorithm(), prf };
}

// ECDSA 簽章：WebAuthn 給的是 DER 格式，WebCrypto 要 r||s 各 32 bytes
function derToRaw(der) {
  let i = 2;
  const read = () => {
    if (der[i++] !== 0x02) throw new Error("bad sig");
    let len = der[i++], v = der.slice(i, i + len); i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  return concat(read(), read());
}

// ---- 解鎖：Face ID → 驗證簽章 → 回傳加密用的密鑰（不支援 PRF 時回傳 null） ----
export async function unlock() {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const a = await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ type: "public-key", id: b64u.dec(OWNER.id) }],
      userVerification: "required",
      timeout: 60000,
      extensions: { prf: { eval: { first: SALT } } },
    },
  });
  if (b64u.enc(a.rawId) !== OWNER.id) throw new Error("不是登記的鑰匙");
  const cdRaw = new Uint8Array(a.response.clientDataJSON);
  const cd = JSON.parse(new TextDecoder().decode(cdRaw));
  if (cd.type !== "webauthn.get" || cd.challenge !== b64u.enc(challenge) || cd.origin !== location.origin) throw new Error("驗證資料不符");
  const ad = new Uint8Array(a.response.authenticatorData);
  if (!same(ad.slice(0, 32), await sha256(enc.encode(location.hostname)))) throw new Error("網站不符");
  if (!(ad[32] & 0x04)) throw new Error("沒有通過 Face ID");
  const isEC = OWNER.alg === -7;
  const key = await crypto.subtle.importKey("spki", b64u.dec(OWNER.pk),
    isEC ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  let sig = new Uint8Array(a.response.signature);
  if (isEC) sig = derToRaw(sig);
  const ok = await crypto.subtle.verify(isEC ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
    key, sig, concat(ad, await sha256(cdRaw)));
  if (!ok) throw new Error("簽章驗證失敗");
  const prf = a.getClientExtensionResults?.().prf?.results?.first;
  if (!prf) return null;
  const base = await crypto.subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: SALT, info: enc.encode("api-keys") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// ---- 金鑰加解密 ----
export async function seal(vault, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, vault, enc.encode(JSON.stringify(obj)));
  return { iv: b64u.enc(iv), ct: b64u.enc(ct) };
}
export async function open(vault, box) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64u.dec(box.iv) }, vault, b64u.dec(box.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
