#!/usr/bin/env python3
"""Статическая самопроверка решающих функций проверки №49 (отказ сохранения).

Браузер, сервер, сеть и репозиторий не используются: импортируется сам скрипт
проверки (без запуска `main`) и проверяются только чистые функции, которые
решают «пройдено/провал», а также статическая форма сценария. Смысл — доказать,
что проверка умеет и краснеть, и зеленеть, а не соглашается со всем подряд.

Пути переносимые: рядом с этим файлом лежит `save-failure-browser.py`, корень
репозитория берётся по расположению файла, абсолютных путей чужого worktree и
каталогов прогонов здесь нет. Реальная старая копия исходника для подмены не
нужна: подмена проверяется на синтетическом источнике из собственных границ
модуля, а сам RED выполняется на прежней сборке через `--root`.

Каталоги проб создаются заново для каждого запуска: сначала уникальный корень
прогона (`mkdtemp`), внутри него — отдельный каталог каждой пробы. Общие
каталоги не перечисляются и не читаются. Ничего не удаляется: `result.json` и
сохранённые куски остаются на диске, пути печатаются. `TemporaryDirectory` не
используется — он стирает каталог. Ссылки не создаются. Повторный запуск
пишет только в свой новый корень и ничего не перезаписывает: это проверяется
слепком корня, отсутствием ссылок и хешем скрипта проверки до и после прогона.

Явный `--out` проверяется безопасно: занятый каталог — собственный новый каталог
пробы с файлом-маркером. До R3 `prepare_out` принимал его (`exist_ok=True`),
теперь отказывает, а `open_out` превращает занятость в отказ с кодом 2 и пишет
`result.json` только в свежий уникальный каталог; в занятый ничего не попадает.

Отрицательный контроль засчитывается только при доказанном ложном успехе:
ровно один валидный PNG на границе оболочки, видимый ложный успех при отказе,
успешный повтор настоящей кнопкой и никаких посторонних проблем. Прежнее
правило («FALSE_SUCCESS есть, SCENARIO нет — значит RED») воспроизведено здесь
явной пробой `old_verdict`: оно ошибочно засчитывало RED вместе с PAGEERROR,
EXTERNAL, NO_BRIDGE и NOT_VISIBLE. Новое правило `negative_verdict` такие
смешанные наборы отвергает.

Запуск:
  PYTHONDONTWRITEBYTECODE=1 python3 -B tests/global/save-failure-selftest.py

Код возврата: 0 — все ожидания совпали, 1 — есть расхождение.
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
import types

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / 'save-failure-browser.py'
SPEC = importlib.util.spec_from_file_location('save_failure_browser', SCRIPT)
sfb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sfb)

CASES = []

# Корень проб у каждого запуска свой. Создаётся в уже существующем каталоге для
# вывода, но его содержимое не читается и не перечисляется: всё, что делает
# тест, — это новый уникальный каталог, который не удаляется.
BASE_DIR = pathlib.Path(os.environ.get('SAVE_FAILURE_SELFTEST_DIR') or '/tmp/opencode/shots')
PROBE_PREFIX = 'save-failure-selftest-'


def case(name, actual, expected):
    CASES.append((name, actual == expected, actual, expected))


BASE_DIR.mkdir(parents=True, exist_ok=True)
RUN_ROOT = pathlib.Path(tempfile.mkdtemp(prefix=PROBE_PREFIX + 'run-',
                                         dir=str(BASE_DIR)))
print('Корень проб этого запуска (остаётся на диске):', RUN_ROOT)
case('корень прогона — обычный каталог', RUN_ROOT.is_dir(), True)
case('корень прогона не ссылка', RUN_ROOT.is_symlink(), False)
case('корень прогона пуст до проб', list(RUN_ROOT.iterdir()), [])

# На hosted Actions сама самопроверка не печатает аннотации GitHub: на зелёном
# прогоне их быть не должно. Признаки hosted снимаются на время проб и
# восстанавливаются в конце; проба отказа задаёт их явно у себя.
HOSTED_ENV = {name: os.environ.pop(name)
              for name in ('GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT')
              if name in os.environ}


def new_probe_dir(label):
    """Новый уникальный каталог пробы внутри своего корня; не переиспользуется."""
    return pathlib.Path(tempfile.mkdtemp(prefix='%s%s-' % (PROBE_PREFIX, label),
                                         dir=str(RUN_ROOT)))


def evidence_snapshot(root):
    """Слепок каталогов прогона: имя и время изменения; чужие пути не читаются."""
    if not root.is_dir():
        return {}
    return {p.name: p.stat().st_mtime_ns for p in root.iterdir()}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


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
# Слепок ДО проб: доказательство, что прогон ничего не перезаписал.
BEFORE_DIRS = evidence_snapshot(RUN_ROOT)
BEFORE_SCRIPT = digest(SCRIPT)

refusal_out = new_probe_dir('refuse')
print('Проба отказа, каталог (остаётся на диске):', refusal_out)
case('каталог пробы отказа новый', refusal_out.is_dir(), True)
case('каталог пробы отказа не существовал раньше',
     refusal_out.name in BEFORE_DIRS, False)
case('result.json до пробы отсутствует', (refusal_out / 'result.json').exists(), False)
sfb.OUT = refusal_out
code, stderr = quiet_call(sfb.refuse, 'проба отказа до сценария')
saved = json.loads((refusal_out / 'result.json').read_text(encoding='utf-8'))
case('отказ даёт код 2', code, 2)
case('отказ записан в result.json', saved.get('code'), 2)
case('причина записана', saved.get('reason'), 'проба отказа до сценария')
case('исход записан', saved.get('outcome'), 'refused')
case('закрытые пути перечислены', saved.get('denyPaths'), list(sfb.DENY_PATHS))
case('причина напечатана', 'ОТКАЗ ДО СЦЕНАРИЯ' in stderr, True)
case('result.json создан, а не перезаписан', (refusal_out / 'result.json').is_file(), True)
sfb.OUT = None

# --- явный --out: создаётся только новый каталог, занятый не трогаем ---------
# Проба безопасная: занятый каталог — собственный новый каталог пробы с одним
# файлом-маркером. Реальный prepare_out до исправления принимал его и возвращал
# тот же путь; после исправления обязан отказать, ничего туда не записав.
out_taken = new_probe_dir('out-taken')
marker = out_taken / 'marker.txt'
marker.write_text('чужой файл, не перезаписывать\n', encoding='utf-8')
taken_before = sorted((p.name, p.stat().st_size, p.stat().st_mtime_ns)
                      for p in out_taken.iterdir())

try:
    prepared = sfb.prepare_out(str(out_taken))
    prepared_outcome = 'принял занятый каталог: %s' % prepared
except SystemExit as error:
    prepared_outcome = 'отказ %s' % error.code
except Exception as error:
    prepared_outcome = 'отказ %s' % type(error).__name__
case('явный занятый каталог не принимается',
     prepared_outcome.startswith('отказ'), True)
case('занятый каталог после проверки prepare_out не изменился',
     sorted((p.name, p.stat().st_size, p.stat().st_mtime_ns)
            for p in out_taken.iterdir()), taken_before)
case('в занятом каталоге нет result.json',
     (out_taken / 'result.json').exists(), False)

# Полный путь отказа: main вызывает open_out, тот превращает занятый каталог в
# понятный отказ с кодом 2 и пишет результат ТОЛЬКО в свежий уникальный каталог.
old_out_root, old_out = sfb.OUT_ROOT, sfb.OUT
sfb.OUT_ROOT = RUN_ROOT
sfb.OUT = None
open_out = getattr(sfb, 'open_out', None)
if open_out is None:
    out_code, out_stderr, out_refusal = 'нет open_out', '', None
else:
    out_code, out_stderr = quiet_call(open_out, str(out_taken))
    out_refusal = sfb.OUT
sfb.OUT = None
sfb.OUT_ROOT = old_out_root
case('занятый явный каталог даёт отказ 2', out_code, 2)
case('причина отказа называет существующий каталог',
     'уже существует' in out_stderr, True)
case('занятый каталог не получил новых файлов',
     sorted((p.name, p.stat().st_size, p.stat().st_mtime_ns)
            for p in out_taken.iterdir()), taken_before)
case('отказ не записан в занятый каталог',
     (out_taken / 'result.json').exists(), False)
case('отказ записан только в свежий каталог',
     out_refusal is not None and out_refusal != out_taken and out_refusal.is_dir(), True)
case('свежий каталог отказа внутри корня проб',
     out_refusal is not None and out_refusal.parent == RUN_ROOT, True)
case('свежий каталог отказа новый',
     out_refusal is None or out_refusal.name in BEFORE_DIRS, False)
if out_refusal is not None and (out_refusal / 'result.json').is_file():
    saved_out = json.loads((out_refusal / 'result.json').read_text(encoding='utf-8'))
else:
    saved_out = {}
print('Сохранён отказ занятого каталога:', out_refusal)
case('отказ занятого каталога имеет код 2', saved_out.get('code'), 2)
case('отказ занятого каталога назван',
     'уже существует' in saved_out.get('reason', ''), True)
case('свежий каталог отказа не ссылка',
     out_refusal is not None and not out_refusal.is_symlink(), True)

# Явный --out, которого ещё нет: создаётся ровно один новый каталог; повторно
# тот же путь уже не принимается и ничего в него не дописывает.
explicit_parent = new_probe_dir('explicit')
explicit_new = explicit_parent / 'out-new'
prepared_new = sfb.prepare_out(str(explicit_new))
case('новый явный каталог создан', explicit_new.is_dir(), True)
case('prepare_out вернул именно новый каталог',
     prepared_new, explicit_new.resolve())
try:
    sfb.prepare_out(str(explicit_new))
    repeat_outcome = 'принял повторно'
except SystemExit as error:
    repeat_outcome = 'отказ %s' % error.code
except Exception as error:
    repeat_outcome = 'отказ %s' % type(error).__name__
case('повторно занятый явный каталог не принимается',
     repeat_outcome.startswith('отказ'), True)
case('в новом явном каталоге после повтора пусто',
     list(explicit_new.iterdir()), [])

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


with_probe = {}

apply_out = new_probe_dir('apply')
print('Проба подмены, каталог (остаётся на диске):', apply_out)
case('каталог подмены пуст до пробы', list(apply_out.iterdir()), [])
case('каталог подмены не существовал раньше', apply_out.name in BEFORE_DIRS, False)
sfb.OUT = apply_out
text, info = sfb.negative_core_text(synth(True), synth(False))
case('старое сохранение вставлено', info['old_save'] in text, True)
case('новое сохранение удалено', info['new_save'] in text, False)
case('старая выгрузка вставлена', info['old_export'] in text, True)
case('текст изменился', text != synth(True), True)
case('успешная подмена сама файлов не пишет', list(apply_out.iterdir()), [])
sfb.OUT = None
# Результат пробы сохраняется на диске: каталог новый, перезаписи нет.
substituted_path = apply_out / 'substituted-core.js'
pieces_path = apply_out / 'pieces.txt'
substituted_path.write_text(text, encoding='utf-8')
pieces_path.write_text('старое сохранение\n' + info['old_save']
                       + '\nстарая выгрузка PNG\n' + info['old_export'],
                       encoding='utf-8')
print('Сохранён результат подмены:', substituted_path)
print('Сохранены куски подмены:', pieces_path)
case('результат подмены сохранён в новый файл',
     substituted_path.read_text(encoding='utf-8'), text)
case('в каталоге подмены только новые файлы',
     sorted(p.name for p in apply_out.iterdir()),
     ['pieces.txt', 'substituted-core.js'])

equal_out = new_probe_dir('equal')
print('Проба совпадения копии, каталог (остаётся на диске):', equal_out)
case('каталог совпадения не существовал раньше', equal_out.name in BEFORE_DIRS, False)
case('result.json до пробы совпадения отсутствует',
     (equal_out / 'result.json').exists(), False)
sfb.OUT = equal_out
code, stderr = quiet_call(sfb.negative_core_text, synth(True), synth(True))
saved_equal = json.loads((equal_out / 'result.json').read_text(encoding='utf-8'))
print('Сохранён отказ пробы совпадения:', equal_out / 'result.json')
case('совпадение копии отвергнуто', code, 2)
case('причина «нечего подменять» названа', 'нечего подменять' in stderr, True)
case('отказ совпадения записан в свой result.json',
     'нечего подменять' in saved_equal.get('reason', ''), True)
sfb.OUT = None

noparse_out = new_probe_dir('noparse')
print('Проба сборки без чтения ответа, каталог (остаётся на диске):', noparse_out)
case('каталог без чтения ответа не существовал раньше',
     noparse_out.name in BEFORE_DIRS, False)
case('result.json до пробы без чтения ответа отсутствует',
     (noparse_out / 'result.json').exists(), False)
sfb.OUT = noparse_out
# Сборка без чтения ответа оболочки: подменять нечего, проверка обязана отказать.
code, stderr = quiet_call(sfb.negative_core_text, synth(False), synth(True))
saved_noparse = json.loads((noparse_out / 'result.json').read_text(encoding='utf-8'))
print('Сохранён отказ пробы без чтения ответа:', noparse_out / 'result.json')
case('сборка без чтения ответа отвергнута', code, 2)
case('причина «нет чтения ответа» названа', 'нет чтения ответа' in stderr, True)
case('отказ без чтения ответа записан в свой result.json',
     'нет чтения ответа' in saved_noparse.get('reason', ''), True)
sfb.OUT = None

with_probe.update(refusal=refusal_out, apply=apply_out, equal=equal_out,
                  noparse=noparse_out, out_taken=out_taken,
                  explicit=explicit_parent)
if out_refusal is not None:
    with_probe['out_refusal'] = out_refusal

# --- явный --out: ссылки (включая битую) и компоненты пути -------------------
# Ссылки в пробах НЕ создаются: путь проверяется на модели файловой системы
# в памяти. Модель отдаёт lstat-подобный ответ для каждого компонента;
# «link» означает ссылку, цель которой может отсутствовать (битая ссылка).
def modeled_problem(raw, entries):
    fn = getattr(sfb, 'out_path_problem', None)
    if fn is None:
        return 'нет проверки пути без ссылок'
    def fake_lstat(path):
        kind = entries.get(path)
        if kind is None:
            raise FileNotFoundError(path)
        if kind == 'error':
            raise PermissionError('нет доступа')
        modes = {'dir': stat.S_IFDIR | 0o755,
                 'file': stat.S_IFREG | 0o644,
                 'link': stat.S_IFLNK | 0o777}
        return types.SimpleNamespace(st_mode=modes[kind])
    try:
        problem, _message = fn(raw, lstat=fake_lstat)
    except Exception as error:
        return 'исключение %s: %s' % (type(error).__name__, error)
    return problem.__name__ if problem is not None else None


case('ссылка в конечном компоненте отвергается',
     modeled_problem('/qa-link', {'/qa-link': 'link'}), 'OutputLink')
case('битая ссылка в конечном компоненте отвергается',
     modeled_problem('/qa-broken-target', {'/qa-broken-target': 'link'}), 'OutputLink')
case('ссылка в родительском компоненте отвергается',
     modeled_problem('/qa-parent-link/new', {'/qa-parent-link': 'link'}), 'OutputLink')
case('ссылка глубже в компонентах отвергается',
     modeled_problem('/qa-deep/linkdir/new',
                     {'/qa-deep': 'dir', '/qa-deep/linkdir': 'link'}), 'OutputLink')
case('занятый каталог в модели отвергается',
     modeled_problem('/qa-dir', {'/qa-dir': 'dir'}), 'OutputExists')
case('занятый файл в модели отвергается',
     modeled_problem('/qa-dir/file', {'/qa-dir': 'dir', '/qa-dir/file': 'file'}),
     'OutputExists')
case('компонент-файл в пути отвергается',
     modeled_problem('/qa-dir/file/new',
                     {'/qa-dir': 'dir', '/qa-dir/file': 'file'}), 'OutputInvalid')
case('ошибка проверки компонента даёт отказ',
     modeled_problem('/qa-denied', {'/qa-denied': 'error'}), 'OutputInvalid')
case('новый путь в модели допускается',
     modeled_problem('/qa-new', {}), None)
case('новый путь под существующим каталогом допускается',
     modeled_problem('/qa-dir/new', {'/qa-dir': 'dir'}), None)

# Полный путь отказа на ссылке: без создания ссылок подменяем только функцию
# проверки пути в памяти; open_out обязан дать код 2 и записать result.json
# в свежий каталог внутри корня проб, а не в указанный путь.
link_code, link_stderr, link_refusal = 'нет out_path_problem', '', None
if getattr(sfb, 'out_path_problem', None) is not None and hasattr(sfb, 'OutputLink'):
    old_problem_fn = sfb.out_path_problem
    old_out_root, old_out = sfb.OUT_ROOT, sfb.OUT
    sfb.OUT_ROOT = RUN_ROOT
    sfb.OUT = None
    sfb.out_path_problem = lambda raw, lstat=None: (
        sfb.OutputLink, 'ссылка в пути вывода недопустима: /qa-broken/out')
    try:
        link_code, link_stderr = quiet_call(sfb.open_out, '/qa-broken/out')
        link_refusal = sfb.OUT
    finally:
        sfb.out_path_problem = old_problem_fn
        sfb.OUT = None
        sfb.OUT_ROOT = old_out_root
if link_refusal is not None:
    with_probe['link_refusal'] = link_refusal
saved_link = {}
if link_refusal is not None and (link_refusal / 'result.json').is_file():
    saved_link = json.loads((link_refusal / 'result.json').read_text(encoding='utf-8'))
    print('Сохранён отказ ссылочного пути:', link_refusal / 'result.json')
case('ссылочный явный путь даёт отказ 2', link_code, 2)
case('причина отказа называет ссылку', 'ссылка' in link_stderr.lower(), True)
case('отказ ссылки имеет код 2 в result.json', saved_link.get('code'), 2)
case('отказ ссылки имеет reasonCode out-link',
     saved_link.get('reasonCode'), 'out-link')
case('свежий каталог отказа ссылки внутри корня проб',
     link_refusal is not None and link_refusal.parent == RUN_ROOT, True)
case('свежий каталог отказа ссылки новый',
     link_refusal is not None and link_refusal.name not in BEFORE_DIRS, True)
case('в указанный ссылочный путь ничего не записано',
     link_refusal is not None and not pathlib.Path('/qa-broken/out').exists(), True)

# --- отрицательный контроль: RED только при доказанном ложном успехе ---------
def old_verdict(codes):
    """ПРЕЖНЕЕ правило до R2 (было в negative-ветке): FALSE_SUCCESS без
    SCENARIO — уже 0. Оставлено здесь как воспроизведение дефекта (RED)."""
    if not codes:
        return 3
    if 'FALSE_SUCCESS' in codes and 'SCENARIO' not in codes:
        return 0
    return 1


GOOD_EVIDENCE = {
    'firstCalls': 1, 'firstValidPng': True,
    'refusalVisible': True, 'refusalFalseSuccess': True,
    'retryCalls': 2, 'retryValidPng': True,
    'retrySuccessVisible': True, 'links': 0,
}
CLEAN_RED = ['FALSE_SUCCESS', 'NOT_ERROR', 'NO_REASON']


def verdict(codes, **changes):
    data = dict(GOOD_EVIDENCE)
    data.update(changes)
    return sfb.negative_verdict(codes, data)


# RED до исправления: прежнее правило засчитывало сломанный прогон с
# посторонними проблемами и с неизвестным кодом.
MIXED = ['FALSE_SUCCESS', 'PAGEERROR', 'EXTERNAL', 'NO_BRIDGE', 'NOT_VISIBLE']
case('RED до исправления: PAGEERROR+EXTERNAL+NO_BRIDGE+NOT_VISIBLE засчитаны',
     old_verdict(MIXED), 0)
case('RED до исправления: неизвестная проблема тоже засчитана',
     old_verdict(['FALSE_SUCCESS', 'WEIRD_NEW_CODE']), 0)

# GREEN: засчитывается только ложный успех и прямо сопутствующие ему проблемы.
case('GREEN: ложный успех с NOT_ERROR и NO_REASON засчитан',
     verdict(CLEAN_RED)[0], 0)
case('GREEN: исход red-caught', verdict(CLEAN_RED)[1], 'red-caught')
case('GREEN: ложный успех без сопутствующих проблем засчитан',
     verdict(['FALSE_SUCCESS'])[0], 0)
case('GREEN: смесь тех же четырёх проблем не засчитана', verdict(MIXED)[0], 1)
case('GREEN: смесь с четырьмя проблемами — negative-failed',
     verdict(MIXED)[1], 'negative-failed')
case('GREEN: причина перечисляет посторонние проблемы',
     all(code in verdict(MIXED)[2] for code in ('PAGEERROR', 'EXTERNAL',
                                               'NO_BRIDGE', 'NOT_VISIBLE')), True)

# Тесты смешанных ошибок: любая посторонняя проблема, включая неизвестную,
# запрещает зачёт RED.
for extra in ('PAGEERROR', 'EXTERNAL', 'CONSOLE', 'LOCAL', 'DENIED_API',
              'DENIED_SERVER', 'NO_BRIDGE', 'NOT_VISIBLE', 'CALLS', 'NOT_PNG',
              'RETRY_FILE', 'NO_BRIDGE_RETRY', 'DOWNLOAD', 'SCENARIO',
              'NO_SUCCESS', 'RETRY_ERROR', 'TOAST_STUCK', 'TOAST_TRAP', 'UI',
              'LIMITS', 'WEIRD_NEW_CODE', 'неизвестная'):
    case('GREEN: FALSE_SUCCESS + %s не засчитана' % extra,
         verdict(CLEAN_RED + [extra])[0], 1)
    case('GREEN: FALSE_SUCCESS + %s даёт negative-failed' % extra,
         verdict(CLEAN_RED + [extra])[1], 'negative-failed')

# Неполное доказательство: нет одного валидного PNG, видимого ложного успеха
# или успешного повтора — RED не засчитан.
case('GREEN: вызовов моста на первом PNG не один',
     verdict(CLEAN_RED, firstCalls=2)[0], 1)
case('GREEN: первый PNG не подтверждён на границе',
     verdict(CLEAN_RED, firstValidPng=False)[0], 1)
case('GREEN: ложный успех не виден человеку',
     verdict(CLEAN_RED, refusalVisible=False)[0], 1)
case('GREEN: при отказе нет текста успеха',
     verdict(CLEAN_RED, refusalFalseSuccess=False)[0], 1)
case('GREEN: вызовов моста на повторе не два',
     verdict(CLEAN_RED, retryCalls=1)[0], 1)
case('GREEN: повтор не подтвердил тот же PNG',
     verdict(CLEAN_RED, retryValidPng=False)[0], 1)
case('GREEN: успешный повтор не показан человеку',
     verdict(CLEAN_RED, retrySuccessVisible=False)[0], 1)
case('GREEN: появились ссылки-скачивания',
     verdict(CLEAN_RED, links=2)[0], 1)
case('GREEN: пустые доказательства не засчитаны',
     sfb.negative_verdict(CLEAN_RED, {})[0], 1)

# Без проблем и без ложного успеха — не RED (код 3), посторонние без
# FALSE_SUCCESS — не засчитаны (код 1).
case('GREEN: проблем нет — negative-not-caught',
     sfb.negative_verdict([], GOOD_EVIDENCE)[0], 3)
case('GREEN: проблем нет, доказательств нет — тоже 3',
     sfb.negative_verdict([], {})[0], 3)
case('GREEN: только посторонняя проблема без FALSE_SUCCESS',
     sfb.negative_verdict(['PAGEERROR'], GOOD_EVIDENCE)[0], 1)
case('GREEN: NOT_ERROR и NO_REASON без FALSE_SUCCESS',
     sfb.negative_verdict(['NOT_ERROR', 'NO_REASON'], GOOD_EVIDENCE)[0], 1)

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
case('вердикт отрицательного контроля вынесен в функцию',
     'def negative_verdict(' in SOURCE, True)
case('допустимы только ложный успех и две сопутствующие проблемы',
     tuple(sfb.NEGATIVE_ALLOWED), ('FALSE_SUCCESS', 'NOT_ERROR', 'NO_REASON'))
case('прежнего правила broken_run в скрипте нет', 'broken_run' in SOURCE, False)
case('сценарий сам заполняет доказательства отрицательного контроля',
     "evidence['firstValidPng']" in SOURCE
     and "evidence['retryValidPng']" in SOURCE
     and "evidence['retrySuccessVisible']" in SOURCE, True)
case('отрицательная ветка использует общий вердикт',
     'negative_verdict(' in SOURCE.split("if mode == 'negative':", 1)[1][:300], True)
case('явный каталог вывода создаётся только новый',
     'exist_ok=False' in SOURCE.split('def prepare_out', 1)[1][:700], True)
case('занятый каталог вывода даёт отказ с кодом 2',
     'def open_out(' in SOURCE and 'reasonCode=' in SOURCE.split('def open_out(', 1)[1][:500],
     True)
case('main открывает вывод через проверку занятости',
     'OUT = open_out(args.out)' in SOURCE, True)
case('занятый каталог не открывается на запись',
     'out.mkdir(parents=True, exist_ok=True)' in SOURCE, False)
_prepare_out_src = SOURCE.split('def prepare_out', 1)[1].split('\ndef open_out', 1)[0]
case('подготовка вывода не раскрывает ссылки через resolve',
     '.resolve()' not in _prepare_out_src, True)
case('подготовка вывода проверяет путь через lstat',
     'out_path_problem' in _prepare_out_src
     and 'lstat=os.lstat' in _prepare_out_src, True)
case('open_out превращает любой отказ вывода в код 2',
     'except OutputRefused' in SOURCE.split('def open_out', 1)[1][:600], True)
case('сценарий открывает реальную вкладку отчёта штатной кнопкой',
     "REPORT_NAV = '#nav-report'" in SOURCE and 'switchTab' in SOURCE
     and 'report_nav.click' in SOURCE, True)
case('сценарий не прячет чужие вкладки вручную',
     "if (x !== tab) x.style.display = 'none';" in SOURCE, False)

# --- безопасная диагностика отказа: закрытые значения, этап и счётчики -------
# Аннотация нужна для hosted Actions, где логи и артефакты упавшего шага могут
# быть недоступны. Проверяется главное: в строку не попадают ни строки
# страницы, ни пути, ни env, ни тексты исключений, ни токены, ни сырые данные.
DIAG_PHASES = getattr(sfb, 'DIAG_PHASES', ())
DIAG_STAGES = getattr(sfb, 'DIAG_STAGES', ())
DIAG_EXC = getattr(sfb, 'DIAG_EXC', ())
DIAG_REASONS = getattr(sfb, 'DIAG_REASONS', ())
report_fn = getattr(sfb, 'failure_report', None)
formatter = getattr(sfb, 'format_line', None)
annotate_fn = getattr(sfb, 'annotate', None)
should = getattr(sfb, 'should_annotate', None)
exc_token = getattr(sfb, 'exception_token', None)
exc_line = getattr(sfb, 'exception_line', None)

case('диагностика: закрытые исходы объявлены',
     set(DIAG_PHASES) >= {'refused', 'scenario', 'checks', 'negative', 'ok'}, True)
case('диагностика: закрытые этапы объявлены',
     set(DIAG_STAGES) >= {'environment', 'delivery', 'graphics', 'sandbox', 'page',
                          'refusal', 'retry', 'verdict', 'unknown'}, True)
case('диагностика: закрытые типы исключений объявлены',
     set(DIAG_EXC) >= {'none', 'timeout', 'os', 'value', 'runtime', 'other', 'unknown'}, True)
case('диагностика: закрытые коды причин объявлены',
     set(DIAG_REASONS) >= {'SCENARIO', 'NO_BRIDGE', 'out-link', 'refused',
                           'negative-not-caught', 'other', 'none'}, True)
case('диагностика: форма строки есть', callable(formatter) and callable(report_fn), True)
case('диагностика: признак hosted решает печать',
     None if should is None else (should(False, 1), should(True, 0), should(True, 1),
                                  should(True, 2), should(True, 3)),
     (False, False, True, True, True))
case('диагностика: тип исключения по закрытому списку есть', callable(exc_token), True)
case('диагностика: номер строки теста есть', callable(exc_line), True)

if callable(report_fn) and callable(formatter):
    def diag_line(codes=(), mode='green', code=1, stage='refusal', exc='none', line=0,
                  reason=None, **counts):
        report = report_fn(list(codes), mode, code, stage, exc=exc, line=line,
                           reason=reason, **counts)
        return formatter(report)

    PLAIN = diag_line(['NO_BRIDGE'])
    case('диагностика: провал печатается как ::error::',
         PLAIN.startswith('::error::save-failure: '), True)
    case('диагностика: причина из закрытого списка', 'reason=NO_BRIDGE' in PLAIN, True)
    case('диагностика: этап назван', 'stage=refusal' in PLAIN, True)
    case('диагностика: строка одна', '\n' not in PLAIN, True)
    case('диагностика: счётчики в строке',
         all(field in PLAIN for field in ('problems=', 'pageErrors=', 'consoleErrors=',
                                          'blocked=', 'local=', 'reasons=')), True)
    case('диагностика: успех не выдаётся за отказ',
         report_fn([], 'green', 0, 'verdict')['phase'], 'ok')
    case('диагностика: прерванный сценарий — phase=scenario',
         'phase=scenario' in diag_line(['SCENARIO'], exc='timeout', line=137, problems=1), True)
    case('диагностика: тип исключения и номер строки в строке',
         all(part in diag_line(['SCENARIO'], exc='timeout', line=137)
             for part in ('exc=timeout', 'line=137')), True)
    case('диагностика: код возврата не подменяется',
         'code=1' in diag_line(['SCENARIO']), True)
    case('диагностика: отказ до сценария — phase=refused',
         'phase=refused' in diag_line([], code=2, reason='out-link'), True)
    case('диагностика: код причины отказа из закрытого списка',
         'reason=out-link' in diag_line([], code=2, reason='out-link'), True)
    case('диагностика: чужой код причины заменяется на other',
         'reason=other' in diag_line([], code=2, reason='secret token=abc'), True)
    case('диагностика: отрицательный контроль без RED — phase=negative',
         all(part in diag_line([], mode='negative', code=3)
             for part in ('phase=negative', 'reason=negative-not-caught', 'code=3')), True)
    case('диагностика: отрицательный контроль с провалом',
         'phase=negative' in diag_line(['FALSE_SUCCESS'], mode='negative', code=1), True)

    # Подделки: недоверенный ввод во всех полях сразу. В аннотацию не должно
    # попасть ничего, кроме закрытых значений и неотрицательных счётчиков.
    FORGED = ['NO_BRIDGE', 'secret', 'token=abc', 'http://127.0.0.1:9/x',
              'C:\\Users\\x', 'line\ninjection']
    forged = diag_line(FORGED, stage='stage secret token=abc',
                       exc='RuntimeError secret token=abc', line='137 token=abc',
                       problems=True, page_errors='9', console_errors=-4,
                       blocked='x', local=2)
    case('подделка: сырые значения не попали в аннотацию',
         all(raw not in forged for raw in ('secret', 'token=abc', '127.0.0.1', 'C:',
                                           '/x', 'injection')), True)
    case('подделка: первая разрешённая причина названа', 'reason=NO_BRIDGE' in forged, True)
    case('подделка: число причин посчитано', 'reasons=6' in forged, True)
    case('подделка: чужой этап — unknown', 'stage=unknown' in forged, True)
    case('подделка: чужой тип исключения — unknown', 'exc=unknown' in forged, True)
    case('подделка: чужой номер строки — 0', 'line=0' in forged, True)
    case('подделка: счётчики — только неотрицательные целые',
         all(part in forged for part in ('problems=0', 'pageErrors=0',
                                         'consoleErrors=0', 'blocked=0', 'local=2')), True)
    case('подделка: одна строка без переводов', forged.count('\n'), 0)
    case('подделка: все теги ::error:: только save-failure',
         set(re.findall(r'::error::([a-z-]+)', SOURCE)), {'save-failure'})
    case('подделка: формат строки объявлен ровно в двух местах',
         SOURCE.split('"""', 2)[2].count('::error::save-failure:'), 2)
    case('диагностика: печать только при отказе', 'if not should_annotate(' in SOURCE, True)
    case('диагностика: аннотация не попадает в result.json',
         all(key not in SOURCE for key in ("'diagnostics'", "'annotation'")), True)

    stage_literals = re.findall(r"DIAG\['stage'\] = '([^']*)'", SOURCE)
    case('диагностика: этапы сценария расставлены', len(stage_literals) >= 8, True)
    case('диагностика: все этапы из закрытого списка',
         sorted(set(stage_literals) - set(DIAG_STAGES)), [])
    case('диагностика: все коды провалов разрешены',
         sorted(set(re.findall(r"fail\('([A-Z_]+)'", SOURCE)) - set(DIAG_REASONS)), [])
    case('диагностика: все коды отказов разрешены',
         sorted(set(re.findall(r"reason_code = '([a-z-]+)'", SOURCE)) - set(DIAG_REASONS)), [])
    case('диагностика: исходный код возврата и условия сохранены',
         "return code" in SOURCE and "fail('SCENARIO'" in SOURCE
         and "'outcome': outcome," in SOURCE and "'code': code," in SOURCE, True)
    case('диагностика: исключение сценария даёт тип и строку',
         "DIAG['exc']" in SOURCE and "DIAG['line']" in SOURCE, True)

