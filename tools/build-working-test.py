#!/usr/bin/env python3
"""Build the isolated working-test application without touching TEST/production."""
import hashlib, json, re
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
APP=ROOT/'working-test'; SOURCE=APP/'source'
sha=lambda b: hashlib.sha256(b).hexdigest()
# №36: узкий список исключений из поставки (inputs и assets). Только
# firebase-storage не подключает ни одна страница; app/auth/firestore нужны
# synology/migration-export.html:16-18. Исходники и лицензии не удаляются.
# №37: 24 служебных материала tabel/tabel-v2 (документация, тесты, старые
# фото, патчи, правила, утилита, данные) не загружаются приложением; файлы
# остаются в репозитории и на диске. Список точный, не по расширениям.
# №38: весь старый каталог первого поколения working-test/tabel/ (35 файлов)
# отделён от комплекта; действующий tabel-v2 и файлы на диске не затрагиваются.
EXCLUDED = {
    'working-test/vendor/firebase-storage-compat-10.8.0.js',
    'working-test/tabel-v2/FIREBASE-SETUP.md',
    'working-test/tabel-v2/PLAN-2026-10-28.txt',
    'working-test/tabel-v2/README.md',
    'working-test/tabel-v2/request-address.test.mjs',
    'working-test/tabel/ACCEPTANCE.md',
    'working-test/tabel/CHANGED_FILES.txt',
    'working-test/tabel/CHANGELOG.md',
    'working-test/tabel/ETALON_PERVOGO_LISTA.jpg',
    'working-test/tabel/PROTECTED_CHANGES.md',
    'working-test/tabel/README.md',
    'working-test/tabel/SPECIFICATION.md',
    'working-test/tabel/firestore.sandbox.rules',
    'working-test/tabel/prepare-protected-diffs.py',
    'working-test/tabel/proposals/FIREBASE-READINESS-20261027.md',
    'working-test/tabel/proposals/firebase-integration-NOT-APPLIED.patch',
    'working-test/tabel/proposals/firebase-live-deployment.json',
    'working-test/tabel/proposals/firebase-live-integration.patch',
    'working-test/tabel/proposals/firebase-published-confirmation-20261027.jpg',
    'working-test/tabel/proposals/firestore.integrated-emulator.rules',
    'working-test/tabel/proposals/firestore.live-before-20261027.rules',
    'working-test/tabel/proposals/firestore.live-integrated.rules',
    'working-test/tabel/releases/3.4.16-files.txt',
    'working-test/tabel/releases/3.4.16.md',
    'working-test/tabel/test-results.json',
}
EXCLUDED_DIRS = {'working-test/tabel'}
def included(path):
    rel = path.relative_to(ROOT).as_posix()
    if rel in EXCLUDED:
        return False
    return not any(rel.startswith(d + '/') for d in EXCLUDED_DIRS)

def input_paths():
    inputs=[APP/'modules.json',Path(__file__)]+sorted(p for p in SOURCE.rglob('*') if p.is_file() and p.suffix in ('.js','.css','.html'))
    inputs += [APP/'src'/'pwa.js',ROOT/'manifest-working-test.webmanifest',APP/'app-map.json']
    inputs += sorted(p for d in ('tabel-v2','tabel','synology','vendor','icons') if (APP/d).is_dir() for p in (APP/d).rglob('*') if p.is_file() and included(p))
    return inputs

def build_id_for(inputs):
    return sha(b''.join(str(p.relative_to(ROOT)).encode()+p.read_bytes() for p in inputs))[:16]

def generated_module_paths(build_dir,spec):
    return sorted(build_dir/(m['name']+'.js') for m in spec['modules'] if m['kind']!='style')

def asset_paths(build_dir,spec):
    assets=[ROOT/'index-working-test.html',ROOT/'manifest-working-test.webmanifest',APP/'app-map.json']
    assets += sorted(p for d in ('src','tabel-v2','tabel','synology','vendor','icons') if (APP/d).is_dir() for p in (APP/d).rglob('*') if p.is_file() and included(p))
    assets += generated_module_paths(build_dir,spec)
    return list(dict.fromkeys(assets))

def body(module):
    if 'parts' in module:
        out=[]
        for part in module['parts']:
            if 'text' in part: out.append(part['text'])
            else:
                code=(SOURCE/part['source']).read_text()
                out.append(part.get('original_literal') if part.get('sha256')==sha(code.encode()) else json.dumps(code,ensure_ascii=False))
        return ''.join(out)
    return ''.join((SOURCE/p).read_text() for p in module['sources'])

def sync_pwa():
    # src/pwa.js канала — это source/src/pwa.js с префиксом WORKING_TEST_PWA_
    # (сообщения service worker'а). Раньше файл правили вручную и забывали,
    # из-за чего на сайте оставалась старая версия (см. опыт ошибок, п. 2).
    # Теперь он собирается из источника при каждой сборке.
    src=(SOURCE/'src'/'pwa.js').read_text()
    out=re.sub(r'(?:WORKING_)?TEST_PWA_','WORKING_TEST_PWA_',src)
    (APP/'src'/'pwa.js').write_text(out)

def build():
    sync_pwa()
    spec=json.loads((APP/'modules.json').read_text())
    inputs=input_paths()
    build_id=build_id_for(inputs)
    out=APP/'build'/build_id; out.mkdir(parents=True,exist_ok=True)
    html=(SOURCE/'shell.html').read_text(); html=re.sub(r'(<meta name="working-test-build" content=")[^"]+',r'\g<1>'+build_id,html)
    release=re.search(r'<meta name="working-test-version" content="([^"]+)"',html).group(1)
    for module in spec['modules']:
        code=body(module)
        if module['kind']=='style': tag='<style'+module.get('attributes','')+'>'+code+'</style>'
        else:
            name=module['name']+'.js'; (out/name).write_text(code)
            tag='<script'+module.get('attributes','')+' src="./working-test/build/'+build_id+'/'+name+'"></script>'
        html=html.replace('<!-- TEST-MODULE:'+module['name']+' -->',tag)
    (ROOT/'index-working-test.html').write_text(html)
    assets=asset_paths(out,spec)
    records=[{'url':'./'+str(p.relative_to(ROOT)),'sha256':sha(p.read_bytes())} for p in assets]
    sw=(SOURCE/'service-worker.js').read_text(); sw=re.sub(r"const VERSION = '[^']+';","const VERSION = '"+build_id+"';",sw); sw=re.sub(r'^const PREFIX = .*;$',"const PREFIX = 'samosval-working-test-shell-';",sw,flags=re.M); sw=re.sub(r'^const RECORDS = .*;$',lambda m:'const RECORDS = '+json.dumps(records,separators=(',',':'))+';',sw,flags=re.M); sw=sw.replace('index-test.html','index-working-test.html'); sw=re.sub(r'(?:WORKING_)?TEST_PWA_','WORKING_TEST_PWA_',sw)
    (ROOT/'sw-working-test.js').write_text(sw)
    (APP/'build-manifest.json').write_text(json.dumps({'version':build_id,'channel':'working-'+release,'baseline_commit':spec.get('baseline_commit'),'assets':records},indent=2)+'\n')
    # Лёгкий файл номера версии: страница проверяет его ПО СЕТИ в обход кэша
    # SW (он не входит в RECORDS и не перехватывается). Позволяет застрявшему
    # клиенту увидеть новую версию мгновенно.
    (ROOT/'version.json').write_text(json.dumps({'version':release,'build':build_id},ensure_ascii=False,separators=(',',':'))+'\n')
    print(json.dumps({'release':release,'build':build_id,'assets':len(records)}))
if __name__=='__main__': build()
