import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import chokidar from "chokidar";

const projectRoot = process.cwd();
const routesDirectory = path.join(projectRoot, "app", "routes");
const outputPath = path.join(projectRoot, "app", "routes.ts");

async function main() {
  if (process.argv.includes("--watch")) {
    await generateRoutes();
    await watchRoutes();
    return;
  }

  await generateRoutes();
}

async function generateRoutes() {
  const root = createNode("root", "");
  const routeFiles = await listRouteFiles(routesDirectory);

  for (const absoluteFilePath of routeFiles) {
    const relativeFilePath = toPosixPath(
      path.relative(path.join(projectRoot, "app"), absoluteFilePath),
    );
    const relativeDirectory = toPosixPath(
      path.relative(routesDirectory, path.dirname(absoluteFilePath)),
    );
    const fileName = path.basename(absoluteFilePath);
    const segments =
      relativeDirectory === "" ? [] : relativeDirectory.split("/");
    const targetNode =
      fileName === "page.tsx" && segments.at(-1) === "_index"
        ? ensureNode(root, segments.slice(0, -1))
        : ensureNode(root, segments);

    if (fileName === "page.tsx") {
      targetNode.pageFile = relativeFilePath;
    } else if (fileName === "layout.tsx") {
      targetNode.layoutFile = relativeFilePath;
    }
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  const nextContent = formatRoutesContent(renderRoutesFile(root));
  const didWrite = await writeIfChanged(outputPath, nextContent);
  if (didWrite) {
    console.log(
      `[thirdrail] generated ${path.relative(projectRoot, outputPath)}`,
    );
  }
}

function formatRoutesContent(content) {
  const biome = path.join(
    projectRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "biome.cmd" : "biome",
  );
  if (!existsSync(biome)) {
    return content;
  }
  return execFileSync(biome, ["format", "--stdin-file-path", outputPath], {
    cwd: projectRoot,
    input: content,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
}

async function watchRoutes() {
  const watcher = chokidar.watch(routesDirectory, {
    ignoreInitial: true,
  });

  let timer;

  const scheduleGenerate = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        await generateRoutes();
      } catch (error) {
        console.error(formatError(error));
      }
    }, 50);
  };

  watcher.on("add", scheduleGenerate);
  watcher.on("addDir", scheduleGenerate);
  watcher.on("unlink", scheduleGenerate);
  watcher.on("unlinkDir", scheduleGenerate);
  watcher.on("error", (error) =>
    console.error(`[thirdrail] watcher error: ${formatError(error)}`),
  );

  console.log(
    `[thirdrail] watching ${path.relative(projectRoot, routesDirectory)} for changes...`,
  );
}

function createNode(kind, dirName) {
  return {
    kind,
    dirName,
    pageFile: null,
    layoutFile: null,
    children: [],
  };
}

function ensureNode(root, segments) {
  let currentNode = root;

  for (const segment of segments) {
    let nextNode = currentNode.children.find(
      (child) => child.dirName === segment,
    );
    if (!nextNode) {
      nextNode = createNode(segmentKind(segment), segment);
      currentNode.children.push(nextNode);
    }
    currentNode = nextNode;
  }

  return currentNode;
}

function segmentKind(segment) {
  if (segment.startsWith("(") && segment.endsWith(")")) {
    return "group";
  }

  if (segment === "$") {
    return "catchAll";
  }

  if (segment.startsWith("$")) {
    return "dynamic";
  }

  return "static";
}

async function listRouteFiles(directory) {
  const entries = await collectFiles(directory);
  return entries
    .filter((filePath) =>
      /\/(page\.tsx|layout\.tsx)$/.test(toPosixPath(filePath)),
    )
    .sort();
}

async function collectFiles(directory) {
  let entries = [];
  for (const entry of await import("node:fs/promises").then((fs) =>
    fs.readdir(directory, { withFileTypes: true }),
  )) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      entries = entries.concat(await collectFiles(absolutePath));
      continue;
    }
    if (entry.isFile()) {
      entries.push(absolutePath);
    }
  }
  return entries;
}

