// Спільна для цін та новин бронь. У разі збою після push не повторювати
// автоматично: звірити канал, зафіксувати результат і зняти pending вручну.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const ledger = 'public/data/tg-news-posted.json';
const prices = 'public/data/tg-post.json';

function git(...args) {
  const env = { ...process.env };
  delete env.TELEGRAM_BOT_TOKEN;
  delete env.TELEGRAM_CHANNEL;
  try {
    return execFileSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('Telegram: git ' + args[0] + ' не підтверджено. Перевірте резерв у main');
  }
}

function publishState(message, files) {
  git(
    '-c',
    'user.name=diesel-monitor-bot',
    '-c',
    'user.email=actions@users.noreply.github.com',
    'commit',
    '-m',
    message,
    '--',
    ...files
  );
  // Лише звичайний fast-forward. Застарілий запис не можна перебазувати поверх новішого.
  const result = git('push', '--porcelain', 'origin', 'HEAD:refs/heads/main');
  if (!/^ \tHEAD:refs\/heads\/main\t/m.test(result))
    throw new Error('Не підтверджено оновлення main');
}

function validDay(s) {
  return (
    typeof s === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}

export function delivery() {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REF, GITHUB_SHA } = process.env;
  if (
    GITHUB_REF !== 'refs/heads/main' ||
    !/^[a-f0-9]{40}$/.test(GITHUB_SHA) ||
    !/^[1-9]\d*$/.test(runId) ||
    !/^[1-9]\d*$/.test(attempt)
  )
    throw new Error('Некоректний запуск');
  const base = git('rev-parse', 'HEAD').trim();
  git('merge-base', '--is-ancestor', GITHUB_SHA, base);
  if (git('rev-parse', 'FETCH_HEAD').trim() !== base)
    throw new Error('Потрібна синхронізація з main');
  const news = JSON.parse(git('show', 'HEAD:' + ledger));
  const price = JSON.parse(git('show', 'HEAD:' + prices));
  const today = new Date().toISOString().slice(0, 10);
  if (Object.hasOwn(news, 'pending')) throw new Error('Незавершена відправка. Перевірте Telegram');
  const kyiv = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' }).format(new Date());
  if (
    !validDay(price.lastDate) ||
    price.lastDate > kyiv ||
    !validDay(news.day) ||
    news.day > today ||
    !Number.isSafeInteger(news.count) ||
    news.count < 0 ||
    !Array.isArray(news.urls) ||
    news.urls.length > 300 ||
    !news.urls.every((url) => typeof url === 'string' && /^https?:\/\/\S+$/.test(url)) ||
    new Set(news.urls).size !== news.urls.length
  )
    throw new Error('Некоректний стан Telegram');

  return {
    news,
    price,
    reserve(item) {
      if (git('rev-parse', 'HEAD').trim() !== base || git('status', '--porcelain', '-uno'))
        throw new Error('Дані змінилися до резервування');
      const pending = { ...item, runId, attempt, base };
      writeFileSync(ledger, JSON.stringify({ ...news, pending }));
      publishState('data: резерв Telegram ' + runId, [ledger]);
      if (
        git('ls-remote', '--exit-code', 'origin', 'refs/heads/main').split('\t')[0] !==
        git('rev-parse', 'HEAD').trim()
      )
        throw new Error('main змінилася після резервування');
    },
    confirm() {
      publishState('data: підтверджено Telegram ' + runId, [ledger, prices]);
    },
  };
}
