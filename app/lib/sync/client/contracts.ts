export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type SerializedOperationNode = {
  kind: "operation_node";
  node: Record<string, JsonValue>;
};

export type SyncRow = Record<string, JsonValue>;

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

export type SyncSubscriptionInstance = {
  instance_key: string;
  operation_name: string;
  operation: SerializedOperationNode;
};

export type SyncSubscriptionsRequest = {
  client_id: string;
  session_id: string;
  subscriptions: SyncSubscriptionInstance[];
};

export type SyncSubscriptionsResponse = {
  ok: true;
};

export type CallbackRequest = {
  args: JsonValue;
  client_id: string;
  operation_name: string;
  operation_kind: "query";
  session_id: string;
};

export type CallbackDecision = {
  allow: boolean;
  reason?: string;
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

export type MutationCallbackBatchResponse =
  | CallbackDecision
  | {
      operations: Array<{
        id: string;
        allow: true;
      }>;
    };

export type CallbackResponse = CallbackDecision | MutationCallbackBatchResponse;

export type ConnectResponse = {
  ok: true;
  client_id: string;
  session_id: string;
  capability_hash: string;
  current_cursor: number;
  /** HMAC token for `/subscribe` (WebSocket cannot set headers). */
  subscribe_token?: string;
};

export type PullResponse = {
  ok: true;
  current_cursor: number;
  changes: ChangeLogEntry[];
};

export type ChangeLogEntry = {
  change_id: number;
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: number;
  client_id: string;
  payload: SyncRow;
  previous_payload?: SyncRow | null;
};

export type SessionState = {
  clientId: string;
  sessionId: string;
  cursor: number;
  capabilityHash: string;
  /** HMAC token for `/subscribe`. */
  subscribeToken?: string;
};

export type SyncLatencyPhase =
  | "connect"
  | "query"
  | "write_optimistic"
  | "write_local"
  | "write_remote"
  | "pull";

export type SyncLatencyMetric = {
  phase: SyncLatencyPhase;
  count: number;
  lastMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
};

export type SyncLatencySnapshot = Record<SyncLatencyPhase, SyncLatencyMetric>;
