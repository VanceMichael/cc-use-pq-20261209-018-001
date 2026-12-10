import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutover, earlier, issuer, later, night, oldFirst, oldLast } from '../examples/synthetic.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { makeReceipt, verifyReceipt } from '../src/handover/receipt.js';
import { describeJourney, findJourneys } from '../src/journey/display.js';
import {
  encodeCorrection, inspectCorrection, intactCorrection, targetOf,
} from '../src/wire/correction.js';
import { encodeEdition, inspectEdition, intactEdition } from '../src/wire/edition.js';
import { ExhibitFault, limits, type Service } from '../src/wire/types.js';

const oldKey = { issuer, number: 17 };

function fault(kind: ExhibitFault['kind'], message?: RegExp) {
  return (error: unknown) => error instanceof ExhibitFault && error.kind === kind
    && (!message || message.test(error.message));
}

function shelf(...editions: Buffer[]): EditionBook {
  const book = new EditionBook();
  for (const bytes of editions) {
    book.publish(bytes);
  }
  return book;
}

/** 把 LIGHT 的 RIVER 站出发由 1455 调整为给定分钟，供展签核对。 */
function retime(service: Service, departure: number): Service {
  return {
    ...service,
    marks: [
      service.marks[0],
      { ...service.marks[1], arrival: departure - 5, departure },
      service.marks[2],
    ],
  };
}
const light = () => night('LIGHT', 'Q011', oldFirst, oldLast);
const lightFix = (departure: number) => retime(light(), departure);

function correctionFor(original: Buffer, ...services: Service[]): Buffer {
  return encodeCorrection({ target: targetOf(intactEdition(original), original), services });
}

function claimLight(book: EditionBook): Buffer {
  return makeReceipt(book, {
    edition: oldKey, destination: '夜间展台',
    selections: [{ service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2 }],
  });
}

test('精简更正来件只携带被更正的行程并与整册摘要绑定', () => {
  const original = encodeEdition(earlier());
  const bytes = correctionFor(original, lightFix(1475));
  const inspection = inspectCorrection(bytes);
  assert.equal(inspection.target.issuer, issuer);
  assert.equal(inspection.target.number, 17);
  assert.equal(inspection.target.fingerprint, targetOf(intactEdition(original), original).fingerprint);
  assert.deepEqual(intactCorrection(bytes).services, [lightFix(1475)]);
  assert.equal(inspection.frames.length, 1);
});

test('单趟更正必须小于同批 80 趟合成行程的完整展册', () => {
  const services = Array.from({ length: 80 }, (_, index) => {
    const tag = String(index + 1).padStart(3, '0');
    return night(`S${tag}`, `L${tag}`, oldFirst, oldLast);
  });
  const composite = encodeEdition({ ...earlier(), services });
  const correction = correctionFor(composite, services[0]);
  assert.equal(inspectEdition(composite).frames.length, 80);
  assert.ok(correction.length < composite.length, '单趟更正应小于完整展册');
  assert.equal(limits.services, 256);
});

test('更正确实换版且未涉及行程与旧展签仍按旧时刻办理', () => {
  const original = encodeEdition(earlier());
  const book = shelf(original);
  const before = claimLight(book);
  const bytes = correctionFor(original, lightFix(1475));
  const published = book.applyCorrection(bytes);
  assert.deepEqual(published.services, ['LIGHT']);
  assert.equal(published.repeated, false);
  const after = describeJourney(book, {
    edition: oldKey, service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2,
  });
  assert.equal(after.boarding.departure.minute, 35);
  assert.equal(after.correctionFingerprint, inspectCorrection(bytes).fingerprint);
  const untouched = describeJourney(book, {
    edition: oldKey, service: 'PAPER', origin: oldLast, boardAt: 0, leaveAt: 1,
  });
  assert.equal(untouched.printedLabel, 'Q017');
  assert.equal(untouched.correctionFingerprint, undefined);
  // 先前出具的旧展签仍以冻结的原册重放旧时刻
  const legacy = verifyReceipt(before);
  assert.equal(legacy.tickets[0].boarding.departure.minute, 15);
  assert.deepEqual(legacy.corrections, []);
  // 之后出具的展签携带更正，可离线复核新时刻
  const verified = verifyReceipt(claimLight(book));
  assert.deepEqual(verified.corrections, [inspectCorrection(bytes).fingerprint]);
  assert.equal(verified.tickets[0].boarding.departure.minute, 35);
});

