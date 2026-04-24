import type { CallbackDecision, JsonValue } from "./runtime";

export type SerializedOperationNode = {
  kind: "operation_node";
  node: Record<string, JsonValue>;
};

export type RegisteredQuery = {
  root_collection: string;
  primary_key: string;
  dependencies: string[];
  required_predicates?: RegisteredQueryPredicate[];
};

export type RegisteredMutator = {
  collection: string;
  primary_key: string;
  mutation_kind: "insert" | "update" | "delete";
  required_values?: RegisteredMutationValue[];
};

export type RegisteredQueryPredicate = {
  arg: string;
  column: string;
  operator: "=";
};

export type RegisteredMutationValue = {
  arg: string;
  column: string;
};

export type QueryRegistry = Record<string, RegisteredQuery>;
export type MutationRegistry = Record<string, RegisteredMutator>;

export type SubscriptionPredicateClause =
  | {
      column: string;
      operator: "=" | ">" | ">=" | "<" | "<=";
      value: JsonValue;
    }
  | {
      column: string;
      operator: "in";
      value: JsonValue[];
    }
  | {
      column: string;
      operator: "is null" | "is not null";
    };

export type ActiveSubscription = {
  instance_key: string;
  operation_name: string;
  root_collection: string;
  primary_key: string;
  dependencies: string[];
  precision: "coarse" | "precise";
  predicate?: SubscriptionPredicateClause[];
};

export type ConnectRequest = {
  client_id: string;
  app_version?: string;
  schema_version?: string;
  query_url: string;
  mutation_url: string;
  queries: QueryRegistry;
  mutations: MutationRegistry;
};

export type ConnectResponse = {
  ok: true;
  client_id: string;
  session_id: string;
  capability_hash: string;
  current_cursor: number;
  /** Pass as `subscribe_token` query param on `/subscribe`. */
  subscribe_token?: string;
};

export type ExecuteRequest = {
  args: JsonValue;
  client_id: string;
  session_id: string;
  operation_name: string;
  operation: SerializedOperationNode;
};

export type BatchExecuteOperation = {
  args: JsonValue;
  id: string;
  operation_name: string;
  operation: SerializedOperationNode;
  record_id?: string;
};

export type BatchExecuteRequest = {
  client_id: string;
  session_id: string;
  operations: BatchExecuteOperation[];
};

export type SubscriptionSyncRequest = {
  client_id: string;
  session_id: string;
  subscriptions: Array<{
    instance_key: string;
    operation_name: string;
    operation: SerializedOperationNode;
  }>;
};

export type QueryResponse = {
  ok: true;
  rows: Record<string, JsonValue>[];
  sql: string;
};

export type MutateResponse = {
  ok: true;
  rows: Record<string, JsonValue>[];
  sql: string;
  current_cursor: number;
  invalidated_sessions: number;
};

export type BatchMutateOperationResponse =
  | {
      id: string;
      ok: true;
      rows: Record<string, JsonValue>[];
      sql: string;
      current_cursor: number;
    }
  | {
      id: string;
      ok: false;
      denied: true;
    };

export type BatchMutateResponse = {
  ok: true;
  operations: BatchMutateOperationResponse[];
  current_cursor: number;
  invalidated_sessions: number;
};

export type PullResponse = {
  ok: true;
  current_cursor: number;
  changes: ChangeLogEntry[];
};

export type SessionSnapshot = {
  client_id: string;
  session_id: string;
  capability_hash: string;
  query_url: string;
  mutation_url: string;
  live_queries: ActiveSubscription[];
  queries: QueryRegistry;
  mutations: MutationRegistry;
  created_at: number;
  last_seen_at: number;
};

export type CallbackRequest = {
  args: JsonValue;
  client_id: string;
  operation_name: string;
  operation_kind: "query";
  session_id: string;
};

export type MutationCallbackBatchRequest = {
  client_id: string;
  session_id: string;
  operation_kind: "mutation";
  operations: Array<{
    args: JsonValue;
    collection: string;
    id: string;
    mutation_kind: "insert" | "update" | "delete";
    operation_name: string;
    record_id?: string;
  }>;
};

export type ChangeLogEntry = {
  change_id: number;
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: number;
  client_id: string;
  payload: Record<string, JsonValue>;
  previous_payload?: Record<string, JsonValue> | null;
};

export type MutationCallbackBatchResponse =
  | CallbackDecision
  | {
      operations: Array<{
        id: string;
        allow: true;
      }>;
    };

export type CallbackResponse = CallbackDecision | MutationCallbackBatchResponse;

export function isSerializedOperationNode(
  value: unknown,
): value is SerializedOperationNode {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as SerializedOperationNode;
  return (
    candidate.kind === "operation_node" &&
    Boolean(candidate.node) &&
    typeof candidate.node === "object"
  );
}
