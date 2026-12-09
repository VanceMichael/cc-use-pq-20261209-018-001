import { createHash, timingSafeEqual } from 'node:crypto';
import { boundedInt, fail } from './types.js';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const digestSize = 32;

export function digest(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

export function hexDigest(bytes: Buffer): string {
  return digest(bytes).toString('hex');
}

export function sameDigest(expected: Buffer, actual: Buffer): boolean {
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class Reader {
  private offset = 0;

  constructor(private readonly data: Buffer, private readonly base = 0) {}

  get remaining(): number {
    return this.data.length - this.offset;
  }

  get position(): number {
    return this.base + this.offset;
  }

  take(size: number): Buffer {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) {
      fail('truncated', '可用字节少于声明长度', this.position);
    }
    const start = this.offset;
    this.offset += size;
    return this.data.subarray(start, this.offset);
  }

  u8(): number {
    return this.take(1)[0];
  }

  u16(): number {
    return this.take(2).readUInt16LE();
  }

  u32(): number {
    return this.take(4).readUInt32LE();
  }

  text(label: string, maximum: number): string {
    const start = this.position;
    const n = this.u8();
    if (n === 0 || n > maximum) {
      fail('invalid', `${label} 的字节长度超限`, start);
    }
    const bytes = this.take(n);
    try {
      return utf8.decode(bytes);
    } catch {
      fail('invalid', `${label} 不是有效 UTF-8`, start + 1);
    }
  }

  magic(expected: Buffer): void {
    const position = this.position;
    if (!this.take(expected.length).equals(expected)) {
      fail('invalid', '识别标记不符', position);
    }
  }

  version(expected: number): void {
    if (this.u8() !== expected) {
      fail('version', '当前工具无法读取这个格式版本', this.position - 1);
    }
  }

  end(): void {
    if (this.remaining) {
      fail('trailing', '有效字段后仍有未声明字节', this.position);
    }
  }
}

export class Writer {
  private readonly parts: Buffer[] = [];
  private size = 0;

  constructor(private readonly maximum: number) {}

  push(data: Buffer): this {
    if (data.length > this.maximum - this.size) {
      fail('limit', '编码超过允许的字节数');
    }
    this.size += data.length;
    this.parts.push(data);
    return this;
  }

  u8(value: number): this {
    boundedInt(value, 0, 255, '单字节字段');
    return this.push(Buffer.from([value]));
  }

  u16(value: number): this {
    const part = Buffer.alloc(2);
    part.writeUInt16LE(boundedInt(value, 0, 65535, '双字节字段'));
    return this.push(part);
  }

  u32(value: number): this {
    const part = Buffer.alloc(4);
    part.writeUInt32LE(boundedInt(value, 0, 0xffffffff, '四字节字段'));
    return this.push(part);
  }

  text(value: string, maximum: number): this {
    const bytes = Buffer.from(value, 'utf-8');
    if (!bytes.length || bytes.length > maximum || utf8.decode(bytes) !== value) {
      fail('invalid', '文本不能无损编码或超过字节限制');
    }
    return this.u8(bytes.length).push(bytes);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts, this.size);
  }
}
