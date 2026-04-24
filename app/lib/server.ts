import { getEnv } from "./context";

export function server<TArgs extends unknown[], TReturn>(
  fn: (env: Env, ...args: TArgs) => Promise<TReturn>,
) {
  return (...args: TArgs): Promise<TReturn> => fn(getEnv(), ...args);
}