if callable(annotate_fn):
    silent = io.StringIO()
    with contextlib.redirect_stdout(silent):
        annotate_fn(True, 0, 'green', [], {})
    case('успех: аннотации нет', silent.getvalue(), '')
    silent = io.StringIO()
    with contextlib.redirect_stdout(silent):
        annotate_fn(False, 1, 'green', ['NO_BRIDGE'], {})
    case('локально: аннотации нет', silent.getvalue(), '')
    loud = io.StringIO()
    with contextlib.redirect_stdout(loud):
        annotate_fn(True, 1, 'green', ['NO_BRIDGE'], {'problems': 1})
    case('hosted: отказ даёт одну аннотацию',
         loud.getvalue().count('::error::save-failure:'), 1)

if callable(exc_token):
    case('типы исключений: TimeoutError — timeout', exc_token(TimeoutError('x')), 'timeout')
    case('типы исключений: ValueError — value', exc_token(ValueError('x')), 'value')
    case('типы исключений: JSONDecodeError — json',
         exc_token(json.JSONDecodeError('x', 'y', 0)), 'json')
    case('типы исключений: OSError — os', exc_token(OSError('x')), 'os')
    case('типы исключений: RuntimeError — runtime', exc_token(RuntimeError('x')), 'runtime')
    case('типы исключений: незнакомый — other',
         exc_token(type('Evil', (Exception,), {})('x')), 'other')
    case('типы исключений: текст не печатается',
         'secret' not in exc_token(RuntimeError('secret token=abc')), True)

