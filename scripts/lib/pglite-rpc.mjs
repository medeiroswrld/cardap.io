// The part of supabase-js the payment code uses, over the in-memory test database: rpc() with
// PostgREST's answers (rows for a set, the value for a scalar, null for void) and its error shape, and
// the one-row read (from, select, eq, maybeSingle).
// Tests then run the real TypeScript against the real SQL.
export function rpcClient(db, role = "service_role") {
  const kinds = new Map();
  const plain = (value) =>
    value instanceof Date
      ? value.toISOString()
      : value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]))
        : value;
  async function kind(name) {
    if (!kinds.has(name)) {
      const { rows } = await db.query(
        "select p.proretset as many,p.prorettype='void'::regtype as nothing from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=$1",
        [name],
      );
      kinds.set(name, rows[0]);
    }
    return kinds.get(name);
  }
  async function asRole(sql, params) {
    return db.transaction(async (tx) => {
      await tx.exec(`set local role ${role}`);
      return (await tx.query(sql, params)).rows;
    });
  }
  const failure = (error) => ({ data: null, error: { code: error.code, message: error.message } });
  async function row(table, columns, column, value) {
    try {
      const [found] = await asRole(`select ${columns} from public.${table} where ${column}=$1`, [value]);
      return { data: found ? plain(found) : null, error: null };
    } catch (error) {
      return failure(error);
    }
  }
  return {
    calls: [],
    from: (table) => ({ select: (columns) => ({ eq: (column, value) => ({ maybeSingle: () => row(table, columns, column, value) }) }) }),
    async rpc(name, args = {}) {
      this.calls.push(name);
      const shape = await kind(name);
      if (!shape) return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name}` } };
      const names = Object.keys(args);
      const call = `public.${name}(${names.map((key, i) => `${key} => $${i + 1}`).join(",")})`;
      try {
        const rows = await asRole(shape.many ? `select * from ${call}` : `select ${call} as value`, names.map((key) => args[key]));
        return { data: shape.many ? rows.map(plain) : shape.nothing ? null : plain(rows[0].value), error: null };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
