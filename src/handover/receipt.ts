import { EditionBook, type EditionKey } from '../catalog/edition-book.js';
import { describeJourney, type JourneySelection, type SelectedJourney } from '../journey/display.js';
import { Reader, Writer, digest, digestSize, hexDigest, sameDigest } from '../wire/bytes.js';
import { inspectCorrection } from '../wire/correction.js';
import { boundedInt, day, fail, limits, readable, token } from '../wire/types.js';

const signature = Buffer.from('XCVR');
const currentVersion = 2;
const legacyVersion = 1;
export const ticketLimit = 32;
export const receiptLimit = limits.packetBytes + 32 * 1024;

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
  readonly correction: string;
}

interface CarriedCorrection {
  readonly fingerprint: string;
  readonly bytes: Buffer;
}

export interface VerifiedReceipt {
  readonly destination: string;
  readonly edition: EditionKey;
  readonly editionFingerprint: string;
  readonly receiptFingerprint: string;
  readonly corrections: readonly string[];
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
    correction: journey.correctionFingerprint ?? '',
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
  if (ticket.correction) {
    writer.u8(1).push(Buffer.from(ticket.correction, 'hex'));
  } else {
    writer.u8(0);
  }
}

function readTicket(reader: Reader, format: number): Ticket {
  const origin = day(reader.u16());
  const service = token(reader.text('固定行程编号', 24), '固定行程编号');
  const boardAt = reader.u8();
  const leaveAt = reader.u8();
  const label = token(reader.text('展签车号', 18), '展签车号', 18);
  const boardName = readable(reader.text('上车站展台名称', 96), '上车站展台名称');
  const leaveName = readable(reader.text('下车站展台名称', 96), '下车站展台名称');
  const boardMinute = boundedInt(reader.u16(), 0, limits.maximumOffset, '展签上车分钟');
  const leaveMinute = boundedInt(reader.u16(), 0, limits.maximumOffset, '展签下车分钟');
  const offset = boundedInt(reader.u32(), 0, limits.packetBytes - 1, '行程帧位置');
  const length = boundedInt(reader.u32(), 1, limits.frameBytes, '行程帧长度');
  const frameDigest = reader.take(digestSize).toString('hex');
  const hasCorrection = format === legacyVersion ? 0 : boundedInt(reader.u8(), 0, 1, '更正标记');
  const correction = hasCorrection ? reader.take(digestSize).toString('hex') : '';
  return {
    origin, service, boardAt, leaveAt, label, boardName, leaveName,
    boardMinute, leaveMinute, offset, length, frameDigest, correction,
  };
}

/**
 * 制作交接件。若所选行程已按精简更正换版，则把对应更正的完整字节随
 * 冻结原册一并写入，远端无需再次领取整册即可离线核对。
 */
export function makeReceipt(book: EditionBook, request: ReceiptRequest): Buffer {
  const destination = readable(request.destination, '领用展台', 96);
  const count = boundedInt(request.selections.length, 1, ticketLimit, '领用展签数量');
  const body = new Writer(receiptLimit - 5 - digestSize);
  const ids = new Set<string>();
  const source = book.source(request.edition);
  const carried = new Map<string, Buffer>();
  const tickets: Ticket[] = [];
  for (const input of request.selections) {
    const selection = { ...input, edition: request.edition };
    const key = selectionKey(selection);
    if (ids.has(key)) {
      fail('conflict', '交接件重复领用同一展签');
    }
    ids.add(key);
    const journey = describeJourney(book, selection);
    const ticket = ticketOf(journey);
    tickets.push(ticket);
    if (ticket.correction) {
      const bytes = book.correctionSource(request.edition, ticket.correction);
      const known = carried.get(ticket.correction);
      if (known && !known.equals(bytes)) {
        fail('conflict', '同一更正摘要对应不同字节');
      }
      carried.set(ticket.correction, bytes);
    }
  }
  body.text(token(request.edition.issuer, '发布单位'), 24).u32(request.edition.number)
    .text(destination, 96).push(digest(source)).u8(count);
  for (const ticket of tickets) {
    writeTicket(body, ticket);
  }
  body.u8(carried.size);
  for (const [fingerprint, bytes] of carried) {
    body.push(Buffer.from(fingerprint, 'hex')).u32(bytes.length).push(bytes);
  }
  body.u32(source.length).push(source);
  const bytes = body.finish();
  return new Writer(receiptLimit)
    .push(signature).u8(currentVersion).push(digest(bytes)).push(bytes).finish();
}

