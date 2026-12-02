import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { unstable_splitSqlQuery } from "wrangler";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const output = join(root, ".openbot-build", "private-server");
const account = join(root, "apps", "auth-api");
const routes = join(account, "src", "routes");
const included = [
  "health/live.ts",
  "health/ready.ts",
  "[.]well-known/jwks[.]json.ts",
  "v1/auth/email",
  "v1/auth/access-token.ts",
  "v1/auth/logout.ts",
  "v1/me.ts",
  "v1/me/profile.ts",
  "v1/me/chat-color.ts",
  "v1/me/avatar.ts",
  "v1/me/analytics.ts",
  "v1/team-auth",
  "v1/mobile-auth",
  "v2/remote",
  "v2/server-claims",
];

async function sourceFiles(path) {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const file = join(path, entry.name);
      return entry.isDirectory() ? sourceFiles(file) : [file];
    }),
  );
  return nested.flat();
}

await mkdir(output, { recursive: true });
const paths = (await sourceFiles(routes))
  .map((file) => file.slice(routes.length + 1).replaceAll("\\", "/"))
  .filter((file) => file.endsWith(".ts") && included.some((name) => file === name || file.startsWith(name + "/")))
  .sort();
const importRoutes = paths.map((file, index) => `import { Route as route${index} } from "./${file}";`).join("\n");
await build({
  stdin: {
    contents: `${importRoutes}\nimport { privateAccountWorker } from "../../../../scripts/private-server/worker.mjs";\nexport default privateAccountWorker([${paths.map((_, index) => "route" + index).join(",")}]);`,
    resolveDir: routes,
    sourcefile: "private-routes.mjs",
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2023",
  conditions: ["workerd", "worker", "module"],
  external: ["node:*", "cloudflare:*"],
  loader: { ".md": "text", ".webp": "empty" },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.PROD": "false" },
  plugins: [
    {
      name: "private-http-routes",
      setup(plugin) {
        plugin.onResolve({ filter: /^@openpanel\/web$/ }, () => ({ path: "analytics", namespace: "disabled" }));
        plugin.onLoad({ filter: /.*/, namespace: "disabled" }, () => ({
          contents:
            'export class OpenPanelBase { constructor() { throw new Error("Private server analytics are disabled."); } } export class OpenPanel extends OpenPanelBase {}',
        }));
        plugin.onResolve({ filter: /^@tanstack\/solid-router$/ }, (args) =>
          args.importer.startsWith(routes) ? { path: "private-http-route", namespace: "private" } : undefined,
        );
        plugin.onLoad({ filter: /.*/, namespace: "private" }, () => ({
          contents: "export const createFileRoute = (path) => ({server}) => ({path, handlers:server.handlers});",
        }));
      },
    },
  ],
  outfile: join(output, "account.mjs"),
});
await build({
  entryPoints: [join(root, "remote", "api", "src", "index.ts")],
  outfile: join(output, "signal.mjs"),
  bundle: true,
  platform: "node",
  target: "es2023",
  conditions: ["bun"],
  format: "esm",
  external: ["bun", "bun:*", "bufferutil", "utf-8-validate", "zlib-sync"],
  banner: {
    js: 'import{createRequire as _privateRequire}from"node:module";const require=_privateRequire(import.meta.url);',
  },
});
const directory = join(account, "migrations");
const migrations = [];
for (const name of (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort()) {
  const sql = await readFile(join(directory, name), "utf8");
  migrations.push({ name, statements: unstable_splitSqlQuery(sql) });
}
await writeFile(join(output, "migrations.json"), JSON.stringify(migrations));
for (const file of ["run.mjs", "package.json", "package-lock.json", "install.sh"])
  await cp(join(here, file), join(output, file));
await cp(join(root, "LICENSE"), join(output, "LICENSE"));
await cp(join(root, "NOTICE"), join(output, "NOTICE"));
console.log(`Built ${paths.length} upstream API routes, ${migrations.length} D1 migrations, and Signal in ${output}.`);
