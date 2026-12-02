import { build } from "esbuild";

await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "dist/extension.js",
  external: ["vscode"],
  sourcemap: false,
  minify: true,
});