test('更正只能作用于发件时指明的整册', () => {
  const original = encodeEdition(earlier());
  const bytes = correctionFor(original, lightFix(1475));
  assert.throws(() => shelf(encodeEdition(later())).applyCorrection(bytes),
    fault('missing', /找不到更正所指明的原册/));
  // 版次相同但内容不同的整册不能冒充目标
  const impostor = encodeEdition({
    ...earlier(),
    services: [{ ...earlier().services[0], label: 'Q099' }, earlier().services[1], earlier().services[2]],
  });
  assert.throws(() => shelf(impostor).applyCorrection(bytes), fault('mismatch', /不符/));
  // 摘要字段受目录校验保护，无法被悄悄改为另一册
  const forged = Buffer.from(bytes);
  forged[54] ^= 1;
  assert.throws(() => inspectCorrection(forged), fault('checksum', /目录/));
});

test('重传不增加版本，相同内容的更正只记录一次', () => {
  const original = encodeEdition(earlier());
  const book = shelf(original);
  const bytes = correctionFor(original, light());
  assert.equal(book.applyCorrection(bytes).repeated, false);
  assert.equal(book.applyCorrection(Buffer.from(bytes)).repeated, true);
  assert.deepEqual(book.corrections(oldKey), [{
    fingerprint: inspectCorrection(bytes).fingerprint,
    services: ['LIGHT'],
  }]);
  // 另一份不同字节但替换内容相同，仍按同一结果，不算新版本
  const sameContent = encodeCorrection({
    target: { issuer, number: 17, fingerprint: inspectCorrection(bytes).target.fingerprint },
    services: [light()],
  });
  assert.equal(book.applyCorrection(sameContent).repeated, true);
  assert.equal(book.corrections(oldKey).length, 1);
});

test('同一行程的两份不同更正不会被到达先后擅自选用', () => {
  const original = encodeEdition(earlier());
  const first = correctionFor(original, lightFix(1460));
  const second = correctionFor(original, lightFix(1475));
  const fingerprints = [first, second].map(bytes => inspectCorrection(bytes).fingerprint).sort();
  for (const order of [[first, second], [second, first]]) {
    const book = shelf(original);
    for (const bytes of order) {
      assert.equal(book.applyCorrection(bytes).repeated, false);
    }
    const status = book.correctionStatus(oldKey, 'LIGHT');
    assert.equal(status.state, 'disputed');
    assert.equal(status.editionFingerprint, targetOf(intactEdition(original), original).fingerprint);
    assert.deepEqual(status.corrections.map(item => item.fingerprint).sort(), fingerprints);
    assert.throws(() => describeJourney(book, {
      edition: oldKey, service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2,
    }), fault('conflict', /多份不同更正/));
  }
});

test('原册有其他不相关更正时仍能领取已确认结果并标注争议所用原册', () => {
  const original = encodeEdition(earlier());
  const lightBytes = correctionFor(original, lightFix(1475));
  const paper = earlier().services[1];
  const paperFix = correctionFor(original, {
    ...paper, marks: [{ ...paper.marks[0], departure: 545 }, paper.marks[1]],
  });
  const paperAlt = correctionFor(original, {
    ...paper, marks: [{ ...paper.marks[0], departure: 535 }, paper.marks[1]],
  });
  const book = shelf(original);
  book.applyCorrection(lightBytes);
  book.applyCorrection(paperFix);
  book.applyCorrection(paperAlt);
  assert.equal(book.correctionStatus(oldKey, 'LIGHT').state, 'corrected');
  assert.equal(book.correctionStatus(oldKey, 'PAPER').state, 'disputed');
  // 已确认的 LIGHT 与未涉及的 BRASS 照常领取
  const receipt = makeReceipt(book, {
    edition: oldKey, destination: '夜间展台',
    selections: [
      { service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2 },
      { service: 'BRASS', origin: oldLast, boardAt: 0, leaveAt: 1 },
    ],
  });
  const readback = verifyReceipt(receipt);
  assert.deepEqual(readback.corrections, [inspectCorrection(lightBytes).fingerprint]);
  assert.equal(readback.tickets[0].boarding.departure.minute, 35);
  assert.equal(readback.tickets[1].printedLabel, 'Q023');
  // 争议行程拒绝办理，并说明它属于哪份原册
  const sourceFingerprint = targetOf(intactEdition(original), original).fingerprint;
  assert.throws(() => makeReceipt(book, {
    edition: oldKey, destination: '夜间展台',
    selections: [{ service: 'PAPER', origin: oldLast, boardAt: 0, leaveAt: 1 }],
  }), fault('conflict', new RegExp(sourceFingerprint)));
  const disputes = book.disputes(oldKey);
  assert.deepEqual(disputes.map(item => item.service), ['PAPER']);
  assert.equal(disputes[0].editionFingerprint, sourceFingerprint);
  assert.equal(disputes[0].corrections.length, 2);
});

