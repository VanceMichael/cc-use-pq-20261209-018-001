import assert from 'node:assert/strict';
import { test } from 'node:test';
import { earlier, night, oldFirst, oldLast } from '../examples/synthetic.js';
import { Reader, Writer, digest, hexDigest } from '../src/wire/bytes.js';
import { encodeEdition, inspectEdition, intactEdition } from '../src/wire/edition.js';
import { decodeService, encodeService } from '../src/wire/service.js';
import { extractFrame, survey } from '../src/wire/projection.js';
import { ExhibitFault, limits } from '../src/wire/types.js';

const source = earlier;
const raw = () => encodeEdition(source());
const editionHeaderBytes = 42;

function fault(kind: ExhibitFault['kind'], message?: RegExp) {
  return (error: unknown) => error instanceof ExhibitFault && error.kind === kind
    && (!message || message.test(error.message));
}

test('来件往返保持实际编解码含义和每条真实来源', () => {
  const bytes = raw();
  const inspection = inspectEdition(bytes);
  assert.equal(inspection.header.issuer, source().issuer);
  assert.equal(inspection.header.number, 17);
  assert.equal(inspection.header.starts, oldFirst);
  assert.equal(inspection.header.ends, oldLast);
  assert.equal(inspection.totalBytes, bytes.length);
  assert.equal(inspection.fingerprint, hexDigest(bytes));
  assert.deepEqual(intactEdition(bytes), source());
  assert.deepEqual(encodeEdition(intactEdition(bytes)), bytes);
  for (const [index, frame] of inspection.frames.entries()) {
    assert.equal(frame.index, index);
    assert.equal(frame.digest, hexDigest(bytes.subarray(frame.offset, frame.offset + frame.length)));
    assert.equal(frame.status, 'verified');
    if (frame.status === 'verified') {
      assert.deepEqual(frame.service, source().services[index]);
    }
  }
});

test('固定目录可分离第一个损坏行程并复核同包其他行程', () => {
  const bytes = raw();
  const [first, second, third] = inspectEdition(bytes).frames;
  bytes[first.offset + first.length - 1] ^= 0x01;
  const report = survey(bytes);
  assert.equal(report.edition, 17);
  assert.equal(report.readable, 2);
  assert.deepEqual(report.untrusted, [{
    index: 0,
    start: first.offset,
    end: second.offset,
    reason: 'checksum',
  }]);
  const summary = inspectEdition(bytes);
  assert.equal(summary.frames[2].status, 'verified');
  const extracted = extractFrame(bytes, { service: 'BRASS', fingerprint: summary.fingerprint });
  assert.equal(extracted.start, third.offset);
  assert.equal(extracted.end, bytes.length);
  assert.equal(extracted.service.id, 'BRASS');
  assert.deepEqual(decodeService(extracted.bytes), source().services[2]);
  assert.throws(() => extractFrame(bytes, { service: 'LIGHT' }), fault('missing'));
  assert.throws(() => intactEdition(bytes), fault('incomplete'));
});

test('帧提取的原件摘要和所有权互不混淆', () => {
  const bytes = raw();
  const record = extractFrame(bytes, { service: 'LIGHT' });
  const other = extractFrame(bytes, { service: 'PAPER' });
  assert.notEqual(record.frameFingerprint, other.frameFingerprint);
  assert.equal(record.packetFingerprint, other.packetFingerprint);
  assert.equal(record.end, other.start);
  assert.equal(record.edition, 17);
  assert.throws(() => extractFrame(bytes, { service: 'PAPER', fingerprint: other.frameFingerprint }), fault('mismatch'));
  const saved = hexDigest(bytes);
  record.bytes.fill(0);
  assert.equal(hexDigest(bytes), saved);
  assert.equal(inspectEdition(bytes).frames[0].status, 'verified');
});

test('目录破损无法产生防伪成功的展册视图', () => {
  const magic = raw();
  magic[0] = 0x5a;
  assert.throws(() => inspectEdition(magic), fault('invalid', /识别/));
  const version = raw();
  version[4] = 5;
  assert.throws(() => inspectEdition(version), fault('version'));
  const options = raw();
  options[5] = 1;
  assert.throws(() => inspectEdition(options), fault('invalid', /未定义/));
  const changed = raw();
  changed[editionHeaderBytes] ^= 1;
  assert.throws(() => survey(changed), fault('checksum', /目录/));
  const declare = raw();
  declare.writeUInt32LE(limits.packetBytes, 6);
  assert.throws(() => inspectEdition(declare), fault('limit'));
});

test('按真实目录顺序拒绝空文件、截断和额外尾部', () => {
  const bytes = raw();
  for (const size of [0, 3, 4, 6, 9, 32, 41, 42, 119, bytes.length - 1]) {
    assert.throws(() => inspectEdition(bytes.subarray(0, size)), fault('truncated'));
  }
  const tail = Buffer.concat([bytes, Buffer.from([99])]);
  assert.throws(() => inspectEdition(tail), fault('trailing'));
  const large = Buffer.alloc(limits.packetBytes + 1);
  bytes.copy(large);
  assert.throws(() => inspectEdition(large), fault('limit'));
});

