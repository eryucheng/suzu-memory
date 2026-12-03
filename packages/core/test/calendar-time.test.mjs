import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarDateKey, dateKeyInTimeZone, isValidCalendarDate, resolveCalendarArguments, resolveCalendarExpression, timestampInTimeZone } from '../src/index.mjs';

test('calendar formatting preserves instants with explicit fractional-hour and date-line offsets', () => {
  const value = '2026-12-31T23:30:00.123Z';
  for (const [timeZone, date, formatted] of [
    ['UTC', '2026-12-31', '2026-12-31T23:30:00.123Z'],
    ['Asia/Kathmandu', '2027-01-01', '2027-01-01T05:15:00.123+05:45'],
    ['Pacific/Kiritimati', '2027-01-01', '2027-01-01T13:30:00.123+14:00'],
    ['America/Los_Angeles', '2026-12-31', '2026-12-31T15:30:00.123-08:00'],
  ]) {
    assert.equal(dateKeyInTimeZone(value, timeZone), date);
    assert.equal(timestampInTimeZone(value, timeZone), formatted);
    assert.equal(Date.parse(formatted), Date.parse(value));
  }
  assert.equal(dateKeyInTimeZone(''), '');
  assert.equal(dateKeyInTimeZone('invalid'), '');
  assert.equal(dateKeyInTimeZone(value, 'invalid-zone'), '2026-12-31');
});

test('zero UTC offsets use Z across Intl timezone-name variants', async t => {
  const OriginalDateTimeFormat = Intl.DateTimeFormat;
  for (const timezoneName of ['GMT', 'GMT+00:00', 'GMT-00:00']) {
    await t.test(timezoneName, async t => {
      t.mock.method(Intl, 'DateTimeFormat', function (...args) {
        const formatter = new OriginalDateTimeFormat(...args);
        return {
          formatToParts(value) {
            return formatter.formatToParts(value).map(part => part.type === 'timeZoneName'
              ? { ...part, value: timezoneName } : part);
          },
        };
      });
      const moduleUrl = new URL(`../src/calendar-time.mjs?offset=${encodeURIComponent(timezoneName)}`, import.meta.url);
      const { timestampInTimeZone } = await import(moduleUrl.href);
      const value = '2026-12-31T23:30:00.123Z';
      assert.equal(timestampInTimeZone(value, 'UTC'), value);
    });
  }
});

test('stored day labels stay literal while timestamps use the configured calendar day', () => {
  const zone = 'America/Los_Angeles';
  assert.equal(calendarDateKey('2026-06-22', zone), '2026-06-22');
  assert.equal(calendarDateKey('2026-06-22T00:00:00Z', zone), '2026-06-21');
  assert.equal(isValidCalendarDate('2028-02-29'), true);
  assert.equal(isValidCalendarDate('2026-02-29'), false);
});

test('relative Wednesday uses the supplied calendar week offset', () => {
  const anchor = '2026-06-22';
  const wednesday = { unit: 'week', weekday: 3, date: null, month: null, day: null };
  assert.equal(resolveCalendarArguments(anchor, { ...wednesday, offset: 0 }).startDate, '2026-06-24');
  assert.equal(resolveCalendarArguments(anchor, { ...wednesday, offset: 1 }).startDate, '2026-07-01');
});

test('named calendar arguments agree with natural-language resolution at weekday and season boundaries', () => {
  for (const [anchor, args, expression, startDate, endDate = startDate] of [
    ['2023-07-21', { previousWeekday: 5 }, 'last Friday', '2023-07-14'],
    ['2023-07-24', { previousWeekday: 5 }, 'last Friday', '2023-07-21'],
    ['2023-08-31', { season: 'summer', seasonOrder: 'last' }, 'last summer', '2022-06-01', '2022-08-31'],
    ['2023-09-01', { season: 'summer', seasonOrder: 'last' }, 'last summer', '2023-06-01', '2023-08-31'],
    ['2024-01-15', { season: 'winter', seasonOrder: 'last' }, 'last winter', '2022-12-01', '2023-02-28'],
    ['2024-03-01', { season: 'winter', seasonOrder: 'last' }, 'last winter', '2023-12-01', '2024-02-29'],
    ['2024-09-01', { season: 'autumn', seasonOrder: 'this' }, 'this fall', '2024-09-01', '2024-11-30'],
    ['2024-09-01', { season: 'autumn', seasonOrder: 'next' }, 'next fall', '2025-09-01', '2025-11-30'],
  ]) {
    const resolved = resolveCalendarArguments(anchor, args, { compact: true });
    assert.deepEqual(resolved, { startDate, endDate, precision: startDate === endDate ? 'day' : 'range' });
    assert.deepEqual(resolveCalendarExpression(expression, anchor, 'UTC').coreWindow, { startDate, endDate });
  }
  const anchor = '2023-12-26', summer = { season: 'summer', seasonOrder: 'last' };
  assert.deepEqual(resolveCalendarArguments(anchor, { ...summer, boundary: 'end', through: { previousWeekday: 5 } },
    { compact: true }), { startDate: '2023-08-31', endDate: '2023-12-22', precision: 'range' });
  for (const args of [{ previousWeekday: 0 }, { previousWeekday: 5, offset: '-1week' }, { season: 'summer' },
    { seasonOrder: 'last' }, { ...summer, date: '2023-06' }, { ...summer, previousWeekday: 5 }]) {
    assert.equal(resolveCalendarArguments(anchor, args, { compact: true }), null);
  }
});