test('更正不得新增行程、越出原册或破坏车号与站点一致性', () => {
  const original = encodeEdition(earlier());
  assert.throws(() => shelf(original).applyCorrection(correctionFor(
    original, night('NEW', 'Q011', oldFirst, oldLast))), fault('missing', /只能替换/));
  assert.throws(() => shelf(original).applyCorrection(correctionFor(
    original, night('LIGHT', 'Q011', cutover, cutover + 1))), fault('invalid', /本册/));
  assert.throws(() => shelf(original).applyCorrection(correctionFor(
    original, night('LIGHT', 'Q017', oldFirst, oldLast))), fault('conflict', /车号/));
  const renamed = light();
  assert.throws(() => shelf(original).applyCorrection(correctionFor(original, {
    ...renamed, marks: [{ ...renamed.marks[0], name: '改名展台' }, renamed.marks[1], renamed.marks[2]],
  })), fault('conflict', /站名/));
  // 原册本身保持原样，可用于旧展签复核
  assert.equal(shelf(original).applyCorrection(correctionFor(original, light())).services.length, 1);
  assert.deepEqual(intactEdition(original), earlier());
});

test('损坏、截断、尾部多余或超出上限的更正来件被拒绝', () => {
  const original = encodeEdition(earlier());
  const bytes = correctionFor(original, light());
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] ^= 1;
  assert.throws(() => intactCorrection(broken), fault('incomplete'));
  assert.equal(inspectCorrection(broken).frames[0].status, 'damaged');
  assert.throws(() => inspectCorrection(bytes.subarray(0, bytes.length - 1)), fault('truncated'));
  assert.throws(() => inspectCorrection(Buffer.concat([bytes, Buffer.from([1])])), fault('trailing'));
  assert.throws(() => encodeCorrection({
    target: targetOf(intactEdition(original), original),
    services: [light(), night('LIGHT', 'Q012', oldFirst, oldLast)],
  }), fault('conflict', /重复/));
  const magicChanged = Buffer.from(bytes);
  magicChanged[0] = 0x5a;
  assert.throws(() => inspectCorrection(magicChanged), fault('invalid', /识别/));
  const huge = Buffer.alloc(limits.packetBytes + 1);
  bytes.copy(huge);
  assert.throws(() => inspectCorrection(huge), fault('limit'));
});

test('换版比较与查询只使用已确认的更正结果', () => {
  const original = encodeEdition(earlier());
  const target = targetOf(intactEdition(original), original);
  const book = shelf(original);
  // 整份更正因 PAPER 越出原册有效期而被拒绝，LIGHT 也不会被部分采纳
  const mixed = encodeCorrection({
    target,
    services: [lightFix(1475), night('PAPER', 'Q017', cutover, cutover + 5)],
  });
  assert.throws(() => book.applyCorrection(mixed), fault('invalid', /本册/));
  assert.deepEqual(book.all(oldKey).map(item => item.frame.service.id), ['LIGHT', 'PAPER', 'BRASS']);
  assert.equal(book.correctionStatus(oldKey, 'LIGHT').state, 'base');
  const clean = correctionFor(original, lightFix(1475));
  book.applyCorrection(clean);
  const view = findJourneys(book, {
    issuer, from: 'RIVER', to: 'YARD',
    earliest: { day: cutover, minute: 0 },
    latest: { day: cutover, minute: 90 },
  });
  assert.equal(view.total, 1);
  assert.equal(view.entries[0].boarding.departure.minute, 35);
  assert.equal(view.entries[0].correctionFingerprint, inspectCorrection(clean).fingerprint);
});

test('争议行程不出现在查询与换版结果，但会标明所属原册', () => {
  const original = encodeEdition(earlier());
  const first = correctionFor(original, lightFix(1460));
  const second = correctionFor(original, lightFix(1475));
  const book = shelf(original);
  book.applyCorrection(first);
  book.applyCorrection(second);
  const view = findJourneys(book, {
    issuer, from: 'RIVER', to: 'YARD',
    earliest: { day: cutover, minute: 0 },
    latest: { day: cutover, minute: 90 },
  });
  assert.equal(view.total, 0);
  assert.deepEqual(view.disputed.map(item => item.service), ['LIGHT']);
  assert.equal(view.disputed[0].editionFingerprint, targetOf(intactEdition(original), original).fingerprint);
  const laterBook = shelf(original, encodeEdition(later()));
  laterBook.applyCorrection(first);
  laterBook.applyCorrection(second);
  const report = compareEditions(laterBook, {
    previous: { issuer, number: 17 }, next: { issuer, number: 18 }, beforeDay: oldLast, afterDay: cutover,
  });
  assert.equal(report.rows.some(row => row.id === 'LIGHT'), false);
  assert.deepEqual(report.disputed.map(item => item.service), ['LIGHT']);
  assert.deepEqual(report.rows.map(row => row.id), ['BRASS', 'GLASS', 'PAPER']);
});
