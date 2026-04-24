import { fileURLToPath, URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./app", import.meta.url)),
    },
  },
  plugins: [
    cloudflare({
      viteEnvironment: {
        name: "ssr",
      },
    }),
    reactRouter(),
    tailwindcss(),
    ssrFalseEsmEnvBrowser(),
  ],
});

function ssrFalseEsmEnvBrowser() {
  const falseModulePath = fileURLToPath(
    new URL("./node_modules/esm-env/false.js", import.meta.url),
  );

  return {
    name: "ssr-false-esm-env-browser",
    enforce: "pre" as const,
    resolveId(
      id: string,
      _importer: string | undefined,
      options: { ssr?: boolean } = {},
    ) {
      if (options.ssr && id === "esm-env/browser") {
        return falseModulePath;
      }

      return null;
    },
  };
}
