import type {
  ActiveSubscription,
  ChangeLogEntry,
  RegisteredQuery,
  SerializedOperationNode,
  SubscriptionPredicateClause,
} from "./contracts";
import type { JsonValue } from "./runtime";

export function analyzeActiveSubscription(args: {
  instanceKey: string;
  operationName: string;
  operation: SerializedOperationNode;
  registeredQuery: RegisteredQuery;
}): ActiveSubscription {
  const { instanceKey, operationName, operation, registeredQuery } = args;
  const dependencies = [
    ...new Set([
      registeredQuery.root_collection,
      ...registeredQuery.dependencies,
    ]),
  ];
  const base: ActiveSubscription = {
    instance_key: instanceKey,
    operation_name: operationName,
    root_collection: registeredQuery.root_collection,
    primary_key: registeredQuery.primary_key,
    dependencies,
    precision: "coarse",
  };

  if (operation.node.kind !== "SelectQueryNode") {
    return base;
  }

  if (hasUnsupportedSelectFeatures(operation.node)) {
    return base;
  }

  const rootCollection = extractRootCollection(operation.node);
  if (rootCollection !== registeredQuery.root_collection) {
    return base;
  }

  const predicate = extractPredicate(
    operation.node.where,
    registeredQuery.root_collection,
  );
  if (!predicate) {
    return base;
  }

  return {
    ...base,
    precision: "precise",
    predicate,
  };
}

export function changeAffectsActiveSubscription(
  change: ChangeLogEntry,
  subscription: ActiveSubscription,
): boolean {
  const dependencies = getSubscriptionDependencies(subscription);

  if (!dependencies.includes(change.table_name)) {
    return false;
  }

  if (
    subscription.precision !== "precise" ||
    !Array.isArray(subscription.predicate)
  ) {
    return true;
  }

  return (
    matchesPredicate(subscription.predicate, change.payload) ||
    matchesPredicate(subscription.predicate, change.previous_payload)
  );
}

export function normalizeActiveSubscription(
  value: unknown,
): ActiveSubscription | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const candidate = value as Partial<ActiveSubscription>;
  if (
    typeof candidate.instance_key !== "string" ||
    typeof candidate.operation_name !== "string" ||
    typeof candidate.root_collection !== "string" ||
    typeof candidate.primary_key !== "string"
  ) {
    return null;
  }

  const dependencies = getSubscriptionDependencies(candidate);

  return {
    instance_key: candidate.instance_key,
    operation_name: candidate.operation_name,
    root_collection: candidate.root_collection,
    primary_key: candidate.primary_key,
    dependencies,
    precision: candidate.precision === "precise" ? "precise" : "coarse",
    ...(candidate.precision === "precise" && Array.isArray(candidate.predicate)
      ? {
          predicate: candidate.predicate.filter(isSubscriptionPredicateClause),
        }
      : {}),
  };
}

function hasUnsupportedSelectFeatures(
  node: Record<string, JsonValue>,
): boolean {
  return Boolean(
    node.joins ||
      node.groupBy ||
      node.having ||
      node.union ||
      node.frontModifiers ||
      node.endModifiers,
  );
}

