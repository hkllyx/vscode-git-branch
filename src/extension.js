'use strict';

const path = require('node:path');
const vscode = require('vscode');
const { configureLocale, t } = require('./i18n');
const { RepoRegistry } = require('./model/repoModel');
const { BranchesProvider } = require('./views/branchesProvider');
const { BranchActivation } = require('./views/branchActivation');
const { EditorActions } = require('./views/editorActions');
const { refSections, sectionRefs, refAppearance } = require('./views/refPresentation');
const { GraphController } = require('./panel/graphController');
const { HistoryDocuments, SCHEME } = require('./panel/historyDocuments');
const { HEADS } = require('./git/refs');
const { pathsOverlap } = require('./git/updateChanges');
const { RESET_MODES } = require('./git/historyActions');
const { SelectedChanges } = require('./git/selectedChanges');
const { ALL, WORKTREE, resolveComparisonEndpoint } = require('./panel/historyState');
const { BranchError, errorText, shortOid } = require('./util/format');

function activate(context) {
  configureLocale(vscode.env.language);
  const registry = new RepoRegistry(context);
  const branches = new BranchesProvider(registry);
  const tree = vscode.window.createTreeView('git-branch.branches', { treeDataProvider: branches });
  const branchActivation = new BranchActivation();
  const documents = new HistoryDocuments();
  const ui = new WorkbenchActions(registry);
  const editorActions = new EditorActions(registry, documents, (...args) => ui.pickRef(...args));
  const history = new GraphController(context, registry, documents, ui);
  ui.history = history;
  let activeRepo = registry.active;
  let hasMultipleRepositories;
  const updateRepositoryPresentation = () => {
    const multiple = registry.repositories.size > 1;
    tree.description = multiple ? registry.active?.name : undefined;
    if (hasMultipleRepositories !== multiple) {
      hasMultipleRepositories = multiple;
      void vscode.commands.executeCommand('setContext', 'git-branch.hasMultipleRepositories', multiple);
    }
  };
  context.subscriptions.push(registry, branches, tree, history, documents,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, documents),
    vscode.window.registerWebviewViewProvider('git-branch.log', history, { webviewOptions: { retainContextWhenHidden: true } }),
    tree.onDidChangeSelection(({ selection }) => branchActivation.selectionChanged(selection[0])),
    tree.onDidChangeVisibility(() => branchActivation.reset()),
    registry.onChange(() => {
      if (activeRepo !== registry.active) branchActivation.reset();
      activeRepo = registry.active;
      updateRepositoryPresentation();
      branches.refresh();
    }));
  updateRepositoryPresentation();
  void vscode.commands.executeCommand('setContext', 'git-branch.tagsVisible', registry.showTags);
  const register = (id, action) => context.subscriptions.push(vscode.commands.registerCommand(`git-branch.${id}`, async node => {
    try { return await action(node); }
    catch (error) { await ui.report(error, registry.active); }
  }));
  register('refresh', () => registry.refresh());
  register('selectRepository', () => ui.chooseRepository());
  register('showTags', () => ui.setTags(true));
  register('hideTags', () => ui.setTags(false));
  register('openLog', () => history.show());
  register('activateRef', node => {
    const nativeDoubleClick = vscode.workspace.getConfiguration('workbench.list').get('openMode') === 'doubleClick';
    if (branchActivation.activate(node, nativeDoubleClick)) return ui.openHistory(node);
  });
  register('openHistory', node => { branchActivation.reset(); return ui.openHistory(node); });
  register('createFrom', node => node && ui.create(node));
  register('checkout', node => ui.checkout(node));
  register('checkoutRemote', node => ui.checkout(node));
  register('checkoutUpdate', node => ui.checkoutUpdate(node));
  register('pull', node => ui.update(node));
  register('push', node => ui.push(node));
  register('compare', () => ui.chooseComparison());
  register('compareWith', node => ui.compareWith(node));
  register('mergeIntoCurrent', node => ui.integrate(node, 'merge', false));
  register('rebaseCurrent', node => ui.integrate(node, 'rebase', false));
  register('pullMerge', node => ui.integrate(node, 'merge', true));
  register('pullRebase', node => ui.integrate(node, 'rebase', true));
  register('newWorktree', node => ui.newWorktree(node));
  register('copyBranchName', node => ui.copyBranchName(node ?? tree.selection[0], Boolean(node)));
  register('renameBranch', node => {
    const selected = node ?? tree.selection[0];
    if (selected?.ref?.startsWith(HEADS)) return ui.renameBranch(selected);
  });
  register('deleteBranch', node => {
    if (node) return ui.deleteBranch(node);
    const [selected] = tree.selection;
    if (selected?.contextValue === 'gb-local' || selected?.contextValue === 'gb-remote') return ui.deleteBranch(selected);
  });
  register('copyRevision', context => history.commitCommand('copyRevision', context));
  register('cherryPick', context => history.commitCommand('cherryPick', context));
  register('checkoutRevision', context => history.commitCommand('checkoutRevision', context));
  register('compareLocal', context => history.commitCommand('compareLocal', context));
  register('reset', context => history.commitCommand('reset', context));
  register('revert', context => history.commitCommand('revert', context));
  register('undo', context => history.commitCommand('undo', context));
  register('editMessage', context => history.commitCommand('editMessage', context));
  register('squash', context => history.commitCommand('squash', context));
  register('drop', context => history.commitCommand('drop', context));
  register('newBranch', context => history.commitCommand('newBranch', context));
  register('commitWorktree', context => history.worktreeCommand('commit', context));
  register('rollbackWorktree', context => history.worktreeCommand('rollback', context));
  register('stashWorktree', context => history.worktreeCommand('stash', context));
  register('newTag', context => history.commitCommand('newTag', context));
  register('showDiff', context => history.fileCommand('showDiff', context));
  register('editSource', context => history.fileCommand('editSource', context));
  register('openRepositoryVersion', context => history.fileCommand('openRepositoryVersion', context));
  register('applyFiles', context => history.fileCommand('applyFiles', context));
  const connection = vscode.workspace.isTrusted ? registry.connect() : Promise.resolve(registry.unavailable(t('repo.untrusted')));
  const inEditor = action => async uri => { await connection; return action(uri); };
  register('compareFileRevision', inEditor(uri => editorActions.compare(uri, false)));
  register('compareFileRef', inEditor(uri => editorActions.compare(uri, true)));
  register('showFileHistory', inEditor(uri => editorActions.showHistory(uri, false)));
  register('showSelectionHistory', inEditor(uri => editorActions.showHistory(uri, true)));
}

