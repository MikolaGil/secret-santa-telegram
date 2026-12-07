"""
Тайный Санта — Telegram-бот + Mini App.
Только стандартная библиотека Python 3.9+. Запуск: python server.py
"""
import hashlib
import hmac
import html
import json
import os
import random
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent


def load_env():
    env = BASE / ".env"
    if not env.exists():
        return
    for line in env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env()

BOT_TOKEN = os.environ.get("BOT_TOKEN", "").strip()
APP_SHORT_NAME = os.environ.get("APP_SHORT_NAME", "").strip()
PORT = int(os.environ.get("PORT", "8080"))
DEV = os.environ.get("DEV") == "1"
DATA_FILE = Path(os.environ.get("DATA_FILE") or BASE / "data" / "db.json")
MIN_PARTICIPANTS = 3

# Цвета, которые реально можно найти у подарка или упаковки
COLORS = [
    {"name": "Красный", "hex": "#D62828"},
    {"name": "Зелёный", "hex": "#2A9D4B"},
    {"name": "Синий", "hex": "#1F5FBF"},
    {"name": "Голубой", "hex": "#5BB8E8"},
    {"name": "Жёлтый", "hex": "#F4D03F"},
    {"name": "Оранжевый", "hex": "#F08A24"},
    {"name": "Розовый", "hex": "#F28CB1"},
    {"name": "Фиолетовый", "hex": "#7B4BB7"},
    {"name": "Белый", "hex": "#F5F5F5"},
    {"name": "Чёрный", "hex": "#1C1C1C"},
    {"name": "Золотой", "hex": "#D4A017"},
    {"name": "Серебряный", "hex": "#B8BEC6"},
    {"name": "Бордовый", "hex": "#800020"},
]

# Буквы, на которые легко придумать подарок (без Ё, Й, Ъ, Ы, Ь и прочих редких)
LETTERS = list("БВГДЗИКЛМНОПРСТ")

rng = random.SystemRandom()
lock = threading.RLock()
db = {"games": {}, "chat_game": {}}
bot_username = ""


# ---------------------------------------------------------------- хранилище

def load_db():
    global db
    if DATA_FILE.exists():
        db = json.loads(DATA_FILE.read_text(encoding="utf-8"))


def save_db():
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = DATA_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(db, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, DATA_FILE)


def display_name(user):
    name = " ".join(p for p in (user.get("first_name"), user.get("last_name")) if p).strip()
    return name or user.get("username") or "Без имени"


def new_game(chat_id, chat_title, organizer):
    game_id = secrets.token_urlsafe(9)  # A-Z a-z 0-9 _ - : подходит для startapp
    game = {
        "id": game_id,
        "chat_id": chat_id,
        "chat_title": chat_title,
        "organizer_id": str(organizer["id"]),
        "organizer_name": display_name(organizer),
        "status": "open",  # open -> drawing
        "created_at": int(time.time()),
        "participants": {},
        "assignments": {},
    }
    db["games"][game_id] = game
    db["chat_game"][str(chat_id)] = game_id
    return game


# ---------------------------------------------------------------- жеребьёвка

def least_used(options, used):
    """Случайный вариант из тех, что в этой игре выпадали реже всего."""
    counts = {o: 0 for o in options}
    for u in used:
        if u in counts:
            counts[u] += 1
    low = min(counts.values())
    return rng.choice([o for o, c in counts.items() if c == low])


def draw_for(game, uid):
    """Назначает участнику uid подопечного, цвет и букву. Возвращает назначение."""
    if uid in game["assignments"]:
        return game["assignments"][uid]

    ids = list(game["participants"])
    taken = {a["recipient_id"] for a in game["assignments"].values()}
    pool = [i for i in ids if i not in taken and i != uid]
    santas_after_me = [i for i in ids if i not in game["assignments"] and i != uid]

    # Защита от тупика: если после меня останется один Санта и у него самого
    # ещё нет Санты, я обязан взять его — иначе ему достанется только он сам.
    if len(santas_after_me) == 1 and santas_after_me[0] in pool:
        pool = santas_after_me

    if not pool:
        raise RuntimeError("Нет доступных подопечных")  # при правилах выше недостижимо

    recipient = rng.choice(pool)
    colors = [c["name"] for c in COLORS]
    color_name = least_used(colors, [a["color"]["name"] for a in game["assignments"].values()])
    letter = least_used(LETTERS, [a["letter"] for a in game["assignments"].values()])
    assignment = {
        "recipient_id": recipient,
        "color": next(c for c in COLORS if c["name"] == color_name),
        "letter": letter,
        "at": int(time.time()),
    }
    game["assignments"][uid] = assignment
    return assignment


