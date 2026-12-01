import { createHash, randomUUID } from 'node:crypto';

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function newId(): string {
  return randomUUID();
}

export function deterministicId(...parts: string[]): string {
  // The 128-bit prefix keeps IDs compact; its birthday-bound collision scale is far beyond expected volume.
  return sha256Hex(parts.join('\u001f')).slice(0, 32);
}
