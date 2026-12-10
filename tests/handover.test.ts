import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { cutover, earlier, issuer, later, oldLast } from '../examples/synthetic.js';
import { EditionBook } from '../src/catalog/edition-book.js';
import { readLocal, writeLocal } from '../src/handover/files.js';
import { parseJson, readEdition, readReceiptRequest, readWindow } from '../src/handover/input.js';
import { makeReceipt, receiptLimit, verifyReceipt } from '../src/handover/receipt.js';
import { Reader, Writer, digest, hexDigest } from '../src/wire/bytes.js';
import { encodeEdition } from '../src/wire/edition.js';
import { limits } from '../src/wire/types.js';

const destination = '夜间展台';
const old = { issuer, number: 17 };
const selection = { service: 'LIGHT', origin: oldLast, boardAt: 1, leaveAt: 2 };
const request = { destination, edition: old, selections: [selection] };
const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));

function shelf(): EditionBook {
  const catalog = new EditionBook();
  catalog.publish(encodeEdition(earlier()));
  catalog.publish(encodeEdition(later()));
  return catalog;
}
async function directory(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'exhibit-test-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8' });
}

test('交接件包含整个冻结来源且可以离线复核午夜展签', () => {
  const catalog = shelf();
  const bytes = makeReceipt(catalog, request);
  const result = verifyReceipt(bytes);
  assert.equal(result.destination, destination);
  assert.deepEqual(result.edition, old);
  assert.equal(result.editionFingerprint, hexDigest(catalog.source(old)));
  assert.equal(result.receiptFingerprint, hexDigest(bytes));
  assert.equal(result.tickets.length, 1);
  const [item] = result.tickets;
  assert.equal(item.stableService, selection.service);
  assert.equal(item.printedLabel, 'Q011');
  assert.deepEqual(item.boarding.departure, { day: cutover, minute: 15 });
  assert.deepEqual(item.alighting.arrival, { day: cutover, minute: 60 });
  assert.equal(item.source.digest, hexDigest(catalog.source(old).subarray(item.source.offset, item.source.offset + item.source.length)));
  assert.deepEqual(makeReceipt(catalog, request), bytes);
});

test('交接中混入另一条展签或损坏来源后不能离线通过', () => {
  const bytes = makeReceipt(shelf(), request);
  const partial = bytes.subarray(0, bytes.length - 1);
  assert.throws(() => verifyReceipt(partial), /交接件摘要/);
  const changedSource = Buffer.from(bytes);
  changedSource[changedSource.length - 1] ^= 7;
  digest(changedSource.subarray(37)).copy(changedSource, 5);
  assert.throws(() => verifyReceipt(changedSource), /来源展册摘要/);
  const changedLabel = Buffer.from(bytes);
  const cursor = new Reader(changedLabel.subarray(37), 37);
  cursor.text('发布单位', 24);
  cursor.u32();
  cursor.text('展台', 96);
  cursor.take(32);
  cursor.u8();
  cursor.u16();
  cursor.text('行程编号', 24);
  cursor.u8();
  cursor.u8();
  changedLabel[cursor.position + 1] = 'A'.charCodeAt(0);
  digest(changedLabel.subarray(37)).copy(changedLabel, 5);
  assert.throws(() => verifyReceipt(changedLabel), /label 无法/);
});

test('拒绝重复、倒置与超出所选版次的交接清单', () => {
  const catalog = shelf();
  assert.throws(() => makeReceipt(catalog, { ...request, selections: [selection, selection] }), /重复领用/);
  assert.throws(() => makeReceipt(catalog, { ...request, selections: [] }), /领用展签数量/);
  assert.throws(() => makeReceipt(catalog, { ...request, selections: [{ ...selection, origin: cutover }] }), /没有这趟/);
  assert.throws(() => makeReceipt(catalog, { ...request, selections: [{ ...selection, boardAt: 2, leaveAt: 1 }] }), /下车站应在/);
  const packet = makeReceipt(catalog, {
    ...request, selections: [
      selection,
      { ...selection, boardAt: 0 },
      { origin: oldLast, service: 'BRASS', boardAt: 0, leaveAt: 1 },
    ],
  });
  const list = verifyReceipt(packet).tickets;
  assert.deepEqual(list.map(row => row.boarding.stopIndex), [1, 0, 0]);
  assert.deepEqual(list.map(row => row.stableService), ['LIGHT', 'LIGHT', 'BRASS']);
  assert.equal(list[0].source.digest, list[1].source.digest);
  assert.notEqual(list[1].source.digest, list[2].source.digest);
});

