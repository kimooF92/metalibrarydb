import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const connected = process.argv.includes("--connected");
const outdir = connected ? "dist-connected" : "dist";
const output = new URL("./" + outdir + "/", import.meta.url);
await mkdir(output, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: connected
    ? { panel: "src/connected.tsx", background: "src/broker.js", library: "src/library.js" }
    : { panel: "src/panel.tsx", background: "src/background.js" },
  bundle: true,
  outdir,
  target: "chrome116",
  platform: "browser",
  jsx: "automatic",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
});
await copyFile(new URL("panel.html", import.meta.url), new URL("panel.html", output));
const manifest = connected ? "manifest.connected.json" : "manifest.json";
await copyFile(new URL(manifest, import.meta.url), new URL("manifest.json", output));
if (connected) {
  const path = new URL("panel.html", output);
  await writeFile(path, (await readFile(path, "utf8")).replace(" · Preview", ""));
}
