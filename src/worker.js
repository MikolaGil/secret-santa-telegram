// Тайный Санта — Cloudflare Worker: бот (вебхук), API мини-приложения и хранилище.
import { DurableObject } from "cloudflare:workers";
import { MIN_PARTICIPANTS, allDrawn, computeFinal, displayName, drawFor, ensureNumbers, newGame, parseStartParam, startParam, view } from "./logic.js";
import { botUsername, isMember, send, tg, validateInitData, webhookSecret } from "./telegram.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
const fail = (status, error) => ({ status, body: { error } });

/** Проверка для логов: все подопечные разные и никто не дарит себе. Сами пары не раскрывает. */
function checkGame(g) {
  const santas = Object.keys(g.assignments);
  const recipients = santas.map((s) => g.assignments[s].recipient_id);
  const distinct = new Set(recipients).size === recipients.length;
  const noSelf = santas.every((s) => g.assignments[s].recipient_id !== s);
  const total = Object.keys(g.participants).length;
  const ok = distinct && noSelf;
  const fin = g.final ? `; ИТОГ: сумма ${g.final.sum} → ${g.final.color.name}, «${g.final.letter}»` : "";
  return `SANTA CHECK chat=${g.chat_id} «${g.chat_title}»: Сант ${santas.length} из ${total}, ` +
    `разных подопечных ${new Set(recipients).size}, ` +
    `${ok ? "✅ все разные, никто не дарит себе" : "❌ ОШИБКА: " + (!distinct ? "есть повторы " : "") + (!noSelf ? "кто-то дарит себе" : "")}${fin}`;
}

const NOT_FOUND = "Игра не найдена. Попроси кого-нибудь написать /santa в чате и открой приложение по новой кнопке.";

/**
 * Одна игра на один чат. Durable Object выполняет запросы строго по очереди,
 * поэтому двое не могут одновременно вытянуть одного и того же человека.
 */
export class SantaChat extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.game = (await ctx.storage.get("game")) ?? null;
      this.moved = (await ctx.storage.get("moved")) ?? null;
    });
  }

  async save() { await this.ctx.storage.put("game", this.game); }

  async ensureGame(chatId, title, organizer) {
    if (!this.game) this.game = newGame(chatId, title, organizer);
    this.game.chat_title = title;
    await this.save();
    return this.game;
  }

  async info() { return this.game; }

  async reset() {
    this.game = null;
    await this.ctx.storage.delete("game");
  }

  // Группа превратилась в супергруппу и получила новый id
  async moveTo(newChatId) {
    const game = this.game;
    this.game = null;
    this.moved = String(newChatId);
    await this.ctx.storage.delete("game");
    await this.ctx.storage.put("moved", this.moved);
    return game;
  }

  async adopt(game) {
    this.game = game;
    this.moved = null;
    await this.ctx.storage.delete("moved");
    await this.save();
  }

  async act(action, user, token) {
    if (this.moved) return { moved: this.moved };
    const g = this.game;
    if (!g || g.token !== token) return fail(404, NOT_FOUND);
    const uid = String(user.id);
    let notify = null, check = null;

    // Игры, начатые по старым правилам: раздать недостающие числа и подвести итог
    let changed = ensureNumbers(g);
    if (allDrawn(g) && !g.final) { g.final = computeFinal(g); notify = "done"; changed = true; }
    if (changed) await this.save();

    if (action === "join" && !g.participants[uid]) {
      if (g.status !== "open") return fail(409, "Набор уже закрыт.");
      if (!(await isMember(this.env, g.chat_id, uid))) return fail(403, "Похоже, тебя нет в этом чате.");
      if (this.game !== g) return fail(404, NOT_FOUND); // пока проверяли, игру сбросили
      if (g.status !== "open") return fail(409, "Набор уже закрыт.");
      g.participants[uid] = { id: uid, name: displayName(user), username: user.username ?? null, joined_at: Date.now() };
      await this.save();
    } else if (action === "leave" && g.participants[uid]) {
      if (g.status !== "open") return fail(409, "Жеребьёвка уже идёт — выйти нельзя.");
      delete g.participants[uid];
      await this.save();
    } else if (action === "lock") {
      if (g.organizer_id !== uid) return fail(403, "Закрыть набор может только организатор.");
      if (g.status === "open") {
        if (Object.keys(g.participants).length < MIN_PARTICIPANTS)
          return fail(409, `Нужно хотя бы ${MIN_PARTICIPANTS} участника.`);
        g.status = "drawing";
        await this.save();
        notify = "locked";
      }
    } else if (action === "draw") {
      if (g.status !== "drawing") return fail(409, "Жеребьёвка ещё не началась — ждём, пока организатор закроет набор.");
      if (!g.participants[uid]) return fail(403, "Ты не записался в эту игру.");
      if (!g.assignments[uid]) {
        drawFor(g, uid);
        if (allDrawn(g)) { g.final = computeFinal(g); notify = "done"; }
        await this.save();
        check = checkGame(g);
      }
    }
    return { status: 200, body: view(g, uid), notify, check, game: notify ? g : undefined };
  }
}

