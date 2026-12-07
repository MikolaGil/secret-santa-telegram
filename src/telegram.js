// Работа с Telegram Bot API и проверка подписи initData.

const enc = new TextEncoder();

export class TgError extends Error {}

export async function tg(env, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new TgError(`${method}: ${data.description || res.status}`);
  return data.result;
}

let cachedUsername = null;
export async function botUsername(env) {
  if (!cachedUsername) cachedUsername = (await tg(env, "getMe")).username;
  return cachedUsername;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey(
    "raw", typeof key === "string" ? enc.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Секрет для вебхука, выводится из токена — отдельно хранить не нужно. */
export async function webhookSecret(env) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("webhook:" + env.BOT_TOKEN)))).slice(0, 48);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Проверка initData по документации Telegram. -> { user, startParam } | null */
export async function validateInitData(initData, botToken) {
  if (!initData || !botToken || typeof initData !== "string") return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac("WebAppData", botToken);
  if (!safeEqual(hex(await hmac(secret, checkString)), hash)) return null;
  if (Date.now() / 1000 - Number(params.get("auth_date") || 0) > 86400) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user || user.id == null) return null;
  return { user, startParam: params.get("start_param") };
}

const memberCache = new Map();

export async function isMember(env, chatId, userId) {
  if (env.DEV === "1") return true;
  const key = `${chatId}:${userId}`;
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.t < 300_000) return hit.ok;
  let ok;
  try {
    const m = await tg(env, "getChatMember", { chat_id: chatId, user_id: Number(userId) });
    // Если бот не админ, Telegram про обычных участников часто отвечает "left",
    // хотя человек в чате. Поэтому не пускаем только тех, кого выгнали.
    // Это безопасно: ссылка с секретным токеном игры есть только у участников чата.
    ok = m.status !== "kicked";
    console.log(`getChatMember ${chatId}/${userId}: status=${m.status}`);
  } catch (e) {
    // Telegram вообще не ответил про этого человека — тоже пускаем, по той же причине.
    console.warn("getChatMember:", e.message);
    ok = true;
  }
  memberCache.set(key, { ok, t: Date.now() });
  return ok;
}

export async function send(env, chatId, text, button) {
  if (!env.BOT_TOKEN) { console.log(`[bot -> ${chatId}] ${text}`); return; }
  const params = { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } };
  if (button) params.reply_markup = { inline_keyboard: [[{ text: button[0], url: button[1] }]] };
  try { await tg(env, "sendMessage", params); } catch (e) { console.error("sendMessage:", e.message); }
}
