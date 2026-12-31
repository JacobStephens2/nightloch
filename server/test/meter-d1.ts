/** Measure D1 usage while executing the real prepared statements and batches. */
export function meterD1(database: D1Database, maxCalls = Infinity) {
  let calls = 0;
  let rows = 0;
  let rowsWritten = 0;
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  function countCall() {
    if (++calls > maxCalls) throw new Error(`D1 query limit of ${maxCalls} exceeded`);
  }

  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    async function measure<T>(execute: () => Promise<D1Result<T>>): Promise<D1Result<T>> {
      countCall();
      const result = await execute();
      rows += result.meta.rows_read;
      rowsWritten += result.meta.rows_written;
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
      raw: new Proxy(statement.raw, {
        apply(execute, _, args) {
          countCall();
          return Reflect.apply(execute, statement, args);
        },
      }),
    };
    statements.set(wrapped, statement);
    return wrapped;
  }

  const db = {
    prepare: (sql: string) => wrap(database.prepare(sql)),
    async batch<T>(batch: D1PreparedStatement[]) {
      countCall();
      const results = await database.batch<T>(batch.map((statement) => statements.get(statement) ?? statement));
      for (const { meta } of results) {
        rows += meta.rows_read;
        rowsWritten += meta.rows_written;
      }
      return results;
    },
    async exec(sql: string) {
      countCall();
      return database.exec(sql);
    },
    withSession: database.withSession.bind(database),
    dump: database.dump.bind(database),
  } satisfies D1Database;

  return {
    db,
    get calls() { return calls; },
    get rows() { return rows; },
    get rowsWritten() { return rowsWritten; },
  };
}