class WorkbenchActions {
  constructor(registry) { this.registry = registry; }

  async report(error, repo) {
    const notify = error.warning ? vscode.window.showWarningMessage : vscode.window.showErrorMessage;
    const action = error.terminal && repo ? [t('repo.openTerminal')] : [];
    if (await notify(`Git Branch: ${errorText(error)}`, ...action) === action[0] && action.length) {
      vscode.window.createTerminal({ name: `Git · ${repo.name}`, cwd: repo.root }).show();
    }
  }

  async chooseRepository() {
    const items = this.registry.choices();
    if (!items.length) throw new BranchError(this.registry.noRepositoryMessage);
    const selected = await vscode.window.showQuickPick(items, { title: t('repo.pickGit'), matchOnDetail: true });
    if (selected) await this.registry.select(selected.id);
    return selected ? this.registry.active : undefined;
  }

  async repo(node) {
    let repo = this.registry.active;
    if (node) {
      if (!repo || node.repoId !== repo.id || typeof node.ref !== 'string') throw new BranchError(t('repo.refNotActive'));
    } else if (!repo && this.registry.repositories.size > 1) {
      repo = await this.chooseRepository();
      if (!repo) return undefined;
    }
    if (!repo) throw new BranchError(this.registry.noRepositoryMessage);
    if (!repo.snapshot || repo.error) await this.registry.refresh(repo);
    this.assertActive(repo);
    return repo;
  }

