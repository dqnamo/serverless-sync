import type {
  RegisteredMutator,
  RegisteredQuery,
  SerializedOperationNode,
} from "./contracts";
import type { JsonValue } from "./runtime";

export function validateQueryOperation(
  args: JsonValue,
  operation: SerializedOperationNode,
  registeredQuery: RegisteredQuery,
): string | null {
  if (operation.node.kind !== "SelectQueryNode") {
    return "query operation must be a select";
  }

  const rootCollection = extractSelectRootCollection(operation.node);
  if (rootCollection !== registeredQuery.root_collection) {
    return "query operation root collection does not match registration";
  }

  const predicates = collectEqualityPredicates(operation.node.where);
  for (const requiredPredicate of registeredQuery.required_predicates ?? []) {
    const expectedValue = getArgValue(args, requiredPredicate.arg);
    if (
      !predicates.some(
        (predicate) =>
          predicate.column === requiredPredicate.column &&
          predicate.value === expectedValue,
      )
    ) {
      return "query operation predicates do not match authorized args";
    }
  }

  return null;
}

export function validateMutationOperation(
  args: JsonValue,
  operation: SerializedOperationNode,
  registeredMutator: RegisteredMutator,
): string | null {
  const mutationKind = getMutationKind(operation);
  if (mutationKind !== registeredMutator.mutation_kind) {
    return "mutation operation kind does not match registration";
  }

  const collection = extractMutationCollection(operation.node);
  if (collection !== registeredMutator.collection) {
    return "mutation operation collection does not match registration";
  }

  const values = extractMutationValues(operation.node);
  for (const requiredValue of registeredMutator.required_values ?? []) {
    if (
      values.get(requiredValue.column) !== getArgValue(args, requiredValue.arg)
    ) {
      return "mutation operation values do not match authorized args";
    }
  }

  return null;
}

function getMutationKind(
  operation: SerializedOperationNode,
): RegisteredMutator["mutation_kind"] | null {
  switch (operation.node.kind) {
    case "InsertQueryNode":
      return "insert";
    case "UpdateQueryNode":
      return "update";
    case "DeleteQueryNode":
      return "delete";
    default:
      return null;
  }
}

function extractSelectRootCollection(
  node: Record<string, JsonValue>,
): string | null {
  const fromNode = asOperationNode(node.from);
  if (!fromNode || fromNode.kind !== "FromNode") {
    return null;
  }

  const froms = Array.isArray(fromNode.froms) ? fromNode.froms : [];
  if (froms.length !== 1) {
    return null;
  }

  return extractTableName(froms[0]);
}

function extractMutationCollection(
  node: Record<string, JsonValue>,
): string | null {
  switch (node.kind) {
    case "InsertQueryNode":
      return extractTableName(node.into);
    case "UpdateQueryNode":
      return extractTableName(node.table);
    case "DeleteQueryNode": {
      const fromNode = asOperationNode(node.from);
      const froms = Array.isArray(fromNode?.froms) ? fromNode.froms : [];
      return froms.length === 1 ? extractTableName(froms[0]) : null;
    }
    default:
      return null;
  }
}

function extractMutationValues(
  node: Record<string, JsonValue>,
): Map<string, JsonValue> {
  switch (node.kind) {
    case "InsertQueryNode":
      return extractInsertValues(node);
    case "UpdateQueryNode":
      return extractUpdateValues(node);
    default:
      return new Map();
  }
}

function extractInsertValues(
  node: Record<string, JsonValue>,
): Map<string, JsonValue> {
  const columns = Array.isArray(node.columns)
    ? node.columns.map(extractColumnName)
    : [];
  const valuesNode = asOperationNode(node.values);
  const rows = Array.isArray(valuesNode?.values) ? valuesNode.values : [];
  const firstRow = asOperationNode(rows[0]);
  const values = Array.isArray(firstRow?.values) ? firstRow.values : [];
  const result = new Map<string, JsonValue>();

  columns.forEach((column, index) => {
    if (column) {
      result.set(column, values[index] ?? null);
    }
  });

  return result;
}

function extractUpdateValues(
  node: Record<string, JsonValue>,
): Map<string, JsonValue> {
  const result = new Map<string, JsonValue>();
  const updates = Array.isArray(node.updates) ? node.updates : [];

  for (const update of updates) {
    const updateNode = asOperationNode(update);
    const column = extractColumnName(updateNode?.column);
    const valueNode = asOperationNode(updateNode?.value);

    if (column && valueNode?.kind === "ValueNode") {
      result.set(column, valueNode.value ?? null);
    }
  }

  return result;
}

function collectEqualityPredicates(node: JsonValue): Array<{
  column: string;
  value: JsonValue;
}> {
  const operationNode = asOperationNode(node);
  if (!operationNode) {
    return [];
  }

  if (operationNode.kind === "WhereNode") {
    return collectEqualityPredicates(operationNode.where);
  }

  if (operationNode.kind === "AndNode") {
    return [
      ...collectEqualityPredicates(operationNode.left),
      ...collectEqualityPredicates(operationNode.right),
    ];
  }

  if (operationNode.kind !== "BinaryOperationNode") {
    return [];
  }

  const operatorNode = asOperationNode(operationNode.operator);
  const valueNode = asOperationNode(operationNode.rightOperand);
  const column = extractReferenceColumn(operationNode.leftOperand);
  if (
    operatorNode?.operator !== "=" ||
    !column ||
    valueNode?.kind !== "ValueNode"
  ) {
    return [];
  }

  return [{ column, value: valueNode.value ?? null }];
}

function extractReferenceColumn(node: JsonValue): string | null {
  const referenceNode = asOperationNode(node);
  if (!referenceNode || referenceNode.kind !== "ReferenceNode") {
    return null;
  }

  return extractColumnName(referenceNode.column);
}

function extractColumnName(node: JsonValue | undefined): string | null {
  const columnNode = asOperationNode(node);
  const identifierNode = asOperationNode(columnNode?.column);
  return typeof identifierNode?.name === "string" ? identifierNode.name : null;
}

function getArgValue(args: JsonValue, key: string): JsonValue | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return undefined;
  }

  return args[key];
}

function extractTableName(node: JsonValue): string | null {
  const tableNode = asOperationNode(node);
  const table = tableNode?.table;

  if (typeof table === "string") {
    return table;
  }

  const schemableNode = asOperationNode(table);
  const identifierNode = asOperationNode(schemableNode?.identifier);
  return typeof identifierNode?.name === "string" ? identifierNode.name : null;
}

function asOperationNode(
  value: JsonValue | undefined,
): Record<string, JsonValue> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}
