#!/usr/bin/env python3
"""Аудит 106, пункт 49 (группа «отказ сохранения»): видимый отказ PNG и повтор.

Проверяется НАСТОЯЩАЯ собранная страница тестовой линии
(`index-working-test.html` со своей сборкой `working-test/build/<id>/`).
Подменяется только граница оболочки — `window.SamosvalShell.saveFile`,
единственный мост, через который APK сохраняет файл на телефон. Остальной
код приложения исполняется штатный: `saveBlobFile`, чтение ответа оболочки,
`showToastEl`, настоящая отрисовка PNG через html2pdf.

Что доказывается:
  * до нажатия в разметке лежит статический текст «Сохранено», но он скрыт
    (opacity 0, без класса show) и НЕ считается сообщением человеку;
  * при отказе оболочки (код `no-space`) человек видит видимое сообщение об
    ошибке с понятной причиной, а «PNG готов» / «Сохранено» не появляется —
    ложного успеха нет; ссылка-скачивание в APK-режиме не создаётся;
  * повтор — это НАСТОЯЩЕЕ нажатие той же кнопки PNG, как у человека, а не
    вызов внутренней функции сохранения из теста. Оболочка теперь отвечает
    `{"ok":true,...}`: ровно один новый вызов моста, одно видимое сообщение об
    успехе, ни одной лишней команды и ни одной ссылки-скачивания;
  * в оболочку действительно уходят байты PNG (`image/png`, base64 с
    сигнатурой PNG), а не пустой файл;
  * 0 ошибок страницы, 0 ошибок консоли, 0 обращений за пределы своего
    loopback-origin, 0 неудачных локальных ответов.

Отрицательный контроль — отдельный режим `--negative <файл>`: тот же сценарий
на той же сборке, в которой в памяти подменён только модуль сохранения на
ПРЕЖНЮЮ реализацию (локальная копия исходника до правки, git 3171abec). Тогда
отказ оболочки обязан показаться как «✅ Сохранено» и «✅ PNG готов» — проверка
обязана покраснеть. Но RED засчитывается только тогда, когда прогон цел:
ровно один валидный PNG ушёл в оболочку, при отказе человек увидел видимый
ложный успех, повтор настоящей кнопкой прошёл и показал успех, а из проблем
есть только сам ложный успех и прямо сопутствующие ему NOT_ERROR и NO_REASON.
Ошибка страницы, чужой запрос, отсутствие вызова моста, невидимый тост,
ссылка-скачивание или неизвестный код — это сломанный прогон, а не RED.

Изоляция (qa-launch.md):
  * fail-closed ДО всего остального: если в окружении задана любая из переменных
    DISPLAY, WAYLAND_DISPLAY, XAUTHORITY (даже пустым значением) — отказ с
    кодом 2, окна и :99 не используются никогда;
  * только `headless=True` с ЯВНО включённой песочницей (`chromium_sandbox=True`);
    локально отрисовка на видеокарте Radeon 890M через `gpu_browser.launch`
    (программный рендерер — отказ ДО навигации). На hosted Actions
    (`GITHUB_ACTIONS=true` и `RUNNER_ENVIRONMENT=github-hosted`) конкретная
    видеокарта не требуется: Vulkan не навязывается, выбранная раннером графика
    печатается в журнал и попадает в result.json, программная — не маскируется;
  * свой HTTP только на точном loopback-origin `http://127.0.0.1:<порт>`;
    остальные адреса блокируются ДО навигации и учитываются;
  * `/api` и `/version.json` закрыты политикой даже на своём origin: страница не
    должна ни ходить на сервер приложения, ни читать номер опубликованной
    сборки из тестового каталога. Блокировка ставится ДО навигации, каждая
    попытка попадает в журнал запросов и в result.json. Обращение к `/api` —
    провал (сервер в этой проверке не участвует); обращение к `/version.json`
    фиксируется отдельно: это штатный зонд обновления, который здесь намеренно
    отрезан, и он не должен влиять на сохранение;
  * service workers заблокированы, окна не открываются;
  * ранний отказ (окружение, поставка, видеокарта, песочница) всегда пишет
    НОВЫЙ `result.json` с причиной и кодом 2, а не молчит. Явный `--out`
    создаётся только заново: если такой каталог уже существует (в том числе
    файл), либо в самом пути вывода или любом его компоненте есть ссылка
    (включая битую), проверка отказывает с кодом 2 до браузера, в занятый
    или указанный путь ничего не пишет, а отчёт об отказе кладёт в свежий
    уникальный каталог. Путь вывода не раскрывается через `resolve()`:
    проверяются компоненты через `lstat`, поэтому ссылка не обходится.
    Так прежние артефакты никогда не перезаписываются.

Данные стенда — только вымышленные и локальные: 2 машины и 2 рейса
(предел сценария 30 машин × 20 рейсов на линию).

Запуск (файл `tests/global/save-failure-browser.py`; по умолчанию корень — сам
репозиторий, то есть сборка, на которую ссылается index-working-test.html):
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY PYTHONDONTWRITEBYTECODE=1 \\
    python3 -B tests/global/save-failure-browser.py
Проверенный локальный кандидат (каталог поставки с манифестом):
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY PYTHONDONTWRITEBYTECODE=1 \\
    python3 -B tests/global/save-failure-browser.py --root <каталог сборки>
Отрицательный контроль (ожидается RED, код возврата 0 = дефект пойман):
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY PYTHONDONTWRITEBYTECODE=1 \\
    python3 -B tests/global/save-failure-browser.py --root <кандидат> \\
    --negative <локальная старая копия 08-png-export.js>

Коды возврата: 0 — GREEN прошёл (или RED воспроизведён в `--negative`);
1 — проверка провалилась; 2 — отказ до сценария (окружение/видеокарта/
песочница/поставка); 3 — `--negative` не покраснел, проверка не ловит прежний
дефект.

Безопасная диагностика отказа (как у шага обрыва обновления)
------------------------------------------------------------
Когда логи и артефакты упавшего шага недоступны, на hosted Actions печатается
ровно одна аннотация GitHub — и только при ненулевом коде возврата:

    ::error::save-failure: phase=<...> code=<n> stage=<...> reason=<...>
    reasons=<n> problems=<n> pageErrors=<n> consoleErrors=<n> blocked=<n>
    local=<n> exc=<...> line=<n>

Все значения берутся только из закрытых списков и целых счётчиков. Ни строк
страницы, ни адресов, ни путей, ни переменных окружения, ни текстов исключений,
ни токенов, ни сырых данных в аннотации нет: незнакомое значение заменяется
токеном `unknown`/`other`, счётчик — нулём. `exc` — тип исключения сценария по
закрытому списку, `line` — номер строки этого файла, где исключение возникло
(0 — не установлен). `stage` — этап ПЕРВОГО отказа: позднейшие сверка политики
и подсчёт итога его не затирают. Диагностика не меняет код возврата, result.json
и условия проверки: она только печатает строку. Локально аннотаций нет.
"""
import argparse
import http.server
import json
import os
import re
import stat
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from urllib.parse import urlsplit

# Корень — текущий репозиторий по расположению теста (tests/global/...).
ROOT = Path(__file__).resolve().parents[2]
PAGE = '/index-working-test.html'
OUT_ROOT = Path('/tmp/opencode/shots')

# Окна запрещены: любая заданная переменная — отказ до запуска. Проверяется
# наличие имени в окружении, а не значение: пустой DISPLAY тоже не годится.
FORBIDDEN_ENV = ('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY')

# Адреса, закрытые политикой даже на своём origin. Порядок и точные пути
# печатаются в журнал и result.json.
DENY_PATHS = ('/api', '/version.json')

