// Проверки аренды файлов без OpenCode: только node --test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  boardPath,
  chatName,
  checkAndClaim,
  conflictMessage,
  createLeaseGuard,
  filesIntersect,
  isTrackedPath,
  leaseExpired,
  normalizePath,
  resolveResourcePath,
} from './lease.js';

// Временный каталог доски на каждый тест: настоящую доску не трогаем.
function makeBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-lease-'));
  return {
    dir,
    env: { SAMOSVAL_TEAM_BOARD_DIR: dir },
    read() {
      return JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
    },
    write(data) {
      fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify(data));
    },
    clean() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const FILE_A = '/home/iluxa/samosval-dev/working-test/src/tabel.js';
const FILE_B = '/home/iluxa/samosval-dev/working-test/src/tabel.css';

// Событие разрешения в том виде, в каком его отдаёт OpenCode.
function editEvent(sessionID, resources) {
  return { action: 'edit', sessionID, resources, effect: 'allow' };
}

function guardFor(board, extra = {}) {
  const warnings = [];
  const guard = createLeaseGuard({
    env: { ...board.env, ...extra.env },
    getSession: extra.getSession ?? (async (sessionID) => ({
      title: extra.title ?? `чат ${sessionID}`,
      directory: '/home/iluxa/samosval-dev',
    })),
    warn: (text) => warnings.push(text),
  });
  return { guard, warnings };
}

test('свободный файл берётся в работу', async () => {
  const board = makeBoard();
  try {
    const { guard } = guardFor(board, { title: 'правка табеля' });
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);

    assert.equal(event.effect, 'allow', 'свободный файл не блокируется');
    assert.equal(event.message, undefined);

    const saved = board.read();
    const lease = saved.chats.ses_a;
    assert.ok(lease, 'аренда записана на чат');
    assert.deepEqual(lease.files, ['working-test/src/tabel.js'], 'путь записан относительно каталога сессии');
    assert.equal(lease.name, 'правка табеля');
    assert.equal(lease.ttl, 45, 'TTL аренды 45 минут');
  } finally {
    board.clean();
  }
});

test('чужой живой чат блокирует правку с понятным текстом', async () => {
  const board = makeBoard();
  try {
    board.write({
      chats: {
        ses_other: {
          chat: 'чат-сосед',
          name: 'чат-сосед',
          sessionID: 'ses_other',
          task: 'правка таблицы',
          files: ['working-test/src/tabel.js'],
          claimedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
          ttl: 45,
        },
      },
    });

    const { guard } = guardFor(board);
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);

    assert.equal(event.effect, 'deny', 'чужой живой чат — отказ');
    assert.match(event.message, /сейчас правит чат чат-сосед/);
    assert.match(event.message, /задача: правка таблицы/);
    assert.match(event.message, /взял в \d{2}:\d{2}/);
    assert.match(event.message, /Подожди или возьми другую задачу/);
  } finally {
    board.clean();
  }
});

test('относительный путь из OpenCode и запись доски в другом виде — один файл', async () => {
  const board = makeBoard();
  try {
    // Аренду записал другой чат через tools/team-board.mjs — путь абсолютный.
    board.write({
      chats: {
        ses_other: {
          chat: 'чат-сосед',
          name: 'чат-сосед',
          sessionID: 'ses_other',
          task: 'правка таблицы',
          files: [FILE_A],
          claimedAt: new Date(Date.now() - 60_000).toISOString(),
          heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
          ttl: 45,
        },
      },
    });

    const { guard } = guardFor(board);
    // OpenCode внутри проекта отдаёт путь относительно каталога сессии.
    const event = editEvent('ses_a', ['working-test/src/tabel.js']);
    await guard.evaluate(event);

    assert.equal(event.effect, 'deny', 'один файл в разных записях всё равно занят');
    assert.match(event.message, /сейчас правит чат чат-сосед/);
    assert.match(event.message, /\/home\/iluxa\/samosval-dev\/working-test\/src\/tabel\.js/);
  } finally {
    board.clean();
  }
});

test('собственная legacy-аренда под ключом имени чата не блокирует', async () => {
  const board = makeBoard();
  try {
    board.write({ chats: { 'название чата': {
      chat: 'название чата', sessionID: 'ses_a', files: ['working-test/src/tabel.js'],
      claimedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), ttl: 45,
    } } });
    const { guard } = guardFor(board);
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);
    assert.equal(event.effect, 'allow', 'свою аренду не принимаем за чужую из-за ключа записи');
  } finally {
    board.clean();
  }
});

