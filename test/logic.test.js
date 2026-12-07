import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { COLORS, LETTERS, drawFor, parseStartParam, startParam } from "../src/logic.js";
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

test("цвета и буквы не повторяются, пока не кончатся", () => {
  const g = simulate(13);
  const a = Object.values(g.assignments);
  assert.equal(new Set(a.map((x) => x.color.name)).size, COLORS.length);
  assert.equal(new Set(a.map((x) => x.letter)).size, 13);
  assert.ok(a.every((x) => LETTERS.includes(x.letter)));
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
