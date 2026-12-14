import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function runNews(t, mode) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'diesel-news-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'scripts', 'lib'), { recursive: true });
  await mkdir(path.join(dir, 'public', 'data'), { recursive: true });
  for (const file of ['instagram-news.mjs', 'lib/aurora.mjs', 'lib/hashtags.mjs', 'lib/networks-fresh.mjs']) {
    await copyFile(new URL(file, import.meta.url), path.join(dir, 'scripts', file));
  }
  await writeFile(path.join(dir, 'public/data/ig-news-pick.json'), JSON.stringify({
    url: 'https://example.test/article', caption: 'fixture caption', file: 'news-2026-12-14.jpg',
  }));
  const posted = path.join(dir, 'public/data/ig-news-posted.json');
  const log = path.join(dir, 'log');
  await writeFile(log, '');
  const preload = path.join(dir, 'preload.mjs');
  await writeFile(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (target) => {
      const url = new URL(target);
      appendFileSync(process.env.TEST_LOG, url.pathname + '\\n');
      if (url.pathname.endsWith('/me')) return Response.json({ id: 'fake' });
      if (url.pathname.endsWith('/media')) {
        if (process.env.MODE === 'transport') throw new Error('DO_NOT_PRINT transport secret');
        if (process.env.MODE === 'http') return new Response('DO_NOT_PRINT', { status: 502 });
        if (process.env.MODE === 'ok') return Response.json({ id: 'container' });
        return Response.json({ error: { type: 'OAuthException', code: 1, error_subcode: 99,
          message: 'DO_NOT_PRINT', fbtrace_id: 'SAFE_TRACE', is_transient: false } }, { status: 400 });
      }
      if (url.pathname.endsWith('/container')) return Response.json({ status_code: 'FINISHED' });
      if (url.pathname.endsWith('/media_publish')) return Response.json({ id: 'published' });
      throw new Error('unexpected URL');
    };
  `);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, path.join(dir, 'scripts/instagram-news.mjs')], {
    env: { ...process.env, TEST_LOG: log, MODE: mode, INSTAGRAM_TOKEN: 'synthetic', IG_FORCE: '0' }, encoding: 'utf8',
  });
  return { result, calls: await readFile(log, 'utf8'), state: () => readFile(posted, 'utf8') };
}

test('news container OAuthException reports redacted metadata and never publishes', async t => {
  const { result, calls, state } = await runNews(t, 'oauth');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /container creation: HTTP 400, OAuthException, code=1, subcode=99, transient=false, trace=SAFE_TRACE/);
  assert.doesNotMatch(result.stderr, /DO_NOT_PRINT|synthetic/);
  assert.equal(calls, '/v23.0/me\n/v23.0/fake/media\n');
  await assert.rejects(state, { code: 'ENOENT' });
});

test('news non-JSON and transport errors stop before publication without leaking response', async t => {
  for (const [mode, pattern] of [['http', /container creation: HTTP 502, invalid JSON/], ['transport', /container creation: transport error/]]) {
    const { result, calls, state } = await runNews(t, mode);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /DO_NOT_PRINT|synthetic/);
    assert.doesNotMatch(calls, /media_publish/);
    await assert.rejects(state, { code: 'ENOENT' });
  }
});

test('news success still records the posted article exactly once', async t => {
  const { result, calls, state } = await runNews(t, 'ok');
  assert.equal(result.status, 0, result.stderr);
  assert.equal((calls.match(/media_publish/g) ?? []).length, 1);
  assert.deepEqual(JSON.parse(await state()).urls, ['https://example.test/article']);
});
