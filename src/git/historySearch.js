'use strict';

const { StringDecoder } = require('node:string_decoder');
const { t } = require('../i18n');
const { parseLogRow } = require('./parse');

// Git terminates both fields and records with NUL. Decode incrementally so a
// split UTF-8 code point, split record or unreturned lookahead never moves the cursor.
async function searchHistory(client, args, { signal, input, side, text, limit, start }) {
  const decoder = new StringDecoder('utf8');
  const commits = [], fields = [];
  let carry = '', scanned = start, hasMore = false;
  const consume = chunk => {
    const parts = decoder.write(chunk).split('\0');
    const tail = parts.pop();
    for (const part of parts) {
      if (carry.length + part.length > 24 * 1024 * 1024) throw new Error(t('git.invalidLog'));
      fields.push(carry + part);
      carry = '';
      if (fields.length !== 6) continue;
      const { body, ...row } = parseLogRow(fields, side);
      fields.length = 0;
      if (row.subject.toLowerCase().includes(text) || body.toLowerCase().includes(text) ||
          row.author.toLowerCase().includes(text) || row.oid.startsWith(text)) {
        if (commits.length === limit) return (hasMore = true);
        commits.push(row);
      }
      scanned++;
    }
    carry += tail;
    if (carry.length > 24 * 1024 * 1024) throw new Error(t('git.invalidLog'));
    return false;
  };
  await client.scan([...args, `--skip=${start}`, '--'], { signal, input }, consume);
  if (!hasMore && (decoder.end() || carry || fields.length)) throw new Error(t('git.invalidLog'));
  return { commits, hasMore, scanned };
}

module.exports = { searchHistory };
