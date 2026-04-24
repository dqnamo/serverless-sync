import assert from "node:assert/strict";
import test from "node:test";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import type {
  RegisteredMutator,
  RegisteredQuery,
  SerializedOperationNode,
} from "./contracts";
import {
  validateMutationOperation,
  validateQueryOperation,
} from "./operation-validation";

type DemoDatabase = {
  messages: {
    body: string;
    id: string;
    room_id: string;
  };
  rooms: {
    id: string;
  };
};

const registeredMessagesQuery: RegisteredQuery = {
  dependencies: ["messages"],
  primary_key: "id",
  required_predicates: [{ arg: "roomId", column: "room_id", operator: "=" }],
  root_collection: "messages",
};

const registeredInsertMessage: RegisteredMutator = {
  collection: "messages",
  mutation_kind: "insert",
  primary_key: "id",
  required_values: [{ arg: "roomId", column: "room_id" }],
};

test("validates query operations against registered root collection", () => {
  const db = createColdDb();

  assert.equal(
    validateQueryOperation(
      { roomId: "room-1" },
      serializeOperationNode(
        db.selectFrom("messages").selectAll().where("room_id", "=", "room-1"),
      ),
      registeredMessagesQuery,
    ),
    null,
  );
  assert.equal(
    validateQueryOperation(
      { roomId: "room-1" },
      serializeOperationNode(db.selectFrom("rooms").selectAll()),
      registeredMessagesQuery,
    ),
    "query operation root collection does not match registration",
  );
  assert.equal(
    validateQueryOperation(
      { roomId: "room-1" },
      serializeOperationNode(
        db.selectFrom("messages").selectAll().where("room_id", "=", "room-2"),
      ),
      registeredMessagesQuery,
    ),
    "query operation predicates do not match authorized args",
  );
});

test("validates mutation operations against registered collection and kind", () => {
  const db = createColdDb();

  assert.equal(
    validateMutationOperation(
      { roomId: "room-1" },
      serializeOperationNode(
        db.insertInto("messages").values({
          body: "hello",
          id: "message-1",
          room_id: "room-1",
        }),
      ),
      registeredInsertMessage,
    ),
    null,
  );
  assert.equal(
    validateMutationOperation(
      { roomId: "room-1" },
      serializeOperationNode(
        db
          .updateTable("messages")
          .set({ body: "edited" })
          .where("id", "=", "message-1"),
      ),
      registeredInsertMessage,
    ),
    "mutation operation kind does not match registration",
  );
  assert.equal(
    validateMutationOperation(
      { roomId: "room-1" },
      serializeOperationNode(db.insertInto("rooms").values({ id: "room-1" })),
      registeredInsertMessage,
    ),
    "mutation operation collection does not match registration",
  );
  assert.equal(
    validateMutationOperation(
      { roomId: "room-1" },
      serializeOperationNode(
        db.insertInto("messages").values({
          body: "hello",
          id: "message-1",
          room_id: "room-2",
        }),
      ),
      registeredInsertMessage,
    ),
    "mutation operation values do not match authorized args",
  );
});

function serializeOperationNode(builder: {
  compile(): { query: unknown };
}): SerializedOperationNode {
  return {
    kind: "operation_node",
    node: builder.compile().query as SerializedOperationNode["node"],
  };
}

function createColdDb() {
  return new Kysely<DemoDatabase>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
}