test('своя аренда не блокирует', async () => {
  const board = makeBoard();
  try {
    const { guard } = guardFor(board);
    await guard.evaluate(editEvent('ses_a', [FILE_A]));

    const second = editEvent('ses_a', [FILE_A, FILE_B]);
    await guard.evaluate(second);

    assert.equal(second.effect, 'allow', 'свой же файл не блокируется');
    assert.deepEqual(
      board.read().chats.ses_a.files,
      ['working-test/src/tabel.js', 'working-test/src/tabel.css'],
    );
  } finally {
    board.clean();
  }
});

test('просроченная аренда не блокирует', async () => {
  const board = makeBoard();
  try {
    board.write({
      chats: {
        ses_old: {
          chat: 'старый чат',
          name: 'старый чат',
          sessionID: 'ses_old',
          task: 'старая задача',
          files: [FILE_A],
          claimedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
          heartbeatAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
          ttl: 45,
        },
      },
    });

    const { guard } = guardFor(board);
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);

    assert.equal(event.effect, 'allow', 'просроченная аренда не мешает');
    assert.ok(board.read().chats.ses_a, 'новый чат взял файл');
    assert.equal(board.read().chats.ses_old, undefined, 'просроченная запись убрана');
  } finally {
    board.clean();
  }
});

test('битый board.json не блокирует и пишет одну ошибку', async () => {
  const board = makeBoard();
  try {
    // Битая доска: JSON не разбирается.
    board.write({}); // сначала валидный файл, затем портим
    fs.writeFileSync(path.join(board.dir, 'board.json'), '{"chats": {обрыв');

    const { guard, warnings } = guardFor(board);
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);

    // Битый JSON читается как пустая доска — файл свободен, работа идёт.
    assert.equal(event.effect, 'allow', 'битый файл доски не блокирует');

    // А вот недоступный каталог доски — уже ошибка: она не блокирует,
    // но пишется в stderr ровно один раз.
    const broken = createLeaseGuard({
      env: {},
      boardDir: path.join(board.dir, 'board.json', 'вложенный'),
      getSession: async () => ({ title: 'чат', directory: '/home/iluxa/samosval-dev' }),
      warn: (text) => warnings.push(text),
    });
    const first = editEvent('ses_a', [FILE_A]);
    const second = editEvent('ses_a', [FILE_B]);
    await broken.evaluate(first);
    await broken.evaluate(second);

    assert.equal(first.effect, 'allow');
    assert.equal(second.effect, 'allow');
    assert.equal(warnings.length, 1, 'ошибка пишется один раз');
    assert.match(warnings[0], /team-lease/);
  } finally {
    board.clean();
  }
});

test('выключатель SAMOSVAL_TEAM_LEASE=off отключает проверки', async () => {
  const board = makeBoard();
  try {
    board.write({
      chats: {
        ses_other: {
          chat: 'чат-сосед',
          name: 'чат-сосед',
          sessionID: 'ses_other',
          task: 'правка таблицы',
          files: [FILE_A],
          claimedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
          ttl: 45,
        },
      },
    });

    const { guard } = guardFor(board, { env: { SAMOSVAL_TEAM_LEASE: 'off' } });
    const event = editEvent('ses_a', [FILE_A]);
    await guard.evaluate(event);

    assert.equal(event.effect, 'allow', 'выключенный плагин не блокирует');
    assert.equal(board.read().chats.ses_a, undefined, 'аренда не берётся');
  } finally {
    board.clean();
  }
});

test('путь без samosval не блокируется и не берётся', async () => {
  const board = makeBoard();
  try {
    board.write({
      chats: {
        ses_other: {
          chat: 'чужой проект',
          name: 'чужой проект',
          sessionID: 'ses_other',
          task: 'своя работа',
          files: ['/home/iluxa/other-project/src/main.js'],
          claimedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
          ttl: 45,
        },
      },
    });

    const { guard } = guardFor(board);
    const event = editEvent('ses_a', ['/home/iluxa/other-project/src/main.js']);
    await guard.evaluate(event);

    assert.equal(event.effect, 'allow', 'чужой проект не блокируем');
    assert.equal(board.read().chats.ses_a, undefined, 'чужой путь не берём в работу');
  } finally {
    board.clean();
  }
});

