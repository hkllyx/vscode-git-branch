'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const { fixture } = require('../test-support/gitFixture');
const { EditorHistory } = require('../src/git/editorHistory');

const initial = 'first\nsecond\nthird\nfourth\nfifth\nsixth\n';

test('file history follows a rename, preserves each side path, and treats metacharacters literally', async t => {
  const repo = await (await fixture(t)).repo('file-history');
  const git = new EditorHistory(repo);
  const old = 'before [abc].txt', file = 'after [abc].txt';
  const root = await repo.commit('initial version', { [old]: initial, 'after a.txt': 'different file\n' });
  await repo.git('mv', '--', old, file);
  const rename = await repo.commit('rename');
  const other = await repo.commit('different path', { 'after a.txt': 'unrelated\n' });
  const change = await repo.commit('modify file', { [file]: initial.replace('third', 'edited') });
  const rows = await git.fileLog(change, file, 5);
  assert.deepEqual(rows.map(({ oid, oldPath, newPath }) => [oid, oldPath, newPath]), [
    [change, file, file], [rename, old, file], [root, undefined, old]
  ]);
  assert.deepEqual(rows[0].parents, [other]);
  assert.deepEqual(await git.fileLog(change, file, 1), rows.slice(0, 1));
  assert.equal(await git.fileText(root, rows[2].newPath), initial);
  assert.equal(await git.fileAt(root, file), undefined);
  assert.ok(await git.fileAt(change, file));
  const deletion = await repo.commit('delete file', { [file]: null });
  assert.deepEqual((await git.fileLog(deletion, file, 1)).map(({ oid, oldPath, newPath }) => [oid, oldPath, newPath]),
    [[deletion, file, undefined]]);
});

test('line history omits unrelated edits and produces only Git’s selected range patches', async t => {
  const repo = await (await fixture(t)).repo('line-history');
  const git = new EditorHistory(repo);
  const file = 'line history [x].txt';
  const root = await repo.commit('initial version', { [file]: initial });
  const change = await repo.commit('selected edit', { [file]: initial.replace('third', 'changed here') });
  const outside = await repo.commit('outside lines', { [file]: initial.replace('third', 'changed here').replace('sixth', 'changed elsewhere') });
  const rows = await git.lineLog(outside, file, { start: 3, end: 3 }, 5);
  assert.deepEqual(rows.map(row => row.oid), [change, root]);
  assert.match(rows[0].patch, /-third\n\+changed here/);
  assert.doesNotMatch(rows[0].patch, /changed elsewhere/);
  const [first] = await git.lineLog(outside, file, { start: 3, end: 3 }, 1);
  assert.equal(first.oid, change);
  assert.equal(first.patch.trimEnd(), rows[0].patch.trimEnd());
  await repo.git('mv', '--', file, 'renamed file.txt');
  const renamed = await repo.commit('renamed');
  assert.deepEqual((await git.lineLog(renamed, 'renamed file.txt', { start: 3, end: 3 }, 5)).map(row => row.oid), [change, root]);
});

