'use strict';

const { t } = require('../i18n');
const { shortOid } = require('../util/format');

async function deleteRemoteBranch(ui, repo, ref, window) {
  const plan = await repo.actions.prepareRemoteDelete(ref);
  const remove = t('action.deleteButton');
  if (!await ui.confirm(repo, t('action.deleteRemoteConfirm'), [
    t('action.deleteRemoteLabel', { remote: plan.upstream.remote, ref: plan.upstream.source, oid: shortOid(plan.tip.oid) }),
    t('action.deleteRemotePolicy')
  ], remove)) return;
  const result = await ui.run(repo, t('action.deleting', { name: plan.tip.name }), git => git.deleteRemote(plan), {
    notify: false, onError: async error => {
      if (!error.staleRemote) return ui.report(error, repo);
      const fetch = t('action.deleteFetchOnly');
      if (await window.showWarningMessage(t('action.deleteRemoteMoved', { name: plan.tip.name }), fetch) === fetch) {
        await ui.run(repo, fetch, git => git.fetchDeleteTarget(plan));
      }
    }
  });
  if (!result || result.warning) return;
  const eligible = await repo.actions.trackingBranchesAfterDelete(plan).catch(() => []);
  if (!eligible.length || ui.registry.active !== repo) {
    void window.showInformationMessage(result.message);
    return;
  }
  const title = t('action.deleteTrackingTitle', { name: plan.tip.name });
  let selected = eligible;
  if (eligible.length > 1) {
    const picks = await window.showQuickPick(eligible.map(tip => ({ label: tip.name, description: shortOid(tip.oid), tip })), {
      canPickMany: true, title, placeHolder: t('action.deleteTrackingPick', { repo: repo.name }), ignoreFocusOut: true
    });
    selected = (picks ?? []).map(({ tip }) => tip);
  }
  if (!selected.length || !await ui.confirm(repo, title, [
    ...selected.map(tip => t('action.branchLabel', { name: tip.name, oid: shortOid(tip.oid) })), t('action.deleteTrackingPolicy')
  ], remove)) return;
  await ui.run(repo, t('action.deleteTrackingRunning'), git => git.deleteTrackingBranches(plan, selected));
}

module.exports = { deleteRemoteBranch };