if callable(exc_line):
    captured_line_error = None
    try:
        raise RuntimeError('secret token=abc')
    except RuntimeError as line_error:
        captured_line_error = line_error
        _tb = line_error.__traceback__
        while _tb is not None and _tb.tb_next is not None:
            _tb = _tb.tb_next
        EXPECTED_LINE = _tb.tb_lineno if _tb is not None else 0
    case('номер строки: положительный', EXPECTED_LINE > 0, True)
    case('номер строки: найден в этом файле',
         exc_line(captured_line_error, path=__file__), EXPECTED_LINE)
    case('номер строки: без следа — 0', exc_line(ValueError('x')), 0)
    case('номер строки: чужой файл — 0',
         exc_line(captured_line_error, path='/qa/нет-такого-файла.py'), 0)

# Аннотация самого отказа: причина отказа (с путём и токеном) не печатается.
diag_out = new_probe_dir('diag-refuse')
print('Проба аннотации отказа, каталог (остаётся на диске):', diag_out)
case('каталог пробы аннотации пуст до пробы', list(diag_out.iterdir()), [])
case('каталог пробы аннотации не существовал раньше', diag_out.name in BEFORE_DIRS, False)
SAVED_HOSTED = {name: os.environ.get(name)
                for name in ('GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT')}
