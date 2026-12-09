import { describe, expect, it } from 'vitest';
import { jsonRecordRows } from './archive-rows.js';

describe('Incremental archive row parsing', () => {
  it('matches whole-array JSON.parse for nested values, escaped quotes and Unicode', () => {
    const rows = Array.from({ length: 256 }, (_, i) => ({
      id: i,
      name: '日本😀' + String.fromCharCode(34, 92).repeat(i % 13),
      metadata: {
        values: [{ nested: '},[{"' }, null, true, [1, -2.5, 3e10]],
        controls: String.fromCharCode(0, 9, 10, 13),
      },
    }));
    for (const data of [JSON.stringify(rows), JSON.stringify(rows, null, 2), ' \r\n[]\t ']) {
      expect([...jsonRecordRows(data)]).toEqual(JSON.parse(data));
    }
  });

  it('rejects malformed envelopes, delimiters, records and strings', () => {
    for (const data of [
      '',
      '{}',
      '[null]',
      '[[]]',
      '[1]',
      '[{},]',
      '[{} {}]',
      '[{}]junk',
      '[{}',
      '[{"a":}]',
      '[{"a":[}]',
      '[{"a":"unterminated}]',
      '[{"a":"\\x"}]',
      '[{"a":1},true]',
      '[{}]\u00a0',
    ]) {
      expect(() => [...jsonRecordRows(data)], data).toThrow();
    }
  });

  it('preserves a long geometry and releases individual rows progressively', () => {
    const geometry = 'ab'.repeat(1024 * 1024);
    const data = JSON.stringify([{ geometry }, { location: null }]);
    const rows = jsonRecordRows(data);
    expect(rows.next().value).toEqual({ geometry });
    expect(rows.next().value).toEqual({ location: null });
    expect(rows.next().done).toBe(true);
  });
});
