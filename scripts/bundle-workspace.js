import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";

await mkdir("dist/web/workspace", { recursive: true });
await build({
  entryPoints: ["src/web/workspace/app.ts"],
  outfile: "dist/web/workspace/workspace.js",
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022"],
  legalComments: "eof",
});
for (const file of ["index.html", "workspace.css"]) {
  await cp(`src/web/workspace/${file}`, `dist/web/workspace/${file}`);
}
