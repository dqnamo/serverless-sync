import type {
  CallbackRequest,
  CallbackResponse,
  MutationCallbackBatchRequest,
} from "@/lib/sync/client";
import {
  ALLOWED_MUTATION_OPERATIONS,
  ALLOWED_QUERY_OPERATIONS,
} from "./room-operations";

const allowedQueryOperations = new Set<string>(ALLOWED_QUERY_OPERATIONS);
const allowedMutationOperations = new Set<string>(ALLOWED_MUTATION_OPERATIONS);

export function authorizeSyncCallback(args: {
  payload: CallbackRequest | MutationCallbackBatchRequest;
  headerSecret?: string | null;
  configuredSecret?: string | null;
}): CallbackResponse {
  const { payload, headerSecret, configuredSecret } = args;

  if (!configuredSecret) {
    return {
      allow: false,
      reason: "sync callback secret is not configured",
    };
  }

  if (headerSecret !== configuredSecret) {
    return {
      allow: false,
      reason: "invalid sync engine secret",
    };
  }

  if ("operations" in payload) {
    return {
      operations: payload.operations
        .filter((operation) =>
          allowedMutationOperations.has(operation.operation_name),
        )
        .map((operation) => ({
          id: operation.id,
          allow: true,
        })),
    };
  }

  return {
    allow: allowedQueryOperations.has(payload.operation_name),
    reason: allowedQueryOperations.has(payload.operation_name)
      ? undefined
      : "query operation is not allowlisted",
  };
}

export function isValidRoomId(roomId: string | undefined): roomId is string {
  return Boolean(roomId && /^[a-z0-9-]{4,64}$/i.test(roomId));
}