os.environ['GITHUB_ACTIONS'] = 'true'
os.environ['RUNNER_ENVIRONMENT'] = 'github-hosted'
sfb.OUT = diag_out
annotated_out = io.StringIO()
annotated_code = None
try:
    with contextlib.redirect_stdout(annotated_out), \
            contextlib.redirect_stderr(io.StringIO()):
        sfb.refuse('секрет /tmp/путь token=abc', reasonCode='out-link')
except SystemExit as error:
    annotated_code = error.code
finally:
    for name, value in SAVED_HOSTED.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value
    sfb.OUT = None
ANNOTATED = annotated_out.getvalue()
case('отказ hosted: код возврата 2 сохранён', annotated_code, 2)
case('отказ hosted: ровно одна аннотация',
     ANNOTATED.count('::error::save-failure:'), 1)
case('отказ hosted: причина отказа не напечатана',
     all(raw not in ANNOTATED for raw in ('секрет', 'token=abc', '/tmp')), True)
case('отказ hosted: исход refused и этап из закрытого списка',
     'phase=refused' in ANNOTATED and 'stage=output' in ANNOTATED, True)
case('отказ hosted: код причины out-link', 'reason=out-link' in ANNOTATED, True)
with_probe['diag_refuse'] = diag_out

# --- этап первого отказа не затирается переходом в policy/verdict ------------
# Поведенческая проба без браузера: отказ отмечается на sandbox или раньше
# повтора, затем идёт обычный ход проверки (policy, verdict). Аннотация обязана
# сохранить этап ПЕРВОГО отказа и фактическую строку исключения.
mark_fn = getattr(sfb, 'mark_failure', None)
record_exc = getattr(sfb, 'record_scenario_exception', None)
case('этап первого отказа: отметка отказа есть', callable(mark_fn), True)
case('этап первого отказа: запись исключения сценария есть', callable(record_exc), True)
case('этап первого отказа: annotate берёт сохранённый этап',
     "DIAG.get('failed_stage')" in SOURCE, True)
