import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutover, earlier, issuer, later, night, oldFirst, oldLast, station } from '../examples/synthetic.js';
import { absolute, firstOperatingDay, onServiceDay, printTime, readDate, weekday } from '../src/catalog/calendar.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { describeJourney, findJourneys, type Window } from '../src/journey/display.js';
import { encodeEdition, inspectEdition } from '../src/wire/edition.js';

const oldKey = { issuer, number: 17 };
const newKey = { issuer, number: 18 };

function book(): EditionBook {
  const result = new EditionBook();
  result.publish(encodeEdition(later()));
  result.publish(encodeEdition(earlier()));
  return result;
}

function midnight(patch: Partial<Window> = {}): Window {
  return {
    issuer, from: 'RIVER', to: 'YARD',
    earliest: { day: cutover, minute: 0 },
    latest: { day: cutover, minute: 90 }, ...patch,
  };
}

test('日期不会依赖运行机器时区，午夜回放保留原始始发日', () => {
  assert.equal(weekday(readDate('2026-01-01')), 3);
  assert.equal(weekday(cutover), 0);
  assert.equal(printTime(onServiceDay(oldLast, 1455)), '2026-12-28 00:15');
  assert.equal(absolute(onServiceDay(oldLast, 1455)), cutover * 1440 + 15);
  assert.throws(() => readDate('2026-02-29'), /日期不存在/);
  assert.throws(() => readDate('2026-9-01'), /年-月-日/);
  assert.equal(firstOperatingDay({ starts: oldLast, ends: cutover + 1 }, 1), cutover);
  assert.equal(firstOperatingDay({ starts: oldLast, ends: oldLast }, 1), null);
});

test('冻结内容重放幂等，冲突不会替换已领用来源', () => {
  const result = book();
  const bytes = encodeEdition(earlier());
  const repeated = result.publish(bytes);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.starts, oldFirst);
  const modified = earlier();
  const service = { ...modified.services[0], label: 'Q866' };
  const changed = encodeEdition({ ...modified, services: [service, ...modified.services.slice(1)] });
  assert.throws(() => result.publish(changed), /相同版次/);
  assert.deepEqual(result.source(oldKey), bytes);
  const local = result.source(oldKey);
  local.fill(0);
  assert.deepEqual(result.source(oldKey), bytes);
  assert.equal(result.forService(oldKey, 'LIGHT')?.frame.service.label, 'Q011');
  assert.equal(result.forService(newKey, 'LIGHT')?.frame.service.label, 'A011');
});

test('同一发布单位不能在当天保有两个互斥版次', () => {
  const result = book();
  const old = earlier();
  const overlap = encodeEdition({ ...old, number: 16, starts: old.starts + 1 });
  assert.throws(() => result.publish(overlap), /有效期重叠/);
  const reverse = encodeEdition({ ...old, number: 100, starts: oldFirst - 9, ends: oldFirst - 1 });
  assert.throws(() => result.publish(reverse), /版次顺序/);
  assert.equal(result.list(issuer).length, 2);
  assert.equal(result.forDay(issuer, oldFirst - 1), null);
  const different = encodeEdition({ ...old, issuer: 'OTHER' });
  assert.equal(result.publish(different).key.issuer, 'OTHER');
  assert.equal(result.list('OTHER').length, 1);
  assert.equal(result.list().length, 3);
});

test('不完整展册不会成为新的当前版，旧册仍可查询', () => {
  const result = new EditionBook();
  result.publish(encodeEdition(earlier()));
  const bytes = encodeEdition(later());
  const [first] = inspectEdition(bytes).frames;
  bytes[first.offset + 2] ^= 8;
  assert.throws(() => result.publish(bytes), /尚未核验/);
  assert.equal(result.forDay(issuer, cutover), null);
  const midnightResult = findJourneys(result, midnight());
  assert.equal(midnightResult.total, 1);
  assert.equal(midnightResult.entries[0].printedLabel, 'Q011');
  assert.equal(midnightResult.entries[0].boarding.departure.day, cutover);
  assert.equal(result.list().length, 1);
});

test('同名展签按有效营业日绑定行程，重合时拒绝整册', () => {
  const edition = earlier();
  const dayBit = 1 << weekday(oldLast);
  const first = { ...edition.services[0], firstDay: oldLast, daysOfWeek: dayBit };
  const overlap = { ...edition.services[1], firstDay: oldLast, daysOfWeek: dayBit, label: first.label };
  const result = new EditionBook();
  assert.throws(() => result.publish(encodeEdition({ ...edition, services: [first, overlap] })), /同一营业日/);
  assert.equal(result.list().length, 0);
  const separate = { ...overlap, firstDay: oldLast - 1, lastDay: oldLast - 1, daysOfWeek: 1 << weekday(oldLast - 1) };
  result.publish(encodeEdition({ ...edition, services: [first, separate] }));
  const candidates = result.forLabel(oldKey, first.label);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].frame.service.id, 'LIGHT');
  assert.equal(candidates[1].frame.service.id, 'PAPER');
});

