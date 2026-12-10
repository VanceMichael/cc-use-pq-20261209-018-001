import assert from 'node:assert/strict';
import { cutover, earlier, issuer, later, oldLast } from './synthetic.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { makeReceipt, verifyReceipt } from '../src/handover/receipt.js';
import { findJourneys } from '../src/journey/display.js';
import { encodeCorrection, inspectCorrection, targetOf } from '../src/wire/correction.js';
import { encodeEdition, inspectEdition, intactEdition } from '../src/wire/edition.js';
import { extractFrame, survey } from '../src/wire/projection.js';

const shelf = new EditionBook();
const old = encodeEdition(earlier());
const current = encodeEdition(later());
shelf.publish(old);
const damaged = Buffer.from(current);
const first = inspectEdition(damaged).frames[0];
damaged[first.offset + first.length - 1] ^= 3;
assert.equal(survey(damaged).damaged, 1);
assert.equal(extractFrame(damaged, { service: 'PAPER' }).service.label, 'Q017');
assert.throws(() => shelf.publish(damaged), /尚未核验/);
shelf.publish(current);
const view = findJourneys(shelf, {
  issuer, from: 'RIVER', to: 'YARD',
  earliest: { day: cutover, minute: 0 },
  latest: { day: cutover, minute: 75 },
});
assert.equal(view.total, 1);
const [ticket] = view.entries;
assert.equal(ticket.printedLabel, 'Q011');
assert.equal(ticket.edition.number, 17);
assert.equal(ticket.boarding.departure.minute, 15);
const receipt = makeReceipt(shelf, {
  edition: ticket.edition, destination: '清晨展台',
  selections: [{ service: ticket.stableService, origin: ticket.origin, boardAt: 1, leaveAt: 2 }],
});
const readback = verifyReceipt(receipt);
assert.deepEqual(readback.tickets, [ticket]);
const change = compareEditions(shelf, {
  previous: { issuer, number: 17 }, next: { issuer, number: 18 }, beforeDay: oldLast, afterDay: cutover,
});
assert.equal(change.reusedLabels[0].nextService, 'GLASS');

// 一趟夜间行程的站次需更正：只发送该趟行程的精简来件，并与整册摘要绑定。
const night = earlier().services[0];
const corrected = {
  ...night,
  marks: [night.marks[0], { ...night.marks[1], arrival: 1470, departure: 1475 }, night.marks[2]],
};
const correctionBytes = encodeCorrection({
  target: targetOf(intactEdition(old), old),
  services: [corrected],
});
assert.ok(correctionBytes.length < old.length, '单趟更正小于整册');
assert.equal(inspectCorrection(correctionBytes).frames.length, 1);
const claimed = shelf.applyCorrection(correctionBytes);
assert.deepEqual(claimed.services, [ticket.stableService]);
// 先前出具的旧展签仍以冻结原册离线复核旧时刻
assert.equal(verifyReceipt(receipt).tickets[0].boarding.departure.minute, 15);
// 新结果随交接件携带更正字节，可在偏远展台离线复核
const correctedView = findJourneys(shelf, {
  issuer, from: 'RIVER', to: 'YARD',
  earliest: { day: cutover, minute: 0 },
  latest: { day: cutover, minute: 75 },
});
const fresh = makeReceipt(shelf, {
  edition: ticket.edition, destination: '清晨展台',
  selections: [{ service: ticket.stableService, origin: ticket.origin, boardAt: 1, leaveAt: 2 }],
});
const freshReadback = verifyReceipt(fresh);
assert.deepEqual(freshReadback.corrections, [inspectCorrection(correctionBytes).fingerprint]);
assert.equal(freshReadback.tickets[0].boarding.departure.minute, 35);
assert.equal(correctedView.entries[0].boarding.departure.minute, 35);
// 未涉及行程仍照常申领
const untouched = makeReceipt(shelf, {
  edition: ticket.edition, destination: '清晨展台',
  selections: [{ service: 'BRASS', origin: oldLast, boardAt: 0, leaveAt: 1 }],
});
assert.equal(verifyReceipt(untouched).tickets[0].printedLabel, 'Q023');
console.log(JSON.stringify({
  damagedFrames: 1, laterEdition: 18, overnightLabel: ticket.printedLabel,
  claimedEdition: readback.edition.number, reassignedLabel: change.reusedLabels[0].label,
  correctionBytes: correctionBytes.length, correctedStopMinute: freshReadback.tickets[0].boarding.departure.minute,
  claimedCorrection: freshReadback.corrections.length,
}));
