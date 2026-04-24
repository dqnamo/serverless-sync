import assert from "node:assert/strict";
import test from "node:test";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import type { RegisteredQuery, SerializedOperationNode } from "./contracts";
import {
  analyzeActiveSubscription,
  changeAffectsActiveSubscription,
} from "./live-query";

type DemoDatabase = {
  messages: {
    id: string;
    room_id: string;
    author_name: string;
    body: string;
    created_at: number;
    last_modified_by: string;
  };
  rooms: {
    id: string;
    slug: string;
  };
};

const registeredRoomMessages: RegisteredQuery = {
  root_collection: "messages",
  primary_key: "id",
  dependencies: ["messages"],
};

test("analyzes a room-scoped message query as precise and matches only the same room", async () => {
  const db = createColdDb();
  const operation = serializeOperationNode(
    db
      .selectFrom("messages")
      .selectAll()
      .where("room_id", "=", "room-a")
      .orderBy("created_at", "asc"),
  );

  const subscription = analyzeActiveSubscription({
    instanceKey: 'roomMessages:{"roomId":"room-a"}',
    operationName: "roomMessages",
    operation,
    registeredQuery: registeredRoomMessages,
  });

  assert.equal(subscription.precision, "precise");
  assert.deepEqual(subscription.predicate, [
    {
      column: "room_id",
      operator: "=",
      value: "room-a",
    },
  ]);

  assert.equal(
    changeAffectsActiveSubscription(
      {
        change_id: 1,
        table_name: "messages",
        record_id: "m1",
        operation: "insert",
        changed_at: 1,
        client_id: "client-a",
        payload: {
          id: "m1",
          room_id: "room-a",
          author_name: "Ada",
          body: "hello",
          created_at: 1,
          last_modified_by: "client-a",
        },
        previous_payload: null,
      },
      subscription,
    ),
    true,
  );

  assert.equal(
    changeAffectsActiveSubscription(
      {
        change_id: 2,
        table_name: "messages",
        record_id: "m2",
        operation: "insert",
        changed_at: 2,
        client_id: "client-b",
        payload: {
          id: "m2",
          room_id: "room-b",
          author_name: "Grace",
          body: "hi",
          created_at: 2,
          last_modified_by: "client-b",
        },
        previous_payload: null,
      },
      subscription,
    ),
    false,
  );
});

test("falls back to coarse invalidation for unsupported joined queries", async () => {
  const db = createColdDb();
  const operation = serializeOperationNode(
    db
      .selectFrom("messages")
      .innerJoin("rooms", "rooms.id", "messages.room_id")
      .selectAll()
      .where("rooms.slug", "=", "general"),
  );

  const subscription = analyzeActiveSubscription({
    instanceKey: "joined:general",
    operationName: "joinedMessages",
    operation,
    registeredQuery: {
      root_collection: "messages",
      primary_key: "id",
      dependencies: ["messages", "rooms"],
    },
  });

  assert.equal(subscription.precision, "coarse");
  assert.equal(subscription.predicate, undefined);
  assert.equal(
    changeAffectsActiveSubscription(
      {
        change_id: 3,
        table_name: "messages",
        record_id: "m3",
        operation: "insert",
        changed_at: 3,
        client_id: "client-c",
        payload: {
          id: "m3",
          room_id: "room-c",
          author_name: "Linus",
          body: "coarse",
          created_at: 3,
          last_modified_by: "client-c",
        },
        previous_payload: null,
      },
      subscription,
    ),
    true,
  );
});

function createColdDb() {
  return new Kysely<DemoDatabase>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new SqliteIntrospector(instance),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
}

function serializeOperationNode(builder: {
  compile(): { query: unknown };
}): SerializedOperationNode {
  return {
    kind: "operation_node",
    node: builder.compile().query as SerializedOperationNode["node"],
  };
}