test('校验完整但字段不可读的自定义帧，只影响那一条', () => {
  const bytes = raw();
  const inspection = inspectEdition(bytes);
  const [first, second] = inspection.frames;
  const backup = Buffer.from(bytes);
  bytes[first.offset] = 0;
  const directory = bytes.subarray(editionHeaderBytes, first.offset);
  const firstDigest = directory.length - inspection.frames.length * 36 + 4;
  digest(bytes.subarray(first.offset, first.offset + first.length)).copy(directory, firstDigest);
  digest(directory).copy(bytes, 10);
  const report = inspectEdition(bytes);
  assert.equal(report.frames[0].status, 'damaged');
  assert.equal(report.frames[1].status, 'verified');
  assert.equal(report.frames[1].digest, hexDigest(backup.subarray(second.offset, second.offset + second.length)));
  assert.equal(report.totalBytes, backup.length);
});

test('边缘时刻不丢失零值，首末缺失字段有确定含义', () => {
  const service = night('N', 'T6', oldFirst, oldLast);
  const marks = [ { ...service.marks[0], departure: 0 }, ...service.marks.slice(1) ];
  const shifted = { ...service, marks };
  const decoded = decodeService(encodeService(shifted));
  assert.equal(decoded.marks[0].departure, 0);
  assert.equal(decoded.marks[0].arrival, null);
  assert.equal(decoded.marks[2].departure, null);
  assert.equal(decoded.daysOfWeek, 127);
  assert.equal(decoded.lastDay, oldLast);
  const impossible = { ...shifted, marks: [{ ...marks[0], departure: null }, ...marks.slice(1)] };
  assert.throws(() => encodeService(impossible), fault('invalid', /缺失/));
});

test('时序、停站与原位置保持可区别', () => {
  const service = night('N', 'T6', oldFirst, oldLast);
  const [start, middle, end] = service.marks;
  const cases = [
    { marks: [start, { ...middle, departure: 1420 }, end], error: /早于到达/ },
    { marks: [start, { ...middle, arrival: 1420 }, end], error: /之后到达/ },
    { marks: [start, { ...middle, departure: middle.arrival }, end], error: /未停留/ },
    { marks: [start, middle, { ...end, boards: true }], error: /首末站/ },
    { marks: [start, { ...middle, name: '矛盾站名', station: start.station }, end], error: /多个名称/ },
  ];
  for (const broken of cases) {
    const kind = /多个名称/.test(broken.error.source) ? 'conflict' : 'invalid';
    assert.throws(() => encodeService({ ...service, marks: broken.marks }), fault(kind, broken.error));
  }
  const nonstop = { ...middle, departure: middle.arrival, boards: false, alights: false };
  const data = encodeService({ ...service, marks: [start, nonstop, end] });
  const observed = decodeService(data);
  assert.equal(observed.marks[1].departure, observed.marks[1].arrival);
  assert.equal(observed.marks[1].boards, false);
  assert.equal(observed.marks[1].alights, false);
});

test('同一输入不能编码成重复行程或数目不明的展册', () => {
  const edition = source();
  assert.throws(() => encodeEdition({ ...edition, services: [] }), fault('invalid', /行程数量/));
  assert.throws(() => encodeEdition({ ...edition, services: [edition.services[0], edition.services[0]] }),
    fault('conflict', /相同行程/));
  assert.throws(() => encodeEdition({ ...edition, starts: edition.ends + 1 }), fault('invalid', /倒置/));
  assert.throws(() => encodeEdition({ ...edition, issuer: '不合规' }), fault('invalid', /发布单位/));
  assert.throws(() => encodeEdition({ ...edition, number: 0 }), fault('invalid', /版次/));
  assert.throws(() => encodeEdition({ ...edition, number: 2 ** 32 }), fault('invalid', /版次/));
});

test('长度和记录位置不允许超前读取', () => {
  const w = new Writer(16).u8(8).u16(9).u32(100).text('方', 3);
  const bytes = w.finish();
  const r = new Reader(bytes, 300);
  assert.equal(r.position, 300);
  assert.equal(r.u8(), 8);
  assert.equal(r.u16(), 9);
  assert.equal(r.u32(), 100);
  assert.equal(r.text('地名', 3), '方');
  assert.equal(r.position, 311);
  r.end();
  assert.throws(() => r.take(1), fault('truncated'));
  assert.throws(() => r.take(-1), fault('truncated'));
  assert.throws(() => w.push(Buffer.alloc(6)), fault('limit'));
  assert.throws(() => new Reader(Buffer.from([1, 0xff])).text('标记', 1), fault('invalid', /UTF-8/));
  assert.throws(() => new Reader(Buffer.from([7, 1])).text('标记', 2), fault('invalid', /长度/));
});
