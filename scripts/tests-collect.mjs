/**
 * Наскрізні проби збирача: запускаємо СПРАВЖНІЙ collect.mjs з ПІДМІНЕНОЮ мережею.
 *
 * ⚠️ НАВІЩО. Три захисти були написані, але не перевірені нічим:
 *   1. `тількиУспішні` — відповідь мережі приймається лише при r.ok, інакше тіло
 *      помилки піде як дані;
 *   2. прапорці журналу рахуються ПО РЕЗУЛЬТАТУ перевірки, а не по факту
 *      відповіді: раніше `usd:true` стояло й тоді, коли в latest.json лягав null;
 *   3. `tryParse` на середніх цінах — зміна верстки не має валити ВЕСЬ збір.
 * Перевірити їх пробами розбору неможливо: вони живуть у збирачі, а не в
 * парсері. Тому тут підмінюється globalThis.fetch — і сторінки Мінфіну, і НБУ,
 * і Yahoo ходять через нього, тож одного гачка вистачає на все.
 *
 * Працюємо на КОПІЇ у тимчасовій теці: бойові дані не чіпаємо, у справжню
 * мережу не ходимо.
 *
 * ЗАПУСК:  node scripts/tests-collect.mjs
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

const сьогодні = new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric',
}).format(new Date());
// Учора за Києвом — для сторінки, що ще не оновилась.
const вчора = (() => {
  const [д, м, р] = сьогодні.split('.').map(Number);
  const т = new Date(Date.UTC(р, м - 1, д - 1));
  return [т.getUTCDate(), т.getUTCMonth() + 1].map(ч => String(ч).padStart(2, '0')).join('.') + '.' + т.getUTCFullYear();
})();
const isoДата = д => д.split('.').reverse().join('-');
// ⚠️ У кожної сторінки Мінфіну своя «Оновлення: …» (живцем 26.09: /tm/, /reg/,
// /detail/, середні). Збір тепер звіряє їх між собою.
const датована = (тіло, дата = сьогодні) => тіло + `<p>Оновлення: ${дата}</p>`;

// ── сторінки-заглушки: рівно стільки розмітки, скільки треба розбирачам ──
const МЕРЕЖІ = ['ОККО', 'WOG', 'Укрнафта', 'БРСМ', 'AMIC'];
const ОБЛАСТІ = ['Вінницька', 'Волинська', 'Київська', 'Львівська', 'Одеська'];
const шапкаЦін =
  '<tr><th>Назва</th><th>А-95+</th><th>А-95</th><th>А-92</th><th>ДП</th><th>Газ</th></tr>';
const рядокЦін = назва =>
  `<tr><td>${назва}</td><td>70,00</td><td>68,00</td><td>65,00</td><td>60,00</td><td>30,00</td></tr>`;

const СТОРІНКА_TM = датована('<meta charset="utf-8"><h2>Середні ціни за провідними операторами</h2>'
  + `<table>${шапкаЦін}${МЕРЕЖІ.map(рядокЦін).join('')}</table>`);
const СТОРІНКА_REG = датована('<meta charset="utf-8"><h1>Динаміка цін на бензин, дизпаливо, газ на АЗС України</h1>'
  + `<table>${шапкаЦін}${ОБЛАСТІ.map(рядокЦін).join('')}</table>`);
const СТОРІНКА_AVG = '<meta charset="utf-8"><h2>Середні ціни на пальне</h2><table>'
  + '<tr><th>Вид палива</th><th>Ціна</th><th>Зміна</th></tr>'
  + '<tr><td>ДП</td><td>60,00</td><td>-0,10</td></tr>'
  + '<tr><td>А-95</td><td>68,00</td><td>0,05</td></tr>'
  + `</table><p>Оновлення: ${сьогодні}</p>`;
const СТОРІНКА_ПУСТА = '<meta charset="utf-8"><p>тут більше немає таблиці</p>';
// Матриця «область × мережа» (/detail/): дві області, п'ять мереж; у AMIC дизель 10
// в обох — одна зіпсована мережа, яку медіана по областях не прибере.
const detailRow = (name, dp) =>
  `<tr><td>${name}</td><td>70,00</td><td>68,00</td><td>65,00</td><td>${dp}</td><td>30,00</td></tr>`;
const detailRegion = region =>
  `<tr><td colspan="6">${region} обл.</td></tr>` +
  МЕРЕЖІ.map(n => detailRow(n, n === 'AMIC' ? '10,00' : '60,00')).join('');
const СТОРІНКА_DETAIL_ВИКИД = датована('<meta charset="utf-8"><table>'
  + '<tr><th>Оператор</th><th>А-95+</th><th>А-95</th><th>А-92</th><th>ДП</th><th>Газ</th></tr>'
  + detailRegion('Київська') + detailRegion('Львівська') + '</table>');
const RSS_ПУСТИЙ = '<?xml version="1.0"?><rss><channel></channel></rss>';

// ⚠️ Форма — як у справжнього НБУ: з кодом валюти `cc`. Збирач тепер шукає
// рядок саме за кодом, а не бере перший-ліпший.
const нбу = (cc, rate) => ({ r030: cc === 'USD' ? 840 : 978, txt: cc, rate, cc,
                             exchangedate: '25.09.2026' });
const НБУ_ДОБРЕ = JSON.stringify([нбу('USD', 41.23)]);
const НБУ_EUR_ДОБРЕ = JSON.stringify([нбу('EUR', 48.1)]);
// Повний список валют НБУ, коли `valcode` проігноровано: першим іде AUD.
const НБУ_ВСІ = JSON.stringify([
  { r030: 36, txt: 'Австралійський долар', rate: 27.1, cc: 'AUD' },
  нбу('USD', 41.23), нбу('EUR', 48.1),
]);
const brentТіло = (close, meta = { symbol: 'BZ=F', currency: 'USD' }) => JSON.stringify({
  chart: { result: [{ meta, indicators: { quote: [{ close }] } }] },
});
const BRENT_ДОБРЕ = brentТіло([80.5]);

// ── підміна цін: таблиця виглядає правильно, а числа не ті ──
// Рівно те, що жило в history.json з 11.09 по 21.09.2026: дані зсунуті на
// колонку під правильною шапкою — під «ДП» стоїть А-92, під «Газ» — дизель.
const рядокЗсунутий = назва =>
  `<tr><td>${назва}</td><td>68,00</td><td>65,00</td><td></td><td>65,00</td><td>60,00</td></tr>`;
const СТОРІНКА_TM_ЗСУВ = датована('<meta charset="utf-8"><h2>Середні ціни за провідними операторами</h2>'
  + `<table>${шапкаЦін}${МЕРЕЖІ.map(рядокЗсунутий).join('')}</table>`);
// Чужа таблиця під «своїм» заголовком: торішні ціни областей.
const рядокТоріч = назва =>
  `<tr><td>${назва}</td><td>52,00</td><td>50,00</td><td>47,00</td><td>45,00</td><td>22,00</td></tr>`;
const СТОРІНКА_REG_ТОРІЧ = датована('<meta charset="utf-8"><h1>Динаміка цін на бензин, дизпаливо, газ на АЗС України</h1>'
  + `<table>${шапкаЦін}${ОБЛАСТІ.map(рядокТоріч).join('')}</table>`);
// Сторінка середніх, де під підписом «ДП» — ціна газу (не та строка).
const СТОРІНКА_AVG_НЕ_ТА = '<meta charset="utf-8"><h2>Середні ціни на пальне</h2><table>'
  + '<tr><th>Вид палива</th><th>Ціна</th><th>Зміна</th></tr>'
  + '<tr><td>ДП</td><td>30,00</td><td>-0,10</td></tr>'
  + '<tr><td>А-95</td><td>68,00</td><td>0,05</td></tr>'
  + `</table><p>Оновлення: ${сьогодні}</p>`;

// ── сценарії ──
const СЦЕНАРІЇ = [
  {
    імя: 'усе справне',
    мережа: {},
    чекаємо: (з) => [
      ['код виходу 0', з.код, 0],
      ['мереж у знімку', Object.keys(з.latest?.networks ?? {}).length, 5],
      ['курс USD записано', з.latest?.usd, 41.23],
      ['прапорець usd', з.журнал?.ok?.usd, true],
      ['прапорець averages', з.журнал?.ok?.averages, true],
      ['прапорець networks', з.журнал?.ok?.networks, true],
    ],
  },
  {
    // ⚠️ Тіло відповіді тут СПРАВЖНЄ на вигляд — саме так і перевіряється r.ok.
    // Якби помилка віддавала сміття, JSON.parse впав би і без перевірки статусу,
    // і підсадка «прибрати r.ok» лишилася б непоміченою.
    імя: 'НБУ відповідає 500, але з правдоподібним тілом',
    мережа: { нбу: { ok: false, status: 500, тіло: НБУ_ДОБРЕ } },
    чекаємо: (з) => [
      ['збір усе одно вцілів', з.код, 0],
      ['курс НЕ записано', з.latest?.usd, undefined],
      ['прапорець usd чесний', з.журнал?.ok?.usd, false],
      ['ціни при цьому зібрані', Object.keys(з.latest?.networks ?? {}).length, 5],
    ],
  },
  {
    імя: 'НБУ віддає порожній курс',
    мережа: { нбу: { тіло: JSON.stringify([{ rate: '' }]) } },
    чекаємо: (з) => [
      ['порожній рядок не став нулем', з.latest?.usd, undefined],
      ['прапорець usd чесний і при порожньому курсі', з.журнал?.ok?.usd, false],
    ],
  },
  {
    // ⚠️ Саме цей випадок валив ВЕСЬ збір: жодного записаного файлу, навіть
    // журналу запуску, і сайт лишався з позавчорашньою ціною.
    імя: 'сторінка середніх цін перебудована',
    мережа: { avg: { тіло: СТОРІНКА_ПУСТА } },
    чекаємо: (з) => [
      ['збір вцілів', з.код, 0],
      ['журнал запуску записано', !!з.журнал, true],
      ['прапорець averages чесний', з.журнал?.ok?.averages, false],
      ['історію оновлено', !!з.історія, true],
    ],
  },
  // ── 26.09.2026 (аудит): курси, Brent і підміна цін ──
  {
    імя: 'усе справне: EUR і Brent записано, тривог немає',
    мережа: {},
    чекаємо: (з) => [
      ['EUR записано', з.latest?.eur, 48.1],
      ['Brent записано', з.latest?.brent, 80.5],
      ['журнал без тривог', з.журнал?.тривоги, undefined],
    ],
  },
  {
    імя: 'НБУ віддає ВЕСЬ список валют (першим AUD)',
    мережа: { нбу: { тіло: НБУ_ВСІ }, нбу_eur: { тіло: НБУ_ВСІ } },
    чекаємо: (з) => [
      ['USD — долар, а не AUD', з.latest?.usd, 41.23],
      ['EUR — євро, а не AUD', з.latest?.eur, 48.1],
    ],
  },
  {
    імя: 'на запит EUR НБУ віддає долар',
    мережа: { нбу_eur: { тіло: НБУ_ДОБРЕ } },
    чекаємо: (з) => [
      ['EUR НЕ записано', з.latest?.eur, undefined],
      ['прапорець eur чесний', з.журнал?.ok?.eur, false],
      ['є тривога', (з.журнал?.тривоги ?? []).some(т => т.startsWith('EUR')), true],
    ],
  },
  {
    імя: 'EUR = 1,17 (курс EUR/USD замість гривні)',
    мережа: { нбу_eur: { тіло: JSON.stringify([нбу('EUR', 1.17)]) } },
    чекаємо: (з) => [
      ['EUR НЕ записано', з.latest?.eur, undefined],
      ['є тривога', (з.журнал?.тривоги ?? []).some(т => т.startsWith('EUR')), true],
    ],
  },
  {
    імя: 'EUR = 24,81: у межах гривні, але не сходиться з USD',
    мережа: { нбу_eur: { тіло: JSON.stringify([нбу('EUR', 24.81)]) } },
    чекаємо: (з) => [
      ['EUR, що не сходиться з USD, НЕ записано', з.latest?.eur, undefined],
    ],
  },
  {
    імя: 'USD = 4,12 (кома не там)',
    мережа: { нбу: { тіло: JSON.stringify([нбу('USD', 4.123)]) },
              нбу_eur: { тіло: НБУ_EUR_ДОБРЕ } },
    чекаємо: (з) => [
      ['USD НЕ записано', з.latest?.usd, undefined],
      ['прапорець usd чесний', з.журнал?.ok?.usd, false],
      ['є тривога', (з.журнал?.тривоги ?? []).some(т => т.startsWith('USD')), true],
    ],
  },
  {
    імя: 'Brent = 5 (у старих межах 1..1000 проходив)',
    мережа: { brent: { тіло: brentТіло([80.1, 5]) } },
    чекаємо: (з) => [
      ['Brent НЕ записано', з.latest?.brent, undefined],
      ['прапорець brent чесний', з.журнал?.ok?.brent, false],
      ['є тривога', (з.журнал?.тривоги ?? []).some(т => т.startsWith('Brent')), true],
    ],
  },
  {
    імя: 'Yahoo віддає інший інструмент (WTI)',
    мережа: { brent: { тіло: brentТіло([78.2], { symbol: 'CL=F', currency: 'USD' }) } },
    чекаємо: (з) => [
      ['WTI НЕ записано як Brent', з.latest?.brent, undefined],
    ],
  },
  {
    імя: 'Brent стрибнув удвічі проти вчорашнього',
    мережа: { brent: { тіло: brentТіло([161]) } },
    до: { 'factors.json': { days: [{ date: '2026-01-01', usd: 41.2, brent: 80.4 }] } },
    чекаємо: (з) => [
      ['Brent НЕ записано', з.latest?.brent, undefined],
      ['є тривога про стрибок', (з.журнал?.тривоги ?? []).some(т => т.includes('стрибок')), true],
    ],
  },
  {
    імя: '/tm/: ціни зсунуті на колонку під правильною шапкою',
    мережа: { tm: { тіло: СТОРІНКА_TM_ЗСУВ } },
    чекаємо: (з) => [
      ['збір вцілів', з.код, 0],
      ['зсунута карта мереж НЕ опублікована', з.latest?.networks?.ОККО?.dp, undefined],
      ['у історію не лягла', з.історія?.days?.at(-1)?.networks, undefined],
      ['прапорець networks чесний', з.журнал?.ok?.networks, false],
      ['середня ДП при цьому лишилась', з.latest?.avg?.dp, 60],
      ['є тривога звірки', (з.журнал?.тривоги ?? []).some(т => т.includes('мережі')), true],
    ],
  },
  {
    // ⚠️ Слово Роса 26.09: «Не выдавать за сегодняшние». Сторінка середніх без
    // дати знімається; мережі й області зі своєю сьогоднішньою датою лягають.
    імя: 'середні без дати: ціни Мінфіну не видаються за сьогоднішні',
    мережа: { avg: { тіло: СТОРІНКА_AVG.replace(/<p>Оновлення:[^<]*<\/p>/, '') } },
    до: { 'latest.json': { date: '2026-09-20', avg: { dp: 59, a95: 67 }, networks: {} } },
    чекаємо: (з) => [
      ['без дати латест лишився вчорашнім', з.latest?.date, '2026-09-20'],
      ['середня без дати в історію не лягла', з.історія?.days?.at(-1)?.avg, undefined],
      ['є тривога про дату середніх', (з.журнал?.тривоги ?? []).some(т => т.startsWith('середні: дату')), true],
    ],
  },
  {
    імя: 'на жодній сторінці Мінфіну немає дати',
    мережа: {
      avg: { тіло: СТОРІНКА_AVG.replace(/<p>Оновлення:[^<]*<\/p>/, '') },
      tm: { тіло: СТОРІНКА_TM.replace(/<p>Оновлення:[^<]*<\/p>/, '') },
      reg: { тіло: СТОРІНКА_REG.replace(/<p>Оновлення:[^<]*<\/p>/, '') },
    },
    до: { 'latest.json': { date: '2026-09-20', avg: { dp: 59, a95: 67 }, networks: {} } },
    чекаємо: (з) => [
      ['без дат прогін гучно падає', з.код !== 0, true],
      ['без дат латест лишився вчорашнім', з.latest?.date, '2026-09-20'],
    ],
  },
  {
    // ⚠️ Знахідка Astra 26.09 №2: вчорашня таблиця мереж не мусить лягати під
    // дату свіжих середніх.
    імя: '/tm/ ще вчорашня, середні вже сьогоднішні',
    мережа: { tm: { тіло: СТОРІНКА_TM.replace(сьогодні, вчора) } },
    до: { 'latest.json': { date: '2026-09-20', avg: { dp: 59, a95: 67 }, networks: { ОККО: { dp: 59 } }, networksDate: '2026-09-20' } },
    чекаємо: (з) => [
      ['середня свіжа', з.latest?.avg?.dp, 60],
      ['вчорашні мережі не лягли під сьогодні', з.історія?.days?.at(-1)?.networks, undefined],
      ['є тривога про дату /tm/', (з.журнал?.тривоги ?? []).some(т => т.startsWith('/tm/: сторінка за')), true],
      // ⚠️ Ревізія S4 30.09 (P2-3): без позначки networksDate Instagram знову
      // назвав би стару карту «сьогоднішньою» — позначку стереже ця проба.
      ['/tm/ вчорашня: стара карта під своєю датою', з.latest?.networksDate, '2026-09-20'],
    ],
  },
  {
    // ⚠️ Ревізія S4 30.09 (P3-6): друга доба без свіжої /tm/ — дата старої карти
    // лишається датою, коли карту справді зібрали, а не «дрейфує» на дату
    // вчорашнього знімка.
    імя: 'друга доба без свіжої /tm/',
    мережа: { tm: { тіло: СТОРІНКА_TM.replace(сьогодні, вчора) } },
    до: { 'latest.json': { date: '2026-09-21', avg: { dp: 59, a95: 67 }, networks: { ОККО: { dp: 59 } }, networksDate: '2026-09-20' } },
    чекаємо: (з) => [
      ['друга доба: дата карти не дрейфує', з.latest?.networksDate, '2026-09-20'],
      ['друга доба: середня свіжа', з.latest?.avg?.dp, 60],
    ],
  },
  {
    // ⚠️ Знахідка Astra 26.09 №4: сторінка середніх не відповіла — решта лягає
    // під СВОЮ дату, а не під «сьогодні».
    імя: 'середні недоступні, мережі й області вчорашні',
    мережа: {
      avg: { тіло: СТОРІНКА_ПУСТА },
      tm: { тіло: СТОРІНКА_TM.replace(сьогодні, вчора) },
      reg: { тіло: СТОРІНКА_REG.replace(сьогодні, вчора) },
    },
    чекаємо: (з) => [
      ['мережі лягли під свою дату', з.історія?.days?.at(-1)?.date, isoДата(вчора)],
      ['мережі в історії є', з.історія?.days?.at(-1)?.networks?.ОККО?.dp, 60],
    ],
  },
  {
    // ⚠️ Знахідка Astra 26.09 №3: одна мережа з дизелем 10 серед 60.
    імя: '/tm/: одна мережа з неможливою ціною',
    мережа: { tm: { тіло: СТОРІНКА_TM.replace(
      '<td>AMIC</td><td>70,00</td><td>68,00</td><td>65,00</td><td>60,00</td>',
      '<td>AMIC</td><td>70,00</td><td>68,00</td><td>65,00</td><td>10,00</td>') } },
    чекаємо: (з) => [
      ['неможливий дизель AMIC не опублікований', з.latest?.networks?.AMIC?.dp, undefined],
      ['решта цін AMIC на місці', з.latest?.networks?.AMIC?.a95, 68],
      ['інші мережі цілі', з.latest?.networks?.ОККО?.dp, 60],
      ['є тривога про викид', (з.журнал?.тривоги ?? []).some(т => т.includes('викид — мережа AMIC')), true],
    ],
  },
  {
    // ⚠️ Третя вичитка Astra 27.09 №1: свіжа карта обвалилася до однієї мережі —
    // збирач лишає попередню карту, і викид із неї мусить зніматися так само.
    імя: 'обвал карти мереж: попередня карта з неможливою ціною',
    мережа: { tm: { тіло: датована('<meta charset="utf-8"><h2>Середні ціни за провідними операторами</h2>'
      + `<table>${шапкаЦін}${рядокЦін('ОККО')}</table>`) } },
    до: { 'latest.json': { date: '2026-09-20', networksDate: '2026-09-20', avg: { dp: 59, a95: 67 },
      networks: { ОККО: { dp: 60 }, WOG: { dp: 60 }, Укрнафта: { dp: 60 }, БРСМ: { dp: 60 }, AMIC: { dp: 10 } } } },
    чекаємо: (з) => [
      ['обвал: лишилась попередня карта', Object.keys(з.latest?.networks ?? {}).length, 5],
      ['обвал: неможливий дизель AMIC із попередньої карти не опублікований', з.latest?.networks?.AMIC?.dp, undefined],
      ['обвал: інші мережі попередньої карти цілі', з.latest?.networks?.WOG?.dp, 60],
    ],
  },
  {
    // ⚠️ Короткий захід Astra 27.09 22:51 №1: свіжої середньої немає — latest.json
    // лишається вчорашнім, але викид у ньому все одно мусить зникнути.
    імя: 'без свіжої середньої: викид у вчорашньому latest прибрано',
    мережа: { avg: { тіло: СТОРІНКА_ПУСТА }, tm: { тіло: датована('<meta charset="utf-8"><h2>Середні ціни за провідними операторами</h2>'
      + `<table>${шапкаЦін}${рядокЦін('ОККО')}</table>`) } },
    до: { 'latest.json': { date: '2026-09-20', networksDate: '2026-09-20', avg: { dp: 59, a95: 67 },
      networks: { ОККО: { dp: 60 }, WOG: { dp: 60 }, Укрнафта: { dp: 60 }, БРСМ: { dp: 60 }, AMIC: { dp: 10 } } } },
    чекаємо: (з) => [
      ['без середньої: latest лишився вчорашнім', з.latest?.date, '2026-09-20'],
      ['без середньої: середня вчорашня на місці', з.latest?.avg?.dp, 59],
      ['без середньої: неможливий дизель AMIC прибрано з latest', з.latest?.networks?.AMIC?.dp, undefined],
      ['без середньої: решта мереж цілі', з.latest?.networks?.WOG?.dp, 60],
    ],
  },
  {
    // ⚠️ Друга вичитка Astra 27.09: /tm/ не відповів — мережі беруться з матриці
    // /detail/, і викид однієї мережі мусить зніматися й тут.
    імя: '/tm/ недоступна, у матриці одна мережа з неможливою ціною',
    мережа: { tm: { тіло: СТОРІНКА_ПУСТА }, detail: { тіло: СТОРІНКА_DETAIL_ВИКИД } },
    чекаємо: (з) => [
      ['мережі взято з матриці', з.latest?.networks?.ОККО?.dp, 60],
      ['неможливий дизель AMIC з матриці не опублікований', з.latest?.networks?.AMIC?.dp, undefined],
      ['є тривога про викид у матриці', (з.журнал?.тривоги ?? []).some(т => т.includes('викид — мережа AMIC')), true],
    ],
  },
  {
    // ⚠️ Знахідка Astra 26.09 №7: старе погане число не мусить блокувати
    // правильне як «стрибок».
    імя: 'попередні курси погані (USD 4,48, EUR 4,81)',
    до: {
      'factors.json': { days: [{ date: '2026-01-01', usd: 4.48, brent: 80.4 }] },
      'latest.json': { date: '2026-09-20', avg: { dp: 59, a95: 67 }, networks: {}, eur: 4.81 },
    },
    мережа: {},
    чекаємо: (з) => [
      ['правильний USD записано', з.latest?.usd, 41.23],
      ['правильний EUR записано', з.latest?.eur, 48.1],
    ],
  },
  {
    імя: '/reg/: торішня таблиця під сьогоднішнім заголовком',
    мережа: { reg: { тіло: СТОРІНКА_REG_ТОРІЧ } },
    чекаємо: (з) => [
      ['торішні області НЕ опубліковані', з.latest?.regionAvg, undefined],
      ['мережі при цьому свіжі', з.latest?.networks?.ОККО?.dp, 60],
    ],
  },
  {
    імя: 'середні: під «ДП» ціна газу',
    мережа: { avg: { тіло: СТОРІНКА_AVG_НЕ_ТА } },
    чекаємо: (з) => [
      ['підмінена середня НЕ опублікована', з.latest?.avg?.dp, undefined],
      ['і в історію не лягла', з.історія?.days?.at(-1)?.avg, undefined],
      // latest.json без свіжих середніх збирач не пише зовсім: краще
      // вчорашній цілий знімок, ніж без головної ціни
      ['мережі при цьому в історії свіжі', з.історія?.days?.at(-1)?.networks?.ОККО?.dp, 60],
    ],
  },
  {
    імя: 'усі джерела цін недоступні',
    мережа: {
      tm: { тіло: СТОРІНКА_ПУСТА }, reg: { тіло: СТОРІНКА_ПУСТА },
      detail: { тіло: СТОРІНКА_ПУСТА }, avg: { тіло: СТОРІНКА_ПУСТА },
    },
    чекаємо: (з) => [
      ['збір чесно впав', з.код, 1],
    ],
  },
  {
    імя: 'stale minfin pages must never roll back latest or history',
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,вчора)},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,вчора)},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,вчора)},rss:{тіло:`<rss><channel><item><title>Ціни на дизель</title><link>https://example.test/fixture</link><description>Дизель</description><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`}},
    до:{'latest.json':{date:isoДата(сьогодні),collectedAt:'2026-01-01T00:00:00Z',avg:{dp:61,a95:68},networksDate:isoДата(сьогодні),networks:{ОККО:{dp:61,a95:68}}},'history.json':{updated:'fixture',days:[{date:isoДата(вчора),avg:{dp:62},usd:40,brent:75},{date:isoДата(сьогодні),avg:{dp:61}}]}},
    чекаємо:(з)=>[['run success',з.код,0],['latest stays at newer date',з.latest?.date,isoДата(сьогодні)],['latest newer diesel price preserved',з.latest?.avg?.dp,61],['latest networks retain newer date',з.latest?.networksDate,isoДата(сьогодні)],['latest original collection timestamp',з.latest?.collectedAt,'2026-01-01T00:00:00Z'],['history is byte-identical',з.historyRaw,JSON.stringify({updated:'fixture',days:[{date:isoДата(вчора),avg:{dp:62},usd:40,brent:75},{date:isoДата(сьогодні),avg:{dp:61}}]})],['warning recorded',з.журнал?.тривоги?.some(x=>x.includes('latest/history')),true],['stale marker',з.журнал?.stalePriceSnapshot,true],['snapshot not published',з.журнал?.priceSnapshotPublished,false],['history not updated',з.журнал?.priceHistoryUpdated,false],['source date',з.журнал?.priceDataDate,isoДата(вчора)],['retained date',з.журнал?.retainedLatestDate,isoДата(сьогодні)],['average flag false',з.журнал?.ok?.averages,false],['network flag false',з.журнал?.ok?.networks,false],['independent factors still collected',з.factors?.days?.at(-1)?.date,isoДата(сьогодні)],['independent news collected',з.news?.items?.some(x=>x.url==='https://example.test/fixture'),true]],
  },
  {
    імя: 'same-date snapshot can be corrected',мережа:{},
    до:{'latest.json':{date:isoДата(сьогодні),avg:{dp:61,a95:68},networks:{ОККО:{dp:61,a95:68}}}},
    чекаємо:(з)=>[['run success',з.код,0],['same day updated',з.latest?.date,isoДата(сьогодні)],['same day price corrected',з.latest?.avg?.dp,60],['snapshot published',з.журнал?.priceSnapshotPublished,true],['history updated',з.журнал?.priceHistoryUpdated,true]],
  },
  {
    імя: 'newer snapshot replaces older date',мережа:{},
    до:{'latest.json':{date:isoДата(вчора),avg:{dp:61,a95:68}}},
    чекаємо:(з)=>[['run success',з.код,0],['new day updated',з.latest?.date,isoДата(сьогодні)],['new day price',з.latest?.avg?.dp,60],['snapshot published',з.журнал?.priceSnapshotPublished,true],['history updated',з.журнал?.priceHistoryUpdated,true]],
  },
  ...['9999-99-99','2026-02-30','not-a-date',null].map(badDate=>({
    імя: `invalid retained date ${JSON.stringify(badDate)} does not freeze collection`, мережа:{},
    до:{'latest.json':{date:badDate,avg:{dp:61,a95:68},networks:{ОККО:{dp:61,a95:68}}}},
    чекаємо:(з)=>[['run success',з.код,0],['current date recovered',з.latest?.date,isoДата(сьогодні)],['current price published',з.latest?.avg?.dp,60],['invalid marker',з.журнал?.invalidRetainedPriceDate,true],['invalid warning',з.журнал?.тривоги?.some(x=>x.includes('календарною ISO-датою')),true],['snapshot published',з.журнал?.priceSnapshotPublished,true],['history updated',з.журнал?.priceHistoryUpdated,true],['no stale marker',з.журнал?.stalePriceSnapshot,undefined]],
  })),
  {
    імя: 'valid future retained date is held, not silently discarded', мережа:{},
    до:{'latest.json':{date:'2099-12-31',avg:{dp:61,a95:68}},'history.json':{updated:'fixture',days:[{date:'2099-12-31',avg:{dp:61}}]}},
    чекаємо:(з)=>[['run success',з.код,0],['future date retained',з.latest?.date,'2099-12-31'],['old price retained',з.latest?.avg?.dp,61],['future marker',з.журнал?.futureRetainedPriceDate,true],['future diagnostic',з.журнал?.тривоги?.some(x=>x.includes('у майбутньому')),true],['stale marker',з.журнал?.stalePriceSnapshot,true],['snapshot not published',з.журнал?.priceSnapshotPublished,false],['history unchanged',з.historyRaw,JSON.stringify({updated:'fixture',days:[{date:'2099-12-31',avg:{dp:61}}]})]],
  },
  {
    імя: 'latest EIO after history write, stale retry preserves both, fresh retry recovers',
    до:{'latest.json':{date:isoДата(вчора),collectedAt:'fixture',avg:{dp:61,a95:68}},'history.json':{updated:'fixture',days:[{source:'minfin',date:isoДата(вчора),avg:{dp:61}}]}},
    етапи:[{мережа:{},latestEio:true},{мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,вчора)},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,вчора)},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,вчора)},rss:{тіло:`<rss><channel><item><title>Ціни на дизель</title><link>https://example.test/recovery</link><description>Дизель</description><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`} }},{мережа:{}}],
    чекаємо:(з)=>{const [first,stale,fresh]=з.етапи;return [
      ['first actual EIO exits 1',first.код,1],['first history accepted new date',first.історія?.days?.at(-1)?.date,isoДата(сьогодні)],['first history accepted avg',first.історія?.days?.at(-1)?.avg?.dp,60],['first latest still old',first.latest?.date,isoДата(вчора)],['no false completed runlog',first.журнал,null],
      ['stale retry exit 0',stale.код,0],['latest bytes retained',stale.latestRaw,first.latestRaw],['history bytes retained',stale.historyRaw,first.historyRaw],['recovery inconsistency marked',stale.журнал?.historyAheadOfLatest,true],['accepted history date',stale.журнал?.acceptedHistoryDate,isoДата(сьогодні)],['watermark from history',stale.журнал?.priceWatermarkDate,isoДата(сьогодні)],['not published',stale.журнал?.priceSnapshotPublished,false],['not updated',stale.журнал?.priceHistoryUpdated,false],['factors survive',stale.factors?.days?.at(-1)?.date,isoДата(сьогодні)],['news survives',stale.news?.items?.some(x=>x.url==='https://example.test/recovery'),true],
      ['fresh recovery succeeds',fresh.код,0],['fresh latest catches history',fresh.latest?.date,isoДата(сьогодні)],['fresh published',fresh.журнал?.priceSnapshotPublished,true],['fresh history written',fresh.журнал?.priceHistoryUpdated,true],['fresh no stale marker',fresh.журнал?.stalePriceSnapshot,undefined],['fresh accepted avg',fresh.latest?.avg?.dp,60],
    ];},
  },
  {
    імя: 'missing latest with accepted history does not reconstruct or regress',
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,вчора)},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,вчора)},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,вчора)}},
    до:{'history.json':{days:[{source:'minfin',date:isoДата(сьогодні),avg:{dp:61}}]}},
    чекаємо:(з)=>[['run success',з.код,0],['latest remains absent',з.latest,null],['history byte-identical',з.historyRaw,JSON.stringify({days:[{source:'minfin',date:isoДата(сьогодні),avg:{dp:61}}]})],['recovery marker',з.журнал?.historyAheadOfLatest,true],['retained latest absent',з.журнал?.retainedLatestDate,null],['watermark today',з.журнал?.priceWatermarkDate,isoДата(сьогодні)]],
  },
  ...[
    {source:'minfin',date:isoДата(сьогодні),networks:{ОККО:{dp:60}}},
    {source:'minfin',date:'9999-99-99',avg:{dp:60}},
    {source:'minfin',date:'2026-02-30',avg:{dp:60}},
    {source:'minfin',date:'2099-12-31',avg:{dp:60}},
    {source:'wayback',date:isoДата(сьогодні),avg:{dp:60}},
    {source:'minfin',date:isoДата(сьогодні),avg:{dp:'60'}},
    {source:'minfin',date:isoДата(сьогодні),avg:{dp:null}},
    {source:'minfin',date:isoДата(сьогодні),avg:{dp:4}},
    {source:'minfin',date:isoДата(сьогодні),avg:{dp:501}},
  ].map(row=>({
    імя:`history row without accepted avg cannot freeze collection: ${JSON.stringify(row)}`,
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,вчора)},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,вчора)},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,вчора)}},
    до:{'latest.json':{date:isoДата(вчора),avg:{dp:61}},'history.json':{days:[row]}},
    чекаємо:(з)=>[['run success',з.код,0],['date unchanged',з.latest?.date,isoДата(вчора)],['same-day correction',з.latest?.avg?.dp,60],['no history inconsistency',з.журнал?.historyAheadOfLatest,undefined],['published',з.журнал?.priceSnapshotPublished,true]],
  })),
  ...[
    {now:'2026-12-27T12:00:00Z',hold:true},
    {now:'2026-12-27T22:30:00Z',hold:false}, // 28th already in Kyiv, still 27th UTC
  ].map(({now,hold})=>({
    імя: `future retained date versus Kyiv rollover ${now}`,
    now,
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,'28.12.2026')},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,'28.12.2026')},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,'28.12.2026')}},
    до:{'latest.json':{date:'2026-12-28',avg:{dp:61,a95:68},collectedAt:'fixture'},'history.json':{updated:'fixture',days:[{source:'minfin',date:'2026-12-28',avg:{dp:61}}]}},
    чекаємо:(з)=>[['run success',з.код,0],['current date kept',з.latest?.date,'2026-12-28'],['price hold or corrected',з.latest?.avg?.dp,hold?61:60],['future marker',з.журнал?.futureRetainedPriceDate,hold?true:undefined],['not older comparator',з.журнал?.stalePriceSnapshot,undefined],['published only valid Kyiv day',з.журнал?.priceSnapshotPublished,!hold],['history updated only valid Kyiv day',з.журнал?.priceHistoryUpdated,!hold],['history dp hold or corrected',з.історія?.days?.at(-1)?.avg?.dp,hold?61:60],['history bytes exact when held',hold?з.historyRaw:null,hold?JSON.stringify({updated:'fixture',days:[{source:'minfin',date:'2026-12-28',avg:{dp:61}}]}):null],['latest bytes exact when held',hold?з.latestRaw:null,hold?JSON.stringify({date:'2026-12-28',avg:{dp:61,a95:68},collectedAt:'fixture'}):null]],
  })),
  ...[
    {date:'28.12.2026',flag:'futureIncomingPriceDate',missing:false},
    {date:'28.12.2026',flag:'futureIncomingPriceDate',missing:true},
    {date:'31.02.2026',flag:'invalidIncomingPriceDate',missing:false},
    {date:'31.02.2026',flag:'invalidIncomingPriceDate',missing:true},
  ].map(({date,flag,missing})=>({
    імя:`invalid or future incoming date never replaces price files: ${date}, missing ${missing}`,
    now:'2026-12-27T12:00:00Z',
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,date)},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,date)},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,date)},rss:{тіло:'<rss><channel><item><title>Ціни на дизель</title><link>https://example.test/date</link><description>Дизель</description><pubDate>Sun, 27 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>'}},
    до:missing?{}:{'latest.json':{date:'2026-12-26',avg:{dp:61},collectedAt:'fixture'},'history.json':{updated:'fixture',days:[{source:'minfin',date:'2026-12-26',avg:{dp:61}}]}},
    чекаємо:(з)=>[['exit matches price availability',з.код,flag==='invalidIncomingPriceDate'?1:0],['latest exact or missing',з.latestRaw,missing?null:JSON.stringify({date:'2026-12-26',avg:{dp:61},collectedAt:'fixture'})],['history exact or missing',з.historyRaw,missing?null:JSON.stringify({updated:'fixture',days:[{source:'minfin',date:'2026-12-26',avg:{dp:61}}]})],['incoming date marker',з.журнал?.[flag],true],['not published',з.журнал?.priceSnapshotPublished,false],['history deferred',з.журнал?.priceHistoryUpdated,false],['independent factors',з.factors?.days?.at(-1)?.date,'2026-12-27'],['independent news',з.news?.items?.some(x=>x.url==='https://example.test/date'),true]],
  })),
  {
    імя:'future UTC date is real current Kyiv day', now:'2026-12-27T22:30:00Z',
    мережа:{tm:{тіло:СТОРІНКА_TM.replaceAll(сьогодні,'28.12.2026')},reg:{тіло:СТОРІНКА_REG.replaceAll(сьогодні,'28.12.2026')},avg:{тіло:СТОРІНКА_AVG.replaceAll(сьогодні,'28.12.2026')}},
    чекаємо:(з)=>[['run success',з.код,0],['current Kyiv published',з.latest?.date,'2026-12-28'],['history current Kyiv',з.історія?.days?.at(-1)?.date,'2026-12-28'],['no false future marker',з.журнал?.futureIncomingPriceDate,undefined],['published',з.журнал?.priceSnapshotPublished,true]],
  },
  ...['history.json','latest.json'].flatMap(file=>['partial','sync','rename'].map(fault=>({
    імя:`atomic ${fault} failure on ${file} preserves prior valid bytes`,
    до:{'latest.json':{date:isoДата(сьогодні),avg:{dp:61,a95:68},collectedAt:'fixture'},'history.json':{updated:'fixture',days:[{source:'minfin',date:isoДата(вчора),avg:{dp:62}},{source:'minfin',date:isoДата(сьогодні),avg:{dp:61}}]}},
    етапи:[{мережа:{},atomicFault:{file,phase:fault}},{мережа:{}}],
    чекаємо:(з)=>{const [broken,retry]=з.етапи;return [['injected EIO exit',broken.код,1],['prior target bytes preserved',file==='history.json'?broken.historyRaw:broken.latestRaw,file==='history.json'?JSON.stringify({updated:'fixture',days:[{source:'minfin',date:isoДата(вчора),avg:{dp:62}},{source:'minfin',date:isoДата(сьогодні),avg:{dp:61}}]}):JSON.stringify({date:isoДата(сьогодні),avg:{dp:61,a95:68},collectedAt:'fixture'})],['ordinary failure owns no leftover',broken.temps,[]],['no completed log after write EIO',broken.журнал,null],['retry success',retry.код,0],['history older row preserved',retry.історія?.days?.some(x=>x.date===isoДата(вчора)),true],['retry current avg',retry.latest?.avg?.dp,60],['retry no leftover',retry.temps,[]]];},
  }))),
  ...[
    {file:'history.json',raw:'{"days":',error:'invalid-json'},
    {file:'latest.json',raw:'{"date":',error:'invalid-json'},
    {file:'history.json',raw:'{"days":null}',error:'invalid-schema'},
    {file:'history.json',raw:'{"days":[null]}',error:'invalid-schema'},
    {file:'latest.json',raw:'[]',error:'invalid-schema'},
    {file:'latest.json',raw:'null',error:'invalid-schema'},
    {file:'latest.json',raw:'{}',error:'invalid-schema'},
    {file:'history.json',readError:true,error:'read-error'},
    {file:'latest.json',readError:true,error:'read-error'},
  ].map(({file,raw,readError,error})=>({
    імя:`unreadable price state ${file}: ${error}`,
    мережа:{rss:{тіло:`<rss><channel><item><title>Ціни на дизель</title><link>https://example.test/state</link><description>Дизель</description><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`}},
    до:{'latest.json':{date:isoДата(сьогодні),avg:{dp:61}},'history.json':{days:[{source:'minfin',date:isoДата(вчора),avg:{dp:62}}]}},
    rawInput:raw===undefined?{}:{[file]:raw},readErrorFile:readError?file:null,
    чекаємо:(з)=>[['explicit failure exit',з.код,1],['latest bytes preserved',з.latestRaw,file==='latest.json'&&raw!==undefined?raw:JSON.stringify({date:isoДата(сьогодні),avg:{dp:61}})],['history bytes preserved',з.historyRaw,file==='history.json'&&raw!==undefined?raw:JSON.stringify({days:[{source:'minfin',date:isoДата(вчора),avg:{dp:62}}]})],['error recorded',з.журнал?.priceStateErrors?.[file],error],['not published',з.журнал?.priceSnapshotPublished,false],['history deferred',з.журнал?.priceHistoryUpdated,false],['factors independent',з.factors?.days?.at(-1)?.date,isoДата(сьогодні)],['news independent',з.news?.items?.some(x=>x.url==='https://example.test/state'),true]],
  })),
  {імя:'legitimate empty history array initializes normally',мережа:{},до:{'history.json':{days:[]}},чекаємо:(з)=>[['run success',з.код,0],['current row added',з.історія?.days?.length,1],['published',з.журнал?.priceSnapshotPublished,true],['no error',з.журнал?.priceStateErrors,undefined]]},
];

// ── гачок мережі: пишемо у тимчасову теку ──
function гачок(мережа, latestEio = false, now = null, atomicFault = null, readErrorFile = null) {
  return `
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const fixedTime = ${JSON.stringify(now)};
if (fixedTime) {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedTime])); }
    static now() { return new RealDate(fixedTime).getTime(); }
  };
}
const fault = ${JSON.stringify(atomicFault)} || (${JSON.stringify(latestEio)} ? {file:'latest.json',phase:'before-write'} : null);
const readError = ${JSON.stringify(readErrorFile)};
if (fault) {
  const realOpen = fsp.open;
  fsp.open = async (target,...args) => {
    const h = await realOpen(target,...args);
    if (path.basename(String(target)).startsWith('.'+fault.file+'.') && ['partial','before-write'].includes(fault.phase)) {
      const write = h.writeFile.bind(h);
      h.writeFile = async (data,...opts) => {
        if (fault.phase==='partial') await write(String(data).slice(0,7),...opts);
        throw Object.assign(new Error('synthetic atomic EIO before rename'), {code:'EIO'});
      };
    }
    if (path.basename(String(target)).startsWith('.'+fault.file+'.') && fault.phase==='sync') h.sync=async()=>{ throw Object.assign(new Error('synthetic atomic EIO before rename'),{code:'EIO'}); };
    return h;
  };
  const realRename=fsp.rename;
  fsp.rename=async (from,to)=>{
    if (fault.phase==='rename' && path.basename(String(to))===fault.file) throw Object.assign(new Error('synthetic atomic EIO before rename'),{code:'EIO'});
    return realRename(from,to);
  };
}
if (readError) {
  const realRead=fsp.readFile;
  fsp.readFile=async (target,...args)=>{
    if (path.basename(String(target))===readError) throw Object.assign(new Error('synthetic EACCES'),{code:'EACCES'});
    return realRead(target,...args);
  };
}
syncBuiltinESMExports();

const МЕРЕЖА = ${JSON.stringify(мережа)};
const СТОРІНКИ = ${JSON.stringify({
    tm: СТОРІНКА_TM, reg: СТОРІНКА_REG, detail: СТОРІНКА_ПУСТА, avg: СТОРІНКА_AVG,
  })};
const ТІЛА = ${JSON.stringify({ нбу: НБУ_ДОБРЕ, нбу_eur: НБУ_EUR_ДОБРЕ, brent: BRENT_ДОБРЕ, rss: RSS_ПУСТИЙ })};

function якеДжерело(url) {
  if (url.includes('bank.gov.ua')) return url.includes('EUR') ? 'нбу_eur' : 'нбу';
  if (url.includes('yahoo')) return 'brent';
  if (url.includes('/tm/')) return 'tm';
  if (url.includes('/reg/')) return 'reg';
  if (url.includes('/detail/')) return 'detail';
  if (url.includes('minfin')) return 'avg';
  return 'rss';
}

globalThis.fetch = async (url) => {
  const ключ = якеДжерело(String(url));
  const свій = МЕРЕЖА[ключ] ?? (ключ === 'нбу_eur' ? МЕРЕЖА.нбу : undefined) ?? {};
  const типове = СТОРІНКИ[ключ] ?? ТІЛА[ключ] ?? ТІЛА.rss;
  const тіло = свій.тіло ?? типове;
  return {
    ok: свій.ok ?? true,
    status: свій.status ?? 200,
    async arrayBuffer() { return new TextEncoder().encode(тіло).buffer; },
    async json() { return JSON.parse(тіло); },
    async text() { return тіло; },
  };
};
`;
}

// ── прогін одного сценарію ──
function прогнати(сц) {
  const корінь = mkdtempSync(path.join(tmpdir(), 'diesel-collect-'));
  try {
    cpSync(SCRIPTS, path.join(корінь, 'scripts'), { recursive: true });
    mkdirSync(path.join(корінь, 'public/data'), { recursive: true });
    for (const [ім, вміст] of Object.entries(сц.до ?? {}))
      writeFileSync(path.join(корінь, 'public/data', ім), JSON.stringify(вміст));
    for (const [ім, raw] of Object.entries(сц.rawInput ?? {})) writeFileSync(path.join(корінь,'public/data',ім),raw);
    const гачокФайл = path.join(корінь, 'гачок.mjs');
    const читати = ім => {
      const f = path.join(корінь, 'public/data', ім);
      try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; } catch { return null; }
    };
    const raw = ім => {
      const f = path.join(корінь, 'public/data', ім);
      return existsSync(f) ? readFileSync(f,'utf8') : null;
    };
    const results=[];
    for (const step of сц.етапи ?? [сц]) {
      writeFileSync(гачокФайл, гачок(step.мережа,step.latestEio,step.now,step.atomicFault,step.readErrorFile));
      let код = 0;
      try {
        execFileSync(process.execPath,
          ['--import', 'file:///' + гачокФайл.replace(/\\/g, '/'), 'scripts/collect.mjs'],
          { cwd: корінь, stdio: 'pipe', timeout: 120000 });
      } catch (e) {
        код = e.status ?? 1;
        if((step.latestEio || step.atomicFault) && !String(e.stderr).includes('synthetic atomic EIO before rename')) throw e;
      }
      const лог = читати('collect-log.json');
      results.push({код,temps:readdirSync(path.join(корінь,'public/data')).filter(n=>n.endsWith('.tmp')),latest:читати('latest.json'),latestRaw:raw('latest.json'),historyRaw:raw('history.json'),factors:читати('factors.json'),news:читати('news.json'),історія:читати('history.json'),журнал:лог?.runs?.at(-1)??null});
    }
    return {...results.at(-1),етапи:results};
  } finally {
    if(path.dirname(path.resolve(корінь))!==path.resolve(tmpdir()) || !path.basename(корінь).startsWith('diesel-collect-')) throw Error('unexpected cleanup target');
    rmSync(корінь, { recursive: true, force: true });
  }
}

let провалів = 0;
for (const сц of СЦЕНАРІЇ) {
  console.log('');
  console.log('СЦЕНАРІЙ: ' + сц.імя);
  const з = прогнати(сц);
  for (const [назва, вийшло, чекали] of сц.чекаємо(з)) {
    const однаково = JSON.stringify(вийшло) === JSON.stringify(чекали);
    if (!однаково) провалів++;
    console.log(`  ${однаково ? '✅' : '❌'} ${назва.padEnd(34)} -> ${JSON.stringify(вийшло)}`);
    if (!однаково) console.log(`      чекали: ${JSON.stringify(чекали)}`);
  }
}

console.log('');
console.log(провалів ? `❌ ПРОВАЛІВ: ${провалів}` : '✅ усі наскрізні проби пройшли');
process.exit(провалів ? 1 : 0);
