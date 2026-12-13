#!/usr/bin/env python3
"""Звук и музыка мини-игр: играет по-настоящему, гасится выключателями.

Замечание владельца 06.12.2026: в игре нужна музыка и звуки «как в Mario».
Проверяем на собранной странице канала, Chromium 393×852:

1) на экране игр есть ползунки громкости музыки и звуков и два выключателя;
2) ползунок музыки меняет громкость и запоминается;
3) после нажатия «Играть» действительно звучат ноты, а дорожка уровня — играет;
4) кнопка музыки на игровой панели гасит дорожку и возвращает её;
5) выход из уровня оставляет музыку меню, закрытие окна — тишина;
6) ни одной ошибки страницы.
"""
import http.server
import json
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

# Считаем созданные осцилляторы: это и есть сыгранные ноты.
SPY = """
window.__osc = 0;
(function () {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) { window.__noAudio = true; return; }
  const make = Ctor.prototype.createOscillator;
  Ctor.prototype.createOscillator = function () {
    const o = make.call(this);
    const start = o.start.bind(o);
    o.start = function () { window.__osc++; return start.apply(o, arguments); };
    return o;
  };
})();
"""

SETUP = """async () => {
  hasPermission = () => true; hasTabAccess = () => true; permissionsLoaded = true;
  currentUserRole = 'admin'; currentUserStatus = 'active'; currentUid = 'debug_admin';
  document.body.setAttribute('data-perms-ready', '1');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.shift = { id: 'shift-1', objectId: 'site-1', isActive: true, closing: false };
  window.__gameEconomy = { snapshot: () => ({ enabled: true, ready: true, records: [],
    adjustments: [], earned: 0 }) };
  appConfig = appConfig || {};
  appConfig.testReviewFlags = Object.assign({}, appConfig.testReviewFlags,
    { game_mode: true, arcade_enabled: true, arcade_mario: true,
      arcade_dino: true, arcade_slot: true, game_sound: true });
  document.getElementById('mainHeader').style.display = 'block';
  window.__gameConfigChanged && window.__gameConfigChanged();
  // Пункт 19 плана: модули игр грузятся по нажатию 🎮. Проверка звука —
  // проверка игр, поэтому она сама поднимает группу, как это делает человек.
  if (window.__wtLazy) await window.__wtLazy.load('games');
  window.__wtArcadeSync && window.__wtArcadeSync();
  return !!(window.RoadArcadeSound && window.RoadArcade);
}"""