def view(game, uid):
    people = sorted(game["participants"].values(), key=lambda p: p["joined_at"])
    mine = game["assignments"].get(uid)
    assignment = None
    if mine:
        r = game["participants"].get(mine["recipient_id"], {})
        assignment = {
            "name": r.get("name", "?"),
            "username": r.get("username"),
            "color": mine["color"],
            "letter": mine["letter"],
        }
    return {
        "chat_title": game["chat_title"],
        "status": game["status"],
        "organizer_name": game["organizer_name"],
        "is_organizer": game["organizer_id"] == uid,
        "joined": uid in game["participants"],
        "min_participants": MIN_PARTICIPANTS,
        "participants": [
            {"id": p["id"], "name": p["name"], "username": p.get("username"),
             "is_me": p["id"] == uid, "drawn": p["id"] in game["assignments"]}
            for p in people
        ],
        "drawn_count": len(game["assignments"]),
        "assignment": assignment,
    }


# ---------------------------------------------------------------- Telegram API

class TgError(Exception):
    pass


def tg(method, params=None, timeout=15):
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{BOT_TOKEN}/{method}",
        data=json.dumps(params or {}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.load(r)
    except urllib.error.HTTPError as e:
        data = json.load(e)
    if not data.get("ok"):
        raise TgError(f"{method}: {data.get('description')}")
    return data["result"]


def validate_init_data(init_data):
    """Проверка подписи initData по документации Telegram. -> (user, start_param) | None"""
    if not init_data or not BOT_TOKEN:
        return None
    try:
        fields = dict(urllib.parse.parse_qsl(init_data, keep_blank_values=True, strict_parsing=True))
    except ValueError:
        return None
    received = fields.pop("hash", "")
    check_string = "\n".join(f"{k}={fields[k]}" for k in sorted(fields))
    secret = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
    expected = hmac.new(secret, check_string.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, received):
        return None
    if time.time() - int(fields.get("auth_date", "0")) > 86400:
        return None
    try:
        user = json.loads(fields.get("user", "null"))
    except ValueError:
        return None
    if not isinstance(user, dict) or "id" not in user:
        return None
    return user, fields.get("start_param")


_member_cache = {}


def is_member(chat_id, user_id):
    if DEV:
        return True
    key = (chat_id, user_id)
    hit = _member_cache.get(key)
    if hit and time.time() - hit[1] < 300:
        return hit[0]
    try:
        m = tg("getChatMember", {"chat_id": chat_id, "user_id": user_id})
        ok = m["status"] in ("creator", "administrator", "member") or (
            m["status"] == "restricted" and m.get("is_member"))
    except (TgError, OSError):
        ok = False
    _member_cache[key] = (ok, time.time())
    return ok


def game_link(game):
    if APP_SHORT_NAME:
        return f"https://t.me/{bot_username}/{APP_SHORT_NAME}?startapp={game['id']}"
    return f"https://t.me/{bot_username}?startapp={game['id']}"


def send(chat_id, text, button=None):
    if not BOT_TOKEN:
        print(f"[bot -> {chat_id}] {text}")
        return
    params = {"chat_id": chat_id, "text": text, "parse_mode": "HTML",
              "link_preview_options": {"is_disabled": True}}
    if button:
        params["reply_markup"] = {"inline_keyboard": [[{"text": button[0], "url": button[1]}]]}
    try:
        tg("sendMessage", params)
    except (TgError, OSError) as e:
        print("sendMessage failed:", e, file=sys.stderr)


def announce(game):
    esc = html.escape
    total = len(game["participants"])
    if game["status"] == "open":
        text = (f"🎅 <b>Тайный Санта</b> в «{esc(game['chat_title'])}»!\n\n"
                f"Жми кнопку и записывайся. Когда все запишутся, организатор "
                f"({esc(game['organizer_name'])}) закроет набор — и каждый узнает, "
                f"кому дарит подарок.\n\nУже записались: <b>{total}</b>")
        button = "🎁 Участвовать"
    else:
        text = (f"🎄 <b>Жеребьёвка идёт!</b>\n\nУчастников: <b>{total}</b>, "
                f"уже стали Сантами: <b>{len(game['assignments'])}</b>.\n"
                f"Жми кнопку, чтобы узнать своего подопечного, цвет и букву подарка.")
        button = "🎅 Стать Сантой"
    send(game["chat_id"], text, (button, game_link(game)))


# ---------------------------------------------------------------- бот

HELP_PRIVATE = (
    "Привет! Я помогаю провести <b>Тайного Санту</b> в групповом чате.\n\n"
    "1. Добавь меня в групповой чат.\n"
    "2. Напиши там /santa — появится кнопка для записи.\n"
    "3. Когда все запишутся, организатор закроет набор в приложении.\n"
    "4. Каждый жмёт «Стать Сантой» и получает подопечного, цвет и букву подарка.\n\n"
    "/santa_reset — начать игру в чате заново (организатор или админ)."
)


def handle_message(msg):
    chat = msg["chat"]
    with lock:
        if "migrate_to_chat_id" in msg:  # группа стала супергруппой — у чата новый id
            gid = db["chat_game"].pop(str(chat["id"]), None)
            if gid and gid in db["games"]:
                db["games"][gid]["chat_id"] = msg["migrate_to_chat_id"]
                db["chat_game"][str(msg["migrate_to_chat_id"])] = gid
                save_db()
            return

    m = re.match(r"^/([a-z_]+)(?:@(\w+))?(?:\s|$)", msg.get("text") or "", re.I)
    if not m:
        return
    if m.group(2) and m.group(2).lower() != bot_username.lower():
        return
    cmd = m.group(1).lower()

    if chat["type"] == "private":
        if cmd in ("start", "help"):
            send(chat["id"], HELP_PRIVATE)
        return
    if chat["type"] not in ("group", "supergroup") or cmd not in ("santa", "santa_reset", "help"):
        return
    if cmd == "help":
        send(chat["id"], HELP_PRIVATE)
        return
    user = msg.get("from")
    if msg.get("sender_chat") or not user:
        send(chat["id"], "Отправь команду от своего имени, а не анонимно 🙂")
        return

    title = chat.get("title") or "чат"
    if cmd == "santa":
        with lock:
            gid = db["chat_game"].get(str(chat["id"]))
            game = db["games"].get(gid) if gid else None
            if not game:
                game = new_game(chat["id"], title, user)
            game["chat_title"] = title
            save_db()
        announce(game)
    elif cmd == "santa_reset":
        with lock:
            gid = db["chat_game"].get(str(chat["id"]))
            game = db["games"].get(gid) if gid else None
        if not game:
            send(chat["id"], "Игры пока нет. Напиши /santa, чтобы начать.")
            return
        allowed = game["organizer_id"] == str(user["id"])
        if not allowed:
            try:
                status = tg("getChatMember", {"chat_id": chat["id"], "user_id": user["id"]})["status"]
                allowed = status in ("creator", "administrator")
            except (TgError, OSError):
                pass
        if not allowed:
            send(chat["id"], "Сбросить игру может только организатор или админ чата.")
            return
        with lock:
            db["games"].pop(game["id"], None)
            db["chat_game"].pop(str(chat["id"]), None)
            save_db()
        send(chat["id"], "Игра сброшена. Напиши /santa, чтобы начать новую.")


def bot_loop():
    global bot_username
    me = tg("getMe")
    bot_username = me["username"]
    print(f"Бот @{bot_username} запущен")
    try:
        tg("deleteWebhook")
        tg("setMyCommands", {"commands": [
            {"command": "santa", "description": "Начать / показать Тайного Санту"},
            {"command": "santa_reset", "description": "Сбросить игру в этом чате"},
        ], "scope": {"type": "all_group_chats"}})
    except (TgError, OSError) as e:
        print("setup:", e, file=sys.stderr)

    offset = 0
    while True:
        try:
            updates = tg("getUpdates", {"offset": offset, "timeout": 30,
                                        "allowed_updates": ["message"]}, timeout=40)
        except (TgError, OSError) as e:
            print("getUpdates:", e, file=sys.stderr)
            time.sleep(3)
            continue
        for u in updates:
            offset = u["update_id"] + 1
            if "message" in u:
                try:
                    handle_message(u["message"])
                except Exception as e:  # noqa: BLE001 — один плохой апдейт не должен ронять бота
                    print("handle_message:", repr(e), file=sys.stderr)


# ---------------------------------------------------------------- API

class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def authenticate(body):
    if DEV and isinstance(body.get("dev"), dict):
        uid = str(body["dev"].get("user", "1"))
        return {"id": uid, "first_name": f"Тестер {uid}", "username": f"tester{uid}"}, body["dev"].get("game")
    return validate_init_data(body.get("initData", ""))


def handle_api(action, body):
    auth = authenticate(body)
    if not auth:
        raise ApiError(401, "Не удалось проверить пользователя Telegram. Открой приложение заново из чата.")
    user, game_id = auth
    uid = str(user["id"])
    with lock:
        game = db["games"].get(game_id or "")
    if not game:
        raise ApiError(404, "Игра не найдена. Попроси кого-нибудь написать /santa в чате и открой приложение по новой кнопке.")

    notify = False
    if action == "join" and uid not in game["participants"]:
        if game["status"] != "open":
            raise ApiError(409, "Набор уже закрыт.")
        if not is_member(game["chat_id"], user["id"]):
            raise ApiError(403, "Похоже, тебя нет в этом чате.")
        with lock:
            if game["status"] != "open":
                raise ApiError(409, "Набор уже закрыт.")
            game["participants"][uid] = {"id": uid, "name": display_name(user),
                                         "username": user.get("username"),
                                         "joined_at": time.time()}
            save_db()

    with lock:
        if action == "leave" and uid in game["participants"]:
            if game["status"] != "open":
                raise ApiError(409, "Жеребьёвка уже идёт — выйти нельзя.")
            del game["participants"][uid]
            save_db()

        elif action == "lock":
            if game["organizer_id"] != uid:
                raise ApiError(403, "Закрыть набор может только организатор.")
            if game["status"] == "open":
                if len(game["participants"]) < MIN_PARTICIPANTS:
                    raise ApiError(409, f"Нужно хотя бы {MIN_PARTICIPANTS} участника.")
                game["status"] = "drawing"
                save_db()
                notify = True

        elif action == "draw":
            if game["status"] != "drawing":
                raise ApiError(409, "Жеребьёвка ещё не началась — ждём, пока организатор закроет набор.")
            if uid not in game["participants"]:
                raise ApiError(403, "Ты не записался в эту игру.")
            if uid not in game["assignments"]:
                draw_for(game, uid)
                save_db()
                if len(game["assignments"]) == len(game["participants"]):
                    threading.Thread(target=send, daemon=True, args=(
                        game["chat_id"],
                        f"🎉 Все {len(game['participants'])} Сант определены! Готовьте подарки 🎁")).start()

        result = view(game, uid)

    if notify:
        threading.Thread(target=announce, args=(game,), daemon=True).start()
    return result


class Handler(BaseHTTPRequestHandler):
    server_version = "SecretSanta"

    def log_message(self, fmt, *args):
        if DEV:
            super().log_message(fmt, *args)

    def _send(self, status, body, ctype="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path in ("/", "/index.html"):
            return self._send(200, (BASE / "public" / "index.html").read_bytes(), "text/html; charset=utf-8")
        if DEV and url.path == "/api/dev/new":
            q = urllib.parse.parse_qs(url.query)
            org = q.get("organizer", ["1"])[0]
            with lock:
                game = new_game(-1000 - len(db["games"]), "Тестовый чат",
                                {"id": org, "first_name": f"Тестер {org}"})
                save_db()
            return self._send(200, {"game": game["id"]})
        self._send(404, {"error": "Not found"})

    def do_POST(self):
        m = re.fullmatch(r"/api/(state|join|leave|lock|draw)", urllib.parse.urlparse(self.path).path)
        if not m:
            return self._send(404, {"error": "Not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > 65536:
                raise ApiError(413, "Слишком большой запрос")
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                raise ApiError(400, "Неверный запрос")
            self._send(200, handle_api(m.group(1), body))
        except ApiError as e:
            self._send(e.status, {"error": str(e)})
        except ValueError:
            self._send(400, {"error": "Неверный запрос"})
        except Exception as e:  # noqa: BLE001
            print("API error:", repr(e), file=sys.stderr)
            self._send(500, {"error": "Ошибка сервера, попробуй ещё раз."})


def main():
    if not BOT_TOKEN and not DEV:
        sys.exit("Укажи BOT_TOKEN в файле .env (или запусти с DEV=1 для локального теста).")
    if BOT_TOKEN and not APP_SHORT_NAME:
        print("APP_SHORT_NAME не задан — ссылки будут вести на Main Mini App бота "
              "(настрой его в @BotFather → Bot Settings → Configure Mini App).")
    load_db()
    if BOT_TOKEN:
        threading.Thread(target=bot_loop, daemon=True).start()
    print(f"Сервер слушает http://localhost:{PORT}" + ("  [DEV]" if DEV else ""))
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