case('этап первого отказа: первый отказ отмечается',
     'mark_failure()' in SOURCE and "DIAG['failed_stage']" in SOURCE, True)

if callable(annotate_fn):
    def first_failure_line(stage, later=('policy', 'verdict'), code=1,
                           codes=('NO_BRIDGE',)):
        sfb.DIAG.update(stage=stage, exc='none', line=0, failed_stage=None)
        if callable(mark_fn):
            mark_fn()
        for name in later:
            sfb.DIAG['stage'] = name
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            sfb.annotate(True, code, 'green', list(codes), {'problems': len(codes)})
        return buf.getvalue()

    SANDBOX_LINE = first_failure_line('sandbox')
    case('этап первого отказа: sandbox не заменён итогом',
         'stage=sandbox' in SANDBOX_LINE and 'stage=verdict' not in SANDBOX_LINE, True)
    REFUSAL_LINE = first_failure_line('refusal', later=('retry', 'policy', 'verdict'))
    case('этап первого отказа: ранний отказ до повтора сохранён',
         'stage=refusal' in REFUSAL_LINE and 'stage=retry' not in REFUSAL_LINE, True)
    case('этап первого отказа: строки по одной',
         SANDBOX_LINE.strip().count('\n') + REFUSAL_LINE.strip().count('\n'), 0)

    # Отказ, который появился только на сверке политики или в итоге, называет
    # свой этап: сохранённая отметка не должна подменять его на чужой.
    sfb.DIAG.update(stage='policy', exc='none', line=0, failed_stage=None)
    policy_buf = io.StringIO()
    with contextlib.redirect_stdout(policy_buf):
        sfb.annotate(True, 1, 'green', ['DENIED_API'], {'problems': 1})
    case('поздний отказ: этап policy сохранён',
         'stage=policy' in policy_buf.getvalue(), True)
    sfb.DIAG.update(stage='verdict', exc='none', line=0, failed_stage=None)
    verdict_buf = io.StringIO()
    with contextlib.redirect_stdout(verdict_buf):
        sfb.annotate(True, 1, 'green', ['FALSE_SUCCESS'], {'problems': 1})
    case('поздний отказ: этап verdict сохранён',
         'stage=verdict' in verdict_buf.getvalue(), True)

