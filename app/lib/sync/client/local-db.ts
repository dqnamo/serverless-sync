import type {
  BindableValue,
  SqlValue,
  Worker1Promiser,
} from "@sqlite.org/sqlite-wasm";

type SqlRow = Record<string, unknown>;

export type LocalDatabaseLike = {
  exec(sql: string): Promise<void>;
  query<Row extends SqlRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
};

export type LocalDatabaseConfig = {
  namespace?: string;
};

export async function createLocalDatabase(
  options: LocalDatabaseConfig = {},
): Promise<LocalDatabaseLike> {
  const { sqlite3Worker1Promiser } = await import("@sqlite.org/sqlite-wasm");
  const promiser = await sqlite3Worker1Promiser();
  const workerConfig = await callWorker<{ vfsList: string[] }>(promiser, {
    type: "config-get",
    args: {},
  });
  const useOpfs = workerConfig.result.vfsList.includes("opfs");
  const databaseBasename = toDatabaseBasename(options.namespace);
  await callWorker(promiser, {
    type: "open",
    args: {
      filename: useOpfs
        ? `file:${databaseBasename}.sqlite3?vfs=opfs`
        : `/${databaseBasename}.sqlite3`,
    },
  });

  return new SQLiteWasmLocalDatabase(promiser);
}

function toDatabaseBasename(namespace?: string): string {
  const trimmed = namespace?.trim();
  if (!trimmed) {
    return "serverless-sync";
  }

  const normalized = trimmed
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  return normalized ? `serverless-sync-${normalized}` : "serverless-sync";
}

class SQLiteWasmLocalDatabase implements LocalDatabaseLike {
  private readonly promiser: Worker1Promiser;

  constructor(promiser: Worker1Promiser) {
    this.promiser = promiser;
  }

  async exec(sql: string): Promise<void> {
    await callWorker(this.promiser, {
      type: "exec",
      args: {
        sql: normalizeSql(sql),
      },
    });
  }

  async query<Row extends SqlRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Row[] }> {
    const resultRows: Record<string, SqlValue>[] = [];
    const response = await callWorker<{
      resultRows?: Record<string, SqlValue>[];
    }>(this.promiser, {
      type: "exec",
      args: {
        sql: normalizeSql(sql),
        bind: params.map(normalizeBinding),
        rowMode: "object",
        returnValue: "resultRows",
        resultRows,
      },
    });

    return {
      rows: ((response.result.resultRows as
        | Record<string, SqlValue>[]
        | undefined) ?? resultRows) as Row[],
    };
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\$\d+/g, "?");
}

function callWorker<Result>(
  promiser: Worker1Promiser,
  message: { type: string; args?: Record<string, unknown> },
): Promise<{ result: Result }> {
  return (
    promiser as unknown as (message: {
      type: string;
      args?: Record<string, unknown>;
    }) => Promise<{ result: Result }>
  )(message);
}

function normalizeBinding(value: unknown): BindableValue {
  if (
    value instanceof Uint8Array ||
    value instanceof Int8Array ||
    value instanceof ArrayBuffer
  ) {
    return value;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  if (value == null) {
    return value === null ? null : undefined;
  }

  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }

  return JSON.stringify(value);
}