test('blame attributes each original line and identifies local-only lines without touching the worktree', async t => {
  const repo = await (await fixture(t)).repo('blame');
  const git = new EditorHistory(repo);
  const file = '-blame [x].txt';
  const root = await repo.commit('old lines', { [file]: 'first\nsecond\nthird\n' });
  const head = await repo.commit('updated line', { [file]: 'first\nnew second\nthird\n' });
  const rows = await git.blame(head, file, await repo.read(file));
  assert.deepEqual(rows.map(row => row.oid), [root, head, root]);
  assert.equal(rows[1].subject, 'updated line');
  assert.equal(rows[1].author, 'Git Branch Test');
  const changed = await git.blame(undefined, file, 'first\nunsaved\nnew second\nthird');
  assert.deepEqual(changed.map(row => row.oid), [root, '0'.repeat(40), head, '0'.repeat(40)]);
  assert.equal(await repo.read(file), 'first\nnew second\nthird\n');
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('editor actions use the file repository, present file-only diffs and selection patches, and toggle blame', async t => {
  const setup = await fixture(t);
  const local = await setup.repo('editor');
  const unrelated = await setup.repo('other');
  const oldPath = 'old.txt', file = 'notes.txt';
  const root = await local.commit('first revision', { [oldPath]: initial });
  await local.git('tag', '-am', 'tag message', 'baseline');
  await local.git('mv', '--', oldPath, file);
  await local.commit('rename');
  const saved = initial.replace('third', 'current third');
  const head = await local.commit('change selected line', { [file]: saved });
  const uri = fsPath => ({ scheme: 'file', authority: '', fsPath, toString: () => fsPath });
  const repo = local => ({ ...local, id: local.dir, root: uri(local.dir) });
  const active = repo(unrelated);
  const owning = repo(local);
  const registry = { active, repositories: new Map([[active.id, active], [owning.id, owning]]), onChange: () => ({ dispose() {} }) };
  let text = saved;
  const doc = { uri: uri(path.join(local.dir, file)), version: 1, lineCount: 7, getText: () => text,
    lineAt: line => ({ range: { line } }) };
  const selection = { start: { line: 2, character: 0 }, end: { line: 3, character: 0 }, isEmpty: false };
  let decorations, disposed = 0, changeDocument, picks;
  const editor = { document: doc, selection, selections: [selection], setDecorations: (_key, rows) => { decorations = rows; } };
  const vscode = {
    ProgressLocation: { Window: 10 }, DecorationRangeBehavior: { ClosedClosed: 1 }, ThemeColor: class {},
    MarkdownString: class { appendText(value) { this.value = value; return this; } },
    workspace: { isTrusted: true, asRelativePath: () => file,
      onDidChangeTextDocument: callback => { changeDocument = callback; return { dispose() {} }; } },
    window: { activeTextEditor: editor, withProgress: (_, task) => task(),
      showQuickPick: items => { picks = items; return items[0]; },
      createTextEditorDecorationType: () => ({ dispose: () => { disposed++; } }),
      onDidChangeVisibleTextEditors: () => ({ dispose() {} }) }
  };
  const filename = require.resolve('../src/views/editorActions');
  const load = createRequire(filename), module = { exports: {} };
  compileFunction(readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(id => id === 'vscode' ? vscode : load(id), module);
  const { EditorActions, selectedLines } = module.exports;
  const diffs = [], patches = [];
  const actions = new EditorActions(registry, { openTextDiff: (...args) => diffs.push(args), openPatch: (...args) => patches.push(args) },
    (selected, _, options) => {
      assert.equal(selected, owning);
      assert.equal(options.tags, true);
      assert.equal(options.snapshot.allRefs.find(item => item.ref === 'refs/tags/baseline').oid, root);
      return 'refs/tags/baseline';
    });
  t.after(() => actions.dispose());
  assert.deepEqual(selectedLines(editor), { start: 3, end: 3 });
  await actions.showHistory(doc.uri, true);
  assert.equal(patches[0][1], head.slice(0, 8));
  assert.match(patches[0][2], /\+current third/);
  assert.doesNotMatch(patches[0][2], /fourth/);
  await actions.showHistory(doc.uri, false);
  assert.ok(picks.some(item => item.row.oid === root));
  assert.equal(diffs[0][2].text, initial);
  assert.equal(diffs[0][3].text, saved);
  text = `${saved}unsaved\n`;
  doc.version++;
  await actions.compare(doc.uri, false);
  assert.equal(diffs[1][2].text, saved);
  assert.equal(diffs[1][3].text, text);
  await actions.compare(doc.uri, true);
  assert.equal(diffs[2][2].text, '', 'the same path does not exist at the tag');
  assert.equal(diffs[2][3].text, text);
  await assert.rejects(actions.showHistory(doc.uri, true), /differs from HEAD/);
  await actions.toggleBlame(doc.uri);
  assert.equal(decorations.length, 7);
  assert.equal(decorations.at(-1).hoverMessage.value, 'Uncommitted');
  await actions.toggleBlame(doc.uri);
  assert.equal(disposed, 1);
  await actions.toggleBlame(doc.uri);
  changeDocument({ document: doc, contentChanges: [{}] });
  assert.equal(disposed, 2);
  assert.equal(registry.active, active);
});

test('the editor submenu contributes the five requested commands with a selection-only history entry', () => {
  const { contributes } = require('../package.json');
  const entry = contributes.menus['editor/context'].find(item => item.submenu === 'git-branch.editor');
  assert.match(entry.when, /isWorkspaceTrusted && !isInDiffEditor/);
  const menu = contributes.menus[entry.submenu];
  assert.deepEqual(menu.map(item => item.command), ['annotateFile', 'compareFileRevision', 'compareFileRef', 'showFileHistory', 'showSelectionHistory']
    .map(id => `git-branch.${id}`));
  assert.equal(menu.at(-1).when, 'editorHasSelection');
});