STATE = "() => window.RoadArcadeSound ? window.RoadArcadeSound.state() : null"
PREF = """() => {
  // Ключ настроек тот же, что строит страница: с проектом, рабочим
  // пространством и аккаунтом.
  const key = ['samosval-working-test-arcade-prefs-v1',
    firebaseConfig.projectId, WORKSPACE_ID, currentUid].join(':');
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) : null;
}"""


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
        browser = play.chromium.launch(headless=True, chromium_sandbox=False,
                                       args=['--autoplay-policy=no-user-gesture-required'])
        context = browser.new_context(viewport={'width': 393, 'height': 852},
                                      device_scale_factor=3, service_workers='block',
                                      is_mobile=True, has_touch=True)
        page = context.new_page()
        page.add_init_script(SPY)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e).split('\n')[0]))
        page.goto(f'http://127.0.0.1:{server.server_port}/index-working-test.html',
                  wait_until='domcontentloaded')
        page.wait_for_timeout(1800)
        if not page.evaluate(SETUP):
            failures.append('звуковой движок не загрузился на странице')
        page.wait_for_timeout(300)

        entry = page.locator('#arcade-entry')
        entry.click()
        page.wait_for_timeout(600)
        if page.locator('#arcade-dialog').is_visible() is not True:
            failures.append('окно игр не открылось')
        page.screenshot(path=str(SHOTS / 'arcade-sound-home.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 500})

        # 1. Ползунки и выключатели на месте.
        for sel, what in (('#arcade-vol-music', 'ползунок музыки'),
                          ('#arcade-vol-sfx', 'ползунок звуков'),
                          ('#arcade-sound-toggle', 'выключатель звуков'),
                          ('#arcade-music-toggle', 'выключатель музыки')):
            if not page.locator(sel).is_visible():
                failures.append(f'на экране игр нет: {what}')
        sliders = page.evaluate("""() => ({
          music: document.querySelector('#arcade-vol-music')?.value,
          sfx: document.querySelector('#arcade-vol-sfx')?.value,
          sound: document.querySelector('#arcade-sound-toggle')?.getAttribute('aria-pressed'),
          musicOn: document.querySelector('#arcade-music-toggle')?.getAttribute('aria-pressed')
        })""")
        print('ползунки:', json.dumps(sliders, ensure_ascii=False))
        if sliders['music'] != '50' or sliders['sfx'] != '80':
            failures.append('ползунки не показывают сохранённые громкости: ' + repr(sliders))
        if sliders['sound'] != 'true' or sliders['musicOn'] != 'true':
            failures.append('выключатели не включены по умолчанию: ' + repr(sliders))

        # 2. Ползунок музыки меняет громкость и запоминается.
        page.locator('#arcade-vol-music').fill('20')
        page.wait_for_timeout(200)
        state = page.evaluate(STATE)
        pref = page.evaluate(PREF)
        print('громкость после ползунка:', json.dumps(state, ensure_ascii=False))
        if round(state['musicVol'], 3) != 0.2:
            failures.append('ползунок не изменил громкость музыки: ' + repr(state))
        if not pref or round(pref.get('musicVol', -1), 3) != 0.2:
            failures.append('громкость музыки не сохранилась: ' + repr(pref))

        # 3. Запускаем уровень: ноты должны пойти, дорожка — заиграть.
        page.locator('[data-launch="mario"]').click()
        page.wait_for_timeout(500)
        page.locator('#mario-start').click()
        page.wait_for_timeout(1200)
        state = page.evaluate(STATE)
        notes = page.evaluate('() => window.__osc')
        print('после старта уровня:', json.dumps(state, ensure_ascii=False), 'нот:', notes)
        if not state or state.get('track') != 'overworld':
            failures.append('дорожка уровня не заиграла: ' + repr(state))
        page.screenshot(path=str(SHOTS / 'arcade-sound-game.png'),
                        clip={'x': 0, 'y': 0, 'width': 393, 'height': 852})
        if notes < 4:
            failures.append('ноты на старте уровня не сыграли: ' + str(notes))

        # 4. Кнопка музыки на игровой панели гасит дорожку.
        page.wait_for_timeout(300)
        page.locator('#mario-music').click()
        page.wait_for_timeout(500)
        state = page.evaluate(STATE)
        if state.get('music') is not False or state.get('track'):
            failures.append('кнопка музыки не выключила дорожку: ' + repr(state))
        page.locator('#mario-music').click()
        page.wait_for_timeout(700)
        state = page.evaluate(STATE)
        if state.get('music') is not True or state.get('track') != 'overworld':
            failures.append('кнопка музыки не вернула дорожку: ' + repr(state))

        # 5. Выход на экран игр — музыка меню; закрытие окна — тишина.
        page.locator('#arcade-dialog [data-view="home"]').click()
        page.wait_for_timeout(700)
        state = page.evaluate(STATE)
        print('после выхода из уровня:', json.dumps(state, ensure_ascii=False))
        if state.get('track') != 'menu':
            failures.append('на экране игр нет музыки меню: ' + repr(state))
        page.evaluate("() => document.querySelector('#arcade-dialog button.arcade-close')?.click()")
        page.wait_for_timeout(500)
        state = page.evaluate(STATE)
        if state.get('track'):
            failures.append('после закрытия окна музыка не затихла: ' + repr(state))

        if errors:
            failures.append('ошибки страницы: ' + '; '.join(errors[:3]))
        browser.close()
    server.shutdown()

    if failures:
        print('\nПРОВЕРКА НЕ ПРОЙДЕНА:')
        for f in failures:
            print(' -', f)
        raise SystemExit(1)
    print('\nЗВУК И МУЗЫКА: проверка пройдена')


if __name__ == '__main__':
    main()
