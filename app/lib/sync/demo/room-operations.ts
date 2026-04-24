import {
  createSyncModel,
  defineMutator,
  defineQuery,
  defineSyncSchema,
  type JsonValue,
  type SerializedOperationNode,
} from "@/lib/sync/client";

type MessageTable = {
  id: string;
  room_id: string;
  author_name: string;
  body: string;
  created_at: number;
  last_modified_by: string;
};

type DemoDatabase = {
  messages: MessageTable;
};

type SendMessageArgs = {
  roomId: string;
  authorName: string;
  body: string;
  createdAt?: number;
  id?: string;
  lastModifiedBy?: string;
};

export const ROOM_MESSAGES_QUERY = "roomMessages" as const;
export const SEND_MESSAGE_MUTATOR = "sendMessage" as const;
export const ALLOWED_QUERY_OPERATIONS = [ROOM_MESSAGES_QUERY] as const;
export const ALLOWED_MUTATION_OPERATIONS = [SEND_MESSAGE_MUTATOR] as const;

let coldDbPromise: Promise<{
  db: import("kysely").Kysely<DemoDatabase>;
}> | null = null;

export const chatSyncModel = createSyncModel({
  schema: defineSyncSchema({
    collections: {
      messages: {
        primaryKey: "id",
        columns: {
          id: "text",
          room_id: "text",
          author_name: "text",
          body: "text",
          created_at: "integer",
          last_modified_by: "text",
        },
      },
    },
  }),
  queries: [
    defineQuery<{ roomId: string }>({
      name: ROOM_MESSAGES_QUERY,
      rootCollection: "messages",
      requiredPredicates: [{ arg: "roomId", column: "room_id", operator: "=" }],
      normalizeArgs: (args) => ({ roomId: args.roomId }),
      async buildOperation(args) {
        const { db } = await getColdDb();

        return serializeOperationNode(
          db
            .selectFrom("messages")
            .select([
              "id",
              "room_id",
              "author_name",
              "body",
              "created_at",
              "last_modified_by",
            ])
            .where("room_id", "=", args.roomId)
            .orderBy("created_at", "asc"),
        );
      },
    }),
  ],
  mutators: [
    defineMutator<SendMessageArgs>({
      name: SEND_MESSAGE_MUTATOR,
      collection: "messages",
      kind: "insert",
      requiredValues: [{ arg: "roomId", column: "room_id" }],
      normalizeArgs: (args) => ({
        roomId: args.roomId,
        authorName: args.authorName,
        body: args.body,
      }),
      async buildOperation(args, context) {
        const { db } = await getColdDb();

        return serializeOperationNode(
          db
            .insertInto("messages")
            .values({
              id: args.id ?? crypto.randomUUID(),
              room_id: args.roomId,
              author_name: args.authorName,
              body: args.body,
              created_at: args.createdAt ?? Date.now(),
              last_modified_by: args.lastModifiedBy ?? context.clientId,
            })
            .onConflict((oc) => oc.column("id").doNothing())
            .returningAll(),
        );
      },
    }),
  ],
});

function serializeOperationNode(builder: {
  compile(): { query: unknown };
}): SerializedOperationNode {
  return {
    kind: "operation_node",
    node: builder.compile().query as Record<string, JsonValue>,
  };
}

async function getColdDb() {
  if (!coldDbPromise) {
    coldDbPromise = createColdDb();
  }

  return coldDbPromise;
}

async function createColdDb() {
  const {
    DummyDriver,
    Kysely,
    SqliteAdapter,
    SqliteIntrospector,
    SqliteQueryCompiler,
  } = await import("kysely");

  const db = new Kysely<DemoDatabase>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new SqliteIntrospector(instance),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });

  return { db };
}
