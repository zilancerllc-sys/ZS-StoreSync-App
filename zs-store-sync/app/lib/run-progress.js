// How far a copy or sync has come, kept while it runs, so that one cut off by a
// server restart goes on behind the last item instead of from the start: what
// is done is not written a second time (a merchant may have changed it since,
// or sold some of the stock) and not billed a second time.
//
// Saved as small rows, oldest first (JobProgress):
//   t type at work · b its counts at its start · c the counts so far
//   k finished items · g the item whose first write is about to be sent
//   m the item that wasn't on this store and is about to be created
//   r references to link at the end · d entries to create at the end
//   e { type: counts } finished types · l the plan's limit was reached
//   x notes a step keeps for itself
const TRIES = [0, 1000, 3000];

export const itemKey = (key) => String(key).replace("gid://shopify/", "");

// A later row added to an earlier one: a run over a large store leaves too many
// to hold them all.
export function addRow(all, r) {
  for (const k of ["k", "r", "d"]) for (const x of r[k] || []) (all[k] ??= []).push(x);
  for (const k of ["t", "b", "c", "g", "m", "l"]) if (r[k]) all[k] = r[k];
  for (const k of ["e", "x"]) if (r[k]) all[k] = { ...all[k], ...r[k] };
  return all;
}

export function runProgress({ rows = [], save = null, sleep }) {
  const { t: type = null, b: base = null, c: counts = null, l, g, m, k = [], r = [], d = [], e: ended = {}, x: notes = {} } = rows.reduce(addRow, {});
  const done = new Set(k);
  const refs = new Map(r.map((x) => [JSON.stringify(x), x])); // the same one can have been noted twice
  const deferred = new Map(d.map((x) => [x.label, x]));
  const begun = done.has(g) ? null : g || null;
  const making = done.has(m) ? null : m || null;
  const limit = !!l;

  let row = {};
  let last = Date.now();
  let writing = Promise.resolve(true);
  const add = (k, list) => {
    if (save && list.length) (row[k] ??= []).push(...list);
  };
  const write = async () => {
    if (!Object.keys(row).length) return true;
    const out = row;
    row = {};
    for (const wait of TRIES) {
      if (wait) await sleep(wait);
      try {
        await save(out);
        last = Date.now();
        return true;
      } catch {
        /* tried again */
      }
    }
    // kept for the next write; what came in meanwhile is newer
    row = addRow(out, row);
    return false;
  };

  return {
    on: !!save,
    done,
    ended,
    refs: [...refs.values()],
    deferred: [...deferred.values()],
    notes,
    limit,
    at: type && !ended[type] ? { type, base, counts } : { counts },
    begun,
    making,
    add,
    set: (o) => {
      if (save) Object.assign(row, o);
    },
    note: (k, v) => {
      notes[k] = v;
      if (save) (row.x ??= {})[k] = v;
    },
    // Chained, so rows land in order. → false when the database didn't take it
    flush: () => (save ? (writing = writing.then(write)) : Promise.resolve(true)),
    due: () => !!save && ((row.k?.length || 0) >= 500 || Date.now() - last >= 2000),
  };
}