# В отрицательном контроле засчитывается только ложный успех и ровно две
# проблемы, которые прямо его сопровождают: тост успеха не помечен ошибкой
# (NOT_ERROR) и не содержит причины отказа (NO_REASON). Любая другая проблема —
# ошибка страницы, чужой запрос, отсутствие вызова моста, невидимый тост,
# ссылка-скачивание и т. п. — означает сломанный прогон, а не пойманный дефект.
NEGATIVE_ALLOWED = ('FALSE_SUCCESS', 'NOT_ERROR', 'NO_REASON')

# Закрытые словари безопасной диагностики отказа для hosted Actions. Значения
# вне этих списков в аннотацию не попадают: неизвестное заменяется токеном.
DIAG_PHASES = ('refused', 'scenario', 'checks', 'negative', 'ok', 'unknown')
DIAG_STAGES = ('output', 'environment', 'delivery', 'runtime', 'graphics',
               'sandbox', 'page', 'export', 'report-tab', 'png-button',
               'refusal', 'retry', 'policy', 'verdict', 'unknown')
DIAG_EXC = ('none', 'timeout', 'os', 'value', 'json', 'key', 'index', 'type',
            'attribute', 'runtime', 'memory', 'unicode', 'error', 'other',
            'unknown')
DIAG_EXC_NAMES = {
    'TimeoutError': 'timeout', 'PlaywrightTimeoutError': 'timeout',
    'OSError': 'os', 'IOError': 'os', 'FileNotFoundError': 'os',
    'FileExistsError': 'os', 'PermissionError': 'os', 'IsADirectoryError': 'os',
    'NotADirectoryError': 'os', 'ConnectionError': 'os',
    'ConnectionResetError': 'os', 'BrokenPipeError': 'os',
    'BlockingIOError': 'os', 'InterruptedError': 'os',
    'ChildProcessError': 'os', 'ProcessLookupError': 'os',
    'ValueError': 'value', 'JSONDecodeError': 'json',
    'UnicodeDecodeError': 'unicode', 'UnicodeEncodeError': 'unicode',
    'UnicodeTranslateError': 'unicode', 'KeyError': 'key',
    'IndexError': 'index', 'TypeError': 'type', 'AttributeError': 'attribute',
    'RuntimeError': 'runtime', 'RecursionError': 'runtime',
    'MemoryError': 'memory', 'Error': 'error',
}
# Разрешённые коды причин: все коды провалов сценария, все коды отказа до
# сценария и служебные токены. Незнакомый код печатается как 'other'.
DIAG_REASONS = (
    'CALLS', 'CONSOLE', 'DENIED_API', 'DENIED_SERVER', 'DOWNLOAD', 'EXPORT',
    'EXTERNAL', 'FALSE_SUCCESS', 'LIMITS', 'LOCAL', 'NO_BRIDGE',
    'NO_BRIDGE_RETRY', 'NO_REASON', 'NO_SUCCESS', 'NOT_ERROR', 'NOT_PNG',
    'NOT_VISIBLE', 'PAGEERROR', 'RETRY_ERROR', 'RETRY_FILE', 'SCENARIO',
    'TOAST_STUCK', 'TOAST_TRAP', 'UI',
    'out-exists', 'out-invalid', 'out-link', 'out-refused',
    'refused', 'negative-failed', 'negative-not-caught', 'none', 'other',
)
# Текущий этап сценария, этап первого отказа и последнее исключение: только для
# аннотации, на результат и код возврата не влияют.
DIAG = {'stage': 'output', 'exc': 'none', 'line': 0, 'failed_stage': None}

# Синтетические данные стенда: предел 30 машин × 20 рейсов на линию.
LIMIT_TRUCKS, LIMIT_LOGS = 30, 20

SOFTWARE_RENDERERS = ('swiftshader', 'llvmpipe', 'softpipe', 'swrast', 'lavapipe')
REQUIRED_RENDERER = ('radv', 'gfx1150')
POSITIVE_SANDBOX_LINE = 'You are adequately sandboxed.'
REQUIRED_SANDBOX = ('PID namespaces', 'Seccomp-BPF sandbox')
NEGATIVE_SANDBOX_HINTS = ('not adequately sandboxed', 'sandbox is disabled',
                          'sandboxing is disabled', 'sandbox is not enabled',
                          'sandbox disabled')

# Границы кусков кода сохранения в модуле: одинаковые у прежней и текущей
# реализации, поэтому подмена в отрицательном контроле точечная.
SAVE_START = '  function blobToBase64('
SAVE_END = '  // === STYLUS ==='
EXPORT_START = '  async function exportCurrentReportPNG('
EXPORT_END = '\n  async function exportArchivePNG('

# Каталог вывода выставляется в main() до любых проверок: ранний отказ обязан
# записать result.json, а не только напечатать строку.
OUT = None

# Единственная подмена: граница оболочки. Ничего, кроме saveFile, мост не
# получает; состояние режима ответа задаётся из сценария.
BRIDGE = """(() => {
  window.SAMOSVAL_SHELL = 'apk';
  window.__saveQA = {mode: 'refuse', calls: [], links: 0};
  window.SamosvalShell = {
    saveFile: (name, base64, mime) => {
      const data = String(base64 || '');
      window.__saveQA.calls.push({
        name: String(name || ''), mime: String(mime || ''),
        length: data.length, head: data.slice(0, 16)
      });
      const mode = window.__saveQA.mode;
      if (mode === 'throw') throw new Error('оболочка упала при записи');
      if (mode === 'ok') return JSON.stringify({ok: true, uri: 'content://qa/1', name: String(name || '')});
      return '{"ok":false,"code":"no-space"}';
    }
  };
  // Наблюдение без подмены: считаем появившиеся ссылки-скачивания.
  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(list => {
      for (const m of list) {
        for (const n of m.addedNodes) {
          if (n && n.tagName === 'A' && n.hasAttribute && n.hasAttribute('download')) {
            window.__saveQA.links += 1;
          }
        }
      }
    }).observe(document.body, {childList: true, subtree: true});
  });
})()"""

FIX = """(() => {
  hasPermission = () => true;
  hasTabAccess = () => true;
  permissionsLoaded = true;
  document.body.setAttribute('data-perms-ready', '1');
  // Классический полный отчёт вместо компактной сводки: так же поступают
  // другие проверки проекта. Кнопки PNG находятся в настоящей вкладке
  // «Отчёт» и в этом режиме видимы; сценарий их не подменяет.
  document.body.classList.remove('summary-viewer-on');
  // Штатно пересчитываем видимость кнопок меню после подмены прав: до этого
  // updateNavUI успел скрыть вкладки по не загруженным правам.
  if (typeof updateNavUI === 'function') updateNavUI();
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.style.display = 'none';
  state.shift = {id: 's', objectId: 'o', objectName: 'Объект QA', startDate: '17.12.2026'};
  state.trucks = [
    {id: 't1', brand: 'Мерседес', number: 'к670хм199', defaultVol: 12, isGAI: false},
    {id: 't2', brand: 'Камаз', number: 'м112ор178', defaultVol: 15, isGAI: false}
  ];
  const now = Date.now();
  state.logs = [
    {id: 'l1', truckId: 't1', volume: 12, timestamp: now - 3600000, shiftId: 's'},
    {id: 'l2', truckId: 't2', volume: 15, timestamp: now - 1800000, shiftId: 's'}
  ];
  state.truckStatus = {
    t1: {onLine: true, shiftId: 's', cycleRevision: 1, ttnRevision: 0},
    t2: {onLine: true, shiftId: 's', cycleRevision: 1, ttnRevision: 0}
  };
  document.querySelectorAll('.container').forEach(x => { x.style.display = 'block'; });
  const nav = document.getElementById('bottomNav');
  if (nav) nav.style.display = 'flex';
  renderLine();
  return true;
})()"""

