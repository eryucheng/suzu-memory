import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarDateKey, dateKeyInTimeZone, isValidCalendarDate, resolveCalendarArguments, timestampInTimeZone } from '../src/index.mjs';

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