  assertActive(repo) {
    if (this.registry.active !== repo) throw new BranchError(t('repo.switchSelect'));
    if (repo.error) throw new BranchError(t('repo.readError', { detail: repo.error }), { warning: false });
    if (!repo.snapshot || !repo.actions) throw new BranchError(t('repo.notReady'));
  }

  async setTags(show) {
    const update = this.registry.setTags(show);
    this.tagUpdate = update;
    try { await update; }
    finally { if (this.tagUpdate === update) this.tagUpdate = undefined; }
    await vscode.commands.executeCommand('setContext', 'git-branch.tagsVisible', this.registry.showTags);
  }

  async pickRef(repo, title, { localOnly = false, exclude, range, current, side, signal,
    snapshot = repo.snapshot, tags = Boolean(range && this.registry.showTags), guard = () => this.assertActive(repo) } = {}) {
    if (signal?.aborted) return;
    guard();
    const { head } = snapshot;
    const items = [];
    const badge = endpoint => t(endpoint === 'left' ? 'history.baseBadge' : 'history.targetBadge');
    const description = (ref, oid) => side ? (ref === current ? badge(side)
      : ref === exclude ? badge(side === 'left' ? 'right' : 'left') : undefined) : range ? undefined : shortOid(oid);
    if (range) {
      if (head.oid) items.push({ ref: 'HEAD', label: 'HEAD' });
      items.push({ ref: ALL, label: t('history.allBranches'), description: t('history.allBranchesDescription') });
    }
    if (side && head.oid) {
      items.push({ ref: WORKTREE, label: t('history.workingTree'), description: description(WORKTREE), iconPath: new vscode.ThemeIcon('folder') });
      if (current === 'HEAD' || exclude === 'HEAD') items.push({ ref: 'HEAD', label: 'HEAD', description: description('HEAD') });
    }
    for (const { kind, label } of refSections({ remotes: !localOnly, tags })) {
      const refs = sectionRefs(snapshot, kind).filter(item => item.oid && (side || item.ref !== exclude));
      if (!refs.length) continue;
      items.push({ label, kind: vscode.QuickPickItemKind.Separator });
      items.push(...refs.map(item => ({
        ref: item.ref, label: item.name, description: description(item.ref, item.oid),
        iconPath: new vscode.ThemeIcon(refAppearance(item, head).icon)
      })));
    }
    const available = item => item.ref && item.ref !== exclude;
    const preferred = range === 'HEAD' ? head.ref || 'HEAD' : range || current || head.ref;
    const active = items.find(item => available(item) && item.ref === preferred) ??
      items.find(item => available(item) && item.ref !== WORKTREE) ?? items.find(available);
    if (!active) throw new BranchError(t('branch.noAvailable'));
    const picker = vscode.window.createQuickPick();
    const cancel = () => picker.hide();
    const ref = await new Promise(resolve => {
      picker.title = title;
      picker.matchOnDescription = true;
      picker.items = items;
      picker.activeItems = [active];
      let accepted;
      picker.onDidAccept(() => {
        const candidate = picker.selectedItems[0]?.ref;
        if (!candidate || candidate === exclude) return;
        accepted = candidate;
        picker.hide();
      });
      picker.onDidHide(() => resolve(accepted));
      signal?.addEventListener('abort', cancel, { once: true });
      picker.show();
    }).finally(() => {
      signal?.removeEventListener('abort', cancel);
      picker.dispose();
    });
    if (signal?.aborted) return;
    if (ref) guard();
    return ref;
  }

  pickComparisonRef(repo, side, { title, ...options } = {}) {
    return this.pickRef(repo, title ?? t(side === 'left' ? 'action.comparePickBase' : 'action.comparePickTarget'), { ...options, side });
  }

  async openHistory(node) {
    const repo = await this.repo(node);
    if (!repo || !node) return;
    await this.applyRange(repo, node.ref);
  }

