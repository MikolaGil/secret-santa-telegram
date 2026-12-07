import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { COLORS, LETTERS, NUMBER_MAX, allDrawn, computeFinal, drawFor, ensureNumbers, parseStartParam, startParam } from "../src/logic.js";
import { validateInitData } from "../src/telegram.js";

function simulate(n) {
  const game = { participants: {}, assignments: {} };
  for (let i = 0; i < n; i++) game.participants[i] = { id: String(i), joined_at: i };
  const order = Object.keys(game.participants).sort(() => Math.random() - 0.5);
  for (const uid of order) drawFor(game, uid);
  return game;
}

test("жеребьёвка: никто не дарит себе, у каждого ровно один Санта", () => {
  for (let n = 2; n <= 30; n++) {
    for (let run = 0; run < 1000; run++) {
      const g = simulate(n);
      const recipients = Object.values(g.assignments).map((a) => a.recipient_id).sort();
      assert.deepEqual(recipients, Object.keys(g.participants).sort());
      for (const [santa, a] of Object.entries(g.assignments)) assert.notEqual(santa, a.recipient_id);
    }
  }
});

test("у каждого Санты число 1..100, итог считается из суммы", () => {
  const g = simulate(7);
  const nums = Object.values(g.assignments).map((a) => a.number);
  assert.ok(nums.every((n) => Number.isInteger(n) && n >= 1 && n <= NUMBER_MAX));
  assert.ok(allDrawn(g));
  const f = computeFinal(g);
  assert.equal(f.sum, nums.reduce((a, b) => a + b, 0));
  assert.equal(f.color, COLORS[f.sum % COLORS.length]);
  assert.equal(f.letter, LETTERS[f.sum % LETTERS.length]);
  assert.equal(f.numbers.length, 7);
});

test("итог: все цвета и буквы достижимы", () => {
  const colors = new Set(), letters = new Set();
  for (let i = 0; i < 3000; i++) { const f = computeFinal(simulate(4)); colors.add(f.color.name); letters.add(f.letter); }
  assert.equal(colors.size, COLORS.length);
  assert.equal(letters.size, LETTERS.length);
});

test("старая игра без чисел получает их", () => {
  const g = simulate(3);
  for (const a of Object.values(g.assignments)) delete a.number;
  assert.equal(ensureNumbers(g), true);
  assert.ok(Object.values(g.assignments).every((a) => Number.isInteger(a.number)));
  assert.equal(ensureNumbers(g), false);
});

test("startapp-параметр туда и обратно", () => {
  assert.deepEqual(parseStartParam(startParam(-1001234567890, "Ab_c-12xyZ")), { chatId: "-1001234567890", token: "Ab_c-12xyZ" });
  assert.deepEqual(parseStartParam(startParam("-42", "tok_en1")), { chatId: "-42", token: "tok_en1" });
  assert.equal(parseStartParam("../../etc"), null);
});

test("подпись initData проверяется", async () => {
  const token = "123:TEST";
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAA", start_param: "m42_token1",
    user: JSON.stringify({ id: 42, first_name: "Аня" }),
  };
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(dcs).digest("hex");
  const good = new URLSearchParams({ ...fields, hash }).toString();

  const ok = await validateInitData(good, token);
  assert.equal(ok.user.first_name, "Аня");
  assert.equal(ok.startParam, "m42_token1");
  assert.equal(await validateInitData(good.replace("token1", "token2"), token), null);
  assert.equal(await validateInitData(good, "999:OTHER"), null);
});
