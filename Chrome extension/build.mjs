import { build } from "esbuild";
import sharp from "sharp";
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
const config = JSON.parse(await readFile(new URL(manifest, import.meta.url), "utf8"));
const icons = {};
for (const size of [16, 24, 32, 48, 128]) {
  const name = `icon-${size}.png`;
  const target = new URL(name, output);
  if (size === 32) {
    await copyFile(new URL("../public/favicon.png", import.meta.url), target);
  } else {
    const source = fileURLToPath(new URL("../public/icon.png", import.meta.url));
    await sharp(source).resize(size, size).png().toFile(fileURLToPath(target));
  }
  icons[size] = name;
}
config.icons = icons;
config.action.default_icon = icons;
await writeFile(new URL("manifest.json", output), JSON.stringify(config, null, 2) + "\n");
if (connected) {
  const path = new URL("panel.html", output);
  await writeFile(path, (await readFile(path, "utf8")).replace(" · Preview", ""));
}