if callable(record_exc) and callable(annotate_fn):
    sfb.DIAG.update(stage='graphics', exc='none', line=0, failed_stage=None)
    try:
        raise RuntimeError('secret token=abc')
    except RuntimeError as scenario_error:
        _tb2 = scenario_error.__traceback__
        while _tb2 is not None and _tb2.tb_next is not None:
            _tb2 = _tb2.tb_next
        EXC_LINE = _tb2.tb_lineno if _tb2 is not None else 0
        record_exc(scenario_error, path=__file__)
    sfb.DIAG['stage'] = 'policy'
    sfb.DIAG['stage'] = 'verdict'
    exc_buf = io.StringIO()
    with contextlib.redirect_stdout(exc_buf):
        sfb.annotate(True, 1, 'green', ['SCENARIO'], {'problems': 1},
                     exc=sfb.DIAG['exc'], line=sfb.DIAG['line'])
    EXC_TEXT = exc_buf.getvalue()
    case('исключение: строка найдена', EXC_LINE > 0, True)
    case('исключение: этап первого отказа сохранён',
         'stage=graphics' in EXC_TEXT, True)
    case('исключение: фактическая строка сохранена',
         'line=%d' % EXC_LINE in EXC_TEXT, True)
    case('исключение: тип по закрытому списку', 'exc=runtime' in EXC_TEXT, True)
    case('исключение: текст не напечатан', 'secret' not in EXC_TEXT, True)

