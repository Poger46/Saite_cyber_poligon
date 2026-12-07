// Locks survive DOM re-renders; no API retries for resource-changing actions.
export function actionKey(name, element) {
  const fields = ['id','code','kind','funding','command','offset','value','node','packetId','edgeId','itemId','upgradeType','role'];
  return JSON.stringify([name, ...fields.map(key => element?.dataset[key] ?? '')]);
}
export function mayManageNode(node, corporation) {
  return Boolean(corporation && node.corporation_id === corporation.id && ['OWNER','OFFICER'].includes(corporation.role));
}
export function snapshotDrafts(root, dirtyIds) {
  return [...dirtyIds].flatMap(id => {
    const element = root.querySelector(`#${id}`);
    return element ? [{id,value:element.value,focused:root.activeElement===element,start:element.selectionStart,end:element.selectionEnd}] : [];
  });
}
export function restoreDrafts(root, drafts) {
  for (const draft of drafts) {
    const element=root.querySelector(`#${draft.id}`);
    if (!element || (element.tagName==='SELECT' && ![...element.options].some(option=>option.value===draft.value))) continue;
    element.value=draft.value;
    if (draft.focused) {element.focus({preventScroll:true});if(typeof draft.start==='number'&&element.setSelectionRange)element.setSelectionRange(draft.start,draft.end);}
  }
}
