import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<Env>();

export function withEnv<T>(env: Env, fn: () => T | Promise<T>): T | Promise<T> {
  return store.run(env, fn);
}

export function getEnv(): Env {
  const env = store.getStore();

  if (!env) {
    throw new Error("getEnv() called outside of a request context");
  }

  return env;
}
