import { createQueryId, SqliteQueryCompiler } from "kysely";
import type { JsonValue, SerializedOperationNode } from "./contracts";
import type { LocalDatabaseLike } from "./local-db";

const compiler = new SqliteQueryCompiler();

export async function executeLocalQuery(
  db: LocalDatabaseLike,
  operation: SerializedOperationNode,
): Promise<{ rows: Record<string, JsonValue>[]; sql: string }> {
  const operationKind = getOperationNodeKind(operation);
  if (operationKind !== "SelectQueryNode") {
    throw new Error("query endpoint only accepts select queries");
  }

  const compiled = compileOperationNode(operation);
  const result = await db.query<Record<string, JsonValue>>(compiled.sql, [
    ...compiled.parameters,
  ]);

  return {
    rows: result.rows,
    sql: compiled.sql,
  };
}

export async function executeLocalMutation(
  db: LocalDatabaseLike,
  operation: SerializedOperationNode,
): Promise<{
  rows: Record<string, JsonValue>[];
  previousRows: Record<string, JsonValue>[];
  sql: string;
}> {
  const operationKind = getOperationNodeKind(operation);
  if (
    !operationKind ||
    !["InsertQueryNode", "UpdateQueryNode", "DeleteQueryNode"].includes(
      operationKind,
    )
  ) {
    throw new Error(
      "mutation endpoint only accepts insert, update, or delete queries",
    );
  }

  const previousRows = await readMutationBeforeRows(db, operation);
  const compiled = compileOperationNode(operation);
  const result = await db.query<Record<string, JsonValue>>(compiled.sql, [
    ...compiled.parameters,
  ]);

  return {
    rows: result.rows,
    previousRows,
    sql: compiled.sql,
  };
}

export function compileOperationNode(operation: SerializedOperationNode): {
  sql: string;
  parameters: readonly unknown[];
} {
  const compiled = compiler.compileQuery(
    operation.node as never,
    createQueryId(),
  );

  return {
    sql: compiled.sql,
    parameters: compiled.parameters,
  };
}

function getOperationNodeKind(
  operation: SerializedOperationNode,
): string | null {
  const kind = operation.node.kind;
  return typeof kind === "string" ? kind : null;
}

async function readMutationBeforeRows(
  db: LocalDatabaseLike,
  operation: SerializedOperationNode,
): Promise<Record<string, JsonValue>[]> {
  const operationKind = getOperationNodeKind(operation);
  if (
    !operationKind ||
    !["UpdateQueryNode", "DeleteQueryNode"].includes(operationKind)
  ) {
    return [];
  }

  const tableName = extractMutationTableName(operation.node);
  const whereNode = asOperationNode(operation.node.where);
  const predicates = collectSimplePredicates(whereNode?.where ?? null);

  if (!tableName || !predicates) {
    return [];
  }

  const whereSql = compilePredicateSql(predicates);
  const sql = `select * from "${tableName}" where ${whereSql.sql}`;
  const result = await db.query<Record<string, JsonValue>>(
    sql,
    whereSql.parameters,
  );
  return result.rows;
}

function extractMutationTableName(
  node: Record<string, JsonValue>,
): string | null {
  const tableNode = asOperationNode(node.table);
  const schemableNode = asOperationNode(tableNode?.table);
  const identifierNode = asOperationNode(schemableNode?.identifier);
  const tableName = identifierNode?.name;
  return typeof tableName === "string" ? tableName : null;
}

type SimplePredicate = {
  column: string;
  operator: "=" | "is";
  value: JsonValue;
};

function collectSimplePredicates(node: JsonValue): SimplePredicate[] | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return [];
  }

  const operationNode = node as Record<string, JsonValue>;
  if (operationNode.kind === "AndNode") {
    const left = collectSimplePredicates(operationNode.left);
    const right = collectSimplePredicates(operationNode.right);

    if (!left || !right) {
      return null;
    }

    return [...left, ...right];
  }

  if (operationNode.kind !== "BinaryOperationNode") {
    return null;
  }

  const leftOperandNode = asOperationNode(operationNode.leftOperand);
  const columnNode = asOperationNode(leftOperandNode?.column);
  const identifierNode = asOperationNode(columnNode?.column);
  const operatorNode = asOperationNode(operationNode.operator);
  const column = identifierNode?.name;
  const operator = operatorNode?.operator;
  const valueNode = asOperationNode(operationNode.rightOperand);

  if (typeof column !== "string" || (operator !== "=" && operator !== "is")) {
    return null;
  }

  if (!valueNode || valueNode.kind !== "ValueNode") {
    return null;
  }

  return [
    {
      column,
      operator,
      value: valueNode.value as JsonValue,
    },
  ];
}

function compilePredicateSql(predicates: SimplePredicate[]): {
  sql: string;
  parameters: JsonValue[];
} {
  const parameters: JsonValue[] = [];
  const sql = predicates
    .map((predicate) => {
      if (predicate.operator === "is" && predicate.value === null) {
        return `"${predicate.column}" is null`;
      }

      parameters.push(predicate.value);
      return `"${predicate.column}" ${predicate.operator} ?`;
    })
    .join(" and ");

  return {
    sql: sql || "1 = 1",
    parameters,
  };
}

function asOperationNode(
  value: JsonValue | undefined,
): Record<string, JsonValue> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, JsonValue>;
}
