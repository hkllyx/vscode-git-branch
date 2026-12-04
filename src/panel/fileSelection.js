'use strict';

// Tokens authorize one snapshot. Match paths (and merge groups) when refreshing,
// but never carry an old token forward to the new file list.
const key = file => JSON.stringify([file.pathKey, file.parentGroup]);

function selectedFileKeys(tokens, selected) {
  return new Set([...selected].flatMap(id => tokens.has(id) ? [key(tokens.get(id))] : []));
}

function restoreFileKeys(tokens, keys) {
  return keys?.size ? [...tokens].flatMap(([id, file]) => keys.has(key(file)) ? [id] : []) : [];
}

module.exports = { selectedFileKeys, restoreFileKeys };