  async applyRange(repo, ref, show = true) {
    this.assertActive(repo);
    if (ref !== ALL && ref !== 'HEAD') {
      const record = repo.snapshot.byRef.get(ref);
      if (!record?.oid || (record.kind === 'tag' && !this.registry.showTags)) throw new BranchError(t('branch.unavailableRef'));
    }
    this.history.setRange(repo, ref);
    if (show) await this.history.show();
  }

  async chooseRange() {
    // A range opened during Show Tags should use the new tag snapshot, not the old one.
    if (this.tagUpdate) await this.tagUpdate;
    const repo = await this.repo();
    if (!repo) return;
    const ref = await this.pickRef(repo, t('history.pickRange'), { range: this.history.range });
    if (ref) await this.applyRange(repo, ref, false);
  }

  checkEditors(repo, affected) {
    this.assertActive(repo);
    if (affected?.length === 0) return;
    const dirty = vscode.workspace.textDocuments.some(doc => {
      if (!doc.isDirty || doc.isUntitled || doc.uri.scheme !== repo.root.scheme || doc.uri.authority !== repo.root.authority) return false;
      const relative = path.relative(repo.root.fsPath, doc.uri.fsPath);
      const contained = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      // The editor URI can retain a different spelling on a case-insensitive filesystem.
      return contained && (!affected || pathsOverlap([relative.split(path.sep).join('/')], affected, true));
    });
    if (dirty) throw new BranchError(t('repo.unsavedEditors'));
  }

  async askName(repo, title, value, validate) {
    this.assertActive(repo);
    const input = vscode.window.createInputBox();
    input.title = title;
    input.prompt = repo.name;
    input.value = value ?? '';
    if (value !== undefined) input.valueSelection = [value.length, value.length];
    input.ignoreFocusOut = true;
    const name = await new Promise(resolve => {
      let timer, revision = 0, accepted;
      const check = async accept => {
        const text = input.value;
        const checking = ++revision;
        let error;
        try {
          this.assertActive(repo);
          if (!text) throw new BranchError(t('branch.nameEmpty'));
          await validate(text);
          this.assertActive(repo);
        } catch (failure) {
          error = { message: errorText(failure), severity: vscode.InputBoxValidationSeverity.Error };
        }
        if (checking !== revision || text !== input.value) return;
        input.validationMessage = error;
        if (accept && !error) {
          accepted = text;
          input.hide();
        }
      };
      input.onDidChangeValue(() => {
        ++revision;
        clearTimeout(timer);
        input.validationMessage = undefined;
        timer = setTimeout(() => { void check(false); }, 120);
      });
      input.onDidAccept(() => {
        clearTimeout(timer);
        void check(true);
      });
      input.onDidHide(() => {
        ++revision;
        clearTimeout(timer);
        resolve(accepted);
      });
      input.show();
      // Paint a conflict for a prefilled name, even if the user has not typed yet.
      if (input.value) void check(false);
    }).finally(() => input.dispose());
    if (name !== undefined) this.assertActive(repo);
    return name;
  }

  async confirm(repo, title, lines, action) {
    this.assertActive(repo);
    return await vscode.window.showWarningMessage(title, {
      modal: true, detail: [t('repo.confirmLabel', { name: repo.name, path: repo.root.fsPath }), ...lines].join('\n')
    }, action) === action;
  }

