// Minimal protobuf inspector for tests only. MVT layer=3, keys=3, values=4,
// feature tags=2. Geometry is deliberately not interpreted here.
type Field = { number: number; value: number | Uint8Array };

function fields(data: Uint8Array): Field[] {
  let offset = 0;
  const result: Field[] = [];
  function varint(): number {
    let n = 0;
    for (let multiplier = 1; offset < data.length; multiplier *= 128) {
      const byte = data[offset++];
      n += (byte & 127) * multiplier;
      if (!Number.isSafeInteger(n)) throw new Error('Unsafe varint');
      if (byte < 128) return n;
    }
    throw new Error('Truncated varint');
  }
  while (offset < data.length) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) result.push({ number, value: varint() });
    else if (wire === 2) {
      const length = varint();
      if (offset + length > data.length) throw new Error('Truncated field');
      result.push({ number, value: data.subarray(offset, offset + length) });
      offset += length;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > data.length) throw new Error('Truncated fixed field');
    } else throw new Error('Unexpected wire type ' + wire);
  }
  return result;
}

function bytes(field: Field): Uint8Array {
  if (typeof field.value === 'number') throw new Error('Expected bytes');
  return field.value;
}

function packed(data: Uint8Array): number[] {
  const result: number[] = [];
  let n = 0;
  let multiplier = 1;
  for (const byte of data) {
    n += (byte & 127) * multiplier;
    if (byte < 128) {
      result.push(n);
      n = 0;
      multiplier = 1;
    } else multiplier *= 128;
  }
  if (multiplier !== 1) throw new Error('Truncated packed value');
  return result;
}

export function mvtLayerProperties(data: Uint8Array, layerName: string) {
  const decode = new TextDecoder();
  for (const field of fields(data)) {
    if (field.number !== 3) continue;
    const layer = fields(bytes(field));
    const name = layer.find((item) => item.number === 1);
    if (!name || decode.decode(bytes(name)) !== layerName) continue;
    const keys = layer
      .filter((item) => item.number === 3)
      .map((item) => decode.decode(bytes(item)));
    const values = layer
      .filter((item) => item.number === 4)
      .map((item) => {
        const value = fields(bytes(item))[0];
        return typeof value?.value === 'number' ? String(value.value) : decode.decode(bytes(value));
      });
    return layer
      .filter((item) => item.number === 2)
      .map((item) => {
        const tags = fields(bytes(item)).find((entry) => entry.number === 2);
        const indexes = tags ? packed(bytes(tags)) : [];
        const properties: Record<string, string> = {};
        for (let i = 0; i < indexes.length; i += 2) {
          properties[keys[indexes[i]]] = values[indexes[i + 1]];
        }
        return properties;
      });
  }
  return [];
}
