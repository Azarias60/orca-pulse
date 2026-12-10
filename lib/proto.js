'use strict';

// Tiny schema-less protobuf reader. The agy conversation DB stores a few
// well-known nested messages whose field numbers are stable enough to read
// directly (see README for the paths we use).

function readVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index];
    index += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, index];
    shift += 7;
    if (shift > 49) break;
  }
  throw new Error('truncated varint');
}

function parseFields(buffer) {
  const fields = [];
  let index = 0;
  while (index < buffer.length) {
    let key;
    try {
      [key, index] = readVarint(buffer, index);
    } catch {
      break;
    }
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (field === 0) break;

    if (wire === 0) {
      let value;
      try {
        [value, index] = readVarint(buffer, index);
      } catch {
        break;
      }
      fields.push({ field, wire, value });
    } else if (wire === 1) {
      if (index + 8 > buffer.length) break;
      fields.push({ field, wire, value: buffer.subarray(index, index + 8) });
      index += 8;
    } else if (wire === 2) {
      let length;
      try {
        [length, index] = readVarint(buffer, index);
      } catch {
        break;
      }
      if (length < 0 || index + length > buffer.length) break;
      fields.push({ field, wire, value: buffer.subarray(index, index + length) });
      index += length;
    } else if (wire === 5) {
      if (index + 4 > buffer.length) break;
      fields.push({ field, wire, value: buffer.subarray(index, index + 4) });
      index += 4;
    } else {
      break;
    }
  }
  return fields;
}

function message(fields, field) {
  for (const item of fields) {
    if (item.field === field && item.wire === 2) return item.value;
  }
  return null;
}

function messages(fields, field) {
  return fields
    .filter((item) => item.field === field && item.wire === 2)
    .map((item) => item.value);
}

function varint(fields, field, fallback = 0) {
  for (const item of fields) {
    if (item.field === field && item.wire === 0) return item.value;
  }
  return fallback;
}

function string(fields, field) {
  const value = message(fields, field);
  if (!value) return '';
  try {
    return value.toString('utf8');
  } catch {
    return '';
  }
}

// protobuf.googleapis.com/google.protobuf.Timestamp
function timestampMs(buffer) {
  if (!buffer) return null;
  const fields = parseFields(buffer);
  const seconds = varint(fields, 1, NaN);
  const nanos = varint(fields, 2, 0);
  if (!Number.isFinite(seconds)) return null;
  return seconds * 1000 + nanos / 1e6;
}

module.exports = {
  readVarint,
  parseFields,
  message,
  messages,
  varint,
  string,
  timestampMs
};
