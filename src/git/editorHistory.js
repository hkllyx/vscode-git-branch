'use strict';

const { t } = require('../i18n');
const { parseLog } = require('./parse');
const { regularMode } = require('./worktreePaths');
const { BranchError, isOid } = require('../util/format');

const FORMAT = '%H%x00%P%x00%an%x00%cI%x00%s';
const LOG = ['log', '--no-color', '--no-decorate', '--no-show-signature', '--no-notes', '--encoding=UTF-8'];
const invalidHistory = () => new BranchError(t('editor.invalidHistory'));
const literal = file => `:(literal)${file}`;
const checkedOid = oid => { if (!isOid(oid)) throw invalidHistory(); return oid; };

function parseFileLog(output, file) {
  const rows = [];
  let nextPath = file;
  const fields = output.split('\0');
  let i = 0;
  while (i < fields.length - 1) {
    if (fields[i++] !== '' || i + 5 > fields.length - 1) throw invalidHistory();
    const [row] = parseLog(`${fields.slice(i, i + 5).join('\0')}\0`);
    i += 5;
    let match;
    while (fields[i]) {
      const status = /^\n?([AMDTUXB]|[RC]\d+|M\d+)$/.exec(fields[i++])?.[1]?.[0];
      const from = fields[i++];
      const to = ['R', 'C'].includes(status) ? fields[i++] : from;
      if (!status || !from || !to) throw invalidHistory();
      if (to === nextPath) match = { status, from, to };
    }
    if (!match) continue;
    const { status, from, to } = match;
    rows.push({ ...row, oldPath: status === 'A' ? undefined : from, newPath: status === 'D' ? undefined : to });
    if (status === 'R') nextPath = from;
  }
  return rows;
}

function parseLineLog(output) {
  const fields = output.split('\0');
  if (fields.shift() !== '' || fields.length % 6) throw invalidHistory();
  const rows = [];
  for (let i = 0; i < fields.length; i += 6) {
    const [row] = parseLog(`${fields.slice(i, i + 5).join('\0')}\0`);
    const patch = fields[i + 5].trimStart();
    if (!patch.startsWith('diff --git ')) throw invalidHistory();
    rows.push({ ...row, patch });
  }
  return rows;
}

function parseBlame(output, lineCount) {
  if (!output) return [];
  const rows = [];
  let row;
  for (const line of output.split('\n')) {
    if (!row) {
      if (!line) continue;
      const header = /^([a-f0-9]+) \d+ (\d+)(?: \d+)?$/.exec(line);
      if (!header || Number(header[2]) !== rows.length + 1) throw invalidHistory();
      row = { oid: checkedOid(header[1]) };
    } else if (line.startsWith('\t')) {
      rows.push(row);
      row = undefined;
    } else if (line.startsWith('author ')) row.author = line.slice(7);
    else if (line.startsWith('author-time ')) row.date = Number(line.slice(12)) * 1000;
    else if (line.startsWith('summary ')) row.subject = line.slice(8);
  }
  if (row || rows.length !== lineCount) throw invalidHistory();
  return rows;
}

class EditorHistory {
  constructor(repo) {
    this.reads = repo.reads;
    this.client = repo.client;
  }

  async fileAt(oid, file, signal) {
    if (!file || !oid) return undefined;
    const args = ['ls-tree', '-z', '--full-tree', checkedOid(oid), '--', literal(file)];
    const output = await this.client.text(args, { signal });
    if (!output) return undefined;
    const match = /^([0-7]{6}) (\w+) ([a-f0-9]+)\t([^\0]+)\0$/.exec(output);
    if (!match || match[4] !== file) throw invalidHistory();
    if (match[2] !== 'blob' || !regularMode(match[1])) throw new BranchError(t('git.worktreeNotRegular'));
    return { mode: match[1], oid: checkedOid(match[3]), path: file };
  }

  async fileText(oid, file, signal) {
    return this.reads.blob(await this.fileAt(oid, file, signal), signal);
  }

  async fileLog(oid, file, limit, signal) {
    const output = await this.client.text([...LOG, '--follow', '--find-renames', '--name-status', '-z', '--no-ext-diff',
      '--no-textconv', `--format=tformat:%x00${FORMAT}`, `--max-count=${limit}`, checkedOid(oid), '--', literal(file)], { signal });
    return parseFileLog(output, file);
  }

  async lineLog(oid, file, { start, end }, limit, signal) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) throw invalidHistory();
    const output = await this.client.text([...LOG, '--find-renames', '--no-ext-diff', '--no-textconv',
      `--format=format:%x00${FORMAT}%x00`, `--max-count=${limit}`, '-L', `${start},${end}:${file}`, checkedOid(oid)], { signal });
    return parseLineLog(output);
  }

  async blame(oid, file, text, signal) {
    const lines = text.split('\n').length - Number(text.endsWith('\n'));
    if (!text) return [];
    const args = ['-c', 'blame.ignoreRevsFile=', 'blame', '--line-porcelain', '--encoding=UTF-8',
      ...(oid ? [checkedOid(oid)] : ['--contents', '-']), '--', file];
    return parseBlame(await this.client.text(args, { signal, input: oid ? undefined : text }), lines);
  }
}

module.exports = { EditorHistory };
