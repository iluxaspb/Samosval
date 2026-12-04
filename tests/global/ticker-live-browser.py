#!/usr/bin/env python3
"""Жалоба №44 (04.12.2026): полоса «Последнее действие» не обновляется.

Владелец: «Бывает, зависает одно уведомление. Анимация дёргается. При погрузке,
при приехал, при забрал ТТН не меняется ничего».

Проверяем на собранной странице, без настоящего сервера:
1. событие линии (`kinds.line`) перечитывает и список уведомлений — раньше
   полоса ждала страховочную минуту;
2. локальная запись очереди, заменённая серверной копией с тем же текстом, не
   запускает второй слайд — это и было «дёрганье»;
3. новое действие действительно меняет текст полосы.

Chromium 393×852. Сеть подменена.
"""
import http.server
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SHOTS = Path('/tmp/opencode/shots')

SETUP = """() => {
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  return true;
}"""

# Линия и уведомления — заглушки: проверяем решение клиента, а не сеть.
TICKER = """async () => {
  const out = {};
  const calls = [];
  // 1. Событие линии обязано перечитать уведомления.
  nasRefreshLine = () => { calls.push('line'); return Promise.resolve(); };
  refreshNasAuxiliary = () => { calls.push('aux'); return Promise.resolve(); };
  nasLegacyLineReadAllowed = () => true;
  nasRuntimeClient = {uid: 'debug_uid'};
  currentUserStatus = 'active';
  nasFeedApply({kinds: {line: true}});
  await new Promise(resolve => setTimeout(resolve, 30));
  out.lineRefresh = calls.slice();

  // 2. Полоса: локальная запись и серверная копия с тем же текстом.
  state.shift = {id: 'shift_a', objectName: 'Объект А'};
  confirmedLoadIds = new Set();
  state.logs = [];
  const base = {type: 'arrive', shiftId: 'shift_a', timestamp: Date.now(), html: '🚛 Приехал · КАМАЗ А123', userName: 'A'};
  state.notifications = [{...base, id: 'op_1'}];
  renderStatusTicker();
  out.firstNodes = document.querySelectorAll('#statusTicker .ticker-left').length;
  const firstText = document.querySelector('#statusTicker .ticker-left.active').textContent.trim();
  // Серверная копия: другой id, тот же текст.
  state.notifications = [{...base, id: 'nas_1'}];
  renderStatusTicker();
  out.sameTextNodes = document.querySelectorAll('#statusTicker .ticker-left').length;
  out.sameText = document.querySelector('#statusTicker .ticker-left.active').textContent.trim() === firstText;

  // 3. Новое действие меняет текст полосы.
  state.notifications = [{id: 'nas_2', type: 'ttn', shiftId: 'shift_a',
    timestamp: Date.now() + 1000, html: '📄 Забрал ТТН · КАМАЗ А123', userName: 'A'}, ...state.notifications];
  renderStatusTicker();
  await new Promise(resolve => setTimeout(resolve, 900));
  out.changedText = document.querySelector('#statusTicker .ticker-left.active').textContent.trim();
  out.activeNodes = document.querySelectorAll('#statusTicker .ticker-left.active').length;
  return out;
}"""


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT), **kwargs)

        def do_GET(self):
            if self.path in ('/', '/index.html'):
                self.path = '/index-working-test.html'
            return super().do_GET()

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'
    SHOTS.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, chromium_sandbox=False)
        context = browser.new_context(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
        page = context.new_page()
        errors = []
        failed = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('requestfailed', lambda r: failed.append(r.url) if r.url.startswith(origin) else None)
        page.route('**/*', lambda route, request: route.continue_() if request.url.startswith(origin)
                   else route.abort())

        page.goto(origin + '/', wait_until='load')
        page.evaluate(SETUP)
        # Стартовые таймеры полосы (300/1000/3500 мс) должны отработать заранее.
        page.wait_for_timeout(4000)

        result = page.evaluate(TICKER)
        assert result['lineRefresh'] == ['line', 'aux'], result['lineRefresh']
        print('OK   №44: событие линии перечитывает уведомления полосы')
        assert result['firstNodes'] == 1, result['firstNodes']
        assert result['sameText'] is True, 'текст полосы изменился сам по себе'
        assert result['sameTextNodes'] == 1, ('замена локальной записи серверной '
                                              'запустила второй слайд: %s' % result['sameTextNodes'])
        print('OK   №44: серверная копия того же действия не дёргает анимацию')
        assert 'Забрал ТТН' in result['changedText'], result['changedText']
        assert result['activeNodes'] == 1, result['activeNodes']
        print('OK   №44: новое действие (ТТН) меняет текст полосы')

        assert not errors, 'pageerror: %s' % errors
        assert not failed, 'незагруженные файлы страницы: %s' % failed
        print('OK   runtime: ошибок страницы и неудачных запросов нет')
        browser.close()

    print('ИТОГ: OK — полоса «Последнее действие» обновляется и не дёргается')


if __name__ == '__main__':
    main()
