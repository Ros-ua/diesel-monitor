// Щоденний збирач: тягне поточні ціни (minfin), курс USD (НБУ), Brent (Yahoo),
// новини (RSS) і дописує історію у public/data/*.json.
// Запуск: node scripts/collect.mjs  (локально або з GitHub Actions за розкладом)

import { readFile, writeFile, mkdir, open, rename, unlink, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchPage,
  parseDetail,
  parseAverages,
  parseNetworks,
  parseRegionAverages,
  nationalNetworks,
  знайтиДату,
} from './lib/minfin.mjs';
import { collectNews } from './lib/news.mjs';
// ⚠️ Числа живуть окремим модулем, щоб їх можна було СПРОСИТИ пробою:
// імпортувати collect.mjs не можна — внизу в нього main(), і проба
// запустила б справжній збір із походом у мережу.
import { курсНБУ, brentЗYahoo, євроЗгідне, безСтрибка, курс, МЕЖІ } from './lib/числа.mjs';
import { звіритиДжерела, викидиМереж } from './lib/звірка.mjs';
import { вибратиМережі } from './lib/мережі.mjs';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data');

// 29.07.2026 Мінфін розділив сторінку /detail/ (матриця «область × мережа») на
// дві окремі: /tm/ — ціни по мережах АЗС, /reg/ — середні по областях.
// Розбивку «яка мережа почому в конкретній області» тоді прибрали, і /detail/
// лишили в опитуванні — раптом повернуть. ⚠️ ПОВЕРНУЛИ: щонайпізніше 21.09.2026
// сторінка /detail/ розбиралась у 23 області і 198 пар, а 24.09 breakdownDate
// дорівнював даті збору. Тобто матриця знову свіжа, коли /detail/ відповідає.
const TM_URL = 'https://index.minfin.com.ua/ua/markets/fuel/tm/';
const REG_URL = 'https://index.minfin.com.ua/ua/markets/fuel/reg/';
const DETAIL_URL = 'https://index.minfin.com.ua/ua/markets/fuel/detail/';
const AVG_URL = 'https://index.minfin.com.ua/ua/markets/fuel/';
const NBU_URL = 'https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=USD&json';
const NBU_EUR_URL = 'https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=EUR&json';
const BRENT_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/BZ=F?range=5d&interval=1d';

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function retry(name, fn, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (e) {
      log(`ПОМИЛКА [${name}] спроба ${i}/${tries}: ${e.message}`);
      if (i === tries) return null;
      await new Promise(r => setTimeout(r, 2000 * i));
    }
  }
}

function kyivToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
}

// ISO calendar day, not just its shape: Date can roll impossible days into the next month.
function validIsoDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

// A committed Minfin average is a price watermark even if the latest write failed.
// A network-only row is not evidence that the day's national average was accepted.
function acceptedHistoryPriceDate(history, today) {
  if (!Array.isArray(history?.days)) return null;
  let newest = null;
  for (const row of history.days) {
    const date = validIsoDay(row?.date);
    const dp = row?.avg?.dp;
    if (row?.source !== 'minfin' || !date || date > today ||
        typeof dp !== 'number' || !Number.isFinite(dp) || dp < 5 || dp > 500) continue;
    if (!newest || date > newest) newest = date;
  }
  return newest;
}

