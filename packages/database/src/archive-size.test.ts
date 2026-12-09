import { describe, expect, it } from 'vitest';
import { archiveExceedsSize, archiveJsonChunks } from './archive-size.js';

describe('Bounded archive size calculation', () => {
  it('agrees exactly with serialized UTF-8 bytes, including escaped keys and empty tables', () => {
    const manifest = { format: 'travel-atlas', version: 1, name: '日本😀' };
    const cases = [
      '',
      '[]',
      '日本😀',
      '\n\r\t\u0000\u001f"\\',
      '\ud800',
      '\udc00',
      'a'.repeat(65535) + '😀',
      'a'.repeat(65535) + '\ud800x',
      'a'.repeat(65535) + '\udc00',
    ];
    for (const data of cases) {
      const tables = { 'a"': data, b: '[]' };
      const serialized = JSON.stringify({ manifest, tables });
      expect([...archiveJsonChunks(manifest, tables)].join('')).toBe(serialized);
      const size = Buffer.byteLength(serialized, 'utf8');
      expect(archiveExceedsSize(manifest, tables, size)).toBe(false);
      expect(archiveExceedsSize(manifest, tables, size - 1)).toBe(true);
    }
    const size = Buffer.byteLength(JSON.stringify({ manifest, tables: {} }), 'utf8');
    expect(archiveExceedsSize(manifest, {}, size)).toBe(false);
    expect(archiveExceedsSize(manifest, {}, size - 1)).toBe(true);
  });

  it('matches the byte boundary for 1000 deterministic Unicode strings', () => {
    const manifest = { version: 1 };
    for (let index = 0; index < 1000; index++) {
      let data = '';
      for (let offset = 0; offset < 100; offset++) {
        data += String.fromCharCode((index * 457 + offset * 3373) % 65536);
      }
      const tables = { trips: data };
      const serialized = JSON.stringify({ manifest, tables });
      expect([...archiveJsonChunks(manifest, tables)].join('')).toBe(serialized);
      const size = Buffer.byteLength(serialized, 'utf8');
      expect(archiveExceedsSize(manifest, tables, size)).toBe(false);
      expect(archiveExceedsSize(manifest, tables, size - 1)).toBe(true);
    }
  });
});