const chatStub = (env, chatId) => env.CHATS.get(env.CHATS.idFromName(String(chatId)));

async function gameLink(env, game) {
  const param = startParam(game.chat_id, game.token);
  const bot = env.BOT_TOKEN ? await botUsername(env) : "your_bot";
  return env.APP_SHORT_NAME
    ? `https://t.me/${bot}/${env.APP_SHORT_NAME}?startapp=${param}`
    : `https://t.me/${bot}?startapp=${param}`;
}

async function announce(env, game) {
  const total = Object.keys(game.participants).length;
  let text, button;
  if (game.status === "open") {
    text = `🎅 <b>Тайный Санта</b> в «${esc(game.chat_title)}»!\n\n` +
      `Жми кнопку и записывайся. Когда все запишутся, организатор (${esc(game.organizer_name)}) ` +
      `закроет набор — и каждый узнает, кому дарит подарок.\n\nУже записались: <b>${total}</b>`;
    button = "🎁 Участвовать";
  } else {
    text = `🎄 <b>Жеребьёвка идёт!</b>\n\nУчастников: <b>${total}</b>, уже стали Сантами: ` +
      `<b>${Object.keys(game.assignments).length}</b>.\n\nЖми кнопку: узнаешь, кому даришь, и получишь своё число 🎲. ` +
      `Когда Сантами станут все, из чисел сложатся <b>общий цвет и буква</b> подарков для всех.`;
    button = "🎅 Стать Сантой";
  }
  await send(env, game.chat_id, text, [button, await gameLink(env, game)]);
}

// «Красный» -> «красного», «Синий» -> «синего»
const genitive = (w) => w.toLowerCase().replace(/(ый|ой)$/, "ого").replace(/ий$/, "его");

async function announceFinal(env, game) {
  const f = game.final;
  const n = Object.keys(game.participants).length;
  const santas = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "Санты" : "Сант";
  const text = `🎉 <b>Все ${n} ${santas} определены!</b>\n\n` +
    `🎲 Числа Сант: ${f.numbers.join(" + ")} = <b>${f.sum}</b>\n\n` +
    `🎨 Цвет: <b>${esc(f.color.name)}</b>\n🔤 Буква: <b>«${esc(f.letter)}»</b>\n\n` +
    `Все дарят подарки <b>${esc(genitive(f.color.name))} цвета</b> на букву <b>«${esc(f.letter)}»</b> 🎁`;
  await send(env, game.chat_id, text, ["🎅 Открыть", await gameLink(env, game)]);
}

// ------------------------------------------------------------------ API

async function handleApi(action, request, env, ctx) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Неверный запрос" }, 400);

  let auth;
  if (env.DEV === "1" && body.dev) {
    const id = String(body.dev.user || "1");
    auth = { user: { id, first_name: `Тестер ${id}`, username: `tester${id}` }, startParam: body.dev.game };
  } else {
    auth = await validateInitData(body.initData, env.BOT_TOKEN);
  }
  if (!auth) return json({ error: "Не удалось проверить пользователя Telegram. Открой приложение заново из чата." }, 401);

  const target = parseStartParam(auth.startParam);
  if (!target) return json({ error: NOT_FOUND }, 404);

  let chatId = target.chatId, res;
  for (let hops = 0; hops < 3; hops++) {
    res = await chatStub(env, chatId).act(action, auth.user, target.token);
    if (!res.moved) break;
    chatId = res.moved;
  }
  if (res.moved) return json({ error: NOT_FOUND }, 404);

  if (res.check) console.log(res.check);
  if (res.notify === "locked") ctx.waitUntil(announce(env, res.game));
  if (res.notify === "done") ctx.waitUntil(announceFinal(env, res.game));
  return json(res.body, res.status);
}

// ------------------------------------------------------------------ бот

const HELP = "Привет! Я помогаю провести <b>Тайного Санту</b> в групповом чате.\n\n" +
  "1. Добавь меня в групповой чат.\n" +
  "2. Напиши там /santa — появится кнопка для записи.\n" +
  "3. Когда все запишутся, организатор закроет набор в приложении.\n" +
  "4. Каждый жмёт «Стать Сантой»: получает подопечного и случайное число.\n" +
  "5. Когда Сантами станут все, из суммы чисел получаются общий цвет и буква подарков.\n\n" +
  "/santa_reset — начать игру в чате заново (организатор или админ).";

