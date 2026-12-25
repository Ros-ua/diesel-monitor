// Пости новин у Telegram-канал (tg-post.yml).
// Канал = «дзеркало ринку»: постить новини В ТОЙ БІК, куди йде тренд цін на дизель.
//   тренд угору  → 🔴 новини подорожчання (impact=up)
//   тренд униз   → 🟢 новини здешевлення (impact=down)
//   бічний тренд → обидві сторони
// (На САЙТІ показуються всі новини — фільтр за трендом лише для каналу.)
// Стан — public/data/tg-news-posted.json (список URL і спільний резерв Telegram).
//   env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data');
const SITE = 'https://diesel-monitor.pp.ua';
// Локально ліміти можна перекрити для разового бекфілу архіву.
const inActions = process.env.GITHUB_ACTIONS === 'true';
const MAX_PER_RUN = inActions ? 1 : Number(process.env.TG_NEWS_MAX) || 1; // 1 новина за запуск (не спамимо)
// Денна стеля. Без неї виходило ~10 новин на добу — для нішевого каналу це
// читається як спам і дає відписки. Краще менше, але помітніше.
const MAX_PER_DAY = inActions ? 4 : Number(process.env.TG_NEWS_MAX_DAY) || 4;
const FRESH_HOURS = inActions ? 12 : Number(process.env.TG_NEWS_FRESH_HOURS) || 12; // лише свіжі
const POSTED_CAP = 300;

const token = process.env.TELEGRAM_BOT_TOKEN;
const channel = process.env.TELEGRAM_CHANNEL;

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// українські джерела (решта у lib/news.mjs позначені lang:'en')
const UA_SOURCES = new Set(['Економічна правда', 'УНІАН', 'Укрінформ', 'РБК-Україна']);

async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf-8'));
  } catch (error) {
    if (inActions) throw error;
    return fallback;
  }
}

// Напрям тренду середньої ціни дизеля за ~14 днів.
// Повертає які impact-и постити в канал: ['up'] / ['down'] / ['up','down'].
const TREND_DAYS = 14;
const TREND_PCT = 1; // поріг «бічного» тренду, %

function allowedImpacts(history) {
  const days = (history?.days ?? []).filter(d => d.avg?.dp !== undefined);
  if (days.length < 2) return { allowed: ['up', 'down'], dir: 'flat', pct: null };
  const last = days[days.length - 1];
  const targetTime = new Date(last.date).getTime() - TREND_DAYS * 86_400_000;
  // найближча точка до дати «14 днів тому» (історія розріджена)
  let base = null,
    best = Infinity;
  for (let i = days.length - 2; i >= 0; i--) {
    const dist = Math.abs(new Date(days[i].date).getTime() - targetTime);
    if (dist < best) {
      best = dist;
      base = days[i];
    }
    if (new Date(days[i].date).getTime() < targetTime) break;
  }
  // база має бути не далі 25 днів від цілі, інакше тренд ненадійний → бічний
  if (!base || best > 25 * 86_400_000) return { allowed: ['up', 'down'], dir: 'flat', pct: null };
  const pct = ((last.avg.dp - base.avg.dp) / base.avg.dp) * 100;
  if (pct >= TREND_PCT) return { allowed: ['up'], dir: 'up', pct };
  if (pct <= -TREND_PCT) return { allowed: ['down'], dir: 'down', pct };
  return { allowed: ['up', 'down'], dir: 'flat', pct };
}

