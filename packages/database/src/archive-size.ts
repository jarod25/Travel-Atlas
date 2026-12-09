const chunkSize = 64 * 1024;

/** Serialize the existing v1 envelope exactly, without a full JSON.stringify allocation. */
export function* archiveJsonChunks(manifest: unknown, tables: Record<string, string>) {
  yield JSON.stringify({ manifest, tables: {} }).slice(0, -2);
  let first = true;
  for (const [name, data] of Object.entries(tables)) {
    yield (first ? '' : ',') + JSON.stringify(name) + ':"';
    first = false;
    let start = 0;
    while (start < data.length) {
      let end = Math.min(start + chunkSize, data.length);
      // A surrogate pair must stay in one chunk to retain JSON.stringify's encoding.
      const last = data.charCodeAt(end - 1);
      const next = data.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
      yield JSON.stringify(data.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
  }
  yield '}}';
}

/** Count the same UTF-8 bytes that the streaming envelope emits. */
export function archiveExceedsSize(
  manifest: unknown,
  tables: Record<string, string>,
  limit: number,
): boolean {
  let bytes = 0;
  for (const chunk of archiveJsonChunks(manifest, tables)) {
    bytes += Buffer.byteLength(chunk, 'utf8');
    if (bytes > limit) return true;
  }
  return false;
}
