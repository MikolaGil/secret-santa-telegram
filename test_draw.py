"""Проверка жеребьёвки: python test_draw.py"""
import random
import time

import server


def simulate(n):
    game = {"participants": {str(i): {"id": str(i), "joined_at": i} for i in range(n)},
            "assignments": {}}
    order = list(game["participants"])
    random.shuffle(order)
    for uid in order:
        server.draw_for(game, uid)
    a = game["assignments"]
    assert len(a) == n
    recipients = [x["recipient_id"] for x in a.values()]
    assert sorted(recipients) == sorted(game["participants"]), "у кого-то два Санты или ни одного"
    assert all(s != x["recipient_id"] for s, x in a.items()), "кто-то дарит сам себе"
    return a


t = time.time()
runs = 0
for n in range(2, 31):
    for _ in range(2000):
        simulate(n)
        runs += 1
a = simulate(10)
print(f"OK: {runs} игр без ошибок за {time.time() - t:.1f} c")
print("Пример цветов/букв на 10 человек:",
      [(x["color"]["name"], x["letter"]) for x in a.values()])
