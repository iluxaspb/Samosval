#!/usr/bin/env python3
"""Статическая самопроверка решающих функций проверки №49 (отказ сохранения).

Браузер, сервер, сеть и репозиторий не используются: импортируется сам скрипт
проверки (без запуска `main`) и проверяются только чистые функции, которые
решают «пройдено/провал», а также статическая форма сценария. Смысл — доказать,
что проверка умеет и краснеть, и зеленеть, а не соглашается со всем подряд.

Пути переносимые: рядом с этим файлом лежит `save-failure-browser.py`, корень
репозитория берётся по расположению файла, абсолютных путей чужого worktree и
каталогов прогонов здесь нет. Локальная старая копия исходника для реальной
подмены (`fixtures/08-png-export@*.js`) не обязательна: без неё проба честно
печатает ПРОПУСК, а сам RED выполняется на прежней сборке через `--root`.

Запуск:
  env -u DISPLAY -u WAYLAND_DISPLAY -u XAUTHORITY PYTHONDONTWRITEBYTECODE=1 \\
    python3 -B tests/global/save-failure-selftest.py

Код возврата: 0 — все ожидания совпали, 1 — есть расхождение.
"""
import contextlib
import importlib.util
import io
import json
import pathlib
import re
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / 'save-failure-browser.py'
SPEC = importlib.util.spec_from_file_location('save_failure_browser', SCRIPT)
sfb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sfb)

CASES = []


def case(name, actual, expected):
    CASES.append((name, actual == expected, actual, expected))


def quiet_call(fn, *args, **kwargs):
    """Вызов, который может отказать: код возврата SystemExit и текст отказа."""
    buf = io.StringIO()
    code = None
    try:
        with contextlib.redirect_stderr(buf):
            fn(*args, **kwargs)
    except SystemExit as error:
        code = error.code
    return code, buf.getvalue()


# --- окружение без окон: любая заданная переменная — отказ --------------------
case('пустое окружение принято', sfb.forbidden_env({}), [])
case('DISPLAY отвергнут', sfb.forbidden_env({'DISPLAY': ':99'}), ['DISPLAY'])
case('пустой DISPLAY тоже отвергнут', sfb.forbidden_env({'DISPLAY': ''}), ['DISPLAY'])
case('WAYLAND_DISPLAY отвергнут',
     sfb.forbidden_env({'WAYLAND_DISPLAY': 'wayland-0'}), ['WAYLAND_DISPLAY'])
