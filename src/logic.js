// Правила игры: без зависимостей от Cloudflare, чтобы их можно было тестировать в Node.

export const MIN_PARTICIPANTS = 3;

// Цвета, которые реально найти у подарка или упаковки
export const COLORS = [
  { name: "Красный", hex: "#D62828" },
  { name: "Зелёный", hex: "#2A9D4B" },
  { name: "Синий", hex: "#1F5FBF" },
  { name: "Голубой", hex: "#5BB8E8" },
  { name: "Жёлтый", hex: "#F4D03F" },
  { name: "Оранжевый", hex: "#F08A24" },
  { name: "Розовый", hex: "#F28CB1" },
  { name: "Фиолетовый", hex: "#7B4BB7" },
  { name: "Белый", hex: "#F5F5F5" },
  { name: "Чёрный", hex: "#1C1C1C" },
  { name: "Золотой", hex: "#D4A017" },
  { name: "Серебряный", hex: "#B8BEC6" },
  { name: "Бордовый", hex: "#800020" },
];

// Буквы, на которые легко придумать подарок
export const LETTERS = [..."БВГДЗИКЛМНОПРСТ"];

export function pick(arr) {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return arr[n % arr.length];
}

export function randomToken(bytes = 8) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function displayName(user) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return name || user.username || "Без имени";
}

export function newGame(chatId, chatTitle, organizer) {
  return {
    token: randomToken(),
    chat_id: chatId,
    chat_title: chatTitle,
    organizer_id: String(organizer.id),
    organizer_name: displayName(organizer),
    status: "open", // open -> drawing
    created_at: Date.now(),
    participants: {},
    assignments: {},
  };
}

/** Случайный вариант из тех, что в этой игре выпадали реже всего. */
function leastUsed(options, used) {
  const counts = new Map(options.map((o) => [o, 0]));
  for (const u of used) if (counts.has(u)) counts.set(u, counts.get(u) + 1);
  const low = Math.min(...counts.values());
  return pick(options.filter((o) => counts.get(o) === low));
}

/** Назначает участнику uid подопечного, цвет и букву. */
export function drawFor(game, uid) {
  if (game.assignments[uid]) return game.assignments[uid];

  const ids = Object.keys(game.participants);
  const taken = new Set(Object.values(game.assignments).map((a) => a.recipient_id));
  let pool = ids.filter((id) => !taken.has(id) && id !== uid);
  const santasAfterMe = ids.filter((id) => !game.assignments[id] && id !== uid);

  // Защита от тупика: если после меня останется один Санта и у него самого
  // ещё нет Санты, я обязан взять его — иначе ему достанется только он сам.
  if (santasAfterMe.length === 1 && pool.includes(santasAfterMe[0])) pool = santasAfterMe;
  if (!pool.length) throw new Error("Нет доступных подопечных"); // при правиле выше недостижимо

  const prev = Object.values(game.assignments);
  const colorName = leastUsed(COLORS.map((c) => c.name), prev.map((a) => a.color.name));
  const assignment = {
    recipient_id: pick(pool),
    color: COLORS.find((c) => c.name === colorName),
    letter: leastUsed(LETTERS, prev.map((a) => a.letter)),
    at: Date.now(),
  };
  game.assignments[uid] = assignment;
  return assignment;
}

/** То, что видит в приложении пользователь uid. Чужие назначения не раскрываются. */
export function view(game, uid) {
  const people = Object.values(game.participants).sort((a, b) => a.joined_at - b.joined_at);
  const mine = game.assignments[uid];
  let assignment = null;
  if (mine) {
    const r = game.participants[mine.recipient_id] || {};
    assignment = { name: r.name ?? "?", username: r.username ?? null, color: mine.color, letter: mine.letter };
  }
  return {
    chat_title: game.chat_title,
    status: game.status,
    organizer_name: game.organizer_name,
    is_organizer: game.organizer_id === uid,
    joined: uid in game.participants,
    min_participants: MIN_PARTICIPANTS,
    participants: people.map((p) => ({
      id: p.id, name: p.name, username: p.username ?? null,
      is_me: p.id === uid, drawn: p.id in game.assignments,
    })),
    drawn_count: Object.keys(game.assignments).length,
    assignment,
  };
}

// В startapp можно только A-Z a-z 0-9 _ - (до 64 символов): "m1001234567890_токен"
export function startParam(chatId, token) {
  const s = String(chatId);
  return (s.startsWith("-") ? "m" + s.slice(1) : s) + "_" + token;
}

export function parseStartParam(param) {
  const m = /^(m?)(\d{1,20})_([A-Za-z0-9_-]{6,40})$/.exec(param || "");
  if (!m) return null;
  return { chatId: (m[1] ? "-" : "") + m[2], token: m[3] };
}
