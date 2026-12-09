import { EditionBook, type EditionKey } from '../catalog/edition-book.js';
import { describeJourney, type JourneySelection, type SelectedJourney } from '../journey/display.js';
import { Reader, Writer, digest, digestSize, hexDigest, sameDigest } from '../wire/bytes.js';
import { boundedInt, day, fail, limits, readable, token } from '../wire/types.js';

const signature = Buffer.from('XCVR');
const version = 1;
export const ticketLimit = 32;
export const receiptLimit = limits.packetBytes + 28 * 1024;

export interface ReceiptRequest {
  readonly edition: EditionKey;
  readonly destination: string;
  readonly selections: readonly Omit<JourneySelection, 'edition'>[];
}

interface Ticket {
  readonly origin: number;
  readonly service: string;
  readonly boardAt: number;
  readonly leaveAt: number;
  readonly label: string;
  readonly boardName: string;
  readonly leaveName: string;
  readonly boardMinute: number;
  readonly leaveMinute: number;
  readonly offset: number;
  readonly length: number;
  readonly frameDigest: string;
}

export interface VerifiedReceipt {
  readonly destination: string;
  readonly edition: EditionKey;
  readonly editionFingerprint: string;
  readonly receiptFingerprint: string;
  readonly tickets: readonly SelectedJourney[];
}

function selectionKey(input: Omit<JourneySelection, 'edition'>): string {
  return [input.origin, input.service, input.boardAt, input.leaveAt].join('/');
}

function ticketOf(journey: SelectedJourney): Ticket {
  const { edition: _edition, source, boarding, alighting } = journey;
  return {
    origin: journey.origin,
    service: journey.stableService,
    boardAt: boarding.stopIndex,
    leaveAt: alighting.stopIndex,
    label: journey.printedLabel,
    boardName: boarding.name,
    leaveName: alighting.name,
    boardMinute: (boarding.departure.day - journey.origin) * 1440 + boarding.departure.minute,
    leaveMinute: (alighting.arrival.day - journey.origin) * 1440 + alighting.arrival.minute,
    offset: source.offset,
    length: source.length,
    frameDigest: source.digest,
  };
}

function writeTicket(writer: Writer, ticket: Ticket): void {
  writer.u16(ticket.origin)
    .text(ticket.service, 24)
    .u8(ticket.boardAt)
    .u8(ticket.leaveAt)
    .text(ticket.label, 18)
    .text(ticket.boardName, 96)
    .text(ticket.leaveName, 96)
    .u16(ticket.boardMinute)
    .u16(ticket.leaveMinute)
    .u32(ticket.offset)
    .u32(ticket.length)
    .push(Buffer.from(ticket.frameDigest, 'hex'));
}

function readTicket(reader: Reader): Ticket {
  return {
    origin: day(reader.u16()),
    service: token(reader.text('固定行程编号', 24), '固定行程编号'),
    boardAt: reader.u8(),
    leaveAt: reader.u8(),
    label: token(reader.text('展签车号', 18), '展签车号', 18),
    boardName: readable(reader.text('上车站展台名称', 96), '上车站展台名称'),
    leaveName: readable(reader.text('下车站展台名称', 96), '下车站展台名称'),
    boardMinute: boundedInt(reader.u16(), 0, limits.maximumOffset, '展签上车分钟'),
    leaveMinute: boundedInt(reader.u16(), 0, limits.maximumOffset, '展签下车分钟'),
    offset: boundedInt(reader.u32(), 0, limits.packetBytes - 1, '行程帧位置'),
    length: boundedInt(reader.u32(), 1, limits.frameBytes, '行程帧长度'),
    frameDigest: reader.take(digestSize).toString('hex'),
  };
}

export function makeReceipt(book: EditionBook, request: ReceiptRequest): Buffer {
  const destination = readable(request.destination, '领用展台', 96);
  const count = boundedInt(request.selections.length, 1, ticketLimit, '领用展签数量');
  const body = new Writer(receiptLimit - 5 - digestSize);
  const ids = new Set<string>();
  const source = book.source(request.edition);
  body.text(token(request.edition.issuer, '发布单位'), 24).u32(request.edition.number)
    .text(destination, 96).push(digest(source)).u8(count);
  for (const input of request.selections) {
    const selection = { ...input, edition: request.edition };
    const key = selectionKey(selection);
    if (ids.has(key)) {
      fail('conflict', '交接件重复领用同一展签');
    }
    ids.add(key);
    writeTicket(body, ticketOf(describeJourney(book, selection)));
  }
  body.u32(source.length).push(source);
  const bytes = body.finish();
  return new Writer(receiptLimit)
    .push(signature).u8(version).push(digest(bytes)).push(bytes).finish();
}

function checkTicket(saved: Ticket, actual: Ticket): void {
  const keys: (keyof Ticket)[] = [
    'origin', 'service', 'boardAt', 'leaveAt', 'label', 'boardName', 'leaveName',
    'boardMinute', 'leaveMinute', 'offset', 'length', 'frameDigest',
  ];
  for (const key of keys) {
    if (saved[key] !== actual[key]) {
      fail('mismatch', `展签 ${saved.label} 的 ${key} 无法用原展册重放`);
    }
  }
}

export function verifyReceipt(bytes: Buffer): VerifiedReceipt {
  if (bytes.length > receiptLimit) {
    fail('limit', '交接件超过可读范围');
  }
  const wrapper = new Reader(bytes);
  wrapper.magic(signature);
  wrapper.version(version);
  const expected = wrapper.take(digestSize);
  const offset = wrapper.position;
  const body = wrapper.take(wrapper.remaining);
  if (!sameDigest(expected, digest(body))) {
    fail('checksum', '交接件摘要不符', offset);
  }
  const reader = new Reader(body, offset);
  const edition = { issuer: token(reader.text('发布单位', 24), '发布单位'), number: reader.u32() };
  const destination = readable(reader.text('领用展台', 96), '领用展台');
  const sourceDigest = reader.take(digestSize);
  const count = boundedInt(reader.u8(), 1, ticketLimit, '展签数量');
  const tickets: Ticket[] = [];
  const keys = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const ticket = readTicket(reader);
    const key = selectionKey(ticket);
    if (keys.has(key)) {
      fail('conflict', '交接件含重复展签', reader.position);
    }
    keys.add(key);
    tickets.push(ticket);
  }
  const length = boundedInt(reader.u32(), 1, limits.packetBytes, '来源展册长度');
  const original = reader.take(length);
  reader.end();
  if (!sameDigest(sourceDigest, digest(original))) {
    fail('checksum', '交接的来源展册摘要不符');
  }
  const book = new EditionBook();
  const publication = book.publish(original);
  if (publication.key.issuer !== edition.issuer || publication.key.number !== edition.number) {
    fail('mismatch', '交接所用冻结版次与来源记录不符');
  }
  const entries: SelectedJourney[] = [];
  for (const ticket of tickets) {
    const actual = describeJourney(book, { ...ticket, edition });
    checkTicket(ticket, ticketOf(actual));
    entries.push(actual);
  }
  return {
    edition, destination, tickets: entries, editionFingerprint: publication.fingerprint,
    receiptFingerprint: hexDigest(bytes),
  };
}
