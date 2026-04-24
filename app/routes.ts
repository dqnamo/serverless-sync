import type { RouteConfig } from "@react-router/dev/routes";
import { index, layout } from "@react-router/dev/routes";

export default [
  layout("routes/layout.tsx", [index("routes/page.tsx")]),
] satisfies RouteConfig;