test('JSON 输入日期与字段限制由正常入口执行', () => {
  assert.deepEqual(readEdition(parseJson(Buffer.from(JSON.stringify(earlier())))), earlier());
  assert.throws(() => parseJson(Buffer.from([0xff])), /不是 UTF-8/);
  assert.throws(() => parseJson(Buffer.from('{')), /无法解析/);
  assert.throws(() => readEdition({ ...earlier(), unknown: true }), /未定义字段/);
  assert.throws(() => readWindow({ issuer, from: 'X', to: 'Y', earliest: { day: '2026-12-20', minute: 0 } }), /latest/);
  const result = readReceiptRequest({ ...request, selections: [{ ...selection, origin: '2026-12-27' }] });
  assert.deepEqual(result, request);
  assert.throws(() => readReceiptRequest({ ...request, selections: [{ ...selection, boardAt: 128 }] }), /上车站序号/);
  const json = readWindow({
    issuer, from: 'HILL', to: 'YARD', earliest: { day: '2026-12-28', minute: 0 },
    latest: { day: cutover, minute: 10 },
  });
  assert.equal(json.earliest.day, cutover);
  assert.equal(Object.hasOwn(json, 'limit'), false);
});

test('本地读写限制大小并在成品替换后没有残留临时文件', async context => {
  const dir = await directory(context);
  const product = join(dir, 'exhibit.bin');
  await writeLocal(product, Buffer.from('旧展签'));
  await writeLocal(product, Buffer.from('新内容'));
  assert.equal((await readLocal(product, 9)).toString(), '新内容');
  assert.deepEqual(await readdir(dir), ['exhibit.bin']);
  await assert.rejects(readLocal(product, 8), /上限/);
  await assert.rejects(readLocal(dir, 9), /普通文件/);
  const copy = join(dir, 'alias');
  await symlink(product, copy);
  await assert.rejects(readLocal(copy, 9), /普通文件/);
  assert.equal((await readFile(product)).toString(), '新内容');
});

test('命令行从两册和查询回放至冻结领用件及切换报告', async context => {
  const dir = await directory(context);
  const [plan, requestPath, receipt, oldJson, newJson, oldPath, newPath, comparison] =
    ['find', 'request', 'receipt', 'old', 'new', 'old.bin', 'new.bin', 'comparison'].map(name => join(dir, name));
  await writeFile(oldJson, JSON.stringify(earlier()));
  await writeFile(newJson, JSON.stringify(later()));
  await writeFile(requestPath, JSON.stringify(request));
  await writeFile(plan, JSON.stringify({
    issuer, from: 'RIVER', to: 'YARD', earliest: { day: cutover, minute: 0 }, latest: { day: cutover, minute: 180 },
  }));
  await writeFile(comparison, JSON.stringify({
    issuer, previous: 17, next: 18, beforeDay: oldLast, afterDay: cutover,
  }));
  assert.equal(invoke('pack', oldJson, oldPath).status, 0);
  assert.equal(invoke('pack', newJson, newPath).status, 0);
  const scan = invoke('inspect', oldPath);
  assert.equal(scan.status, 0);
  assert.equal(JSON.parse(scan.stdout).frames.length, 3);
  const report = invoke('find', plan, newPath, oldPath);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).entries[0].printedLabel, 'Q011');
  const changed = invoke('compare', comparison, oldPath, newPath);
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(JSON.parse(changed.stdout).reusedLabels[0].nextService, 'GLASS');
  const packaged = invoke('make-receipt', requestPath, oldPath, receipt);
  assert.equal(packaged.status, 0, packaged.stderr);
  const verified = invoke('verify-receipt', receipt);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), JSON.parse(packaged.stdout));
  const bad = invoke('make-receipt', requestPath, newPath, receipt);
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stderr).code, 'missing');
  assert.deepEqual(JSON.parse(invoke('verify-receipt', receipt).stdout), JSON.parse(verified.stdout));
});

