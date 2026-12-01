#!/usr/bin/env python3
"""Кошелёк прибавляет монеты по одной, а не прыгает к итогу.

Замечание владельца 01.12.2026: «10 монеток бежит туда, в копилку, и пускай
по 1 монетке прибавляется: дзынь-дзынь-дзынь — один, два, три, четыре, пять.
Монетка упала в копилку — прибавилось, упала — прибавилось».

Проверяем на собранной странице канала (не на копии кода), Chromium 393×852:
награда за погрузку 10 монеток → число в кошельке проходит 10 000 → 10 001 →
… → 10 010 ровно по одной, промежуточные значения видны, а не проскакивают.
Второй случай: награда 1 монетка → ровно +1.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

SETUP = """() => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  // Игровой режим включён, звук выключен (в headless его всё равно нет),
  // снимок игр готов: кошелёк показывает настоящее число, а не «…».
  nasGameReady = true;
  nasGameSnapshot = { records: [], adjustments: [],
                      head: { gameRound: 0, bank: 0, actors: {} },
                      players: { debug_admin: { uid: 'debug_admin', net: 0 } } };
  appConfig = appConfig || {};
  appConfig.testReviewFlags = Object.assign({}, appConfig.testReviewFlags,
    { game_mode: true, game_sound: false, game_effects: true });
  document.getElementById('mainHeader').style.display = 'block';
  window.__gameConfigChanged && window.__gameConfigChanged();
  return true;
}"""

# Общая подготовка: видимый кошелёк и кнопка погрузки на карточке самосвала.
PREPARE = """() => {
  const wallet = document.getElementById('game-wallet');
  wallet.hidden = false;
  wallet.style.cssText = 'position:fixed;right:8px;top:8px;width:96px;height:40px;z-index:9999';
  let card = document.querySelector('.truck-card[data-truck-id="t1"]');
  if (!card) {
    card = document.createElement('div');
    card.className = 'truck-card'; card.dataset.truckId = 't1';
    card.style.cssText = 'position:fixed;left:10px;top:300px;width:200px;height:120px';
    const button = document.createElement('button');
    button.className = 'btn-quick';
    button.style.cssText = 'position:absolute;left:10px;top:10px;width:90px;height:44px';
    const icon = document.createElement('span');
    icon.className = 'game-button-coin'; icon.textContent = '🪙';
    button.appendChild(icon); card.appendChild(button); document.body.appendChild(card);
  }
  return wallet.textContent;
}"""

# Награда за погрузку и проба: собираем все значения кошелька во время полёта.
TICK = """async (reward) => {
  appConfig.gameRewardSchedule = [{ effectiveAt: Date.now() - 60000, load: reward, arrive: 2, ttn: 0 }];
  const wallet = document.getElementById('game-wallet');
  const out = { reward, before: wallet.textContent, samples: [] };
  const seen = [];
  const timer = setInterval(() => {
    const text = wallet.textContent;
    if (!seen.length || seen[seen.length - 1] !== text) seen.push(text);
  }, 40);
  window.__gameCoinQueued({ type: 'load', truckId: 't1', createdAt: Date.now() });
  await new Promise(resolve => setTimeout(resolve, 2600));
  clearInterval(timer);
  out.samples = seen;
  out.after = wallet.textContent;
  return out;
}"""


def numbers(samples):
    """Числа из «🪙 10 001» в порядке появления."""
    values = []
    for text in samples:
        digits = ''.join(ch for ch in text if ch.isdigit())
        if digits:
            values.append(int(digits))
    return values


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, *a):
        pass


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failures = []
    with sync_playwright() as play:
        browser = play.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      device_scale_factor=3, service_workers='block')
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e).split('\n')[0]))
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1500)
        page.evaluate(SETUP)
        page.wait_for_timeout(300)

        before = page.evaluate(PREPARE)
        print('кошелёк до:', before)

        ten = page.evaluate(TICK, 10)
        print('награда 10:', json.dumps(ten, ensure_ascii=False))
        page.screenshot(path=str(SHOTS / 'coin-tick.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 420})

        one = page.evaluate(TICK, 1)
        print('награда 1:', json.dumps(one, ensure_ascii=False))

        start = numbers([before])[0] if numbers([before]) else None
        ten_values = numbers(ten['samples'])
        if start is None:
            failures.append('кошелёк до нажатия показывал не число: ' + repr(before))
        elif not ten_values or ten_values[0] != start:
            failures.append('кошелёк стартовал не с текущего числа: ' + repr(ten_values[:3]))
        else:
            steps = [b - a for a, b in zip(ten_values, ten_values[1:])]
            if any(step != 1 for step in steps):
                failures.append('прибавка шла не по одной монетке: ' + repr(steps))
            if len(ten_values) < 8:
                failures.append('промежуточных чисел не видно — число прыгает к итогу: '
                                + repr(ten_values))
            if ten_values[-1] != start + 10:
                failures.append('за 10 монеток кошелёк прибавил не 10: '
                                + repr([start, ten_values[-1]]))

        one_values = numbers(one['samples'])
        if len(one_values) < 2 or one_values[-1] - one_values[0] != 1:
            failures.append('одна монетка должна прибавить ровно 1: ' + repr(one_values))

        if errors:
            failures.append('ошибки страницы: ' + repr(errors[:2]))
        browser.close()
    server.shutdown()

    print('снимок:', SHOTS / 'coin-tick.png')
    print('ИТОГ:', 'OK' if not failures else 'ОШИБКИ')
    for failure in failures:
        print(' -', failure)
    raise SystemExit(1 if failures else 0)


if __name__ == '__main__':
    main()
