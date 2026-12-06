#!/usr/bin/env python3
"""Chromium-регрессия: корзина архива удаляет смены, а не запирает их замком.

Жалоба №96 (07.12.2026): «В архиве в корзине вместо того, чтобы удалить смены,
появился замочек. Смены не удалить из корзины». Проверяем на настоящей
странице канала (393×852): у записи с историей ревизий есть кнопка удаления,
если выдано право archive_delete, и замок с причиной, если права нет.

Запуск: python3 tests/global/archive-trash-browser.py [index-working-test.html]
"""
import http.server
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = sys.argv[1] if len(sys.argv) > 1 else "index-working-test.html"

# Запись корзины ровно в той форме, которую отдаёт сервер для серии:
# archiveId не пустой, shift — последняя финализированная ревизия.
RENDER = """(allowed) => {
  window.__probePermission = allowed;
  window.hasPermission = () => window.__probePermission;
  state.trash = [{id: 'archive_probe', revision: 1, archiveId: 'archive_probe',
    shift: {objectId: 'object_probe', objectName: 'Тестовый объект', date: '27.11.2026'}}];
  // Корзина живёт на вкладке «Архив»; показываем её так, как это делает
  // приложение после загрузки прав (data-perms-ready) и открытия раздела,
  // чтобы размеры кнопки измерялись на настоящей вёрстке, а не в скрытом узле.
  document.body.dataset.permsReady = '1';
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  const tab = document.getElementById('tab-archive');
  tab.classList.add('active');
  tab.parentElement.style.display = 'block';
  renderTrash();
  const box = document.getElementById('trashContainer');
  return {
    html: box.innerHTML,
    buttons: box.querySelectorAll('button.btn-del').length,
    locks: box.querySelectorAll('.trash-lock').length,
    clickable: [...box.querySelectorAll('button.btn-del')]
      .map(el => ({w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height})),
  };
}"""


def main():
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(ROOT), **kw)

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    problems = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--no-sandbox"])
            page = browser.new_page(viewport={"width": 393, "height": 852})
            page.on("pageerror", lambda e: problems.append(f"ошибка страницы: {e}"))
            page.goto(f"http://127.0.0.1:{port}/{PAGE}", wait_until="load")
            page.wait_for_function("() => typeof renderTrash === 'function' && typeof state === 'object'",
                                   timeout=20000)

            allowed = page.evaluate(RENDER, True)
            if allowed["buttons"] != 1:
                problems.append("по праву archive_delete нет кнопки удаления у смены с историей")
            if allowed["locks"] != 0:
                problems.append("по праву archive_delete у смены с историей остался замок")
            if "purgeFromTrash('archive_probe')" not in allowed["html"]:
                problems.append("кнопка не вызывает удаление из корзины")
            for size in allowed["clickable"]:
                if size["w"] < 24 or size["h"] < 24:
                    problems.append(f"кнопка удаления меньше 24×24: {size}")

            denied = page.evaluate(RENDER, False)
            if denied["buttons"] != 0:
                problems.append("без права archive_delete кнопка удаления всё равно есть")
            if denied["locks"] != 1:
                problems.append("без права archive_delete нет замка с причиной")
            if "право удаления архива" not in denied["html"]:
                problems.append("замок не объясняет причину отказа")

            page.screenshot(path="/tmp/opencode/shots/archive-trash-1.17.98.png", full_page=True)
            browser.close()
    finally:
        server.shutdown()

    if problems:
        for problem in problems:
            print(f"[ОШИБКА] {problem}")
        return 1
    print("[OK] корзина архива: смена с историей удаляется по праву, без права — замок с причиной")
    return 0


if __name__ == "__main__":
    sys.exit(main())
