/** Measure D1 usage while executing the real prepared statements and batches. */
export function meterD1(database: D1Database) {
  let calls = 0;
  let rows = 0;
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    async function measure<T>(execute: () => Promise<D1Result<T>>): Promise<D1Result<T>> {
      calls++;
      const result = await execute();
      rows += result.meta.rows_read;
      return result;
    }

    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      run: <T>() => measure(() => statement.run<T>()),
      all: <T>() => measure(() => statement.all<T>()),
      async first<T>(column?: string) {
        // first() does not expose the number of rows read.
        const { results: [row] } = await measure(() => statement.all<Record<string, unknown>>());
        if (!row) return null;
        if (column !== undefined && !(column in row)) throw new Error(`D1 column not found: ${column}`);
        return (column === undefined ? row : row[column]) as T;
      },
      raw: statement.raw.bind(statement),
    };
    statements.set(wrapped, statement);
    return wrapped;
  }

  const db = {
    prepare: (sql: string) => wrap(database.prepare(sql)),
    async batch<T>(batch: D1PreparedStatement[]) {
      calls++;
      const results = await database.batch<T>(batch.map((statement) => statements.get(statement) ?? statement));
      for (const result of results) rows += result.meta.rows_read;
      return results;
    },
    exec: database.exec.bind(database),
    withSession: database.withSession.bind(database),
    dump: database.dump.bind(database),
  } satisfies D1Database;

  return {
    db,
    get calls() { return calls; },
    get rows() { return rows; },
  };
}