test('命令行可用整册绑定的一份精简更正换版并复核新旧展签', async context => {
  const dir = await directory(context);
  const [oldJson, oldPath, fixJson, fixPath, copiedFix, requestPath, legacy, fresh, otherJson, otherPath, status] =
    ['old', 'old.bin', 'fix', 'fix.bin', 'fix-copy.bin', 'request', 'legacy', 'fresh', 'other', 'other.bin', 'status']
      .map(name => join(dir, name));
  await writeFile(oldJson, JSON.stringify(earlier()));
  const corrected = earlier().services[0];
  await writeFile(fixJson, JSON.stringify({
    services: [{
      ...corrected,
      marks: [
        corrected.marks[0],
        { ...corrected.marks[1], arrival: 1470, departure: 1475 },
        corrected.marks[2],
      ],
    }],
  }));
  await writeFile(requestPath, JSON.stringify(request));
  await writeFile(otherJson, JSON.stringify(later()));
  assert.equal(invoke('pack', oldJson, oldPath).status, 0);
  assert.equal(invoke('pack', otherJson, otherPath).status, 0);
  const legacyReceipt = invoke('make-receipt', requestPath, oldPath, legacy);
  assert.equal(legacyReceipt.status, 0, legacyReceipt.stderr);
  const made = invoke('correct', fixJson, oldPath, fixPath);
  assert.equal(made.status, 0, made.stderr);
  const inspection = JSON.parse(made.stdout);
  assert.equal(inspection.target.number, 17);
  assert.equal(inspection.frames.length, 1);
  // 先前出具的旧展签仍可离线核对旧时刻
  const oldProof = JSON.parse(invoke('verify-receipt', legacy).stdout);
  assert.equal(oldProof.tickets[0].boarding.departure.minute, 15);
  assert.deepEqual(oldProof.corrections, []);
  // 新展签把精简更正的完整字节一并携带，远端无需再次领取整册
  const freshReceipt = invoke('make-receipt', requestPath, oldPath, fixPath, fresh);
  assert.equal(freshReceipt.status, 0, freshReceipt.stderr);
  const freshProof = JSON.parse(freshReceipt.stdout);
  assert.equal(freshProof.tickets[0].boarding.departure.minute, 35);
  assert.deepEqual(freshProof.corrections, [inspection.fingerprint]);
  assert.deepEqual(JSON.parse(invoke('verify-receipt', fresh).stdout), JSON.parse(freshReceipt.stdout));
  // 未涉及行程仍以原册时刻办理
  const otherPlan = join(dir, 'plan');
  await writeFile(otherPlan, JSON.stringify({
    issuer, from: 'HILL', to: 'YARD',
    earliest: { day: oldLast, minute: 500 }, latest: { day: oldLast, minute: 700 },
    label: 'Q017',
  }));
  const untouched = invoke('find', otherPlan, oldPath, fixPath);
  assert.equal(untouched.status, 0, untouched.stderr);
  assert.equal(JSON.parse(untouched.stdout).entries[0].printedLabel, 'Q017');
  // 更正不能作用于另一册
  const rejected = invoke('claim', fixPath, otherPath);
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).code, 'missing');
  assert.equal(JSON.parse(rejected.stderr).message.includes('17'), true);
  // 重传同一内容的更正不增加版本
  await writeFile(copiedFix, await readFile(fixPath));
  assert.equal(invoke('claim', copiedFix, oldPath).status, 0);
  const disputes = invoke('claim-status', oldPath, 'LIGHT');
  assert.equal(disputes.status, 0, disputes.stderr);
  assert.deepEqual(JSON.parse(disputes.stdout).disputes, []);
});

test('旧版交接件仍按原册离线核对，无需任何更正字节', () => {
  const catalog = shelf();
  const v2 = makeReceipt(catalog, request);
  // 从当前交接件重建同一张旧版（v1）交接件：每张展签不带更正标记，也不携带更正段
  const wrapper = new Reader(v2);
  wrapper.magic(Buffer.from('XCVR'));
  wrapper.u8();
  wrapper.take(32);
  const start = wrapper.position;
  const body = wrapper.take(wrapper.remaining);
  const reader = new Reader(body, start);
  const issuerText = reader.text('发布单位', 24);
  const number = reader.u32();
  const destinationText = reader.text('领用展台', 96);
  const sourceDigest = reader.take(32);
  const count = reader.u8();
  const rebuilt = new Writer(limits.packetBytes + 1024);
  rebuilt.text(issuerText, 24).u32(number).text(destinationText, 96).push(sourceDigest).u8(count);
  for (let index = 0; index < count; index += 1) {
    rebuilt.u16(reader.u16())
      .text(reader.text('行程', 24), 24)
      .u8(reader.u8())
      .u8(reader.u8())
      .text(reader.text('展签', 18), 18)
      .text(reader.text('上车站', 96), 96)
      .text(reader.text('下车站', 96), 96)
      .u16(reader.u16())
      .u16(reader.u16())
      .u32(reader.u32())
      .u32(reader.u32())
      .push(reader.take(32));
    assert.equal(reader.u8(), 0);
  }
  reader.u8();
  const length = reader.u32();
  const source = reader.take(length);
  reader.end();
  assert.deepEqual(source, catalog.source(old));
  rebuilt.u32(length).push(source);
  const legacyBody = rebuilt.finish();
  const legacy = new Writer(receiptLimit)
    .push(Buffer.from('XCVR')).u8(1).push(digest(legacyBody)).push(legacyBody).finish();
  const proof = verifyReceipt(legacy);
  assert.equal(proof.tickets[0].boarding.departure.minute, 15);
  assert.deepEqual(proof.corrections, []);
});
