import { readFile, writeFile, rename, open, mkdir, unlink } from 'node:fs/promises';
import { readFileSync as readSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const defaultDirectory = process.env.SAMOSVAL_PUBLISH_QUEUE_DIR || '/home/iluxa/samosval-team';
const dataFileName = 'publish-queue.json';
const lockFileName = 'publish-queue.lock';

function processStart(pid) {
  try {
    const text = readSync(`/proc/${pid}/stat`, 'utf8');
    const afterName = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return afterName[19];
  } catch { return null; }
}

async function withLock(directory, fn, getProcessStart) {
  await mkdir(directory, { recursive: true });
  const lockPath = path.join(directory, lockFileName);
  const token = { pid: process.pid, started: getProcessStart(process.pid), token: randomUUID() };
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify(token));
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(await readFile(lockPath, 'utf8')); } catch { owner = null; }
      const actualStart = owner && getProcessStart(owner.pid);
      if (owner && Number.isInteger(owner.pid) && owner.started) {
        if (!actualStart) throw new Error('Cannot verify lock owner process; refusing to evict possible live owner');
        if (actualStart === owner.started) {
          await new Promise(resolve => setTimeout(resolve, 20));
          continue;
        }
        await rename(lockPath, `${lockPath}.stale-${randomUUID()}`).catch(() => {});
        continue;
      }
      throw new Error('Publish queue lock metadata is unreadable; refusing to evict a possible live owner');
    }
  }
  try { return await fn(); }
  finally {
    try {
      const current = JSON.parse(await readFile(lockPath, 'utf8'));
      if (current.token === token.token) await unlink(lockPath);
    } catch {}
  }
}

async function load(directory) {
  try { return JSON.parse(await readFile(path.join(directory, dataFileName), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { queue: [], state: 'queued' }; throw error; }
}
async function save(directory, data) {
  const target = path.join(directory, dataFileName);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await rename(temp, target);
}

export function createQueue({ directory = defaultDirectory, processStart: getProcessStart = processStart } = {}) {
  const mutate = fn => withLock(directory, async () => {
    const data = await load(directory);
    const result = await fn(data);
    await save(directory, data);
    return result;
  }, getProcessStart);
  return {
    join: ({ id, name }) => mutate(data => {
      if (!id || !name) throw new Error('id and name are required');
      if (!data.queue.some(item => item.id === id)) data.queue.push({ id, name });
      return data.queue;
    }),
    list: () => load(directory),
    skip: ({ id }) => mutate(data => {
      if (data.queue[0]?.id !== id) throw new Error('Only queue owner may skip');
      if (data.state === 'publishing' || data.state === 'needs-reconcile') throw new Error('Cannot skip during publishing');
      data.queue.shift(); data.state = 'queued'; return data.queue;
    }),
    beginPublish: ({ id }) => mutate(data => {
      if (data.state === 'needs-reconcile') throw new Error('Publish needs reconciliation');
      if (data.state === 'publishing') throw new Error('Already publishing');
      if (data.queue[0]?.id !== id) throw new Error('Only first queue owner may publish');
      data.state = 'publishing'; data.publishing = { id, started: new Date().toISOString() }; return data.publishing;
    }),
    finishPublish: ({ id, commit }) => mutate(data => {
      if (data.state !== 'publishing' || data.publishing?.id !== id || data.queue[0]?.id !== id) throw new Error('Only first publishing queue owner may finish');
      data.queue.shift(); data.state = 'published'; data.published = { id, commit }; delete data.publishing; return data.published;
    }),
    failPublish: ({ id, error }) => mutate(data => {
      if (data.state !== 'publishing' || data.publishing?.id !== id || data.queue[0]?.id !== id) throw new Error('Only publishing queue owner may fail');
      data.state = 'needs-reconcile'; data.failure = { id, error }; delete data.publishing; return data.failure;
    }),
    reconcile: ({ id, outcome, commit }) => mutate(data => {
      if (data.state !== 'needs-reconcile' || data.failure?.id !== id || data.queue[0]?.id !== id) throw new Error('No matching publish to reconcile');
      if (outcome === 'published') {
        data.queue.shift(); data.state = 'published'; data.published = { id, commit };
      } else if (outcome === 'not-published') data.state = 'queued';
      else throw new Error('outcome must be published or not-published');
      delete data.failure; return data;
    })
  };
}

function parseArgs(argv) {
  const [command, ...rest] = argv; const args = {};
  for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, '')] = rest[i + 1];
  return { command, args };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const { command, args } = parseArgs(process.argv.slice(2));
  const queue = createQueue();
  const method = { join: 'join', list: 'list', skip: 'skip', begin: 'beginPublish', finish: 'finishPublish', fail: 'failPublish', reconcile: 'reconcile' }[command];
  if (!method) { console.error('Usage: publish-queue.mjs <join|list|skip|begin|finish|fail|reconcile>'); process.exitCode = 2; }
  else {
    try {
      const input = { id: args.id, name: args.name, commit: args.commit, error: args.error, outcome: args.outcome };
      if (command !== 'list') {
        const caller = process.env.OPENCODE_SESSION_ID;
        if (!caller) throw new Error('OPENCODE_SESSION_ID is required');
        if (command === 'reconcile') {
          const admin = 'ses_dcce4ea9dffeXPtKclwua83uZp';
          if (caller !== admin || args.id !== admin) throw new Error('Reconciliation is restricted to the configured queue owner identity');
        } else if (args.id !== caller) throw new Error('The supplied --id must match OPENCODE_SESSION_ID');
      }
      console.log(JSON.stringify(await queue[method](input), null, 2));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
