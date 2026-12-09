/** Iterate one complete JSON object at a time; JSON.parse validates each row. */
export function* jsonRecordRows(data: string): Generator<Record<string, unknown>> {
  let index = 0;
  function skipWhitespace() {
    while (index < data.length) {
      const code = data.charCodeAt(index);
      if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
      index++;
    }
  }

  function invalid(): never {
    throw new SyntaxError('Expected a JSON array of records');
  }

  skipWhitespace();
  if (data[index++] !== '[') invalid();
  skipWhitespace();
  if (data[index] === ']') {
    index++;
  } else {
    while (true) {
      skipWhitespace();
      if (data[index] !== '{') invalid();
      const start = index++;
      let depth = 1;
      while (index < data.length && depth > 0) {
        const code = data.charCodeAt(index++);
        if (code === 34) {
          // Skip quoted content without scanning long EWKB strings in JavaScript.
          // A quote is escaped exactly when preceded by an odd run of backslashes.
          let quote = data.indexOf('"', index);
          while (quote >= 0) {
            let backslashes = 0;
            for (let i = quote - 1; i >= index && data.charCodeAt(i) === 92; i--) backslashes++;
            if (backslashes % 2 === 0) break;
            quote = data.indexOf('"', quote + 1);
          }
          if (quote < 0) invalid();
          index = quote + 1;
        } else if (code === 123) depth++;
        else if (code === 125) depth--;
      }
      if (depth !== 0) invalid();
      const row: unknown = JSON.parse(data.slice(start, index));
      if (row === null || typeof row !== 'object' || Array.isArray(row)) invalid();
      yield row as Record<string, unknown>;
      skipWhitespace();
      const separator = data[index++];
      if (separator === ']') break;
      if (separator !== ',') invalid();
    }
  }
  skipWhitespace();
  if (index !== data.length) invalid();
}
