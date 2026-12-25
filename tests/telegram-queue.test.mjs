import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const ledger = 'public/data/tg-news-posted.json';
const price = 'public/data/tg-post.json';
const article = {
  title: 'FIXTURE',
  source: 'fixture',
  impact: 'up',
  url: 'https://example.test/a',
  publishedAt: '2026-12-25T15:00:00Z',
};
const initial = { day: '2026-12-25', count: 3, urls: [] };

function fixture(t, independent = false) {
  const root = mkdtempSync(join(tmpdir(), 'diesel-queue-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const seed = join(root, 'seed'),
    origin = join(root, 'origin.git');
  const a = join(root, 'a'),
    b = join(root, 'b'),
    log = join(root, 'log');
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const run = (cwd, cmd, args, extra = {}, expected = 0) => {
    const result = spawnSync(cmd, args, {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, expected, result.stderr || String(result.error));
    return result.stdout.trim();
  };
  const git = (cwd, ...args) => run(cwd, 'git', args);
  git(root, 'init', '-b', 'main', seed);
  mkdirSync(join(seed, 'scripts/lib'), { recursive: true });
  mkdirSync(join(seed, 'public/data'), { recursive: true });
  for (const file of [
    'telegram-post.mjs',
    'telegram-news.mjs',
    'lib/telegram-delivery.mjs',
    'sync-collect.sh',
  ])
    copyFileSync(new URL('../scripts/' + file, import.meta.url), join(seed, 'scripts', file));
  writeFileSync(
    join(seed, 'scripts/price-card.mjs'),
    'export function makeCard(){return Buffer.from("fixture")}'
  );
  const put = (file, data) => writeFileSync(join(seed, file), JSON.stringify(data));
  put(ledger, initial);
  put(price, { lastDate: '2026-12-24' });
  put('public/data/latest.json', { date: '2026-12-25', avg: { dp: 99 } });
  put('public/data/news.json', { items: [article] });
  put('public/data/history.json', { days: [] });
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'event');
  const sha = git(seed, 'rev-parse', 'HEAD');
  git(root, 'clone', '--bare', seed, origin);
  git(seed, 'remote', 'add', 'origin', origin);
  git(root, 'clone', '--depth=1', pathToFileURL(origin).href, a);
  if (independent) {
    git(root, 'clone', '--depth=1', pathToFileURL(origin).href, b);
    for (const cwd of [a, b]) assert.equal(git(cwd, 'rev-parse', '--is-shallow-repository'), 'true');
  } else {
    git(a, 'worktree', 'add', '--detach', b, sha);
  }
  assert.equal(git(a, 'rev-parse', 'HEAD'), git(b, 'rev-parse', 'HEAD'));
  const advance = () => {
    git(seed, 'commit', '-am', 'main advanced');
    git(seed, 'push', 'origin', 'HEAD:main');
  };
  const read = (file = ledger) => JSON.parse(git(origin, 'show', 'main:' + file));
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  writeFileSync(log, '');
  const mock = join(root, 'mock.mjs');
  writeFileSync(
    mock,
    `
    import { appendFileSync, renameSync } from 'node:fs';
    const Real = Date, time = Real.parse('2026-12-25T16:00:00Z');
    globalThis.Date = class extends Real {
      constructor(...args){super(...(args.length ? args : [time]))}
      static now(){return time}
    };
    let deadline;
    if (process.env.FAIL === 'hang') {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = ms => {
        deadline = ms;
        return timeout(40);
      };
    }
    globalThis.fetch = async (url, opts) => {
      const method = new URL(url).pathname.split('/').at(-1);
      const text = method === 'sendPhoto' ? opts.body.get('caption') : JSON.parse(opts.body).text;
      appendFileSync(process.env.LOG, method + (text.includes('FIXTURE') ? '+article' : '') + '\\n');
      if (process.env.FAIL === 'hang') return new Promise((resolve, reject) => {
        const watchdog = setTimeout(() => reject(new Error('no abort')), 2000);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(watchdog);
          appendFileSync(process.env.LOG, deadline + ':' + opts.signal.reason.name + '\\n');
          reject(opts.signal.reason);
        }, { once: true });
      });
      if (process.env.FAIL === 'timeout') throw new Error('unknown');
      if (process.env.FAIL === 'write') renameSync('public/data','public/moved');
      return Response.json({ok:true});
    };
  `
  );
  const context = {
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: sha,
    GITHUB_ACTIONS: 'true',
    GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: '1',
  };
  function sync(cwd, fail = false, extra = {}) {
    const result = spawnSync('bash', ['scripts/sync-collect.sh'], {
      cwd,
      encoding: 'utf8',
      env: { ...env, ...context, ...extra },
      timeout: 15000,
    });
    assert.ok(
      result.status !== null && (fail ? result.status !== 0 : result.status === 0),
      result.stderr
    );
  }
  function send(cwd, kind = 'news', fail = false, extra = {}) {
    run(
      cwd,
      process.execPath,
      ['--import', pathToFileURL(mock).href, 'scripts/telegram-' + kind + '.mjs'],
      {
        ...context,
        TELEGRAM_BOT_TOKEN: 'synthetic',
        TELEGRAM_CHANNEL: '@synthetic',
        LOG: log,
        GITHUB_RUN_ID: cwd === a ? '42' : '43',
        ...extra,
      },
      fail ? 1 : 0
    );
  }
  return { a, b, git, put, origin, read, advance, calls, sync, send };
}

test('queued TG jobs refresh a shared event SHA and respect URL and daily cap', (t) => {
  const { a, b, put, advance, sync, send, read, calls } = fixture(t);
  put(ledger, { ...initial, urls: ['https://example.test/old'], other: 7 });
  put('public/data/news.json', { items: [article, { ...article, url: 'https://example.test/b' }] });
  advance();
  sync(a);
  send(a);
  sync(b);
  send(b);
  assert.deepEqual(calls(), ['sendMessage+article']);
  assert.deepEqual(read().urls, ['https://example.test/old', article.url]);
  assert.equal(read().count, 4);
  assert.equal(read().other, 7);
  assert.equal(read().pending, undefined);
});

for (const first of ['post', 'news']) {
  test(first + ' first: share the headline once, count only standalone news', (t) => {
    const { a, b, sync, send, read, calls } = fixture(t);
    sync(a);
    send(a, first);
    sync(b);
    send(b, first === 'post' ? 'news' : 'post');
    assert.deepEqual(
      calls(),
      first === 'post' ? ['sendPhoto+article'] : ['sendMessage+article', 'sendPhoto']
    );
    assert.deepEqual(read().urls, [article.url]);
    assert.equal(read().count, first === 'post' ? 3 : 4);
    assert.equal(read(price).lastDate, '2026-12-25');
    assert.equal(read().pending, undefined);
  });
}

test('expired and future items are excluded from both paths', (t) => {
  const { a, b, put, advance, sync, send, read, calls } = fixture(t);
  put('public/data/news.json', {
    items: ['01', '19'].map((hour) => ({
      ...article,
      publishedAt: '2026-12-25T' + hour + ':00:00Z',
    })),
  });
  advance();
  sync(a);
  send(a);
  sync(b);
  send(b, 'post');
  assert.deepEqual(calls(), ['sendPhoto']);
  assert.deepEqual(read().urls, []);
});

test('fail closed on failed fetch, foreign ref or code change', (t) => {
  const { a, b, git, put, advance, sync, calls } = fixture(t);
  sync(a, true, { GITHUB_REF: 'refs/heads/other' });
  put('scripts/telegram-news.mjs', 'different code');
  advance();
  sync(a, true);
  assert.match(readFileSync(join(a, 'scripts/telegram-news.mjs'), 'utf8'), /allowedImpacts/);
  git(b, 'remote', 'set-url', 'origin', '/nonexistent-diesel-origin');
  sync(b, true);
  assert.deepEqual(calls(), []);
});

test('source race between sync and reservation cannot overwrite main or send', (t) => {
  const { a, sync, put, advance, send, read, calls } = fixture(t);
  sync(a);
  put(ledger, { ...initial, count: 4 });
  advance();
  send(a, 'news', true);
  assert.equal(read().count, 4);
  assert.equal(read().pending, undefined);
  assert.deepEqual(calls(), []);
});

for (const failure of ['timeout', 'write', 'push']) {
  test('durable reservation blocks another checkout after ' + failure, (t) => {
    const { a, b, origin, sync, send, read, calls } = fixture(t);
    if (failure === 'push')
      writeFileSync(
        join(origin, 'hooks/pre-receive'),
        '#!/bin/sh\nread old new ref\ngit show "$new:public/data/tg-news-posted.json" | grep -q pending\n',
        { mode: 0o700 }
      );
    sync(a);
    send(a, failure === 'write' ? 'post' : 'news', true, { FAIL: failure });
    assert.equal(read().pending.url, article.url);
    assert.equal(read().count, 3);
    sync(b);
    send(b, 'news', true);
    send(b, 'post', true);
    assert.equal(calls().length, 1);
    assert.equal(read().pending.runId, '42');
  });
}

test('invalid run and corrupt shared state stop before any attempt', (t) => {
  const { a, b, sync, put, advance, send, calls } = fixture(t);
  sync(a);
  send(a, 'news', true, { GITHUB_RUN_ID: '0' });
  put(ledger, { ...initial, count: '3' });
  advance();
  sync(b);
  send(b, 'news', true);
  send(b, 'post', true);
  assert.deepEqual(calls(), []);
});

test('below the cap a second TG checkout still skips the same URL after UTC rollover', (t) => {
  const { a, b, put, advance, sync, send, read, calls } = fixture(t);
  put(ledger, { day: '2026-12-24', count: 4, urls: [] });
  advance();
  sync(a);
  send(a);
  sync(b);
  send(b);
  assert.deepEqual(calls(), ['sendMessage+article']);
  assert.deepEqual(read().urls, [article.url]);
  assert.equal(read().day, initial.day);
  assert.equal(read().count, 1);
});

test('ambiguous or invalid identities never grant a new delivery', (t) => {
  const { a, put, advance, sync, send, calls } = fixture(t);
  sync(a);
  send(a, 'news', true, { GITHUB_RUN_ATTEMPT: '0' });
  send(a, 'news', true, { GITHUB_SHA: 'not-a-commit' });
  for (const patch of [
    { pending: null },
    { urls: [article.url, article.url] },
    { day: '2026-11-31' },
  ]) {
    put(ledger, { ...initial, ...patch });
    advance();
    sync(a);
    send(a, 'news', true);
  }
  put(ledger, initial);
  put(price, { lastDate: '2026-12-26' });
  advance();
  sync(a);
  send(a, 'post', true);
  assert.deepEqual(calls(), []);
});

test('hung sendMessage aborts at its deadline and stays reserved across shallow clones', (t) => {
  const { a, b, git, origin, put, advance, sync, send, read, calls } = fixture(t, true);
  put(ledger, { ...initial, count: 2 });
  advance();
  sync(a);
  send(a, 'news', true, { FAIL: 'hang' });
  const reserved = read();
  assert.equal(reserved.pending.url, article.url);
  assert.equal(reserved.count, 2);
  assert.deepEqual(reserved.urls, []);
  sync(b);
  assert.equal(git(b, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'));
  send(b, 'news', true);
  send(b, 'post', true);
  assert.deepEqual(read(), reserved);
  assert.deepEqual(calls(), ['sendMessage+article', '25000:TimeoutError']);
});