test('查询跨午夜时按始发日期选册并冻结旧车次', () => {
  const result = book();
  const selected = findJourneys(result, midnight()).entries[0];
  assert.equal(selected.origin, oldLast);
  assert.equal(selected.edition.number, 17);
  assert.equal(selected.printedLabel, 'Q011');
  assert.equal(selected.boarding.departure.day, cutover);
  assert.equal(selected.boarding.departure.minute, 15);
  assert.equal(selected.alighting.arrival.minute, 60);
  assert.equal(selected.durationMinutes, 45);
  assert.equal(findJourneys(result, midnight({ label: 'A011' })).total, 0);
  const nextNight = findJourneys(result, midnight({
    earliest: { day: cutover + 1, minute: 0 },
    latest: { day: cutover + 1, minute: 90 },
  }));
  assert.equal(nextNight.entries[0].printedLabel, 'A011');
  assert.equal(nextNight.entries[0].edition.number, 18);
});

test('回访同一车站时应选上车后最早允许下车的一次', () => {
  const entry = earlier();
  const marks = [
    station('HILL', '山架展台', null, 100),
    station('YARD', '松场展台', 200, 200),
    station('RIVER', '河边展台', 240, 245),
    station('YARD', '松场展台', 290, 295),
    station('HILL', '山架展台', 360, null),
  ];
  const passing = { ...marks[1], boards: false, alights: false };
  const service = { ...entry.services[0], marks: [marks[0], passing, ...marks.slice(2)] };
  const result = new EditionBook();
  result.publish(encodeEdition({ ...entry, services: [service] }));
  const found = findJourneys(result, midnight({
    from: 'HILL', to: 'YARD',
    earliest: { day: oldLast, minute: 0 }, latest: { day: oldLast, minute: 440 },
  }));
  assert.equal(found.total, 1);
  assert.equal(found.entries[0].alighting.stopIndex, 3);
  assert.equal(found.entries[0].durationMinutes, 190);
  assert.throws(() => describeJourney(result, { edition: oldKey, service: 'LIGHT', origin: oldLast, boardAt: 0, leaveAt: 1 }), /不能办理/);
});

test('排序、截取和时间边界在同一业务查询中一致', () => {
  const result = book();
  const window = {
    issuer, from: 'HILL', to: 'YARD',
    earliest: { day: cutover, minute: 500 }, latest: { day: cutover, minute: 1420 },
  };
  const full = findJourneys(result, window);
  const short = findJourneys(result, { ...window, limit: 1 });
  assert.equal(short.total, 3);
  assert.deepEqual(short.entries, full.entries.slice(0, 1));
  assert.deepEqual(full.entries.map(item => item.stableService), ['GLASS', 'PAPER', 'LIGHT']);
  assert.equal(full.entries[2].boarding.departure.minute, 1420);
  assert.throws(() => findJourneys(result, { ...window, to: 'HILL' }), /不可相同/);
  assert.throws(() => findJourneys(result, { ...window, limit: 0 }), /返回数量/);
  assert.throws(() => findJourneys(result, { ...window, latest: { day: cutover + 6, minute: 0 } }), /超过三日/);
});

test('换版报告依据固定身份，提醒车号被其他行程重新使用', () => {
  const result = book();
  const diff = compareEditions(result, { previous: oldKey, next: newKey, beforeDay: oldLast, afterDay: cutover });
  assert.deepEqual(diff.rows, [
    { id: 'BRASS', previousLabel: 'Q023', nextLabel: null, changes: ['removed'] },
    { id: 'GLASS', previousLabel: null, nextLabel: 'Q023', changes: ['added'] },
    { id: 'LIGHT', previousLabel: 'Q011', nextLabel: 'A011', changes: ['renumbered'] },
    { id: 'PAPER', previousLabel: 'Q017', nextLabel: 'Q017', changes: ['unchanged'] },
  ]);
  assert.deepEqual(diff.reusedLabels, [{ label: 'Q023', previousService: 'BRASS', nextService: 'GLASS' }]);
  assert.equal(diff.before.key.number, 17);
  assert.equal(diff.after.key.number, 18);
  assert.notEqual(diff.before.fingerprint, diff.after.fingerprint);
  assert.throws(() => compareEditions(result, { previous: oldKey, next: newKey, beforeDay: oldFirst - 1, afterDay: cutover }), /比较日/);
});

test('同一固定身份的分钟调整与可上车状态能分别呈现', () => {
  const original = earlier();
  const next = later();
  const replacement = night('LIGHT', 'Q011', next.starts, next.ends);
  const [first, second, last] = replacement.marks;
  const altered = {
    ...replacement,
    marks: [{ ...first, departure: 1425 }, { ...second, boards: false }, last],
  };
  const result = new EditionBook();
  result.publish(encodeEdition(original));
  result.publish(encodeEdition({ ...next, services: [altered] }));
  const report = compareEditions(result, { previous: oldKey, next: newKey, beforeDay: oldLast, afterDay: cutover });
  const item = report.rows.find(row => row.id === 'LIGHT');
  assert.deepEqual(item?.changes, ['minutes', 'access']);
  assert.equal(item?.previousLabel, item?.nextLabel);
  const copy = result.all(newKey)[0];
  Object.assign(copy.frame.service, { label: 'UNSAFE' });
  assert.equal(result.all(newKey)[0].frame.service.label, 'Q011');
});