# Вернуть диагностику в исходное состояние: следующие проверки от неё не зависят.
sfb.DIAG.update(stage='output', exc='none', line=0, failed_stage=None)

# --- hosted launch: тот же Chromium, песочница и headless без изменений ------
# Без явного executable_path Playwright на hosted Actions запускает
# headless-shell: запуск проходит, а служебная страница chrome://sandbox в нём
# не открывается (CI 155510236884, stage=sandbox exc=error). Поэтому проверяются
# ФАКТИЧЕСКИЕ аргументы штатного запуска, а не текст сценария: браузер и сеть
# здесь не нужны, вместо Playwright — подделка с теми же именами.


class FakeChromium:
    """Подделка штатного Chromium: запоминает аргументы запуска."""

    def __init__(self, path='/playwright/chromium-9999/chrome-linux/chrome'):
        self.executable_path = path
        self.calls = []

    def launch(self, **kwargs):
        self.calls.append(kwargs)
        return 'browser'


class FakePlaywright:
    def __init__(self):
        self.chromium = FakeChromium()


launch_hosted_fn = getattr(sfb, 'launch_hosted', None)
case('hosted launch: функция запуска есть', callable(launch_hosted_fn), True)
case('hosted launch: путь берётся у штатного Chromium',
     'executable_path=play.chromium.executable_path' in SOURCE, True)