function extractRootCollection(node: Record<string, JsonValue>): string | null {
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

function extractPredicate(
  node: JsonValue,
  rootCollection: string,
): SubscriptionPredicateClause[] | null {
  if (node == null) {
    return [];
  }

  const whereNode = asOperationNode(node);
  if (!whereNode) {
    return null;
  }

  if (whereNode.kind === "WhereNode") {
    return extractPredicate(whereNode.where, rootCollection);
  }

  if (whereNode.kind === "AndNode") {
    const left = extractPredicate(whereNode.left, rootCollection);
    const right = extractPredicate(whereNode.right, rootCollection);
    if (!left || !right) {
      return null;
    }

    return [...left, ...right];
  }

  if (whereNode.kind !== "BinaryOperationNode") {
    return null;
  }

  const leftOperand = asOperationNode(whereNode.leftOperand);
  const operatorNode = asOperationNode(whereNode.operator);
  if (
    !leftOperand ||
    !operatorNode ||
    typeof operatorNode.operator !== "string"
  ) {
    return null;
  }

  const column = extractReferencedColumn(leftOperand, rootCollection);
  if (!column) {
    return null;
  }

  switch (operatorNode.operator) {
    case "=":
    case ">":
    case ">=":
    case "<":
    case "<=": {
      const valueNode = asOperationNode(whereNode.rightOperand);
      if (!valueNode || valueNode.kind !== "ValueNode") {
        return null;
      }

      return [
        {
          column,
          operator: operatorNode.operator,
          value: normalizePredicateValue(valueNode.value),
        },
      ];
    }
    case "in": {
      const valueNode = asOperationNode(whereNode.rightOperand);
      if (
        !valueNode ||
        valueNode.kind !== "PrimitiveValueListNode" ||
        !Array.isArray(valueNode.values)
      ) {
        return null;
      }

      return [
        {
          column,
          operator: "in",
          value: valueNode.values.map((value) =>
            normalizePredicateValue(value),
          ),
        },
      ];
    }
    case "is": {
      const valueNode = asOperationNode(whereNode.rightOperand);
      if (!valueNode || valueNode.kind !== "ValueNode") {
        return null;
      }

      if (valueNode.value === null) {
        return [
          {
            column,
            operator: "is null",
          },
        ];
      }

      return null;
    }
    case "is not": {
      const valueNode = asOperationNode(whereNode.rightOperand);
      if (
        !valueNode ||
        valueNode.kind !== "ValueNode" ||
        valueNode.value !== null
      ) {
        return null;
      }

      return [
        {
          column,
          operator: "is not null",
        },
      ];
    }
    default:
      return null;
  }
}

function extractReferencedColumn(
  node: Record<string, JsonValue>,
  rootCollection: string,
): string | null {
  if (node.kind !== "ReferenceNode") {
    return null;
  }

  const tableName = node.table ? extractTableName(node.table) : null;
  if (tableName && tableName !== rootCollection) {
    return null;
  }

  const columnNode = asOperationNode(node.column);
  const identifierNode = asOperationNode(columnNode?.column);
  return typeof identifierNode?.name === "string" ? identifierNode.name : null;
}

function extractTableName(node: JsonValue): string | null {
  const tableNode = asOperationNode(node);
  const schemableNode = asOperationNode(tableNode?.table);
  const identifierNode = asOperationNode(schemableNode?.identifier);
  return typeof identifierNode?.name === "string" ? identifierNode.name : null;
}

function matchesPredicate(
  predicate: SubscriptionPredicateClause[],
  row: Record<string, JsonValue> | null | undefined,
): boolean {
  if (!row) {
    return false;
  }

  return predicate.every((clause) => matchesClause(clause, row[clause.column]));
}

function matchesClause(
  clause: SubscriptionPredicateClause,
  actual: JsonValue | undefined,
): boolean {
  switch (clause.operator) {
    case "=":
      return actual === clause.value;
    case "in":
      return clause.value.some((entry) => entry === actual);
    case "is null":
      return actual == null;
    case "is not null":
      return actual != null;
    case ">":
      return compareScalar(actual, clause.value) > 0;
    case ">=":
      return compareScalar(actual, clause.value) >= 0;
    case "<":
      return compareScalar(actual, clause.value) < 0;
    case "<=":
      return compareScalar(actual, clause.value) <= 0;
  }
}

function compareScalar(left: JsonValue | undefined, right: JsonValue): number {
  if (
    (typeof left !== "number" && typeof left !== "string") ||
    (typeof right !== "number" && typeof right !== "string")
  ) {
    return Number.NaN;
  }

  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
}

function getSubscriptionDependencies(subscription: {
  dependencies?: unknown;
  root_collection?: unknown;
}): string[] {
  const dependencies = Array.isArray(subscription.dependencies)
    ? subscription.dependencies.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.length > 0,
      )
    : [];

  if (dependencies.length > 0) {
    return dependencies;
  }

  return typeof subscription.root_collection === "string" &&
    subscription.root_collection.length > 0
    ? [subscription.root_collection]
    : [];
}

function isSubscriptionPredicateClause(
  value: unknown,
): value is SubscriptionPredicateClause {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<SubscriptionPredicateClause> & {
    column?: unknown;
    operator?: unknown;
    value?: unknown;
  };
  if (
    typeof candidate.column !== "string" ||
    typeof candidate.operator !== "string"
  ) {
    return false;
  }

  switch (candidate.operator) {
    case "=":
    case ">":
    case ">=":
    case "<":
    case "<=":
      return isJsonValue(candidate.value);
    case "in":
      return (
        Array.isArray(candidate.value) && candidate.value.every(isJsonValue)
      );
    case "is null":
    case "is not null":
      return true;
    default:
      return false;
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value == null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }

  return false;
}

function normalizePredicateValue(value: unknown): JsonValue {
  if (
    value == null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value as JsonValue;
  }

  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function asOperationNode(
  value: JsonValue | undefined,
): Record<string, JsonValue> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, JsonValue>;
}