async function main() {
  if (!token || !channel) {
    console.log('tg-news: TELEGRAM_BOT_TOKEN або TELEGRAM_CHANNEL не задані — пропускаю');
    return;
  }

  const guard = inActions
    ? (await import('./lib/telegram-delivery.mjs')).delivery() : null;
  const news = await readJson('news.json');
  const history = await readJson('history.json', { days: [] });
  const state = guard?.news ?? await readJson('tg-news-posted.json', { urls: [] });
  if (Object.hasOwn(state, 'pending')) throw new Error('Незавершена відправка Telegram');
  const posted = new Set(state.urls);
  const freshAfter = Date.now() - FRESH_HOURS * 3_600_000;

  // денна стеля: лічильник скидається щодоби
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = state.day === today ? state.count ?? 0 : 0;
  if (todayCount >= MAX_PER_DAY) {
    console.log(`tg-news: за сьогодні вже ${todayCount} новин (стеля ${MAX_PER_DAY}) — пропускаю`);
    return;
  }

  // напрям каналу за трендом цін на дизель
  const { allowed, dir, pct } = allowedImpacts(history);
  console.log(
    `tg-news: тренд дизеля ${dir}${pct !== null ? ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}% за ~${TREND_DAYS}д)` : ''} → постимо: ${allowed.join(', ')}`
  );

  const fresh = (news?.items ?? []).filter(
    n =>
      allowed.includes(n.impact) &&
      typeof n.url === 'string' && /^https?:\/\/\S+$/.test(n.url) &&
      !posted.has(n.url) &&
      n.publishedAt &&
      new Date(n.publishedAt).getTime() >= freshAfter && Date.parse(n.publishedAt) <= Date.now()
  );

  // Український ринок ближчий читачу, ніж світові танкери — свої новини першими.
  // (На САЙТІ показуються всі; пріоритет лише для каналу.)
  const byDate = (a, b) => a.publishedAt.localeCompare(b.publishedAt);
  const ukr = fresh.filter(n => UA_SOURCES.has(n.source)).sort(byDate);
  const world = fresh.filter(n => !UA_SOURCES.has(n.source)).sort(byDate);
  const candidates = [...ukr, ...world].slice(0, MAX_PER_RUN);
  if (candidates.length) {
    console.log(`tg-news: у черзі укр ${ukr.length}, світових ${world.length}`);
  }

  if (!candidates.length) {
    console.log('tg-news: свіжих новин у напрямі тренду немає');
    return;
  }

  for (const n of candidates) {
    // короткий зміст: без обірваного хвоста посередині слова
    let summary = (n.summary || '').trim();
    if (summary.length > 280) summary = summary.slice(0, 280).replace(/\s+\S*$/, '') + '…';
    // не дублюємо заголовок, якщо зміст із нього починається
    if (summary && n.title && summary.startsWith(n.title.slice(0, 40))) summary = '';

    // 🔴 подорожчання / 🟢 здешевлення — за impact самої новини
    const icon = n.impact === 'down' ? '🟢' : '🔴';
    const text =
      `${icon} <b>${esc(n.title)}</b>` +
      (summary ? `\n\n${esc(summary)}` : '') +
      `\n\n<i>${esc(n.source)}</i>` +
      `\n⛽ <a href="${SITE}">diesel-monitor.pp.ua</a>`;

    guard?.reserve({ kind: 'news', url: n.url, day: today });
    if (new Date().toISOString().slice(0, 10) !== today || Date.parse(n.publishedAt) < Date.now() - FRESH_HOURS * 3_600_000)
      throw new Error('Строк публікації минув');
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: channel,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }),
    }).then(r => r.json());

    if (res?.ok !== true) throw new Error('Telegram: відправку не підтверджено');
    posted.add(n.url);
    console.log(`tg-news: опубліковано «${n.title.slice(0, 60)}»`);
    if (candidates.length > 1) await new Promise(r => setTimeout(r, 3100));
  }

  await writeFile(
    path.join(DATA_DIR, 'tg-news-posted.json'),
    JSON.stringify({
      ...state,
      urls: [...posted].slice(-POSTED_CAP),
      day: today,
      count: todayCount + candidates.length,
      updated: new Date().toISOString(),
    })
  );
  guard?.confirm();
}

main().catch(e => {
  console.error('tg-news ЗБІЙ:', e.message);
  process.exit(1);
});