case('XAUTHORITY отвергнут', sfb.forbidden_env({'XAUTHORITY': '/tmp/xauth'}), ['XAUTHORITY'])
case('все три переменные названы',
     sfb.forbidden_env({'DISPLAY': 'x', 'WAYLAND_DISPLAY': 'y', 'XAUTHORITY': 'z'}),
     ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'])

# --- hosted Actions: ровно два признака --------------------------------------
case('hosted Actions распознан',
     sfb.hosted_actions({'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}),
     True)
case('обычный CI не hosted',
     sfb.hosted_actions({'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'self-hosted'}), False)
case('без признаков не hosted', sfb.hosted_actions({}), False)

# --- видеокарта: локально обязателен Radeon RADV GFX1150 ---------------------
RADV = 'ANGLE (AMD, Vulkan 1.3.289 (RADV GFX1150), radv)'
case('локально radv gfx1150 принят', sfb.graphics_gate(RADV, False)['ok'], True)
case('локально swiftshader отвергнут',
     sfb.graphics_gate('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)',
                       False)['ok'], False)
case('локально llvmpipe отвергнут',
     sfb.graphics_gate('ANGLE (Mesa, llvmpipe (LLVM 18), llvmpipe)', False)['ok'], False)
case('локально пустой отвергнут', sfb.graphics_gate('', False)['ok'], False)
case('локально radv без gfx1150 отвергнут',
     sfb.graphics_gate('ANGLE (AMD, Vulkan 1.3.0 (RADV NAVI), radv)', False)['ok'], False)
case('hosted swiftshader не отказ, но помечен',
     (sfb.graphics_gate('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)',
                        True)['ok'],
      sfb.graphics_gate('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)',
                        True)['software']),
     (True, True))
case('hosted radv не помечен программным',
     sfb.graphics_gate(RADV, True)['software'], False)
case('hosted без строки не отказ, но помечен',
     (sfb.graphics_gate('', True)['ok'], sfb.graphics_gate('', True)['software']),
     (True, True))

# --- песочница: отрицание и неполные данные обязаны быть отказом -------------
GOOD = ('Sandbox status\n\nYou are adequately sandboxed.\n\n'
        'Layer 1 Sandbox\tPID namespaces\tYes\n'
        'Layer 1 Sandbox\tSeccomp-BPF sandbox\tYes\n')
case('sandbox полный статус принят', sfb.sandbox_status(GOOD)['ok'], True)
case('sandbox без строки-итога отвергнут',
     sfb.sandbox_status(GOOD.replace('You are adequately sandboxed.',
                                     'You are NOT adequately sandboxed.'))['ok'], False)
case('sandbox без seccomp отвергнут',
     sfb.sandbox_status(GOOD.replace('Seccomp-BPF sandbox\tYes',
                                     'Seccomp-BPF sandbox\tNo'))['ok'], False)
case('sandbox пустой отвергнут', sfb.sandbox_status('')['ok'], False)
case('sandbox «disabled» отвергнут',
     sfb.sandbox_status('sandboxing is disabled')['ok'], False)

# --- закрытые политикой адреса ----------------------------------------------
case('ровно /api закрыт', sfb.denied_path('http://127.0.0.1:1/api'), '/api')
case('/api/v1/... закрыт', sfb.denied_path('http://127.0.0.1:1/api/v1/bugs?x=1'), '/api')
case('version.json закрыт', sfb.denied_path('http://127.0.0.1:1/version.json'), '/version.json')
case('version.json с cache-buster закрыт',
     sfb.denied_path('./version.json?cb=173'), '/version.json')
case('страница не закрыта',
     sfb.denied_path('http://127.0.0.1:1/index-working-test.html'), None)
case('похожее имя не закрыто', sfb.denied_path('/apiary'), None)
case('файл с api в пути не закрыт', sfb.denied_path('/working-test/build/x/api.js'), None)

# --- origin: чужой порт и чужой хост обязаны быть запрещены ------------------
ORIGIN = 'http://127.0.0.1:43210'
case('свой origin принят', sfb.same_origin(ORIGIN + '/index-working-test.html', ORIGIN), True)
case('другой порт запрещён', sfb.same_origin('http://127.0.0.1:43211/x.js', ORIGIN), False)
case('другой хост запрещён', sfb.same_origin('http://localhost:43210/x.js', ORIGIN), False)
case('https запрещён', sfb.same_origin('https://127.0.0.1:43210/x.js', ORIGIN), False)
case('внешний адрес запрещён',
     sfb.same_origin('https://samosval-test.firebaseapp.com/x', ORIGIN), False)

# --- журнал запросов: политика и чужое не считаются локальными неудачами -----
JOURNAL = [
    {'url': ORIGIN + '/index-working-test.html', 'status': 200, 'failure': None},
    {'url': ORIGIN + '/working-test/build/46f64475068e1205/core.js', 'status': 200,
     'failure': None},
    {'url': ORIGIN + '/favicon.ico', 'status': None, 'failure': 'net::ERR_ABORTED'},
    {'url': 'https://cdn.example/x.js', 'status': None, 'failure': 'net::ERR_ABORTED',
     'external': True},
    {'url': ORIGIN + '/api/v1/bugs', 'status': None, 'failure': 'net::ERR_ABORTED',
     'policy': '/api'},
    {'url': ORIGIN + '/sw-working-test.js', 'status': 404, 'failure': None},
]
BROKEN = sfb.local_failures(JOURNAL, ORIGIN)
case('локальная 404 видна', len(BROKEN), 1)
case('404 именно sw', '/sw-working-test.js' in BROKEN[0], True)
case('закрытое политикой и чужое не считаются',
     all('/api' not in x and 'cdn.example' not in x and 'favicon' not in x for x in BROKEN),
     True)

# --- предел сценария 30×20 ---------------------------------------------------
case('предел соблюдён', sfb.check_limits({'trucks': 2, 'logs': 2}), [])
case('предел машин превышен', len(sfb.check_limits({'trucks': 31, 'logs': 2})), 1)
case('предел рейсов превышен', len(sfb.check_limits({'trucks': 2, 'logs': 21})), 1)
case('неизвестный счётчик провален', len(sfb.check_limits({'trucks': -1, 'logs': 2})), 1)

# --- ранний отказ обязан записать result.json с причиной и кодом -------------
with tempfile.TemporaryDirectory() as tmp:
    sfb.OUT = pathlib.Path(tmp)
    code, stderr = quiet_call(sfb.refuse, 'проба отказа до сценария')
    saved = json.loads((pathlib.Path(tmp) / 'result.json').read_text(encoding='utf-8'))
    case('отказ даёт код 2', code, 2)
    case('отказ записан в result.json', saved.get('code'), 2)
    case('причина записана', saved.get('reason'), 'проба отказа до сценария')
    case('исход записан', saved.get('outcome'), 'refused')
    case('закрытые пути перечислены', saved.get('denyPaths'), list(sfb.DENY_PATHS))
    case('причина напечатана', 'ОТКАЗ ДО СЦЕНАРИЯ' in stderr, True)
sfb.OUT = None

# --- подмена старого сохранения (чистая функция, синтетический источник) -----
def synth(with_parse):
    save = (sfb.SAVE_START
            + '  var answer = \'{"ok":true}\';\n'
            + ('  const reply = JSON.parse(answer);\n' if with_parse else '')
            + '  return reply;\n'
            + sfb.SAVE_END)
    export_body = ('  const done = await saveBlobFile(blob, name);\n' if with_parse
                   else '  downloadReportPNG(blob, name);\n')
    export = sfb.EXPORT_START + export_body + sfb.EXPORT_END
    return 'HEAD\n' + save + '\n' + export + '\nTAIL\n'


with tempfile.TemporaryDirectory() as tmp:
    sfb.OUT = pathlib.Path(tmp)
    text, info = sfb.negative_core_text(synth(True), synth(False))
    case('старое сохранение вставлено', info['old_save'] in text, True)
    case('новое сохранение удалено', info['new_save'] in text, False)
    case('старая выгрузка вставлена', info['old_export'] in text, True)
    case('текст изменился', text != synth(True), True)

    code, stderr = quiet_call(sfb.negative_core_text, synth(True), synth(True))
    case('совпадение копии отвергнуто', code, 2)
    case('причина «нечего подменять» названа', 'нечего подменять' in stderr, True)

    # Сборка без чтения ответа оболочки: подменять нечего, проверка обязана отказать.
    code, stderr = quiet_call(sfb.negative_core_text, synth(False), synth(True))
    case('сборка без чтения ответа отвергнута', code, 2)
    case('причина «нет чтения ответа» названа', 'нет чтения ответа' in stderr, True)
sfb.OUT = None

# --- статическая форма сценария ----------------------------------------------
SOURCE = SCRIPT.read_text(encoding='utf-8')
retry_block = SOURCE.split('# 2. Повтор', 1)[1]
case('повтор нажимает настоящую кнопку', 'click_png()' in retry_block, True)
case('повтор не зовёт внутреннюю функцию сохранения', '__saveBlobFile' not in SOURCE, True)
case('ровно два нажатия кнопки',
     len(re.findall(r'^\s+click_png\(\)', SOURCE, re.MULTILINE)), 2)
case('политика закрывает /api и version.json',
     (tuple(sfb.DENY_PATHS)), ('/api', '/version.json'))
case('все три запрещённые переменные проверяются',
     tuple(sfb.FORBIDDEN_ENV), ('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'))
case('ранний отказ пишет result.json', 'result.json' in SOURCE.split('def refuse', 1)[1][:800], True)
case('маршрут ставится до навигации',
     SOURCE.index("context.route('**/*', guard)") < SOURCE.index('page.goto(origin + PAGE'), True)
case('сервер закрывает политику второй линией',
     'denied_response' in SOURCE and 'send_response(403)' in SOURCE, True)
case('тест не собирает страницу', 'build-working-test' not in SOURCE, True)
case('тест не запускает сервер приложения', '/api/v1' not in SOURCE, True)

failed = [c for c in CASES if not c[1]]
for name, ok, actual, expected in CASES:
    print(('OK   ' if ok else 'ПРОВАЛ ') + name)
    if not ok:
        print('       получено: %r, ожидалось: %r' % (actual, expected))
print()
print('Итог: %d из %d' % (len(CASES) - len(failed), len(CASES)))
sys.exit(1 if failed else 0)