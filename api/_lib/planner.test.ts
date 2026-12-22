// Run: npm test   (inside /api)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  holidaySpans, staleHolidayRefs, hebrewAnchorsBrief, hebrewCalendarBrief,
  CINEMA_KEYWORD_BANK, CORE_KEYWORDS, keywordBankFor, keywordBankBrief,
  textShingles, shingleSimilarity, POST_SIMILARITY_LIMIT,
  israelToUTC, publishBlockReason, nextPublishSlot, demandCore,
} from './planner-lib.js';

const span = (from: string, name: string) =>
  holidaySpans(from, 0, 400).find(s => s.name === name)!;

test('Hanukkah is exactly 8 days (30-day Kislev, 2026)', () => {
  const s = span('2026-11-26', 'חנוכה');
  assert.equal(s.from, '2026-12-05');
  assert.equal(s.to, '2026-12-12');
});

test('Hanukkah is exactly 8 days (29-day Kislev, 2024)', () => {
  const s = span('2024-11-26', 'חנוכה');
  assert.equal(s.from, '2024-12-26');
  assert.equal(s.to, '2025-01-02');
});

test('Pesach 2027 starts 22.4 and lasts a week', () => {
  const s = span('2027-03-01', 'פסח');
  assert.equal(s.from, '2027-04-22');
  assert.equal(s.to, '2027-04-28');
});

test('stale holiday: Sukkot mentioned after it ended is flagged', () => {
  assert.ok(staleHolidayRefs('מחפשים פעילות לסוכות?', '2026-10-08').length > 0);
});

test('not stale: early-booking copy for the next Hanukkah', () => {
  assert.equal(staleHolidayRefs('סוגרים תאריכים לחנוכה', '2026-11-26').length, 0);
});

test('anchors: Rosh Chodesh Tevet falls on 10-11 Dec 2026', () => {
  const brief = hebrewAnchorsBrief('2026-12-01', '2026-12-31');
  assert.match(brief, /10\.12\.26/);
  assert.match(brief, /11\.12\.26/);
});

test('calendar brief says Hanukkah is allowed inside the December window', () => {
  const brief = hebrewCalendarBrief('2026-11-26', '2026-12-01', '2026-12-31');
  assert.match(brief, /חנוכה — 5\.12\.26-12\.12\.26/);
  assert.match(brief, /ט"ו בשבט.*רחוק מדי/);
});

test('near-duplicate guard: reworded copy collides, a different topic does not', () => {
  const a = 'אנחנו מקרינים סרטים בחוץ עם מסך מתנפח גדול וצוות מלא שמקים ומפעיל לכל אירוע של רשות מקומית בפארק';
  const b = 'אנחנו מקרינים סרטים בחוץ עם מסך מתנפח גדול וצוות מלא שמקים ומפעיל לכל אירוע קהילתי בגינה';
  const c = 'מסיבת סיום בחצר בית הספר? מסך גדול, סאונד ורישיון הקרנה, ואתם רק מביאים פופקורן וילדים מרוצים';
  assert.ok(shingleSimilarity(textShingles(a), textShingles(b)) >= POST_SIMILARITY_LIMIT);
  assert.ok(shingleSimilarity(textShingles(a), textShingles(c)) < POST_SIMILARITY_LIMIT);
});

test('keyword bank: rental terms are never shared with a full-service group', () => {
  const rental = CINEMA_KEYWORD_BANK.find(g => g.landing === '/EquipmentRental')!;
  const others = CINEMA_KEYWORD_BANK.filter(g => g !== rental).flatMap(g => g.terms);
  for (const t of rental.terms) assert.ok(!others.includes(t), `${t} appears in a non-rental group`);
});

test('keyword bank: no duplicate terms and every group points at a landing page', () => {
  const all = CINEMA_KEYWORD_BANK.flatMap(g => g.terms);
  assert.equal(new Set(all).size, all.length);
  for (const g of CINEMA_KEYWORD_BANK) assert.match(g.landing, /^\/[A-Za-z]+$/);
});

test('keyword bank is chosen by business name; others fall back to their SEO report', () => {
  assert.equal(keywordBankFor({ name: 'הקולנוע הנודד' }), CINEMA_KEYWORD_BANK);
  assert.equal(keywordBankFor({ name: 'צייד טיסות' }).length, 0);
  const g = keywordBankFor({ name: 'צייד טיסות', scan_result: { seo_report: { keywords: { primary: ['טיסות זולות'] } } } });
  assert.deepEqual(g[0].terms, ['טיסות זולות']);
  assert.equal(keywordBankBrief([]), '');
});

test('core keywords exist in the bank and are demanded in the brief', () => {
  const all = CINEMA_KEYWORD_BANK.flatMap(g => g.terms);
  for (const k of CORE_KEYWORDS) assert.ok(all.includes(k), `${k} missing from bank`);
  assert.match(keywordBankBrief(CINEMA_KEYWORD_BANK), /ביטויי ליבה/);
});

const at = (day: string, time = '12:00') => israelToUTC(day, time);

test('Israel time converts correctly in winter and summer', () => {
  assert.equal(at('2027-01-06').toISOString(), '2027-01-06T10:00:00.000Z');
  assert.equal(at('2027-07-07').toISOString(), '2027-07-07T09:00:00.000Z');
});

test('no publishing on Shabbat, holidays, their eves after 14:00, or memorial days', () => {
  assert.equal(publishBlockReason(at('2027-01-02')), 'שבת');
  assert.equal(publishBlockReason(at('2027-01-01')), null);
  assert.ok(publishBlockReason(at('2027-01-01', '15:00')));
  assert.equal(publishBlockReason(at('2027-04-22')), 'פסח');        // 15 Nisan 5787
  assert.equal(publishBlockReason(at('2027-10-11')), 'יום כיפור');  // 10 Tishri 5788
  assert.ok(publishBlockReason(at('2027-05-11')));                  // Yom HaZikaron 5787
  assert.equal(publishBlockReason(at('2026-12-27')), null);
});

test('next slot skips taken days and blocked days', () => {
  const s = nextPublishSlot(at('2027-01-02'), [0, 3], ['12:00'], new Set(['2027-01-03']));
  assert.equal(s!.toISOString(), at('2027-01-06').toISOString());
  const sat = nextPublishSlot(at('2027-01-01', '13:00'), [6, 0], ['12:00'], new Set());
  assert.equal(sat!.toISOString(), at('2027-01-03').toISOString());
});

test('core terms follow demand with at most two per service', () => {
  const core = demandCore(CINEMA_KEYWORD_BANK, [
    { key: 'מקרן להשכרה', impressions: 31 }, { key: 'השכרת מקרן', impressions: 24 },
    { key: 'השכרת מקרן מחיר', impressions: 18 }, { key: 'מסך מתנפח', impressions: 8 },
    { key: 'הקרנת סרט בחוץ', impressions: 7 }, { key: 'הנוקמים', impressions: 99 },
  ]);
  assert.deepEqual(core, ['מקרן להשכרה', 'השכרת מקרן', 'מסך מתנפח', 'הקרנת סרט בחוץ']);
});
