'use strict';

const path = require('node:path');
const vscode = require('vscode');
const { EditorHistory } = require('../git/editorHistory');
const { safeWorktreeFile } = require('../git/worktreePaths');
const { t } = require('../i18n');
const { formatCommitTime } = require('../../media/commitTime');
const { BranchError, shortOid } = require('../util/format');

const PAGE = 120;
const MAX_HISTORY = 960;
const MAX_TEXT = 1024 * 1024;
const workingSide = file => ({ path: file });
const normalized = text => text.replaceAll('\r\n', '\n');
const noEditor = () => new BranchError(t('editor.noFile'));

function locateRepository(repositories, uri) {
  if (!['file', 'vscode-remote'].includes(uri.scheme)) return;
  let result;
  for (const repo of repositories.values()) {
    if (repo.root.scheme !== uri.scheme || repo.root.authority !== uri.authority) continue;
    const relative = path.relative(repo.root.fsPath, uri.fsPath);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) continue;
    if (!result || repo.root.fsPath.length > result.repo.root.fsPath.length) {
      result = { repo, file: relative.split(path.sep).join('/') };
    }
  }
  return result;
}

function selectedLines(editor) {
  const { start, end, isEmpty } = editor.selection;
  if (isEmpty || editor.selections.length !== 1) throw new BranchError(t('editor.selectLines'));
  return { start: start.line + 1, end: end.line + Number(end.character > 0) };
}

class EditorActions {
  constructor(registry, documents, pickRef) {
    this.registry = registry;
    this.documents = documents;
    this.pickRef = pickRef;
  }

  target(uri) {
    const editor = vscode.window.activeTextEditor;
    const doc = editor?.document;
    if (!doc || doc.isUntitled || (uri && doc.uri.toString() !== uri.toString())) throw noEditor();
    const found = locateRepository(this.registry.repositories, doc.uri);
    if (!found) throw noEditor();
    const { repo, file } = found;
    const guard = () => {
      if (doc.isClosed || locateRepository(this.registry.repositories, doc.uri)?.repo !== repo || !vscode.workspace.isTrusted) {
        throw new BranchError(t('editor.fileChanged'));
      }
    };
    guard();
    return { editor, doc, repo, file, guard, git: new EditorHistory(repo) };
  }

  async currentHead(target) {
    await safeWorktreeFile(target.repo.root.fsPath, Buffer.from(target.file).toString('base64'));
    const head = await target.repo.reads.head();
    target.guard();
    if (!head.oid) throw new BranchError(t('editor.noCommits'));
    return head;
  }

  editorText(doc) {
    const text = doc.getText();
    if (Buffer.byteLength(text) > MAX_TEXT) throw new BranchError(t('git.blobTooLarge'));
    if (text.includes('\0')) throw new BranchError(t('git.blobNotText'));
    return text;
  }

  async compare(uri, byRef) {
    const target = this.target(uri);
    const { repo, doc, file, git, guard } = target;
    const head = await this.currentHead(target);
    let oid, name, otherPath;
    if (byRef) {
      const allRefs = await repo.reads.refs({ tags: true });
      guard();
      const ref = await this.pickRef(repo, t('command.compareFileRef'), { snapshot: { head, allRefs }, guard, tags: true });
      const chosen = allRefs.find(item => item.ref === ref);
      if (!chosen) return;
      ({ oid, name } = chosen);
      otherPath = file;
    } else {
      const row = await this.pickCommit(target, head.oid, t('command.compareFileRevision'), { revisionsOnly: true });
      if (!row) return;
      oid = row.oid;
      name = shortOid(oid);
      otherPath = row.newPath;
    }
    const before = await git.fileAt(oid, otherPath);
    if (!before && !byRef) throw new BranchError(t('history.noRepositoryVersion'));
    const text = await repo.reads.blob(before);
    guard();
    await this.documents.openTextDiff(file, t('editor.compareCaption', { name }), { side: before, text },
      { side: workingSide(file), text: this.editorText(doc) });
  }

  async showHistory(uri, selection) {
    const target = this.target(uri);
    const { editor, doc, repo, file, git, guard } = target;
    const range = selection ? selectedLines(editor) : undefined;
    const version = doc.version;
    const head = await this.currentHead(target);
    if (range) {
      const side = await git.fileAt(head.oid, file);
      if (!side) throw new BranchError(t('editor.noFileAtHead'));
      if (normalized(await repo.reads.blob(side)) !== normalized(this.editorText(doc)) || doc.version !== version) {
        throw new BranchError(t('editor.selectionChanged'));
      }
    }
    const row = await this.pickCommit(target, head.oid, t(selection ? 'command.showSelectionHistory' : 'command.showFileHistory'), { range });
    if (!row) return;
    if (range) {
      guard();
      await this.documents.openPatch(file, shortOid(row.oid), row.patch);
      return;
    }
    const [before, after] = await Promise.all([git.fileAt(row.parents[0], row.oldPath), git.fileAt(row.oid, row.newPath)]);
    const [left, right] = await Promise.all([repo.reads.blob(before), repo.reads.blob(after)]);
    guard();
    await this.documents.openTextDiff(row.newPath || row.oldPath, shortOid(row.oid), { side: before, text: left }, { side: after, text: right });
  }

  async pickCommit({ doc, file, git, guard }, oid, title, { range, revisionsOnly } = {}) {
    const label = `${title} · ${vscode.workspace.asRelativePath(doc.uri)}${range ? `:${range.start}–${range.end}` : ''}`;
    for (let limit = PAGE; ; limit = Math.min(MAX_HISTORY, limit * 2)) {
      const rows = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, () =>
        range ? git.lineLog(oid, file, range, limit + 1) : git.fileLog(oid, file, limit + 1));
      guard();
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).filter(row => !revisionsOnly || row.newPath).map(row => ({
        row, label: row.subject || t('editor.untitledCommit'),
        description: `${row.author}  ·  ${shortOid(row.oid)}  ·  ${formatCommitTime(row.date).precise}`
      }));
      if (hasMore && limit < MAX_HISTORY) items.push({ label: t('editor.loadMore') });
      if (!items.length) {
        void vscode.window.showInformationMessage(t('editor.noHistory'));
        return;
      }
      const choice = await vscode.window.showQuickPick(items, { title: label,
        matchOnDescription: true, placeHolder: t(hasMore && limit === MAX_HISTORY ? 'editor.historyLimited' : 'editor.pickCommit') });
      guard();
      if (!choice || choice.row) return choice?.row;
    }
  }
}

module.exports = { EditorActions, locateRepository, selectedLines };