// Price state is authoritative; only a genuinely missing file can initialize an empty state.
const objectRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
async function readPriceState(file, fallback, valid) {
  let raw;
  try { raw = await readFile(path.join(DATA_DIR, file), 'utf-8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return { value: fallback, error: null };
    return { value: null, error: 'read-error' };
  }
  let value;
  try { value = JSON.parse(raw); }
  catch { return { value: null, error: 'invalid-json' }; }
  return valid(value) ? { value, error: null } : { value: null, error: 'invalid-schema' };
}

// A single-file atomic replacement: no direct truncation of the public filename.
// A crash can leave an orphan temp; only this invocation's exclusively created temp
// is removed on ordinary failure. Directory fsync is used on Linux, not on Windows.
async function writePriceJson(file, value) {
  const target = path.join(DATA_DIR, file);
  const temp = path.join(DATA_DIR, `.${file}.${process.pid}.${randomUUID()}.tmp`);
  let existing = null;
  try { existing = await lstat(target); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing && !existing.isFile()) throw new Error('Price target is not a regular file');
  const mode = existing ? existing.mode & 0o777 : 0o666;
  let handle = null, ownsTemp = false;
  try {
    handle = await open(temp, 'wx', mode);
    ownsTemp = true;
    if (existing && process.platform !== 'win32') await handle.chmod(mode);
    await handle.writeFile(JSON.stringify(value), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, target);
    ownsTemp = false;
    if (process.platform === 'linux') {
      const directory = await open(DATA_DIR, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (ownsTemp) await unlink(temp).catch(error => {
      if (error?.code !== 'ENOENT') console.error('Price temp cleanup failed; manual review required');
    });
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf-8'));
  } catch {
    return fallback;
  }
}

/** Відповідь мережі: тільки успішна. Інакше тіло помилки піде як дані. */
const тількиУспішні = async r => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

// --news-only: легкий режим для частого запуску — лише RSS-новини, без цін
const newsOnly = process.argv.includes('--news-only');

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const today = kyivToday();
  log(`Збір за ${today}${newsOnly ? ' (лише новини)' : ''}`);

  const [tmHtml, regHtml, detailHtml, avgHtml, nbu, nbuEur, brentJson, news] = await Promise.all([
    newsOnly ? null : retry('minfin-tm', () => fetchPage(TM_URL)),
    newsOnly ? null : retry('minfin-reg', () => fetchPage(REG_URL)),
    newsOnly ? null : retry('minfin-detail', () => fetchPage(DETAIL_URL)),
    newsOnly ? null : retry('minfin-avg', () => fetchPage(AVG_URL)),
    newsOnly ? null : retry('nbu', () => fetch(NBU_URL).then(тількиУспішні)),
    newsOnly ? null : retry('nbu-eur', () => fetch(NBU_EUR_URL).then(тількиУспішні)),
    newsOnly
      ? null
      : retry('brent', () =>
          fetch(BRENT_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } }).then(тількиУспішні)
        ),
    retry('news', () => collectNews()),
  ]);

  // Кожне джерело необовʼязкове: якщо Мінфін знову перебудує сторінки, збір
  // має вціліти на тому, що лишилось, а не впасти цілком.
  const tryParse = (html, fn, what) => {
    if (!html) return null;
    try {
      return fn(html);
    } catch (e) {
      log(`УВАГА: ${what} не розібрано (${e.message})`);
      return null;
    }
  };

  let tmNetworks = tryParse(tmHtml, parseNetworks, 'ціни по мережах (/tm/)');
  let regionAvg = tryParse(regHtml, parseRegionAverages, 'ціни по областях (/reg/)');
  // стара матриця «область × мережа» — якщо Мінфін колись поверне /detail/
  let detail = tryParse(detailHtml, parseDetail, 'матриця область × мережа (/detail/)');
  // ⚠️ 12.09.2026: теж через tryParse, як і решта джерел. Раніше зміна
  // верстки сторінки середніх цін валила ВЕСЬ збір: жодного записаного
  // файлу, навіть журналу запуску, і сайт лишався з позавчорашньою ціною
  // при справних інших джерелах. Перевірено прогоном: 0 файлів, exit 1.
  let averages = tryParse(avgHtml, parseAverages, 'середні ціни');

  // ⚠️ 26.09.2026 (аудит). Тривоги збору — те, що людина мусить побачити, не
  // відкриваючи JSON. Раніше EUR=0 і Brent=−80 публікувались, а прогін
  // лишався зеленим; після правки 12.09 сміття перестало публікуватись, але
  // прогін так само лишався зеленим і МОВЧАВ. Тепер кожна тривога йде і в
  // журнал запусків, і жовтою позначкою в підсумок GitHub Actions.
  const тривоги = [];
  const тривога = текст => {
    тривоги.push(текст);
    log(`ТРИВОГА: ${текст}`);
    console.log(`::warning title=Збір цін::${текст}`);
  };

  const latestState = newsOnly ? { value: null, error: null } : await readPriceState('latest.json', null, value => objectRecord(value) && Object.hasOwn(value, 'date'));
  const prev = latestState.value;
  const prevFactors = await readJson('factors.json', { days: [] });
  const останнє = поле => {
    for (let i = prevFactors.days.length - 1; i >= 0; i--) {
      const v = prevFactors.days[i]?.[поле];
      // ⚠️ Опорне значення для «стрибка» мусить САМЕ проходити межі. Раніше старий
      // поганий USD 4,48 (старий код його пропускав) назавжди блокував правильний
      // 44,80 як «стрибок на 900%». Знахідка Astra 26.09.
      if (курс(v, МЕЖІ[поле]) !== null) return v;
    }
    return курс(prev?.[поле], МЕЖІ[поле]) !== null ? prev[поле] : null;
  };

  // ⚠️ Курс — ТІЄЇ валюти, яку просили, у правдоподібних межах і без
  // стрибка на третину за добу. Подробиці — у lib/числа.mjs.
  const перевірене = (що, v, попереднє) => {
    if (newsOnly) return v;
    if (v === null) { тривога(`${що}: немає придатного числа — не публікую`); return null; }
    if (!безСтрибка(v, попереднє)) {
      тривога(`${що}: ${v} проти попереднього ${попереднє} — стрибок понад 30%, не публікую`);
      return null;
    }
    return v;
  };
  const usd = перевірене('USD', курсНБУ(nbu, 'USD'), останнє('usd'));
  let eur = перевірене('EUR', курсНБУ(nbuEur, 'EUR'),
                       курс(prev?.eur, МЕЖІ.eur) !== null ? prev.eur : null);
  if (eur !== null && !євроЗгідне(eur, usd)) {
    тривога(`EUR: ${eur} не сходиться з USD ${usd} — не публікую`);
    eur = null;
  }
  const brent = перевірене('Brent', brentЗYahoo(brentJson), останнє('brent'));

  // ⚠️ ДАТА ДАНИХ — із самих сторінок Мінфіну. У кожної своя «оновлення: …»
  // (перевірено живцем 26.09: /tm/ і /reg/ теж її мають). Дата даних — НАЙСВІЖІША
  // з відомих; сторінка, чия дата старша або невідома, знімається з тривогою.
  // Так вчорашня таблиця більше не переголосовує свіжу середню (знахідка Astra
  // №2), і відмова однієї сторінки середніх не пускає решту під «сьогодні»
  // (№4). Слово Роса 26.09: «Не выдавать за сегодняшние (Recommended)».
  const iso = д => (д ? д.split('.').reverse().join('-') : null);
  const датиСторінок = {
    середні: averages ? iso(averages.date) : null,
    '/tm/': tmNetworks ? iso(знайтиДату(tmHtml ?? '')) : null,
    '/reg/': regionAvg ? iso(знайтиДату(regHtml ?? '')) : null,
    '/detail/': detail ? iso(знайтиДату(detailHtml ?? '')) : null,
  };
  const живіСторінки = { середні: !!averages, '/tm/': !!tmNetworks, '/reg/': !!regionAvg, '/detail/': !!detail };
  const відомі = Object.values(датиСторінок).filter(Boolean).sort();
  const датаДаних = відомі.at(-1) ?? null;
  const зняти = назва => {
    if (назва === 'середні') averages = null;
    if (назва === '/tm/') tmNetworks = null;
    if (назва === '/reg/') regionAvg = null;
    if (назва === '/detail/') detail = null;
  };
  if (!newsOnly) {
    for (const [назва, жива] of Object.entries(живіСторінки)) {
      if (!жива) continue;
      const д = датиСторінок[назва];
      if (!д) {
        тривога(`${назва}: дату сторінки не знайдено або вона старша тижня — не публікую як сьогоднішнє`);
        зняти(назва);
      } else if (д < датаДаних) {
        тривога(`${назва}: сторінка за ${д}, а дані за ${датаДаних} — не публікую`);
        зняти(назва);
      }
    }
  }

  // ⚠️ Звірка джерел між собою — див. lib/звірка.mjs. Джерело, що розійшлося
  // з більшістю, знімається так, ніби сторінка не відповіла.
  if (!newsOnly) {
    const звірка = звіритиДжерела({
      середні: averages?.avg ?? null,
      мережі: tmNetworks,
      області: regionAvg,
      матриця: detail ? nationalNetworks(detail.regions) : null,
      вчора: prev?.avg ?? null,
    });
    for (const причина of звірка.причини) тривога(`звірка — ${причина}`);
    if (звірка.зняти.includes('середні')) averages = null;
    if (звірка.зняти.includes('мережі')) tmNetworks = null;
    if (звірка.зняти.includes('області')) regionAvg = null;
    if (звірка.зняти.includes('матриця')) detail = null;
  }

  const priceSourcesUnavailable = !newsOnly && !averages && !detail && !tmNetworks;

  // Ціни по мережах: пряма таблиця /tm/ надійніша за медіану по областях,
  // яку доводилось рахувати зі старої матриці. Медіану лишаємо запасним шляхом.
  const networks = tmNetworks ?? (detail ? nationalNetworks(detail.regions) : null);

  // Дата даних — зі сторінки мінфіну (вона оновлюється ~опівдні за Києвом;
  // вранці сторінка ще показує вчорашні ціни, і їх треба писати під вчорашньою датою)
  const pageDate = validIsoDay(датаДаних);
  const invalidIncomingPriceDate = !newsOnly && pageDate === null;
  const futureIncomingPriceDate = !newsOnly && pageDate !== null && pageDate > today;
  if (invalidIncomingPriceDate) тривога("Ціни: немає дійсної дати джерела — latest/history не змінюю");
  if (futureIncomingPriceDate) тривога(`Ціни: дата джерела ${pageDate} у майбутньому за Києвом — latest/history не змінюю`);
  const retainedPriceDate = validIsoDay(prev?.date);
  const historyState = newsOnly ? { value: null, error: null } : await readPriceState('history.json', { days: [] }, value => objectRecord(value) && Array.isArray(value.days) && value.days.every(row => objectRecord(row) && typeof row.date === 'string'));
  const history = historyState.value;
  const priceStateErrors = [ ['latest.json', latestState.error], ['history.json', historyState.error] ].filter(([, error]) => error);
  for (const [file, error] of priceStateErrors) тривога(`Ціни: ${file} (${error}) — latest/history не змінюю; потрібна перевірка`);
  if (priceSourcesUnavailable) тривога('Жодне джерело цін недоступне — історію не оновлено');
  const historyPriceDate = acceptedHistoryPriceDate(history, today);
  const historyAheadOfLatest = historyPriceDate !== null && (!retainedPriceDate || historyPriceDate > retainedPriceDate);
  const priceWatermarkDate = [retainedPriceDate, historyPriceDate].filter(Boolean).sort().at(-1) ?? null;
  if (historyAheadOfLatest) тривога(`Ціни: history містить прийняту середню за ${historyPriceDate}, а latest має ${retainedPriceDate ?? "відсутню дату"} — очікую джерела не старші за history, latest не реконструюю`);
  const invalidRetainedPriceDate = !newsOnly && prev !== null && retainedPriceDate === null;
  const futureRetainedPriceDate = !newsOnly && retainedPriceDate !== null && retainedPriceDate > today;
  if (invalidRetainedPriceDate) тривога('Ціни: збережена дата latest.json не є календарною ISO-датою — ігнорую її як межу оновлення');
  if (futureRetainedPriceDate) тривога(`Ціни: збережена дата ${retainedPriceDate} у майбутньому — не скидаю без перевірки`);
  const stalePriceSnapshot = !newsOnly && pageDate !== null && priceWatermarkDate !== null && pageDate < priceWatermarkDate;
  const priceWritesDeferred = stalePriceSnapshot || futureRetainedPriceDate || invalidIncomingPriceDate || futureIncomingPriceDate || priceStateErrors.length > 0 || priceSourcesUnavailable;
  if (stalePriceSnapshot) тривога(`Ціни: джерела за ${pageDate} старші за прийняту дату ${priceWatermarkDate} — latest/history не змінюю`);
  if (pageDate !== null && pageDate !== today) log(`Увага: мінфін ще показує дані за ${pageDate}`);

  // ⚠️ Рішення про карту мереж приймаємо ОДИН раз і ДО запису файлів — інакше
  // в history.json потрапляв би обвалений набір, а в latest.json підставлена
  // вчорашня карта під сьогоднішньою датою. Подробиці — у lib/мережі.mjs.
  const вибір = вибратиМережі({
    свіжі: networks,
    попередні: prev?.networks ?? null,
    дата: pageDate,
    попередняДата: prev?.networksDate ?? retainedPriceDate,
  });
  // ⚠️ Викид окремої мережі знімаємо з ОБРАНОЇ карти — свіжої (з /tm/ чи з
  // запасної матриці /detail/) або попередньої, яку лишили через обвал. Фільтр
  // до вибору пропускав попередню карту (третя вичитка Astra 27.09), а стояв би
  // лише на /tm/ — і матрицю (друга вичитка). Прибирається лише поле ціни,
  // тож число мереж і рішення про обвал фільтр не змінює.
  if (!newsOnly && вибір.мережі) {
    const outliers = викидиМереж(вибір.мережі);
    вибір.мережі = outliers.мережі;
    for (const причина of outliers.причини) тривога(`викид — ${причина}`);
  }

  if (!newsOnly && вибір.обвал)
    log(`Увага: розібрано мереж ${вибір.стало} замість ${вибір.було} — беру попередню карту`);
  if (!newsOnly && !вибір.свіжі && вибір.мережі)
    log(`Увага: карта мереж не оновилась, лишається за ${вибір.дата ?? 'невідому дату'}`);

  // ── history.json: одна точка на день ──
  // Stale pages are not a backfill request. Preserve prior history byte-for-byte;
  // current independent factors/news are still collected below.
  if (!newsOnly && !priceWritesDeferred) {
    const entry = {
      date: pageDate,
      source: 'minfin',
      ...(averages && { avg: averages.avg }),
      // ⚠️ У щоденну історію пишемо лише СВІЖУ карту: підставити сюди
      // вчорашню означало б вигадати день, якого не було.
      ...(вибір.свіжі && { networks: вибір.мережі }),
      ...(usd !== null && { usd }),
      ...(brent !== null && { brent }),
    };
    const idx = history.days.findIndex(d => d.date === pageDate);
    if (idx >= 0) history.days[idx] = { ...history.days[idx], ...entry };
    else history.days.push(entry);
    history.days.sort((a, b) => a.date.localeCompare(b.date));
    history.updated = new Date().toISOString();
    await writePriceJson('history.json', history);
    log(`history.json: ${history.days.length} днів`);
  }

  // ── latest.json: повний поточний зріз ──
  // ⚠️ latest.json — лише зі СВІЖОЮ середньою. Без неї сайт лишився б без головної
  // ціни (сторінку середніх могли зняти звірка чи дата), тож краще вчорашній
  // цілий знімок; свіжі мережі дня при цьому все одно лягають в історію.
  if (averages && !priceWritesDeferred) {
    // Якщо розбивки цього разу немає — лишаємо попередню разом із датою, коли
    // її востаннє бачили. Інакше 200+ SEO-сторінок і карта мереж просто зникнуть
    // із сайту, а це гірше за трохи застарілі цифри з чесною позначкою.
    const keepNetworks = вибір.мережі;
    const keepRegions = detail?.regions ?? prev?.regions;
    // дата матриці «область × мережа»: свіжа, коли /detail/ відповів цього разу,
    // інакше — дата тієї старої матриці, яку лишаємо. (З 28.07 по вересень 2026
    // /detail/ не публікувався і матриця стояла; тепер його повернули.)
    // Середні по областях беремо з /reg/.
    const breakdownDate = detail ? pageDate : prev?.breakdownDate ?? retainedPriceDate;

    const latest = {
      date: pageDate,
      collectedAt: new Date().toISOString(),
      ...(averages && { avg: averages.avg, avgChange: averages.change }),
      ...(keepNetworks && { networks: keepNetworks }),
      // ⚠️ Коли карту мереж справді зібрали. Без цієї позначки вчорашні мережі
      // лягали під сьогоднішньою датою і сьогоднішнім collectedAt мовчки.
      ...(вибір.дата && { networksDate: вибір.дата }),
      // середні ціни по областях — свіже джерело /reg/
      ...(regionAvg && { regionAvg }),
      // матриця «область × мережа» — станом на breakdownDate
      ...(keepRegions && { regions: keepRegions }),
      ...(breakdownDate && { breakdownDate }),
      ...(usd !== null && { usd }),
      ...(eur !== null && { eur }),
      ...(brent !== null && { brent }),
    };
    await writePriceJson('latest.json', latest);
    log(
      `latest.json: ${keepNetworks ? Object.keys(keepNetworks).length : 0} мереж (${tmNetworks ? '/tm/' : 'зі старих даних'}), ` +
        `${regionAvg ? Object.keys(regionAvg).length : 0} областей (/reg/)` +
        (detail ? '' : `, матриця область×мережа заморожена на ${breakdownDate}`)
    );
  } else if (!newsOnly && !priceWritesDeferred && prev?.networks) {
    // ⚠️ Свіжої середньої немає — latest.json лишається вчорашнім. Але викид у
    // ньому не мусить пережити цей запуск: вчорашня карта теж проходить фільтр,
    // а все інше (дата, середня, позначки) лишається як було. Без цього фільтр
    // рапортував про викид, а людям і далі показувалось 10 (короткий захід Astra 27.09).
    const staleClean = викидиМереж(prev.networks);
    if (staleClean.причини.length) {
      await writePriceJson('latest.json', { ...prev, networks: staleClean.мережі });
      log(`latest.json: без свіжої середньої лишаю вчорашній знімок, прибрано викидів: ${staleClean.причини.length}`);
    }
  }

  // ── factors.json: дописуємо сьогоднішні Brent/USD, щоб панель чинників не відставала ──
  if (usd !== null || brent !== null) {
    const factors = await readJson('factors.json', { days: [] });
    const fidx = factors.days.findIndex(d => d.date === today);
    const fentry = {
      ...(fidx >= 0 ? factors.days[fidx] : { date: today }),
      ...(usd !== null && { usd }),
      ...(brent !== null && { brent }),
    };
    if (fidx >= 0) factors.days[fidx] = fentry;
    else factors.days.push(fentry);
    factors.days.sort((a, b) => a.date.localeCompare(b.date));
    factors.updated = new Date().toISOString();
    await writeFile(path.join(DATA_DIR, 'factors.json'), JSON.stringify(factors));
  }

  // ── news.json: архів накопичується — свіжі зливаються зі збереженими ──
  if (news?.items?.length) {
    const NEWS_CAP = 150;
    const oldNews = await readJson('news.json', { items: [] });
    const byUrl = new Map();
    // свіжа версія новини має пріоритет над збереженою (могла оновитись класифікація)
    for (const item of [...news.items, ...oldNews.items]) {
      if (item?.url && !byUrl.has(item.url)) byUrl.set(item.url, item);
    }
    const merged = [...byUrl.values()]
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
      .slice(0, NEWS_CAP);
    await writeFile(
      path.join(DATA_DIR, 'news.json'),
      JSON.stringify({ updated: new Date().toISOString(), items: merged })
    );
    log(`news.json: +${news.items.length} свіжих, в архіві ${merged.length}${news.errors.length ? `, помилки: ${news.errors.join('; ')}` : ''}`);
  }

  // ── журнал запусків (лише повний збір) ──
  if (!newsOnly) {
    const runlog = await readJson('collect-log.json', { runs: [] });
    runlog.runs.push({
      at: new Date().toISOString(),
      // ⚠️ Прапорці рахуємо ПО РЕЗУЛЬТАТУ перевірки. Раніше `usd:true` стояло
      // й тоді, коли в latest.json лягав null: прапорець ставився по факту
      // відповіді, а не по придатності числа. І свого прапорця в EUR не було
      // взагалі — його відсутність нічого не означала.
      priceDataDate: pageDate,
      priceSnapshotPublished: !!averages && !priceWritesDeferred,
      priceHistoryUpdated: !priceWritesDeferred,
      ...(invalidIncomingPriceDate && { invalidIncomingPriceDate: true }),
      ...(futureIncomingPriceDate && { futureIncomingPriceDate: true }),
      ...(priceStateErrors.length && { priceStateErrors: Object.fromEntries(priceStateErrors) }),
      ...(priceSourcesUnavailable && { priceSourcesUnavailable: true }),
      ...(stalePriceSnapshot && { stalePriceSnapshot: true, retainedLatestDate: retainedPriceDate, priceWatermarkDate }),
      ...(historyAheadOfLatest && { historyAheadOfLatest: true, acceptedHistoryDate: historyPriceDate }),
      ...(invalidRetainedPriceDate && { invalidRetainedPriceDate: true }),
      ...(futureRetainedPriceDate && { futureRetainedPriceDate: true }),
      ok: { detail: !!detail && !priceWritesDeferred, averages: !!averages && !priceWritesDeferred, usd: usd !== null,
            eur: eur !== null, brent: brent !== null,
            news: !!news?.items?.length,
            // ⚠️ Окремий прапорець: свіжа карта мереж чи підставлена попередня.
            // Без нього «одна мережа замість тридцяти шести» не лишала сліду.
            networks: вибір.свіжі && !priceWritesDeferred },
      ...(вибір.обвал && { обвалМереж: { було: вибір.було, стало: вибір.стало } }),
      ...(тривоги.length && { тривоги }),
    });
    runlog.runs = runlog.runs.slice(-100);
    await writeFile(path.join(DATA_DIR, 'collect-log.json'), JSON.stringify(runlog));
  }

  if (priceStateErrors.length || priceSourcesUnavailable || invalidIncomingPriceDate) {
    process.exitCode = 1;
    log('Збір завершено частково, ціни не оновлено — потрібна перевірка');
  } else log('Готово');
}

main().catch(e => {
  console.error('ЗБІЙ:', e);
  process.exit(1);
});