case('hosted launch: путь не зашит в сценарии',
     ('/opt/' in SOURCE or 'chrome-linux' in SOURCE), False)
case('hosted launch: hosted-ветка использует общую функцию',
     'launch_hosted(play)' in SOURCE, True)
case('hosted launch: локальный путь gpu_browser не тронут',
     'launch(play, headless=True, chromium_sandbox=True)' in SOURCE, True)

if callable(launch_hosted_fn):
    FAKE = FakePlaywright()
    RESULT = launch_hosted_fn(FAKE)
    HOSTED_ARGS = FAKE.chromium.calls[0] if FAKE.chromium.calls else {}
    case('hosted launch: ровно один запуск', len(FAKE.chromium.calls), 1)
    case('hosted launch: браузер возвращён как есть', RESULT, 'browser')
    case('hosted launch: headless сохранён', HOSTED_ARGS.get('headless'), True)
    case('hosted launch: песочница сохранена',
         HOSTED_ARGS.get('chromium_sandbox'), True)
    case('hosted launch: аргументы прежние', HOSTED_ARGS.get('args'),
         ['--disable-dev-shm-usage'])
    case('hosted launch: путь Chromium взят у playwright',
         HOSTED_ARGS.get('executable_path'), FAKE.chromium.executable_path)
    case('hosted launch: лишних ключей нет', sorted(HOSTED_ARGS),
         ['args', 'chromium_sandbox', 'executable_path', 'headless'])

    # Никаких fallback: сбой запуска — это отказ, второй попытки нет.
    class BrokenChromium(FakeChromium):
        def launch(self, **kwargs):
            self.calls.append(kwargs)
            raise RuntimeError('запуск не удался token=abc')

    class BrokenPlaywright:
        def __init__(self):
            self.chromium = BrokenChromium()

    BROKEN = BrokenPlaywright()
    try:
        launch_hosted_fn(BROKEN)
        raised = False
    except RuntimeError:
        raised = True
    case('hosted launch: сбой не глотается', raised, True)
    case('hosted launch: второй попытки нет', len(BROKEN.chromium.calls), 1)
else:
    case('hosted launch: аргументы проверяемы', 'нет функции', 'есть функция')

# --- перезаписей нет: каталоги только этой пробы в своём корне запуска -------
AFTER_DIRS = evidence_snapshot(RUN_ROOT)
created = sorted(set(AFTER_DIRS) - set(BEFORE_DIRS))
expected_created = sorted(p.name for p in with_probe.values())
case('новые каталоги только этой пробы', created, expected_created)
case('прежние каталоги теста не изменены',
     {name: mtime for name, mtime in AFTER_DIRS.items() if name in BEFORE_DIRS},
     BEFORE_DIRS)
case('проверяемый скрипт не перезаписан', digest(SCRIPT), BEFORE_SCRIPT)
case('все пробы лежат прямо в корне запуска',
     all(p.parent == RUN_ROOT for p in with_probe.values()), True)
case('пробы не являются ссылками',
     all(not p.is_symlink() for p in with_probe.values()), True)
case('в корне проб нет ни одной ссылки',
     [str(p) for p in RUN_ROOT.rglob('*') if p.is_symlink()], [])
case('корень прогона остался на диске', RUN_ROOT.is_dir(), True)
case('корень прогона не был создан раньше',
     RUN_ROOT.name in BEFORE_DIRS, False)
for label, path in sorted(with_probe.items()):
    print('Сохранено (%s): %s' % (label, path))

os.environ.update(HOSTED_ENV)

failed = [c for c in CASES if not c[1]]
for name, ok, actual, expected in CASES:
    print(('OK   ' if ok else 'ПРОВАЛ ') + name)
    if not ok:
        print('       получено: %r, ожидалось: %r' % (actual, expected))
print()
print('Итог: %d из %d' % (len(CASES) - len(failed), len(CASES)))
sys.exit(1 if failed else 0)