COUNTS = """() => ({
  trucks: Array.isArray(state.trucks) ? state.trucks.length : -1,
  logs: Array.isArray(state.logs) ? state.logs.length : -1,
  swController: !!(navigator.serviceWorker && navigator.serviceWorker.controller)
})"""

TOAST = """() => {
  const t = document.getElementById('toast');
  if (!t) return {exists: false};
  const cs = getComputedStyle(t);
  const r = t.getBoundingClientRect();
  const shown = t.classList.contains('show');
  return {
    exists: true,
    text: (t.innerText || t.textContent || '').trim(),
    classes: String(t.className || ''),
    opacity: Number(cs.opacity),
    height: Math.round(r.height),
    shown: shown,
    visible: shown && Number(cs.opacity) > 0.5 && r.height > 0
  };
}"""

SAVE_STATE = """() => ({
  calls: (window.__saveQA && window.__saveQA.calls) || [],
  links: (window.__saveQA && window.__saveQA.links) || 0
})"""

# Рендерер WebGL без навигации по сети: рисуем канвас на about:blank.
RENDERER_PROBE = """() => {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl2') || c.getContext('webgl');
  if (!gl) return 'NO-WEBGL';
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'NO-EXTENSION';
}"""

PNG_BUTTON = "button[onclick=\"exportCurrentReportPNG('regular')\"]"
# Реальная вкладка «Отчёт» открывается штатной кнопкой нижнего меню
# («Сводка», onclick="switchTab('report', this)"), а не подменой стилей.
REPORT_NAV = '#nav-report'
TAB_REPORT = """() => {
  const tab = document.getElementById('tab-report');
  if (!tab) return {exists: false};
  const cs = getComputedStyle(tab);
  const r = tab.getBoundingClientRect();
  return {
    exists: true,
    active: tab.classList.contains('active'),
    display: cs.display,
    visible: cs.display !== 'none' && cs.visibility !== 'hidden' && r.height > 0
  };
}"""
PNG_WAIT_MS = 120000

# Ждём вызов оболочки, но не «вслепую»: если приложение само сказало, что PNG
# не получился, ждать дальше незачем — это отдельный, видимый провал.
WAIT_BRIDGE = """(n) => {
  const calls = (window.__saveQA && window.__saveQA.calls) || [];
  if (calls.length >= n) return true;
  const t = document.getElementById('toast');
  if (t && t.classList.contains('show')
      && /Ошибка PNG|Экспорт изображения недоступен/.test(t.innerText || '')) return true;
  return false;
}"""


def forbidden_env(env):
    """Имена запрещённых переменных, которые заданы (даже пустым значением)."""
    return [name for name in FORBIDDEN_ENV if name in env]


def hosted_actions(env):
    """Hosted Actions — ровно два признака: обычный CI/self-hosted GPU не отменяют."""
    return env.get('GITHUB_ACTIONS') == 'true' and env.get('RUNNER_ENVIRONMENT') == 'github-hosted'


def graphics_gate(renderer, hosted):
    """Решение о видеокарте — чистая функция.

    Локально нужен положительный Radeon RADV GFX1150; программный рендерер,
    пустая или неизвестная строка — отказ, а не пропуск. На hosted Actions
    конкретная видеокарта не требуется (она не наша), но выбранный раннером
    программный рендерер не прячется: software=True и строка в журнале.
    """
    text = (renderer or '').strip()
    low = text.lower()
    software = (not low) or any(hint in low for hint in SOFTWARE_RENDERERS)
    if software:
        if hosted:
            return {'ok': True, 'mode': 'hosted', 'software': True,
                    'reason': 'графика раннера, не наша видеокарта: %r' % text}
        return {'ok': False, 'mode': 'local', 'software': True,
                'reason': 'отрисовка не на видеокарте: %r' % text}
    if hosted:
        return {'ok': True, 'mode': 'hosted', 'software': False, 'reason': text}
    missing = [token for token in REQUIRED_RENDERER if token not in low]
    if missing:
        return {'ok': False, 'mode': 'local', 'software': False,
                'reason': 'не Radeon RADV GFX1150 (нет %s): %s'
                          % (', '.join(missing), text)}
    return {'ok': True, 'mode': 'local', 'software': False, 'reason': text}


def same_origin(url, origin):
    """Совпадение схемы, хоста И порта — имя хоста без порта не годится."""
    a, b = urlsplit(url), urlsplit(origin)
    return (a.scheme, a.hostname, a.port) == (b.scheme, b.hostname, b.port)


def denied_path(url):
    """Закрытый политикой путь: '/api', '/api/...' или '/version.json'.

    Относительная запись './version.json' приводится к '/version.json': браузер
    обычно отдаёт уже абсолютный адрес, но отказ не должен зависеть от формы.
    """
    path = urlsplit(url).path or '/'
    if path.startswith('./'):
        path = path[1:]
    elif not path.startswith('/'):
        path = '/' + path
    if path == '/api' or path.startswith('/api/'):
        return '/api'
    if path == '/version.json':
        return '/version.json'
    return None


class OutputRefused(Exception):
    """Явный каталог вывода недопустим: писать в него нельзя."""

    reason_code = 'out-refused'


class OutputExists(OutputRefused):
    """Явный каталог вывода уже занят: писать в него нельзя."""

    reason_code = 'out-exists'


class OutputLink(OutputRefused):
    """В пути вывода есть ссылка (в том числе битая) — путь не раскрываем."""

    reason_code = 'out-link'


class OutputInvalid(OutputRefused):
    """Путь вывода недопустим или не проверяется: компонент не каталог, ошибка."""

    reason_code = 'out-invalid'


def out_path_problem(raw, lstat=os.lstat):
    """Проверить явный путь вывода БЕЗ раскрытия ссылок и БЕЗ записи.

    Возвращает (класс ошибки, текст) либо (None, ''). Компоненты пути идут
    от корня к конечному имени и проверяются через lstat, который ссылку не
    раскрывает: ссылка (включая битую) на любом компоненте — отказ; занятое
    конечное имя (каталог, файл, ссылка) — отказ; не-каталог в родительском
    компоненте — отказ. Отсутствующий хвост пути допустим: его создаст mkdir.
    Файловая система только читается; ссылки для проверки не создаются.
    """
    target = Path(os.path.abspath(str(raw)))
    parts = target.parts
    current = Path(parts[0]) if parts else Path(os.sep)
    for index, part in enumerate(parts[1:], start=1):
        current = current / part
        last = index == len(parts) - 1
        try:
            info = lstat(str(current))
        except FileNotFoundError:
            # Раньше этого компонента пути ничего нет: ни ссылок, ни файлов.
            return None, ''
        except OSError as error:
            return OutputInvalid, 'путь вывода не проверить: %s (%s)' % (current, error)
        mode = info.st_mode
        if stat.S_ISLNK(mode):
            return OutputLink, 'ссылка в пути вывода недопустима: %s' % current
        if last:
            return OutputExists, 'каталог вывода уже существует: %s' % current
        if not stat.S_ISDIR(mode):
            return OutputInvalid, 'компонент пути вывода не каталог: %s' % current
    return None, ''


def prepare_out(raw):
    """Каталог вывода: явный — только новый и без ссылок в пути; иначе новый."""
    if raw:
        problem, message = out_path_problem(raw, lstat=os.lstat)
        if problem is not None:
            raise problem(message)
        out = Path(os.path.abspath(str(raw)))
        try:
            # exist_ok=False: создаётся только новый каталог. Гонка и любой
            # существующий объект (каталог, файл, ссылка) дают FileExistsError,
            # поэтому прежние артефакты не открываются на запись.
            out.mkdir(parents=True, exist_ok=False)
        except FileExistsError as error:
            raise OutputExists('каталог вывода уже существует: %s' % out) from error
        except OSError as error:
            raise OutputInvalid('каталог вывода не создан: %s (%s)' % (out, error)) from error
        return out
    OUT_ROOT.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix='save-failure-', dir=str(OUT_ROOT)))