async function handleMessage(env, msg) {
  const chat = msg.chat;

  if (msg.migrate_to_chat_id) {
    const game = await chatStub(env, chat.id).moveTo(msg.migrate_to_chat_id);
    if (game) await chatStub(env, msg.migrate_to_chat_id).adopt({ ...game, chat_id: msg.migrate_to_chat_id });
    return;
  }

  const m = /^\/([a-z_]+)(?:@(\w+))?(?:\s|$)/i.exec(msg.text || "");
  if (!m) return;
  if (m[2] && m[2].toLowerCase() !== (await botUsername(env)).toLowerCase()) return;
  const cmd = m[1].toLowerCase();

  if (chat.type === "private") {
    if (cmd === "start" || cmd === "help") await send(env, chat.id, HELP);
    return;
  }
  if (!["group", "supergroup"].includes(chat.type) || !["santa", "santa_reset", "help"].includes(cmd)) return;
  if (cmd === "help") return send(env, chat.id, HELP);

  const user = msg.from;
  if (msg.sender_chat || !user) return send(env, chat.id, "Отправь команду от своего имени, а не анонимно 🙂");

  const stub = chatStub(env, chat.id);
  if (cmd === "santa") {
    const game = await stub.ensureGame(chat.id, chat.title || "чат", user);
    return announce(env, game);
  }

  // santa_reset
  const game = await stub.info();
  if (!game) return send(env, chat.id, "Игры пока нет. Напиши /santa, чтобы начать.");
  let allowed = game.organizer_id === String(user.id);
  if (!allowed) {
    try {
      const { status } = await tg(env, "getChatMember", { chat_id: chat.id, user_id: user.id });
      allowed = status === "creator" || status === "administrator";
    } catch { /* нет прав — значит нельзя */ }
  }
  if (!allowed) return send(env, chat.id, "Сбросить игру может только организатор или админ чата.");
  await stub.reset();
  await send(env, chat.id, "Игра сброшена. Напиши /santa, чтобы начать новую.");
}

async function handleWebhook(request, env, ctx) {
  if (!env.BOT_TOKEN) return new Response("no token", { status: 503 });
  const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (got !== (await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  const update = await request.json().catch(() => null);
  if (update?.message) {
    ctx.waitUntil(handleMessage(env, update.message).catch((e) => console.error("handleMessage:", e)));
  }
  return new Response("ok");
}

// Подключает вебхук к адресу этого воркера. Безопасно вызывать сколько угодно раз.
async function setup(request, env) {
  if (!env.BOT_TOKEN) return json({ ok: false, error: "Секрет BOT_TOKEN не задан: npx wrangler secret put BOT_TOKEN" }, 503);
  const origin = new URL(request.url).origin;
  try {
    await tg(env, "setWebhook", {
      url: `${origin}/tg`, secret_token: await webhookSecret(env),
      allowed_updates: ["message"], drop_pending_updates: true,
    });
    await tg(env, "setMyCommands", {
      commands: [
        { command: "santa", description: "Начать / показать Тайного Санту" },
        { command: "santa_reset", description: "Сбросить игру в этом чате" },
      ],
      scope: { type: "all_group_chats" },
    });
    return json({
      ok: true,
      bot: "@" + (await botUsername(env)),
      webhook: `${origin}/tg`,
      mini_app_url_for_botfather: origin + "/",
      app_short_name: env.APP_SHORT_NAME || "(не задан — ссылки ведут на Main Mini App бота)",
    });
  } catch (e) {
    return json({ ok: false, error: e.message }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/tg") return handleWebhook(request, env, ctx);
    if (url.pathname === "/setup") return setup(request, env);

    const m = /^\/api\/(state|join|leave|lock|draw)$/.exec(url.pathname);
    if (m && request.method === "POST") {
      try { return await handleApi(m[1], request, env, ctx); }
      catch (e) { console.error("api:", e); return json({ error: "Ошибка сервера, попробуй ещё раз." }, 500); }
    }

    if (env.DEV === "1" && url.pathname === "/api/dev/new") {
      const chatId = "-" + (1000 + Math.floor(Math.random() * 1e6));
      const organizer = url.searchParams.get("organizer") || "1";
      const game = await chatStub(env, chatId).ensureGame(chatId, "Тестовый чат",
        { id: organizer, first_name: `Тестер ${organizer}` });
      return json({ game: startParam(chatId, game.token) });
    }

    return env.ASSETS.fetch(request);
  },
};
