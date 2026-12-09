import { compareEditions } from './catalog/transition.js';
import { survey, extractFrame } from './wire/projection.js';
import { EditionBook } from './catalog/edition-book.js';
import { readLocal, writeLocal } from './handover/files.js';
import { jsonLimit, parseJson, readEdition, readReceiptRequest, readTransition, readWindow } from './handover/input.js';
import { makeReceipt, receiptLimit, verifyReceipt } from './handover/receipt.js';
import { findJourneys } from './journey/display.js';
import { encodeEdition, inspectEdition } from './wire/edition.js';
import { ExhibitFault, fail, limits } from './wire/types.js';

const help = `铁路展馆的离线展册工具
  pack <展册 JSON> <展册文件>
  inspect <展册文件>
  survey <展册文件>
  extract <展册文件> <行程编号> <输出帧文件>
  compare <换版 JSON> <旧展册文件> <新展册文件>
  find <查询 JSON> <展册文件> [另一展册文件...]
  make-receipt <请求 JSON> <展册文件> <交接件文件>
  verify-receipt <交接件文件>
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
      const book = await loadBook(editions);
      const query = readTransition(parseJson(await readLocal(path, jsonLimit)));
      return compareEditions(book, query);
    }
    case 'find': {
      const [query, ...books] = inputs;
      const book = await loadBook(books);
      return findJourneys(book, readWindow(parseJson(await readLocal(query, jsonLimit))));
    }
    case 'make-receipt': {
      expect(inputs, 3);
      const [request, edition, destination] = inputs;
      const book = await loadBook([edition]);
      const bytes = makeReceipt(book, readReceiptRequest(parseJson(await readLocal(request, jsonLimit))));
      const proof = verifyReceipt(bytes);
      await writeLocal(destination, bytes);
      return proof;
    }
    case 'verify-receipt':
      expect(inputs, 1);
      return verifyReceipt(await readLocal(inputs[0], receiptLimit));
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