  async run(repo, title, task, { notify = true } = {}) {
    try {
      this.assertActive(repo);
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false },
        () => this.registry.write(repo, task));
      if (result.warning) { if (!result.merge) void vscode.window.showWarningMessage(result.message); }
      else if (notify) void vscode.window.showInformationMessage(result.message);
      return result;
    } catch (error) { await this.report(error, repo); }
  }

  async create(node) {
    const repo = await this.repo(node);
    if (!repo) return;
    const actions = repo.actions;
    const tip = await actions.named(node.ref);
    const source = { name: tip.name, oid: shortOid(tip.oid) };
    const name = await this.askName(repo, t('action.createName', source), tip.name, value => actions.assertFree(value));
    if (!name) return;
    const result = await this.run(repo, t('action.creating', { name }), git => git.create({ name, tip }), { notify: false });
    if (result && !result.warning) await this.offerCheckout(repo, name, tip.oid);
  }

  async offerCheckout(repo, name, oid) {
    const checkout = t('action.checkoutButton');
    if (await vscode.window.showInformationMessage(t('action.checkoutCreated', { name, repo: repo.name }), checkout) !== checkout) return;
    this.assertActive(repo);
    const plan = await repo.actions.prepareCheckout(HEADS + name);
    if (!plan.already && plan.tip.oid !== oid) throw new BranchError(t('git.changed', { what: t('git.changedBranchTip') }));
    await this.runCheckout(repo, plan);
  }

  async runCheckout(repo, plan) {
    if (plan.already) { void vscode.window.showInformationMessage(t('action.alreadyCheckedOut', { name: plan.name })); return; }
    await this.run(repo, t('action.checkingOut', { name: plan.name }), git => git.checkout(plan, affected => this.checkEditors(repo, affected)));
  }

  async checkout(node) {
    const repo = await this.repo(node);
    if (!repo) return;
    const ref = node?.ref || await this.pickRef(repo, t('action.checkoutPick'));
    if (!ref) return;
    this.assertActive(repo);
    const actions = repo.actions;
    const plan = ref.startsWith('refs/remotes/') ? await actions.prepareRemoteCheckout(ref) : await actions.prepareCheckout(ref);
    await this.runCheckout(repo, plan);
  }

  async copyBranchName(node, notify) {
    if (!node || !/^refs\/(heads|remotes|tags)\//.test(node.ref)) return;
    const repo = await this.repo(node);
    const name = repo.snapshot.byRef.get(node.ref)?.name;
    if (!name) return;
    await vscode.env.clipboard.writeText(name);
    if (notify) void vscode.window.showInformationMessage(t('action.branchCopied', { name }));
  }

  async renameBranch(node) {
    if (!node) return;
    const repo = await this.repo(node);
    const actions = repo.actions;
    const tip = await actions.branchToManage(node.ref, { rename: true });
    const name = await this.askName(repo, t('action.renameName', { name: tip.name }), tip.name, async value => {
      if (value !== tip.name) await actions.assertFree(value);
    });
    if (!name || name === tip.name) return;
    await this.run(repo, t('action.renaming', { name: tip.name }), git => git.renameBranch(tip, name));
  }

  async deleteBranch(node) {
    if (!node) return;
    const repo = await this.repo(node);
    if (node.ref.startsWith('refs/remotes/')) {
      const plan = await repo.actions.prepareRemoteDelete(node.ref);
      if (await this.confirm(repo, t('action.deleteRemoteConfirm'), [
        t('action.deleteRemoteLabel', { remote: plan.upstream.remote, ref: plan.upstream.source, oid: shortOid(plan.tip.oid) }),
        t('action.deleteRemotePolicy')
      ], t('action.deleteButton'))) await this.run(repo, t('action.deleting', { name: plan.tip.name }), git => git.deleteRemote(plan));
      return;
    }
    const tip = await repo.actions.branchToManage(node.ref);
    if (await this.confirm(repo, t('action.deleteConfirm'), [
      t('action.branchLabel', { name: tip.name, oid: shortOid(tip.oid) }), t('action.deleteMergedOnly')
    ], t('action.deleteButton'))) await this.run(repo, t('action.deleting', { name: tip.name }), git => git.deleteBranch(tip));
  }

  confirmStash(repo, name) {
    return this.confirm(repo, t('action.updateStashConfirm'), [
      t('action.updateStashBranch', { name }), t('action.pullPolicy')
    ], t('action.updateStashButton'));
  }

  async update(node) {
    const repo = await this.repo(node);
    if (!repo) return;
    const plan = await repo.actions.prepareUpdate(node?.ref);
    await this.run(repo, t('action.pulling', { name: plan.tip.name }),
      git => git.update(plan, affected => this.checkEditors(repo, affected), () => this.confirmStash(repo, plan.tip.name)));
  }

  async checkoutUpdate(node) {
    if (!node) return;
    const repo = await this.repo(node);
    const plan = await repo.actions.prepareCheckoutUpdate(node.ref);
    const { tip } = plan.update;
    await this.run(repo, t('action.pulling', { name: tip.name }),
      git => git.checkoutAndUpdate(plan, affected => this.checkEditors(repo, affected), () => this.confirmStash(repo, tip.name)));
  }

  async integrate(node, mode, fetch) {
    if (!node) return;
    const repo = await this.repo(node);
    const plan = await repo.actions.prepareIntegration(node.ref, mode, fetch);
    const rebase = mode === 'rebase';
    const title = fetch ? t(rebase ? 'command.pullRebase' : 'command.pullMerge') : t(rebase ? 'command.rebaseCurrent' : 'command.mergeIntoCurrent');
    const result = await this.run(repo, `${title}…`, git => git.integrate(plan, affected => this.checkEditors(repo, affected), oid => this.confirm(repo, title, [
      t('action.integrationCurrentLabel', { name: plan.current.name, oid: shortOid(plan.current.oid) }),
      t('action.integrationSource', { name: plan.tip.name, oid: shortOid(oid) }), t('action.rebaseRewrite')
    ], t('action.rebaseButton'))));
    if (result?.merge) await this.resolveMerge(repo, result);
  }

  async resolveMerge(repo, result) {
    const resolve = t('action.mergeResolve');
    const abort = t('action.mergeAbort');
    const answer = await vscode.window.showWarningMessage(t('action.mergeConflict'), {
      modal: true, detail: [t('repo.confirmLabel', { name: repo.name, path: repo.root.fsPath }), result.message].join('\n')
    }, resolve, abort);
    if (answer === resolve) await vscode.commands.executeCommand('workbench.view.scm');
    if (answer === abort) await this.run(repo, abort, git => git.abortMerge(result.merge, () => this.checkEditors(repo)));
  }

  async newWorktree(node) {
    if (!node) return;
    const repo = await this.repo(node);
    const actions = repo.actions;
    const plan = await actions.prepareWorktree(node.ref);
    const { tip } = plan;
    const name = plan.newBranch ? await this.askName(repo, t('action.worktreeBranch', { source: tip.name }),
      plan.suggestedName, value => actions.assertFree(value)) : tip.name;
    if (!name) return;
    const root = repo.root.fsPath;
    const suggestedPath = path.resolve(root, '..', `${path.basename(root)}-${name.replaceAll('/', '-')}`);
    const value = await this.askName(repo, t('action.worktreePath', { name }), suggestedPath, value => actions.worktreePath(value));
    if (!value) return;
    const target = await actions.worktreePath(value);
    await this.run(repo, t('action.worktreeCreating'), git => git.createWorktree(plan, target, name));
  }

  async push(node) {
    const repo = await this.repo(node);
    if (!repo) return;
    const ref = node?.ref || await this.pickRef(repo, t('action.pushPick'), { localOnly: true });
    if (!ref) return;
    const actions = repo.actions;
    const tip = await actions.pushSource(ref);
    const remotes = await actions.remotes();
    if (!remotes.length) throw new BranchError(t('action.pushRemoteRequired'));
    const preset = actions.preferredPush(tip);
    const ordered = [...new Set([...(remotes.includes(preset?.remote) ? [preset.remote] : []), ...remotes])];
    const choice = await vscode.window.showQuickPick(ordered.map(label => ({ label, description: label === preset?.remote ? t('action.pushConfiguredUpstream') : undefined })), {
      title: t('action.pushPickRemote', { name: tip.name })
    });
    if (!choice) return;
    const remote = choice.label;
    const name = await this.askName(repo, t('action.pushTargetFrom', { remote, source: tip.name }), remote === preset?.remote ? preset.name : tip.name, value => actions.validateName(value));
    if (!name) return;
    let set = false;
    if (!preset || remote !== preset.remote || name !== preset.name) {
      const canTrack = await actions.pushTracking(remote, HEADS + name);
      if (canTrack) {
        const mode = await vscode.window.showQuickPick([
          { label: t('action.pushOnly'), setUpstream: false }, { label: t('action.pushAndTrack'), setUpstream: true }
        ], { title: t('action.pushModeTitle', { remote, name }) });
        if (!mode) return;
        set = mode.setUpstream;
      }
    }
    const plan = await actions.preparePush(tip, remote, name, set);
    await this.run(repo, t('action.pushing', { name: tip.name }), git => git.push(plan));
  }

  async historyCommit(kind, repo, head, rows, guard) {
    const oids = rows.map(row => row.oid);
    const [oid] = oids;
    const revision = shortOid(oid);
    const history = repo.actions.history;
    guard();
    if (kind === 'copyRevision') {
      await vscode.env.clipboard.writeText(oids.join('\n'));
      return;
    }
    if (kind === 'compareLocal') {
      await history.assertCommit(oid);
      guard();
      await this.history.compareWorktree(repo, { name: revision, oid }, guard);
      return;
    }
    if (kind === 'newBranch' || kind === 'newTag') {
      const branch = kind === 'newBranch';
      const name = await this.askName(repo, t(branch ? 'action.historyBranchName' : 'action.historyTagName', { oid: revision }), undefined,
        value => branch ? repo.actions.assertFree(value) : history.assertTagName(value));
      if (!name) return;
      guard();
      const title = branch ? t('action.creating', { name }) : t('action.historyCreatingTag', { name });
      const result = await this.run(repo, title, git => git.history.newRef(branch ? 'branch' : 'tag', oid, name, guard), { notify: !branch });
      if (branch && result && !result.warning) await this.offerCheckout(repo, name, oid);
      return;
    }

    this.checkEditors(repo);
    const plan = await history.prepare(kind, kind === 'cherryPick' ? oids.reverse() : oids, head);
    guard();
    let mode, message;
    if (kind === 'reset') {
      const labels = [t('action.historyResetSoft'), t('action.historyResetMixed'), t('action.historyResetKeep'), t('action.historyResetHard')];
      const details = [t('action.historyResetSoftDetail'), t('action.historyResetMixedDetail'), t('action.historyResetKeepDetail'), t('action.historyResetHardDetail')];
      const selected = await vscode.window.showQuickPick(RESET_MODES.map((option, i) => ({ mode: option, label: labels[i], detail: details[i] })), {
        ignoreFocusOut: true, title: t('action.historyResetTitle', { repo: repo.name, branch: plan.branch.name, from: shortOid(head.oid), to: revision }),
        placeHolder: t('action.historyResetChoose')
      });
      if (!selected) return;
      mode = selected.mode;
    } else if (kind === 'editMessage') {
      message = await this.history.askCommitMessage(repo, head, oid, plan.commit.message);
      if (message === undefined || message === plan.commit.message) return;
    } else if (['undo', 'squash', 'drop'].includes(kind)) {
      const label = { undo: t('action.historyUndo'), squash: t('action.historySquash'), drop: t('action.historyDrop') }[kind];
      const policy = { undo: t('action.historyUndoPolicy'), squash: t('action.historySquashPolicy'), drop: t('action.historyDropPolicy') }[kind];
      if (!await this.confirm(repo, label, [t('history.editContext', { repo: repo.name, branch: plan.branch.name, oid: revision }), policy], label)) return;
    }
    guard();
    const result = await this.run(repo, t('action.historyRunning'), git => git.history.execute(plan, { mode, message, check: () => {
      guard();
      this.checkEditors(repo);
    } }));
    const input = repo.repository.inputBox;
    if (result?.draft && input?.value === '') input.value = result.draft;
  }

  async localChanges(kind, repo, head, guard) {
    guard();
    this.checkEditors(repo);
    const actions = repo.actions.worktree;
    const choices = await actions.choices(head);
    guard();
    if (!choices.files.length) throw new BranchError(t('git.worktreeSelectionEmpty'));
    const title = { commit: t('command.commitWorktree'), rollback: t('command.rollbackWorktree'), stash: t('command.stashWorktree') }[kind];
    const items = choices.files.map(change => ({ change, label: change.rename ? `${change.source} → ${change.file}` : change.file,
      description: change.untracked ? t('action.worktreeUntracked') : change.xy[0] === '.' ? t('action.worktreeUnstaged')
        : change.xy[1] === '.' ? t('action.worktreeStaged') : t('action.worktreeMixed') }));
    const pick = await vscode.window.showQuickPick(items, { canPickMany: true, ignoreFocusOut: true,
      title: `${title} · ${repo.name} · ${choices.branch.name}`, placeHolder: t('action.worktreePickFiles') });
    if (!pick?.length) return;
    guard();
    const plan = await actions.plan(kind, choices, pick.map(item => item.change));
    guard();
    let message, amend = false;
    if (kind === 'commit') {
      const existing = await actions.amendable(plan);
      guard();
      if (existing) {
        const mode = await vscode.window.showQuickPick([
          { label: t('history.worktreeCommitButton'), amend: false },
          { label: t('history.worktreeAmendButton'), description: shortOid(plan.base), amend: true }
        ], { title, ignoreFocusOut: true });
        if (!mode) return;
        amend = mode.amend;
      }
      guard();
      message = await this.history.askCommitMessage(repo, head, plan.base, amend ? existing.message : '', amend ? 'amend' : 'commit');
      if (message === undefined) return;
    } else if (kind === 'rollback') {
      const shown = plan.paths.slice(0, 8).map(file => `• ${JSON.stringify(file)}`);
      if (plan.paths.length > shown.length) shown.push(t('action.worktreeMorePaths', { count: plan.paths.length - shown.length }));
      if (!await this.confirm(repo, t('action.worktreeRollbackConfirm'), [t('action.worktreeRollbackPolicy'), '', ...shown],
        t('action.worktreeRollbackButton'))) return;
    } else {
      message = await vscode.window.showInputBox({ title: `${title} · ${repo.name}`, prompt: t('action.worktreeStashMessage'), ignoreFocusOut: true,
        validateInput: value => /[\0\r\n]/.test(value) || Buffer.byteLength(value) > 4096 ? t('action.worktreeStashMessageInvalid') : undefined });
      if (message === undefined) return;
    }
    guard();
    return this.run(repo, title, git => git.worktree.execute(plan, { message, amend, check: () => {
      guard();
      this.checkEditors(repo);
    } }));
  }

  async applyHistoryFiles(repo, head, files, guard) {
    this.checkEditors(repo);
    await this.run(repo, t('action.historyApplying'), git => new SelectedChanges(git).apply(files, head, () => {
      guard();
      this.checkEditors(repo);
    }));
  }

  async startComparison(repo, base, target) {
    const [left, right] = await Promise.all([resolveComparisonEndpoint(repo, base), resolveComparisonEndpoint(repo, target)]);
    this.assertActive(repo);
    this.history.compare(repo, left, right);
    await this.history.show();
  }

  async chooseComparison() {
    const repo = await this.repo();
    if (!repo) return;
    const base = await this.pickComparisonRef(repo, 'left');
    if (!base) return;
    const target = await this.pickComparisonRef(repo, 'right', { exclude: base });
    if (target) await this.startComparison(repo, base, target);
  }

  async compareWith(node) {
    if (!node) return;
    const repo = await this.repo(node);
    const base = await repo.actions.named(node.ref);
    const target = await this.pickComparisonRef(repo, 'right', { title: t('action.comparePickWith', { name: base.name }), exclude: base.ref });
    if (target) await this.startComparison(repo, base.ref, target);
  }
}

module.exports = { activate };
