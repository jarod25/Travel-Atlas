const chunkSize = 64 * 1024;

/** Count the UTF-8 JSON envelope without materializing a second full archive string. */
export function archiveExceedsSize(
  manifest: unknown,
  tables: Record<string, string>,
  limit: number,
): boolean {
  let bytes = Buffer.byteLength(JSON.stringify({ manifest, tables: {} }), 'utf8');
  let first = true;
  for (const [name, data] of Object.entries(tables)) {
    bytes += Buffer.byteLength(JSON.stringify(name), 'utf8') + 3 + (first ? 0 : 1);
    first = false;
    if (bytes > limit) return true;
    let start = 0;
    while (start < data.length) {
      let end = Math.min(start + chunkSize, data.length);
      // A surrogate pair must stay in one chunk to retain JSON.stringify's encoding.
      const last = data.charCodeAt(end - 1);
      const next = data.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
      bytes += Buffer.byteLength(JSON.stringify(data.slice(start, end)), 'utf8') - 2;
      if (bytes > limit) return true;
      start = end;
    }
  }
  return bytes > limit;
}
