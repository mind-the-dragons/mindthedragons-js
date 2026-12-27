// Builds what is published, into dist/:
//   mindthedragons.js    the Hatchling as one file with no dependencies, for "import"
//   mindthedragons.cjs   the same for "require"
//   types/               the types for "import", types-cjs/ the same for "require"
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const shared = { entryPoints: [join(root, "src/index.ts")], bundle: true, target: "es2022", logLevel: "warning" };
await build({ ...shared, format: "esm", outfile: join(dist, "mindthedragons.js") });
await build({ ...shared, format: "cjs", outfile: join(dist, "mindthedragons.cjs") });

// The types. TypeScript writes them with the source's ".ts" endings, so the endings are set here.
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.build.json")], { stdio: "inherit" });
mkdirSync(join(dist, "types-cjs"), { recursive: true });
for (const name of readdirSync(join(dist, "types"))) {
  const text = readFileSync(join(dist, "types", name), "utf8");
  const ending = (to) => text.replace(/(from\s+"\.\/[\w-]+)\.ts"/g, `$1.${to}"`);
  writeFileSync(join(dist, "types", name), ending("js"));
  writeFileSync(join(dist, "types-cjs", name.replace(/\.d\.ts$/, ".d.cts")), ending("cjs"));
}
