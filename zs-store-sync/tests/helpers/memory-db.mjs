// The part of the Prisma client these tests need, on plain arrays.
// memoryDb({ model: { unique: [["a","b"]], defaults: () => ({}) } }); rows are
// at db.tables.<model>.
const isObj = (v) => v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v);
const num = (v) => (v instanceof Date ? +v : v);
const same = (a, b) => num(a ?? null) === num(b ?? null);
export function matches(row, where = {}) {
  return Object.entries(where).every(([k, c]) => {
    if (c === undefined) return true;
    if (k === "OR") return c.some((w) => matches(row, w));
    if (k === "AND") return [c].flat().every((w) => matches(row, w));
    if (k === "NOT") return ![c].flat().every((w) => matches(row, w));
    const v = row[k];
    if (!isObj(c)) {
      return same(v, c);
    }
    if (!(k in row) && Object.keys(c).every((x) => !OPS[x])) return matches(row, c); // compound unique key
    return Object.entries(c).every(([op, x]) => OPS[op](v, x));
  });
}
const OPS = {
  in: (v, x) => x.some((y) => same(v, y)),
  notIn: (v, x) => !x.some((y) => same(v, y)),
  not: (v, x) => !same(v, x),
  lt: (v, x) => v != null && num(v) < num(x),
  lte: (v, x) => v != null && num(v) <= num(x),
  gt: (v, x) => v != null && num(v) > num(x),
  gte: (v, x) => v != null && num(v) >= num(x),
  startsWith: (v, x) => String(v ?? "").startsWith(x),
};
const apply = (row, data) => {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    row[k] = isObj(v) && "increment" in v ? (row[k] || 0) + v.increment : v;
  }
  return row;
};

export function memoryDb(models) {
  let n = 0;
  const db = { tables: {} };
  for (const [name, { unique = [], defaults = () => ({}), rows = [] }] of Object.entries(models)) {
    const table = (db.tables[name] = rows);
    const clash = (r) => table.some((t) => t.id === r.id || unique.some((u) => u.every((k) => same(t[k], r[k]))));
    const find = ({ where, orderBy, take, distinct } = {}) => {
      let out = table.filter((r) => matches(r, where));
      for (const o of [orderBy || []].flat().reverse()) {
        const [k, d] = Object.entries(o)[0];
        out = [...out].sort((a, b) => (num(a[k]) - num(b[k]) || (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0)) * (d === "desc" ? -1 : 1));
      }
      if (distinct) out = out.filter((r, i) => out.findIndex((x) => distinct.every((k) => same(x[k], r[k]))) === i);
      return out.slice(0, take ?? Infinity).map((r) => ({ ...r }));
    };
    const insert = (data) => {
      const r = { id: `${name}-${++n}`, createdAt: new Date(), ...(name === "migrationJob" && { resumeCount: 0 }), ...defaults(), ...data };
      if (clash(r)) throw Object.assign(new Error(`unique constraint on ${name}`), { code: "P2002" });
      table.push(r);
      return { ...r };
    };
    const model = (db[name] = {
      findMany: async (a) => find(a),
      findFirst: async (a) => find(a)[0] || null,
      findUnique: async (a) => find(a)[0] || null,
      count: async (a) => find(a).length,
      create: async ({ data }) => insert(data),
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const d of data) {
          try {
            insert(d);
            count++;
          } catch (err) {
            if (!skipDuplicates) throw err;
          }
        }
        return { count };
      },
      update: async ({ where, data }) => {
        const r = table.find((x) => matches(x, where));
        if (!r) throw Object.assign(new Error(`no ${name}`), { code: "P2025" });
        return { ...apply(r, data) };
      },
      updateMany: async ({ where, data }) => {
        const hit = table.filter((r) => matches(r, where));
        hit.forEach((r) => apply(r, data));
        return { count: hit.length };
      },
      upsert: async ({ where, create, update }) => {
        const r = table.find((x) => matches(x, where));
        return r ? { ...apply(r, update) } : insert(create);
      },
      deleteMany: async ({ where } = {}) => {
        const hit = table.filter((r) => matches(r, where));
        hit.forEach((r) => table.splice(table.indexOf(r), 1));
        return { count: hit.length };
      },
      delete: async ({ where }) => model.deleteMany({ where }),
    });
  }
  db.$transaction = async (x) => (typeof x === "function" ? x(db) : Promise.all(x));
  db.$executeRawUnsafe = async () => 0;
  return db;
}
