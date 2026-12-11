// Which target sales channels an item should be on, matched to the source by
// channel name. `sourceNames`: the channels the source item is published on.
// Returns the target publication ids to publish to and to unpublish from, so
// channels that auto-add new items (Shop, Inbox, POS, Google) don't show what
// the source keeps off them.
export function channelPlan(sourceNames, targetPubs) {
  const want = new Set((sourceNames || []).map((n) => String(n).trim().toLowerCase()));
  const publish = [];
  const unpublish = [];
  for (const pub of targetPubs || []) {
    if (!pub?.id || !pub?.name) continue;
    (want.has(pub.name.trim().toLowerCase()) ? publish : unpublish).push(pub.id);
  }
  return { publish, unpublish };
}