function renderRoutesFile(root) {
  const body = renderPathlessEntries(root, 1);
  const imports = new Set();

  if (body.some((entry) => entry.includes("index("))) {
    imports.add("index");
  }
  if (body.some((entry) => entry.includes("layout("))) {
    imports.add("layout");
  }
  if (body.some((entry) => entry.includes("route("))) {
    imports.add("route");
  }
  if (body.some((entry) => entry.includes("...prefix("))) {
    imports.add("prefix");
  }

  return `import type { RouteConfig } from "@react-router/dev/routes";
import { ${Array.from(imports).sort().join(", ")} } from "@react-router/dev/routes";

export default [
${body.join(",\n")}
] satisfies RouteConfig;
`;
}

function renderPathlessEntries(node, depth) {
  const entries = [];
  const innerDepth = node.layoutFile ? depth + 1 : depth;

  if (node.pageFile) {
    entries.push(`${indent(innerDepth)}index(${quote(node.pageFile)})`);
  }

  for (const child of sortChildren(node.children)) {
    entries.push(...renderNodeEntries(child, innerDepth));
  }

  if (node.layoutFile) {
    return [
      `${indent(depth)}layout(${quote(node.layoutFile)}, [
${entries.join(",\n")}
${indent(depth)}])`,
    ];
  }

  return entries;
}

function renderNodeEntries(node, depth) {
  if (node.kind === "group") {
    return renderPathlessEntries(node, depth);
  }

  const segment = routeSegment(node);
  const childEntries = sortChildren(node.children).flatMap((child) =>
    renderNodeEntries(child, depth + 1),
  );

  if (node.layoutFile) {
    if (node.pageFile) {
      return [
        `${indent(depth)}route(${quote(segment)}, ${quote(node.layoutFile)}, [
${indent(depth + 1)}index(${quote(node.pageFile)})${childEntries.length > 0 ? `,\n${childEntries.join(",\n")}` : ""}
${indent(depth)}])`,
      ];
    }

    if (childEntries.length > 0) {
      return [
        `${indent(depth)}...prefix(${quote(segment)}, [
${indent(depth + 1)}layout(${quote(node.layoutFile)}, [
${childEntries.join(",\n")}
${indent(depth + 1)}])
${indent(depth)}])`,
      ];
    }

    return [
      `${indent(depth)}route(${quote(segment)}, ${quote(node.layoutFile)})`,
    ];
  }

  if (node.pageFile) {
    const entries = [
      `${indent(depth)}route(${quote(segment)}, ${quote(node.pageFile)})`,
    ];

    if (childEntries.length > 0) {
      entries.push(`${indent(depth)}...prefix(${quote(segment)}, [
${childEntries.join(",\n")}
${indent(depth)}])`);
    }

    return entries;
  }

  if (childEntries.length > 0) {
    return [
      `${indent(depth)}...prefix(${quote(segment)}, [
${childEntries.join(",\n")}
${indent(depth)}])`,
    ];
  }

  return [];
}

function routeSegment(node) {
  if (node.kind === "dynamic") {
    return `:${node.dirName.slice(1)}`;
  }

  if (node.kind === "catchAll") {
    return "*";
  }

  return node.dirName;
}

function sortChildren(children) {
  return [...children].sort((left, right) =>
    left.dirName.localeCompare(right.dirName),
  );
}

function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

function indent(depth) {
  return "  ".repeat(depth);
}

function quote(value) {
  return JSON.stringify(value);
}

async function writeIfChanged(filePath, nextContent) {
  const currentContent = await readIfExists(filePath);
  if (currentContent === nextContent) {
    return false;
  }
  await writeFile(filePath, nextContent);
  return true;
}

async function readIfExists(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

function formatError(error) {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

await main();
