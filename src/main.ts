import { compareEditions } from './catalog/transition.js';
import { survey, extractFrame } from './wire/projection.js';
import { EditionBook } from './catalog/edition-book.js';
import { readLocal, writeLocal } from './handover/files.js';
import {
  jsonLimit, parseJson, readCorrection, readEdition, readReceiptRequest, readTransition, readWindow,
} from './handover/input.js';
import { makeReceipt, receiptLimit, verifyReceipt } from './handover/receipt.js';
import { findJourneys } from './journey/display.js';
import { encodeEdition, inspectEdition, intactEdition } from './wire/edition.js';
import {
  encodeCorrection, inspectCorrection, intactCorrection, isCorrection, targetOf,
} from './wire/correction.js';
import { ExhibitFault, fail, limits, token } from './wire/types.js';

const help = `铁路展馆的离线展册工具
  pack <展册 JSON> <展册文件>
  inspect <展册文件>
  survey <展册文件>
  extract <展册文件> <行程编号> <输出帧文件>
  compare <换版 JSON> <旧展册文件> <新展册文件>
  find <查询 JSON> <展册文件> [另一展册文件...]
  make-receipt <请求 JSON> <展册文件> <交接件文件>
  verify-receipt <交接件文件>
  correct <更正 JSON> <原册文件> <更正来件文件>
  inspect-correction <更正来件文件>
  claim <更正来件文件> <原册文件...>
  claim-status <原册文件...> <行程编号>
  find/compare/make-receipt 的展册参数也可直接带上 .crt 更正来件
日期可写成 YYYY-MM-DD 或自 2026 年 1 月 1 日起的天数。`;

function expect(args: string[], count: number): void {
  if (args.length !== count) {
    fail('invalid', '命令参数数量不符，使用 --help 查看用法');
  }
}

async function loadBook(paths: string[]): Promise<EditionBook> {
  if (paths.length === 0 || paths.length > 24) {
    fail('invalid', '查询需要 1 至 24 册');
  }
  const book = new EditionBook();
  for (const path of paths) {
    book.publish(await readLocal(path, limits.packetBytes));
  }
  return book;
}

/**
 * 命令行每次调用互不共享状态，因此在同一调用里先按整册建立值守台，
 * 再收录随附的精简更正来件。整册与更正都以文件形式携带，顺序不限。
 */
async function loadWithCorrections(paths: string[]): Promise<EditionBook> {
  if (paths.length === 0 || paths.length > 48) {
    fail('invalid', '查询需要 1 至 24 册及至多 24 份更正');
  }
  const book = new EditionBook();
  const corrections: Buffer[] = [];
  for (const path of paths) {
    const bytes = await readLocal(path, limits.packetBytes);
    if (isCorrection(bytes)) {
      corrections.push(bytes);
    } else {
      book.publish(bytes);
    }
  }
  for (const bytes of corrections) {
    book.applyCorrection(bytes);
  }
  return book;
}

async function execute(args: string[]): Promise<unknown> {
  const [command, ...inputs] = args;
  switch (command) {
    case 'pack': {
      expect(inputs, 2);
      const [path, destination] = inputs;
      const value = readEdition(parseJson(await readLocal(path, jsonLimit)));
      const bytes = encodeEdition(value);
      const publication = new EditionBook().publish(bytes);
      await writeLocal(destination, bytes);
      return publication;
    }
    case 'inspect':
      expect(inputs, 1);
      return inspectEdition(await readLocal(inputs[0], limits.packetBytes));
    case 'survey':
      expect(inputs, 1);
      return survey(await readLocal(inputs[0], limits.packetBytes));
    case 'extract': {
      expect(inputs, 3);
      const [path, service, destination] = inputs;
      const { bytes, ...evidence } = extractFrame(await readLocal(path, limits.packetBytes), { service });
      await writeLocal(destination, bytes);
      return evidence;
    }
    case 'compare': {
      expect(inputs, 3);
      const [path, ...editions] = inputs;
      const book = await loadWithCorrections(editions);
      const query = readTransition(parseJson(await readLocal(path, jsonLimit)));
      return compareEditions(book, query);
    }
    case 'find': {
      const [query, ...books] = inputs;
      const book = await loadWithCorrections(books);
      return findJourneys(book, readWindow(parseJson(await readLocal(query, jsonLimit))));
    }
    case 'make-receipt': {
      if (inputs.length < 3) {
        fail('invalid', '命令参数数量不符，使用 --help 查看用法');
      }
      const [request, ...rest] = inputs;
      const destination = rest.pop() as string;
      const book = await loadWithCorrections(rest);
      const bytes = makeReceipt(book, readReceiptRequest(parseJson(await readLocal(request, jsonLimit))));
      const proof = verifyReceipt(bytes);
      await writeLocal(destination, bytes);
      return proof;
    }
    case 'verify-receipt':
      expect(inputs, 1);
      return verifyReceipt(await readLocal(inputs[0], receiptLimit));
    case 'correct': {
      expect(inputs, 3);
      const [request, source, destination] = inputs;
      const original = await readLocal(source, limits.packetBytes);
      const edition = intactEdition(original);
      const correction = {
        target: targetOf(edition, original),
        services: readCorrection(parseJson(await readLocal(request, jsonLimit))),
      };
      const bytes = encodeCorrection(correction);
      await writeLocal(destination, bytes);
      return inspectCorrection(bytes);
    }
    case 'inspect-correction':
      expect(inputs, 1);
      return inspectCorrection(await readLocal(inputs[0], limits.packetBytes));
    case 'claim': {
      const [correction, ...books] = inputs;
      if (!books.length) {
        fail('invalid', '申领更正需要 1 至 24 册');
      }
      const book = await loadBook(books);
      return book.applyCorrection(await readLocal(correction, limits.packetBytes));
    }
    case 'claim-status': {
      const [...items] = inputs;
      const service = items.pop();
      if (!service || !items.length || items.length > 48) {
        fail('invalid', '核对更正需要 1 至 24 册及至多 24 份更正，最后给出行程编号');
      }
      const book = await loadWithCorrections(items);
      const statuses = book.list().flatMap(item =>
        book.disputes(item.key).filter(status => status.service === service));
      return statuses.length ? statuses : { service: token(service, '固定行程编号'), disputes: [] };
    }
    default:
      fail('invalid', '未找到此命令，使用 --help 查看用法');
  }
}

const args = process.argv.slice(2);
if (!args.length || args[0] === '--help') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await execute(args), null, 2));
  } catch (error) {
    const code = error instanceof ExhibitFault ? error.kind : 'io';
    const at = error instanceof ExhibitFault ? error.at : undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ code, message, ...(at === undefined ? {} : { at }) }));
    process.exitCode = 1;
  }
}
