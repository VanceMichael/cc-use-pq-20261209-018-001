import assert from 'node:assert/strict';
import { cutover, earlier, issuer, later, oldLast } from './synthetic.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { compareEditions } from '../src/catalog/transition.js';
import { makeReceipt, verifyReceipt } from '../src/handover/receipt.js';
import { findJourneys } from '../src/journey/display.js';
import { encodeEdition, inspectEdition } from '../src/wire/edition.js';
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
console.log(JSON.stringify({
  damagedFrames: 1, laterEdition: 18, overnightLabel: ticket.printedLabel,
  claimedEdition: readback.edition.number, reassignedLabel: change.reusedLabels[0].label,
}));
