import {
  createQueryId,
  PostgresQueryCompiler,
  SqliteQueryCompiler,
} from "kysely";
import type { SerializedOperationNode } from "./contracts";

export type QueryDialect = "postgres" | "sqlite";

const compilers: Record<
  QueryDialect,
  SqliteQueryCompiler | PostgresQueryCompiler
> = {
  sqlite: new SqliteQueryCompiler(),
  postgres: new PostgresQueryCompiler(),
};

export function compileOperationNode(
  operation: SerializedOperationNode,
  dialect: QueryDialect = "sqlite",
): {
  sql: string;
  parameters: readonly unknown[];
} {
  const compiled = compilers[dialect].compileQuery(
    operation.node as never,
    createQueryId(),
  );

  return {
    sql: compiled.sql,
    parameters: compiled.parameters,
  };
}

export function getOperationNodeKind(
  operation: SerializedOperationNode,
): string | null {
  const kind = operation.node.kind;
  return typeof kind === "string" ? kind : null;
}
