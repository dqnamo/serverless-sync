import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { JsonValue, SyncRow } from "./contracts";
import {
  ServerlessSyncClient,
  type ServerlessSyncEngineConfig,
  type SyncModel,
} from "./engine";

const SyncEngineContext = createContext<ServerlessSyncClient | null>(null);

export type SyncProviderProps = {
  children: ReactNode;
  clientIdStorage?: ServerlessSyncEngineConfig["clientIdStorage"];
  connectorUrl?: string;
  getAccessToken?: () => string | null | Promise<string | null>;
  model: SyncModel;
  mutationUrl: string;
  queryUrl: string;
  storageNamespace?: string;
};

export function SyncProvider({
  children,
  clientIdStorage,
  connectorUrl,
  getAccessToken,
  model,
  mutationUrl,
  queryUrl,
  storageNamespace,
}: SyncProviderProps) {
  const configRef = useRef<ServerlessSyncEngineConfig>({
    clientIdStorage,
    connectorUrl,
    getAccessToken,
    model,
    mutationUrl,
    queryUrl,
    storageNamespace,
  });
  configRef.current = {
    clientIdStorage,
    connectorUrl,
    getAccessToken,
    model,
    mutationUrl,
    queryUrl,
    storageNamespace,
  };

  const client = useMemo(
    () =>
      new ServerlessSyncClient({
        clientIdStorage,
        connectorUrl,
        getAccessToken: getAccessToken
          ? () => {
              const fn = configRef.current.getAccessToken;
              return fn ? fn() : null;
            }
          : undefined,
        model,
        mutationUrl,
        queryUrl,
        storageNamespace,
      }),
    [
      clientIdStorage,
      connectorUrl,
      model,
      mutationUrl,
      queryUrl,
      storageNamespace,
      getAccessToken,
    ],
  );

  return (
    <SyncEngineContext.Provider value={client}>
      {children}
    </SyncEngineContext.Provider>
  );
}

export function useSyncClient(): ServerlessSyncClient {
  const client = useContext(SyncEngineContext);
  if (!client) {
    throw new Error("useSyncClient must be used within SyncProvider");
  }
  return client;
}

export function useQuery<Args>(queryName: string, args: Args) {
  const client = useSyncClient();
  const [data, setData] = useState<SyncRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<
    "error" | "idle" | "loading" | "success"
  >("loading");
  const argsRef = useRef(args);
  argsRef.current = args;
  const argsKey = useMemo(() => stableSerialize(args), [args]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: argsKey intentionally represents serialized args changes.
  useEffect(() => {
    setStatus("loading");
    setError(null);
    const currentArgs = argsRef.current;

    const unsubscribe = client.subscribeQuery(
      queryName,
      currentArgs,
      (rows) => {
        setData(rows);
        setStatus("success");
      },
    );

    void client.query(queryName, currentArgs).catch((caughtError) => {
      const message =
        caughtError instanceof Error
          ? caughtError.message
          : "Unknown query error";
      setError(message);
      setStatus("error");
    });

    return unsubscribe;
  }, [argsKey, client, queryName]);

  return {
    data,
    error,
    refetch: () => client.query(queryName, argsRef.current),
    status,
  };
}

export function useMutator<Args extends JsonValue>(
  mutatorName: string,
): (args: Args) => Promise<void> {
  const client = useSyncClient();

  return (args) => client.mutate(mutatorName, args);
}

export const useSync = useSyncClient;
export const useSyncEngine = useSyncClient;

function stableSerialize(value: unknown): string {
  if (value == null) {
    return "null";
  }

  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableSerialize(entry)).join(",")}]`;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableSerialize(entry)}`).join(",")}}`;
  }

  return JSON.stringify(String(value));
}