function checkTicket(saved: Ticket, actual: Ticket): void {
  const keys: (keyof Ticket)[] = [
    'origin', 'service', 'boardAt', 'leaveAt', 'label', 'boardName', 'leaveName',
    'boardMinute', 'leaveMinute', 'offset', 'length', 'frameDigest', 'correction',
  ];
  for (const key of keys) {
    if (saved[key] !== actual[key]) {
      fail('mismatch', `展签 ${saved.label} 的 ${key} 无法用原展册重放`);
    }
  }
}

function readCorrectionCarriage(reader: Reader): CarriedCorrection[] {
  const count = boundedInt(reader.u8(), 0, ticketLimit, '随附更正数量');
  const carried: CarriedCorrection[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const fingerprint = reader.take(digestSize).toString('hex');
    const length = boundedInt(reader.u32(), 1, limits.packetBytes, '随附更正长度');
    const bytes = Buffer.from(reader.take(length));
    if (!sameDigest(Buffer.from(fingerprint, 'hex'), digest(bytes))) {
      fail('checksum', '随附更正摘要不符');
    }
    const inspection = inspectCorrection(bytes);
    if (inspection.fingerprint !== fingerprint) {
      fail('checksum', '随附更正与实际字节不符');
    }
    if (seen.has(fingerprint)) {
      fail('conflict', '交接件重复携带同一更正');
    }
    seen.add(fingerprint);
    carried.push({ fingerprint, bytes });
  }
  return carried;
}

export function verifyReceipt(bytes: Buffer): VerifiedReceipt {
  if (bytes.length > receiptLimit) {
    fail('limit', '交接件超过可读范围');
  }
  const wrapper = new Reader(bytes);
  wrapper.magic(signature);
  const format = wrapper.u8();
  if (format !== currentVersion && format !== legacyVersion) {
    fail('version', '当前工具无法读取这个格式版本', wrapper.position - 1);
  }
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
  const forEachTicket = (): Ticket[] => {
    const result: Ticket[] = [];
    const keys = new Set<string>();
    for (let index = 0; index < count; index += 1) {
      const ticket = readTicket(reader, format);
      const key = selectionKey(ticket);
      if (keys.has(key)) {
        fail('conflict', '交接件含重复展签', reader.position);
      }
      keys.add(key);
      result.push(ticket);
    }
    return result;
  };
  const tickets = forEachTicket();
  const carried = format === legacyVersion ? [] : readCorrectionCarriage(reader);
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
  const applied = new Set<string>();
  for (const correction of carried) {
    const result = book.applyCorrection(correction.bytes);
    applied.add(result.fingerprint);
  }
  const entries: SelectedJourney[] = [];
  for (const ticket of tickets) {
    if (ticket.correction && !applied.has(ticket.correction)) {
      fail('missing', `展签 ${ticket.label} 所指更正未随交接件携带`);
    }
    const actual = describeJourney(book, {
      edition,
      service: ticket.service,
      origin: ticket.origin,
      boardAt: ticket.boardAt,
      leaveAt: ticket.leaveAt,
    });
    checkTicket(ticket, ticketOf(actual));
    entries.push(actual);
  }
  return {
    edition, destination, tickets: entries, editionFingerprint: publication.fingerprint,
    receiptFingerprint: hexDigest(bytes),
    corrections: carried.map(item => item.fingerprint),
  };
}