test('пути, каталоги и текст отказа', () => {
  assert.equal(normalizePath('./samosval-dev/a.js'), 'samosval-dev/a.js');
  assert.equal(normalizePath('/home/iluxa/samosval-dev/'), '/home/iluxa/samosval-dev/');
  assert.equal(
    resolveResourcePath('working-test/src/a.js', '/home/iluxa/samosval-dev'),
    '/home/iluxa/samosval-dev/working-test/src/a.js',
  );
  assert.equal(
    boardPath('/home/iluxa/samosval-dev/working-test/src/a.js', '/home/iluxa/samosval-dev'),
    'working-test/src/a.js',
  );
  assert.equal(
    boardPath('/home/iluxa/other/a.js', '/home/iluxa/samosval-dev'),
    '/home/iluxa/other/a.js',
  );
  assert.equal(boardPath('/home/iluxa/a.js', '/'), '/home/iluxa/a.js', 'корень не срезает путь');
  assert.equal(isTrackedPath('/home/iluxa/Samosval-repo-main/a.js'), true);
  assert.equal(isTrackedPath('/home/iluxa/.local/share/opencode/worktree/1/x/a.js'), true);
  assert.equal(isTrackedPath('/home/iluxa/other/a.js'), false);

  // Один файл, записанный по-разному.
  assert.equal(
    filesIntersect('working-test/src/a.js', '/home/iluxa/samosval-dev/working-test/src/a.js'),
    true,
  );
  assert.equal(filesIntersect('index.html', '/home/iluxa/x/app/index.html'), false);
  assert.equal(filesIntersect('working-test/', '/home/iluxa/samosval-dev/working-test/a.js'), false);

  const text = conflictMessage({
    path: FILE_A,
    name: 'чат-сосед',
    task: 'правка таблицы',
    claimedAt: '2026-12-02T18:05:00.000Z',
  });
  assert.match(text, /Файл \/home\/iluxa\/samosval-dev\/working-test\/src\/tabel\.js сейчас правит чат чат-сосед/);
  assert.match(text, /взял в \d{2}:\d{2}/);

  assert.equal(chatName('  длинный   заголовок ', 'ses_a'), 'длинный заголовок');
  assert.equal(chatName('', 'ses_a'), 'ses_a');
  assert.equal(chatName('я'.repeat(100), 'ses_a').length, 60);
});

test('аренда живёт 45 минут, потом не мешает', () => {
  const now = Date.now();
  const fresh = { heartbeatAt: new Date(now - 10 * 60_000).toISOString(), ttl: 45 };
  const stale = { heartbeatAt: new Date(now - 46 * 60_000).toISOString(), ttl: 45 };
  assert.equal(leaseExpired(fresh, now), false);
  assert.equal(leaseExpired(stale, now), true);
});

test('проверка аренды: каталог в работе пересекается с файлом внутри', () => {
  const board = makeBoard();
  try {
    const taken = checkAndClaim({
      dir: board.dir,
      sessionID: 'ses_other',
      name: 'чат-сосед',
      task: 'фичи',
      paths: ['/home/iluxa/samosval-dev/working-test/source/features/'],
    });
    assert.equal(taken.conflict, null);

    const clash = checkAndClaim({
      dir: board.dir,
      sessionID: 'ses_a',
      name: 'второй чат',
      task: '',
      paths: ['/home/iluxa/samosval-dev/working-test/source/features/app.js'],
    });
    assert.ok(clash.conflict, 'файл внутри занятого каталога занят');
    assert.equal(clash.conflict.name, 'чат-сосед');
  } finally {
    board.clean();
  }
});

test('продление аренды после инструмента edit/write/patch', async () => {
  const board = makeBoard();
  try {
    const { guard } = guardFor(board);
    await guard.evaluate(editEvent('ses_a', [FILE_A]));
    const before = board.read().chats.ses_a.heartbeatAt;

    await new Promise((resolve) => setTimeout(resolve, 10));
    await guard.afterTool({ tool: 'edit', sessionID: 'ses_a', status: 'completed' });
    const after = board.read().chats.ses_a.heartbeatAt;
    assert.notEqual(after, before, 'отметка времени обновлена');

    // Чужой инструмент аренду не трогает.
    await guard.afterTool({ tool: 'read', sessionID: 'ses_a', status: 'completed' });
    assert.equal(board.read().chats.ses_a.heartbeatAt, after);
  } finally {
    board.clean();
  }
});