def open_out(raw):
    """Открыть каталог вывода; занятый/ссылочный явный путь — отказ 2 в свежий."""
    try:
        return prepare_out(raw)
    except OutputRefused as error:
        refuse('%s; нужен новый каталог, прежний не изменён' % error,
               reasonCode=getattr(error, 'reason_code', 'out-refused'))


def refuse(message, **extra):
    """Отказ до сценария: код 2, причина и код в НОВОМ result.json."""
    global OUT
    out = OUT
    if out is None:
        out = prepare_out(None)
        OUT = out
    payload = {'outcome': 'refused', 'code': 2, 'reason': message,
               'denyPaths': list(DENY_PATHS)}
    payload.update(extra)
    (out / 'result.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                     encoding='utf-8')
    print('ОТКАЗ ДО СЦЕНАРИЯ:', message, file=sys.stderr)
    print('Отчёт об отказе:', out / 'result.json', file=sys.stderr)
    # Аннотация для hosted Actions: только закрытый код причины, этап и нулевые
    # счётчики. Текст причины (путь, env, токен) не печатается.
    annotate(hosted_actions(os.environ), 2, 'green', [],
             reason=_token(extra.get('reasonCode'), DIAG_REASONS, 'refused'))
    raise SystemExit(2)


def _token(value, allowed, default='unknown'):
    """Закрытое значение: всё, чего нет в списке, заменяется токеном."""
    return value if isinstance(value, str) and value in allowed else default


def _count(value):
    """Счётчик: только неотрицательное целое, без bool и строк."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def exception_token(error):
    """Тип исключения по ЗАКРЫТОМУ списку. Текст исключения не используется."""
    name = type(error).__name__ if error is not None else ''
    return DIAG_EXC_NAMES.get(name, 'other')


def exception_line(error, path=__file__):
    """Номер строки файла теста, где возникло исключение; 0 — не установлен."""
    try:
        frames = traceback.extract_tb(getattr(error, '__traceback__', None))
    except Exception:  # noqa: BLE001 — диагностика не имеет права падать
        return 0
    for frame in reversed(frames):
        try:
            same = os.path.samefile(frame.filename, path)
        except OSError:
            same = frame.filename == path
        if same:
            return _count(frame.lineno if isinstance(frame.lineno, int) else 0)
    return 0


def failure_report(codes, mode, code, stage, exc='none', line=0, problems=0,
                   page_errors=0, console_errors=0, blocked=0, local=0,
                   reason=None):
    """Сводка отказа только из закрытых значений и счётчиков."""
    allowed = [name if isinstance(name, str) and name in DIAG_REASONS else 'other'
               for name in (codes or [])]
    negative = mode == 'negative'
    if code == 0:
        phase, first = 'ok', 'none'
    elif code == 2:
        phase = 'refused'
        if isinstance(reason, str) and reason in DIAG_REASONS:
            first = reason
        elif reason is not None:
            # Код причины передан, но он не из закрытого списка.
            first = 'other'
        else:
            first = allowed[0] if allowed else 'refused'
    elif negative and code == 3:
        phase, first = 'negative', 'negative-not-caught'
    elif 'SCENARIO' in allowed:
        phase, first = 'scenario', 'SCENARIO'
    elif negative:
        phase, first = 'negative', (allowed[0] if allowed else 'negative-failed')
    else:
        phase, first = 'checks', (allowed[0] if allowed else 'other')
    return {'phase': phase, 'code': code, 'stage': stage, 'reason': first,
            'reasons': len(allowed), 'problems': problems,
            'pageErrors': page_errors, 'consoleErrors': console_errors,
            'blocked': blocked, 'local': local, 'exc': exc, 'line': line}


def format_line(report):
    """Одна строка GitHub-аннотации: только токены и целые счётчики."""
    return ('::error::save-failure: phase=%s code=%d stage=%s reason=%s '
            'reasons=%d problems=%d pageErrors=%d consoleErrors=%d blocked=%d '
            'local=%d exc=%s line=%d'
            % (_token(report.get('phase'), DIAG_PHASES),
               _count(report.get('code')),
               _token(report.get('stage'), DIAG_STAGES),
               _token(report.get('reason'), DIAG_REASONS),
               _count(report.get('reasons')), _count(report.get('problems')),
               _count(report.get('pageErrors')), _count(report.get('consoleErrors')),
               _count(report.get('blocked')), _count(report.get('local')),
               _token(report.get('exc'), DIAG_EXC), _count(report.get('line'))))


def should_annotate(hosted, code):
    """Аннотация — только при отказе и только на hosted Actions."""
    return bool(hosted) and _count(code) != 0


def mark_failure():
    """Запомнить этап ПЕРВОГО отказа: поздние переходы его не затирают."""
    if DIAG.get('failed_stage') is None:
        DIAG['failed_stage'] = DIAG['stage']


def record_scenario_exception(error, path=__file__):
    """Тип и фактическая строка исключения сценария; этап первого отказа цел."""
    DIAG['exc'], DIAG['line'] = exception_token(error), exception_line(error, path)
    mark_failure()


def annotate(hosted, code, mode, codes, counts=None, exc='none', line=0, reason=None):
    """Напечатать одну безопасную аннотацию; исход проверки не меняется.

    Ничего не печатает на успехе и локально. Этап — первого отказа, а не тот,
    куда проверка дошла позже (сверка политики и итог его не подменяют).
    Не имеет права падать: при любом сбое форматирования печатается закрытая
    строка без данных.
    """
    if not should_annotate(hosted, code):
        return
    data = dict(counts or {})
    stage = DIAG.get('failed_stage') or DIAG['stage']
    try:
        print(format_line(failure_report(codes, mode, code, stage,
                                         exc=exc, line=line, reason=reason, **data)))
    except Exception:  # noqa: BLE001 — диагностика не имеет права падать
        print('::error::save-failure: phase=checks code=%d stage=verdict '
              'reason=other reasons=0 problems=0 pageErrors=0 consoleErrors=0 '
              'blocked=0 local=0 exc=none line=0' % _count(code))


def between(source, start, end, label):
    first = source.find(start)
    if first < 0:
        refuse('нет начала куска %s: %r' % (label, start))
    second = source.find(end, first + len(start))
    if second < 0:
        refuse('нет конца куска %s: %r' % (label, end))
    return source[first:second + len(end)]


def sandbox_status(text):
    if not isinstance(text, str):
        return {'ok': False, 'reason': 'нет текста статуса песочницы', 'markers': []}
    low = text.lower()
    for hint in NEGATIVE_SANDBOX_HINTS:
        if hint in low:
            return {'ok': False, 'reason': 'песочница отрицает защиту: %s' % hint,
                    'markers': []}
    body = ' '.join(text.split())
    if not body:
        return {'ok': False, 'reason': 'пустой ответ chrome://sandbox', 'markers': []}
    problems = []
    # chrome://sandbox печатает слои таблицей с разными пробелами/табами,
    # поэтому «Yes» ищем рядом с названием слоя, а не по точной строке.
    markers = []
    for marker in REQUIRED_SANDBOX:
        pattern = re.escape(marker) + r'\s+Yes\b'
        if re.search(pattern, body, re.IGNORECASE):
            markers.append(marker)
    if POSITIVE_SANDBOX_LINE not in text:
        problems.append('нет строки «%s»' % POSITIVE_SANDBOX_LINE)
    missing = [marker for marker in REQUIRED_SANDBOX if marker not in markers]
    if missing:
        problems.append('не подтверждены слои: %s' % ', '.join(missing))
    if problems:
        return {'ok': False, 'reason': '; '.join(problems), 'markers': markers}
    return {'ok': True, 'reason': POSITIVE_SANDBOX_LINE, 'markers': markers}


def local_failures(journal, origin):
    """Неудачные ответы и отказы только своего origin (чужие — в blocked).

    Записи, закрытые политикой (/api, /version.json) или выброшенные как чужой
    origin, здесь не считаются: у них своя строка в result.json.
    """
    own = urlsplit(origin)
    broken = []
    for item in journal:
        if item.get('policy') or item.get('external'):
            continue
        url = urlsplit(item['url'])
        if (url.scheme, url.hostname, url.port) != (own.scheme, own.hostname, own.port):
            continue
        if url.path == '/favicon.ico':
            continue
        ok = (not item['failure'] and isinstance(item['status'], int)
              and 200 <= item['status'] < 400)
        if not ok:
            broken.append('%s → status %s, %s' %
                          (url.path, item['status'], item['failure'] or '—'))
    return broken


def check_limits(counts):
    problems = []
    for key, limit, label in (('trucks', LIMIT_TRUCKS, 'машин'),
                              ('logs', LIMIT_LOGS, 'рейсов')):
        value = counts.get(key)
        valid = isinstance(value, int) and not isinstance(value, bool)
        if not valid or value < 0 or value > limit:
            problems.append('%s %r, предел %d' % (label, value, limit))
    return problems


def negative_verdict(codes, evidence):
    """Засчитать ли отрицательный контроль.

    Возвращает (код, исход, причина). Код 0 — RED доказан: был ровно один
    валидный PNG на границе оболочки, при отказе показан ВИДИМЫЙ ложный успех,
    повтор настоящей кнопкой прошёл и показал успех, а из проблем есть только
    сам ложный успех и прямо сопутствующие ему NOT_ERROR и NO_REASON. Любая
    посторонняя проблема (ошибка страницы, чужой запрос, NO_BRIDGE,
    NOT_VISIBLE, DOWNLOAD, неизвестный код и т. д.) или неполное доказательство
    — RED не засчитывается, даже если FALSE_SUCCESS присутствует.
    """
    codes = list(codes)
    unrelated = sorted(code for code in codes if code not in NEGATIVE_ALLOWED)
    false_success = 'FALSE_SUCCESS' in codes
    gaps = []
    if evidence.get('firstCalls') != 1:
        gaps.append('первый PNG: вызовов моста %r вместо 1' % (evidence.get('firstCalls'),))
    if evidence.get('firstValidPng') is not True:
        gaps.append('первый PNG не подтверждён на границе')
    if evidence.get('refusalVisible') is not True:
        gaps.append('ложный успех при отказе не виден человеку')
    if evidence.get('refusalFalseSuccess') is not True:
        gaps.append('при отказе нет текста успеха')
    if evidence.get('retryCalls') != 2:
        gaps.append('повтор: вызовов моста %r вместо 2' % (evidence.get('retryCalls'),))
    if evidence.get('retryValidPng') is not True:
        gaps.append('повтор не подтвердил тот же PNG')
    if evidence.get('retrySuccessVisible') is not True:
        gaps.append('успешный повтор не показан человеку')
    if evidence.get('links') != 0:
        gaps.append('появились ссылки-скачивания: %r' % (evidence.get('links'),))
    if codes and false_success and not unrelated and not gaps:
        return 0, 'red-caught', 'ложный успех доказан'
    if not codes:
        return 3, 'negative-not-caught', 'проверка ничего не заметила'
    reasons = []
    if unrelated:
        reasons.append('посторонние проблемы: %s' % ', '.join(unrelated))
    if not false_success:
        reasons.append('ложного успеха нет')
    if gaps:
        reasons.append('неполное доказательство: %s' % '; '.join(gaps))
    return 1, 'negative-failed', '; '.join(reasons) or 'RED не доказан'


def negative_core_text(built, old_source):
    """Точечная подмена модуля сохранения на прежнюю реализацию.

    Меняются ровно два куска: сохранение файла и конец выгрузки PNG. Оба
    берутся из локальной старой копии исходника, поэтому проверяется именно
    прежний дефект, а не его пересказ в тесте.
    """
    old_save = between(old_source, SAVE_START, SAVE_END, 'сохранение (старое)')
    new_save = between(built, SAVE_START, SAVE_END, 'сохранение (сборка)')
    old_export = between(old_source, EXPORT_START, EXPORT_END, 'выгрузка PNG (старая)')
    new_export = between(built, EXPORT_START, EXPORT_END, 'выгрузка PNG (сборка)')
    if old_save == new_save:
        refuse('старая копия совпадает со сборкой: отрицательный контроль '
               'нечего подменять (дефект уже в сборке)')
    if old_export == new_export:
        refuse('кусок выгрузки PNG в старой копии совпал со сборкой')
    if 'JSON.parse(answer)' not in new_save:
        refuse('в сборке нет чтения ответа оболочки: подмена нецелесообразна')
    text = built.replace(new_save, old_save, 1).replace(new_export, old_export, 1)
    if old_save not in text or new_save in text:
        refuse('подмена сохранения не применилась')
    if old_export not in text or new_export in text:
        refuse('подмена выгрузки PNG не применилась')
    return text, {'old_save': old_save, 'new_save': new_save,
                  'old_export': old_export, 'new_export': new_export}


def load_runtime(hosted):
    """Модули запуска: playwright всегда, gpu_browser только для локального пути."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:  # pragma: no cover - окружение без playwright
        refuse('нет playwright: %s' % error, hosted=hosted)
    if hosted:
        return sync_playwright, None, None
    try:
        from gpu_browser import launch, NoGpuError
    except ImportError as error:  # pragma: no cover - окружение без gpu_browser
        refuse('нет модуля gpu_browser — запуск без видеокарты запрещён: %s' % error,
               hosted=hosted)
    return sync_playwright, launch, NoGpuError


def launch_hosted(play):
    """Запуск Chromium на hosted Actions: тот же файл, что выбрал Playwright.

    Без явного executable_path Playwright запускает headless-shell: запуск
    проходит, а служебная страница chrome://sandbox в нём не открывается
    (CI 155510236884). Путь берётся у штатного Chromium. Headless, песочница и
    аргументы прежние; fallback нет — сбой запуска остаётся отказом.
    """
    return play.chromium.launch(headless=True, chromium_sandbox=True,
                                executable_path=play.chromium.executable_path,
                                args=['--disable-dev-shm-usage'])


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--root', default=None,
                        help='каталог собранной страницы (по умолчанию корень репозитория)')
    parser.add_argument('--negative', default=None,
                        help='локальная старая копия 08-png-export.js: ожидается RED')
    parser.add_argument('--out', default=None,
                        help='новый каталог вывода (должен ещё не существовать; '
                             'по умолчанию новый в /tmp/opencode/shots)')
    args = parser.parse_args()

    global OUT
    OUT = open_out(args.out)
    started_at = time.monotonic()
    mode = 'negative' if args.negative else 'green'
    print('Режим:', 'ОТРИЦАТЕЛЬНЫЙ КОНТРОЛЬ (ожидается RED)' if args.negative
          else 'GREEN (собранная страница)')
    print('Вывод:', OUT)

    # Fail-closed ДО любой работы: окна и :99 запрещены, значения не печатаем.
    DIAG['stage'] = 'environment'
    forbidden = forbidden_env(os.environ)
    if forbidden:
        refuse('в окружении заданы %s — окна и :99 запрещены; '
               'запускайте без этих переменных' % ', '.join(forbidden), mode=mode)

    root = Path(args.root).resolve() if args.root else ROOT
    print('Корень:', root)

    def stop(message, **extra):
        refuse(message, mode=mode, root=str(root), **extra)

    DIAG['stage'] = 'delivery'
    index_path = root / 'index-working-test.html'
    if not index_path.is_file():
        stop('нет собранной страницы: %s' % index_path)
    index_text = index_path.read_text(encoding='utf-8')
    match = re.search(r'working-test/build/[0-9a-f]{16}/core\.js', index_text)
    if not match:
        stop('в странице нет тега модуля core сборки')
    core_rel = match.group(0)
    build_id = core_rel.split('/')[2]
    core_path = root / core_rel
    if not core_path.is_file():
        stop('нет собранного модуля сохранения: %s' % core_path)

    # Поставка должна быть целой: манифест и номер версии указывают на ту же
    # сборку, что и страница. Иначе проверка молча мерила бы не то.
    def read_json(path, label):
        if not path.is_file():
            stop('нет %s: %s' % (label, path))
        try:
            return json.loads(path.read_text(encoding='utf-8'))
        except (ValueError, OSError) as error:
            stop('%s не читается: %s' % (label, error))

    manifest = read_json(root / 'working-test' / 'build-manifest.json', 'манифеста сборки')
    if manifest.get('version') != build_id:
        stop('манифест указывает на другую сборку: %r вместо %r'
             % (manifest.get('version'), build_id))
    version = read_json(root / 'version.json', 'файла номера версии')
    if version.get('build') != build_id:
        stop('version.json указывает на другую сборку: %r вместо %r'
             % (version.get('build'), build_id))

    built_core = core_path.read_text(encoding='utf-8')
    # Санитарная проверка кусков: тест не должен молча проверять не то.
    between(built_core, SAVE_START, SAVE_END, 'сохранение (сборка)')
    between(built_core, EXPORT_START, EXPORT_END, 'выгрузка PNG (сборка)')

    core_override = None
    negative_info = None
    if args.negative:
        old_path = Path(args.negative).resolve()
        if not old_path.is_file():
            stop('нет старой копии исходника: %s' % old_path)
        core_override, negative_info = negative_core_text(
            built_core, old_path.read_text(encoding='utf-8'))

    print('Сборка:', build_id)
    if negative_info:
        (OUT / 'negative-core.diff').write_text(
            '# старый кусок сохранения\n' + negative_info['old_save']
            + '\n# старый кусок выгрузки PNG\n' + negative_info['old_export'],
            encoding='utf-8')
        print('Подмена в памяти: только модуль сохранения (core.js), сборка на диске не менялась')

    DIAG['stage'] = 'runtime'
    hosted = hosted_actions(os.environ)
    sync_playwright, launch, NoGpuError = load_runtime(hosted)

    denied = []
    server_denied = []
    problems = []
    blocked = []
    journal = []
    page_errors = []
    console_errors = []
    timings = {}
    renderer = ''
    graphics = {'ok': False, 'reason': 'не проверялась'}
    sandbox = {'ok': False, 'reason': 'не проверялась'}
    # Доказательства для отрицательного контроля: заполняются по ходу сценария,
    # а не выводятся из простого отсутствия проблем.
    evidence = {'firstCalls': None, 'firstValidPng': False,
                'refusalVisible': False, 'refusalFalseSuccess': False,
                'retryCalls': None, 'retryValidPng': False,
                'retrySuccessVisible': False, 'links': None,
                'reportNavVisible': False, 'reportTab': None}

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(root), **kw)

        def log_message(self, *a):
            pass

        def denied_response(self, policy):
            # Вторая линия защиты: даже если запрос обошёл маршрут, файл с
            # сервера не отдаётся, а попытка попадает в журнал.
            server_denied.append({'url': self.path, 'policy': policy})
            body = b'blocked by qa policy'
            self.send_response(403)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split('?', 1)[0]
            policy = denied_path(path)
            if policy:
                self.denied_response(policy)
                return
            if core_override is not None and path == '/' + core_rel:
                body = core_override.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/javascript; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = 'http://127.0.0.1:%d' % server.server_port

    def fail(code, text):
        mark_failure()
        problems.append((code, text))

    try:
        with sync_playwright() as play:
            # Явные headless и песочница; локально — обязательная видеокарта.
            try:
                if hosted:
                    browser = launch_hosted(play)
                else:
                    browser = launch(play, headless=True, chromium_sandbox=True)
            except Exception as error:
                if NoGpuError is not None and isinstance(error, NoGpuError):
                    stop('видеокарта — %s' % error, hosted=hosted, build=build_id)
                text = str(error)
                if 'sandbox' in text.lower():
                    # На сервере разработки unprivileged user namespaces закрыты;
                    # выключать песочницу нельзя, поэтому это отказ, а не провал.
                    stop('песочница Chromium не включается: %s'
                         % text.strip().splitlines()[0], hosted=hosted, build=build_id)
                raise
            try:
                # Доказательство ДО навигации: видеокарта и песочница.
                probe = browser.new_page()
                try:
                    DIAG['stage'] = 'graphics'
                    renderer = probe.evaluate(RENDERER_PROBE) or ''
                    DIAG['stage'] = 'sandbox'
                    probe.goto('chrome://sandbox')
                    probe.wait_for_timeout(400)
                    sandbox_text = probe.evaluate('() => document.body.innerText')
                finally:
                    probe.close()
                graphics = graphics_gate(renderer, hosted)
                sandbox = sandbox_status(sandbox_text)
                print('Хост:', 'hosted Actions' if hosted else 'локальный',
                      '| Chromium:', browser.version, '| WebGL:', renderer)
                print('Графика:', graphics['reason'])
                print('Песочница:', sandbox['reason'])
                print('Закрыто политикой до навигации:', ', '.join(DENY_PATHS))
                if not graphics['ok'] or not sandbox['ok']:
                    # Отказ до сценария: страницу не открываем.
                    stop('видеокарта — %s; песочница — %s'
                         % (graphics['reason'], sandbox['reason']),
                         hosted=hosted, build=build_id, renderer=renderer)

                context = browser.new_context(viewport={'width': 393, 'height': 852},
                                              device_scale_factor=3, is_mobile=True,
                                              has_touch=True, service_workers='block')
                context.add_init_script(BRIDGE)

                def on_request(request):
                    journal.append({'url': request.url, 'status': None, 'failure': None,
                                    'policy': denied_path(request.url),
                                    'external': not same_origin(request.url, origin)})

                def on_response(response):
                    for item in journal:
                        if item['url'] == response.url and item['status'] is None:
                            item['status'] = response.status
                            break

                def on_failed(request):
                    for item in journal:
                        if item['url'] == request.url and item['status'] is None:
                            item['failure'] = request.failure or 'запрос не выполнен'
                            break

                page = context.new_page()
                page.on('request', on_request)
                page.on('response', on_response)
                page.on('requestfailed', on_failed)
                page.on('pageerror', lambda e: page_errors.append(str(e)))
                page.on('console',
                        lambda m: console_errors.append(m.text) if m.type == 'error' else None)

                # Маршрут ставится ДО навигации и действует весь прогон.
                def guard(route):
                    url = route.request.url
                    policy = denied_path(url)
                    if policy:
                        denied.append({'url': url, 'policy': policy, 'where': 'route'})
                        route.abort()
                        return
                    if same_origin(url, origin):
                        route.continue_()
                    else:
                        blocked.append(url)
                        route.abort()

                context.route('**/*', guard)

                DIAG['stage'] = 'page'
                page.goto(origin + PAGE, wait_until='domcontentloaded')
                page.wait_for_function(
                    "() => typeof state === 'object' && typeof renderLine === 'function'"
                    " && typeof exportCurrentReportPNG === 'function'", timeout=20000)
                page.wait_for_timeout(2000)
                page.evaluate(FIX)
                page.wait_for_timeout(400)

                DIAG['stage'] = 'export'
                # Библиотека выгрузки — отложенная группа страницы. Заранее
                # загружаем её штатным загрузчиком: прежняя реализация экспорта
                # в отрицательном контроле не умеет грузить её сама, а проверка
                # здесь не про ленивую загрузку библиотеки.
                try:
                    page.evaluate(
                        "() => window.__wtLazy ? window.__wtLazy.load('export')"
                        " : Promise.reject(new Error('нет __wtLazy'))")
                except Exception as error:
                    fail('EXPORT', 'библиотека выгрузки не загрузилась: %r' % (error,))
                pdf_ready = page.evaluate("() => typeof window.html2pdf === 'function'")
                print('Библиотека выгрузки html2pdf:', pdf_ready)
                if not pdf_ready:
                    fail('EXPORT', 'html2pdf не загрузился до сценария')

                counts = page.evaluate(COUNTS)
                print('Данные стенда: машин %r, рейсов %r (предел %d×%d), SW-контроллер: %r'
                      % (counts['trucks'], counts['logs'], LIMIT_TRUCKS, LIMIT_LOGS,
                         counts['swController']))
                for problem in check_limits(counts):
                    fail('LIMITS', 'данные стенда: ' + problem)

                # Контроль ловушки: статический текст «Сохранено» в разметке
                # сообщением человеку не является, пока тост скрыт.
                start = page.evaluate(TOAST)
                print('Тост до нажатий:', start)
                if start.get('visible'):
                    fail('TOAST_TRAP', 'тост виден до действия: %r' % (start.get('text'),))

                # Штатное открытие реальной вкладки «Отчёт»: нажимаем настоящую
                # кнопку нижнего меню «Сводка» (onclick="switchTab('report', this)").
                # Стили вкладок сценарием не подменяются: активной её делает
                # штатный switchTab, иначе кнопка PNG осталась бы скрытой.
                DIAG['stage'] = 'report-tab'
                report_nav = page.locator(REPORT_NAV)
                if report_nav.count() != 1:
                    fail('UI', 'кнопка вкладки «Отчёт» не найдена однозначно: %d'
                         % report_nav.count())
                elif not report_nav.is_visible():
                    fail('UI', 'кнопка вкладки «Отчёт» не видна на странице')
                else:
                    evidence['reportNavVisible'] = True
                    report_nav.click(timeout=20000)
                    page.wait_for_timeout(400)
                report_tab = page.evaluate(TAB_REPORT)
                evidence['reportTab'] = report_tab
                print('Вкладка отчёта:', report_tab)
                if not report_tab.get('exists'):
                    fail('UI', 'вкладки «Отчёт» нет в разметке')
                elif not report_tab.get('active') or not report_tab.get('visible'):
                    fail('UI', 'вкладка «Отчёт» не открылась штатно: %r' % (report_tab,))

                DIAG['stage'] = 'png-button'
                button = page.locator(PNG_BUTTON)
                if button.count() != 1:
                    fail('UI', 'кнопка PNG (обычные) не найдена однозначно: %d'
                         % button.count())
                else:
                    if not button.is_visible():
                        fail('UI', 'кнопка PNG (обычные) не видна на странице')

                def save_state():
                    return page.evaluate(SAVE_STATE)

                def settle_toast(timeout=30000):
                    """Ждём видимое непромежуточное сообщение; таймаут не рушит прогон."""
                    try:
                        page.wait_for_function(
                            """() => { const t = document.getElementById('toast');
                                 if (!t) return false;
                                 if (!t.classList.contains('show')) return false;
                                 if (!(Number(getComputedStyle(t).opacity) > 0.5)) return false;
                                 return !/Подготовка/.test(t.innerText || ''); }""",
                            timeout=timeout)
                    except Exception:
                        pass
                    return page.evaluate(TOAST)

                def wait_hidden(timeout=15000):
                    try:
                        page.wait_for_function(
                            """() => { const t = document.getElementById('toast');
                                 if (!t) return true;
                                 return !(t.classList.contains('show')
                                          && Number(getComputedStyle(t).opacity) > 0.5); }""",
                            timeout=timeout)
                    except Exception:
                        pass

                def png_ok(call):
                    return (call['mime'] == 'image/png'
                            and call['head'].startswith('iVBORw0KGgo')
                            and call['length'] > 1000)

                def same_png(first, second):
                    """Тот же PNG по содержимому: тип, длина и сигнатура.

                    Имя файла при каждом настоящем нажатии содержит новую метку
                    времени (`report_regular_<мс>.png`), поэтому сравнивать имена
                    буквально нельзя — это не разный файл, а тот же отчёт.
                    """
                    return ((first['mime'], first['length'], first['head'])
                            == (second['mime'], second['length'], second['head']))

                def same_report_template(first_name, second_name):
                    """Одно имя-шаблон: отличается только метка времени."""
                    def strip(name):
                        return re.sub(r'\d+', 'N', str(name))
                    return (strip(first_name) == strip(second_name)
                            and str(first_name).endswith('.png')
                            and str(second_name).endswith('.png'))

                def click_png():
                    """Нажатие по настоящей кнопке страницы, как у человека."""
                    try:
                        button.scroll_into_view_if_needed(timeout=10000)
                    except Exception:
                        pass
                    button.click(timeout=20000)

                # 1. Отказ оболочки: человек обязан увидеть причину, а не успех.
                DIAG['stage'] = 'refusal'
                page.evaluate("() => { window.__saveQA.mode = 'refuse'; }")
                first_started = time.monotonic()
                click_png()
                try:
                    page.wait_for_function(WAIT_BRIDGE, arg=1, timeout=PNG_WAIT_MS)
                except Exception:
                    pass
                refusal_state = save_state()
                refusal = settle_toast()
                timings['firstPngSeconds'] = round(time.monotonic() - first_started, 1)
                page.screenshot(path=str(OUT / 'refusal.png'))
                print('Отказ: тост =', refusal)
                print('Отказ: вызовы оболочки =', refusal_state['calls'],
                      '| ссылки =', refusal_state['links'])
                if len(refusal_state['calls']) < 1:
                    fail('NO_BRIDGE', 'PNG не дошёл до границы оболочки за %d мс; '
                                      'последний тост: %r'
                         % (PNG_WAIT_MS, refusal.get('text')))
                elif len(refusal_state['calls']) != 1:
                    fail('CALLS', 'оболочка вызвана %d раз вместо одного'
                         % len(refusal_state['calls']))
                elif not png_ok(refusal_state['calls'][0]):
                    fail('NOT_PNG', 'в оболочку ушёл не PNG: %r'
                         % (refusal_state['calls'][0],))
                # Сообщение проверяем всегда: ложный успех виден и без вызова моста.
                if not refusal.get('visible'):
                    fail('NOT_VISIBLE', 'после отказа человек не видит сообщения')
                if 'error' not in refusal.get('classes', '').split():
                    fail('NOT_ERROR', 'отказ показан не как ошибка: %r'
                         % (refusal.get('classes'),))
                if 'мест' not in refusal.get('text', '').lower():
                    fail('NO_REASON', 'в сообщении нет причины отказа: %r'
                         % (refusal.get('text'),))
                if re.search(r'PNG готов|Сохранено', refusal.get('text', '')):
                    fail('FALSE_SUCCESS', 'при отказе оболочки человеку показали успех: %r'
                         % (refusal.get('text'),))
                if refusal_state['links'] != 0:
                    fail('DOWNLOAD', 'в APK-режиме появилась ссылка-скачивание (%d)'
                         % refusal_state['links'])
                # Доказательства для отрицательного контроля (не вывод из проблем).
                first_calls = refusal_state['calls']
                evidence['firstCalls'] = len(first_calls)
                evidence['firstValidPng'] = len(first_calls) == 1 and png_ok(first_calls[0])
                evidence['refusalVisible'] = bool(refusal.get('visible'))
                evidence['refusalFalseSuccess'] = bool(
                    re.search(r'PNG готов|Сохранено', refusal.get('text', '')))
                evidence['links'] = refusal_state['links']

                # 2. Повтор — настоящее нажатие той же кнопки PNG, как у человека.
                # Внутренняя функция сохранения из теста НЕ вызывается: проверяется
                # тот же путь, что и в первый раз, только оболочка теперь пишет файл.
                DIAG['stage'] = 'retry'
                wait_hidden()
                if page.evaluate(TOAST).get('visible'):
                    fail('TOAST_STUCK', 'сообщение об отказе не скрылось до повтора')
                page.evaluate("() => { window.__saveQA.mode = 'ok'; }")
                retry_started = time.monotonic()
                click_png()
                try:
                    page.wait_for_function(WAIT_BRIDGE, arg=2, timeout=PNG_WAIT_MS)
                except Exception:
                    pass
                retry_state = save_state()
                retry = settle_toast()
                timings['retrySeconds'] = round(time.monotonic() - retry_started, 1)
                page.screenshot(path=str(OUT / 'retry.png'))
                calls = retry_state['calls']
                print('Повтор: нажата настоящая кнопка PNG; тост =', retry)
                print('Повтор: вызовы оболочки =', len(calls), '| ссылки =',
                      retry_state['links'])
                if len(calls) < 2:
                    fail('NO_BRIDGE_RETRY', 'повтор не дошёл до границы оболочки за %d мс; '
                                            'тост: %r' % (PNG_WAIT_MS, retry.get('text')))
                elif len(calls) != 2:
                    fail('CALLS', 'повтор добавил лишние вызовы: всего %d' % len(calls))
                else:
                    first, second = calls[0], calls[1]
                    if not png_ok(second):
                        fail('NOT_PNG', 'при повторе в оболочку ушёл не PNG: %r' % (second,))
                    elif (not same_png(first, second)
                          or not same_report_template(first['name'], second['name'])):
                        fail('RETRY_FILE', 'повтор сохранил другой файл: %r вместо %r'
                             % (second, first))
                if not retry.get('visible'):
                    fail('NOT_VISIBLE', 'успешный повтор не показал сообщение')
                if 'error' in retry.get('classes', '').split():
                    fail('RETRY_ERROR', 'успешный повтор показан как ошибка: %r'
                         % (retry.get('text'),))
                if not re.search(r'PNG готов|Сохранено', retry.get('text', '')):
                    fail('NO_SUCCESS', 'после удачного повтора нет сообщения об успехе: %r'
                         % (retry.get('text'),))
                if retry_state['links'] != 0:
                    fail('DOWNLOAD', 'в APK-режиме появилась ссылка-скачивание (%d)'
                         % retry_state['links'])
                evidence['retryCalls'] = len(calls)
                evidence['retryValidPng'] = (
                    len(calls) == 2 and png_ok(calls[1])
                    and same_png(calls[0], calls[1])
                    and same_report_template(calls[0]['name'], calls[1]['name']))
                evidence['retrySuccessVisible'] = (
                    bool(retry.get('visible'))
                    and 'error' not in retry.get('classes', '').split()
                    and bool(re.search(r'PNG готов|Сохранено', retry.get('text', ''))))
                evidence['links'] = retry_state['links']
            finally:
                browser.close()
    except SystemExit:
        raise
    except Exception as error:
        # Сценарий прерван не по нашей воле: это провал с причиной, а не тишина.
        # Для аннотации сохраняются только тип по закрытому списку и номер
        # строки этого файла: текст исключения не печатается. Этап первого
        # отказа запоминается здесь и поздними переходами не затирается.
        record_scenario_exception(error)
        fail('SCENARIO', 'сценарий прерван: %r' % (error,))
    finally:
        server.shutdown()
        server.server_close()

    # Политика закрытых адресов: каждая попытка уже в журнале запросов.
    DIAG['stage'] = 'policy'
    api_denied = [item for item in denied if item['policy'] == '/api']
    version_denied = [item for item in denied if item['policy'] == '/version.json']
    print('Закрыто политикой: /api %d, /version.json %d, отказов сервера %d'
          % (len(api_denied), len(version_denied), len(server_denied)))
    if version_denied:
        print('Примечание: зонд обновления version.json отрезан намеренно; '
              'на сохранение он не влияет, попытки в журнале')
    if api_denied:
        fail('DENIED_API', 'страница обращалась к серверному API, доступ закрыт политикой: %s'
             % [item['url'] for item in api_denied[:3]])
    if server_denied:
        fail('DENIED_SERVER', 'запрос дошёл до сервера мимо маршрута: %s'
             % [item['url'] for item in server_denied[:3]])

    broken = local_failures(journal, origin)
    print('Запросов: %d, из них заблокировано: %d, неудачных локальных: %d'
          % (len(journal), len(blocked), len(broken)))
    if blocked:
        fail('EXTERNAL', 'обращения за пределы стенда: %s' % blocked[:3])
    if broken:
        fail('LOCAL', 'неудачные локальные ответы: %s' % broken[:3])
    if page_errors:
        fail('PAGEERROR', 'ошибки страницы: %s' % page_errors[:2])
    if console_errors:
        fail('CONSOLE', 'ошибки консоли: %s' % console_errors[:2])

    DIAG['stage'] = 'verdict'
    if mode == 'negative':
        code, outcome, negative_reason = negative_verdict(
            [problem_code for problem_code, _ in problems], evidence)
    else:
        code, outcome, negative_reason = (0 if not problems else 1,
                                          'green-pass' if not problems else 'green-fail',
                                          '')
    result = {
        'outcome': outcome,
        'code': code,
        'mode': mode,
        'root': str(root),
        'build': build_id,
        'hosted': hosted,
        'renderer': renderer,
        'graphics': graphics,
        'sandbox': sandbox,
        'denyPaths': list(DENY_PATHS),
        'deniedRequests': denied,
        'serverDenied': server_denied,
        'blocked': blocked,
        'journal': journal,
        'evidence': evidence,
        'negativeReason': negative_reason,
        'timings': dict(timings, totalSeconds=round(time.monotonic() - started_at, 1)),
        'problems': [{'code': c, 'text': t} for c, t in problems],
        'pageErrors': page_errors,
        'consoleErrors': console_errors,
    }
    (OUT / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                     encoding='utf-8')

    # Одна безопасная аннотация GitHub — только при ненулевом коде возврата.
    # Код возврата, result.json и условия проверки она не меняет.
    annotate(hosted, code, mode, [problem_code for problem_code, _ in problems],
             {'problems': len(problems), 'page_errors': len(page_errors),
              'console_errors': len(console_errors), 'blocked': len(blocked),
              'local': len(broken)},
             exc=DIAG['exc'], line=DIAG['line'])

    for problem_code, text in problems:
        print('ПРОВАЛ [%s]: %s' % (problem_code, text))

    if mode == 'negative':
        if code == 0:
            print('ИТОГ RED: прежний дефект пойман —', negative_reason)
        elif code == 3:
            print('ИТОГ: отрицательный контроль НЕ покраснел —', negative_reason)
        else:
            print('ИТОГ: RED не засчитан —', negative_reason)
        print('Отчёт:', OUT / 'result.json')
        return code

    print('ИТОГ:', 'OK' if not problems else '%d провалов (RED)' % len(problems))
    print('Длительность, с: первый PNG %s, повтор %s, всего %s'
          % (timings.get('firstPngSeconds'), timings.get('retrySeconds'),
             result['timings']['totalSeconds']))
    print('Отчёт:', OUT / 'result.json')
    return code


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as unexpected:
        # Неожиданный сбой вне сценария: код возврата и трассировка прежние,
        # добавляется только безопасная аннотация для hosted Actions.
        record_scenario_exception(unexpected)
        annotate(hosted_actions(os.environ), 1, 'green', ['SCENARIO'], {},
                 exc=DIAG['exc'], line=DIAG['line'])
        raise