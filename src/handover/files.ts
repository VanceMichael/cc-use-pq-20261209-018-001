import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from '../wire/types.js';

export async function readLocal(path: string, sizeCap: number): Promise<Buffer> {
  if (!(await lstat(path)).isFile()) {
    fail('invalid', '输入应是本地普通文件');
  }
  const descriptor = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await descriptor.stat();
    if (!before.isFile()) {
      fail('invalid', '输入应是本地普通文件');
    }
    if (before.size > sizeCap) {
      fail('limit', '输入大于本地读取上限');
    }
    const bytes = Buffer.alloc(before.size);
    let done = 0;
    while (done < bytes.length) {
      const part = await descriptor.read(bytes, done, bytes.length - done, done);
      if (!part.bytesRead) {
        fail('incomplete', '读取期间输入文件缩短');
      }
      done += part.bytesRead;
    }
    const probe = await descriptor.read(Buffer.alloc(1), 0, 1, done);
    const after = await descriptor.stat();
    if (probe.bytesRead || after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
      fail('conflict', '读取期间输入文件发生变化');
    }
    return bytes;
  } finally {
    await descriptor.close();
  }
}

export async function writeLocal(path: string, bytes: Buffer): Promise<void> {
  const name = basename(path);
  const parent = dirname(path);
  const temp = join(parent, `.${name}.${randomUUID()}.partial`);
  const descriptor = await open(temp, 'wx', 0o600);
  try {
    try {
      await descriptor.writeFile(bytes);
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
