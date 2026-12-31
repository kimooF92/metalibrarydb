import { build } from "esbuild";
import sharp from "sharp";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const connected = process.argv.includes("--connected");
const pilotOrigin = connected ? process.env.EXTENSION_PILOT_ORIGIN : undefined;
if (pilotOrigin && (URL.parse(pilotOrigin)?.origin !== pilotOrigin || !pilotOrigin.startsWith("https://")))
  throw Error("EXTENSION_PILOT_ORIGIN must be an HTTPS origin with no path or trailing slash.");
const appOrigin = pilotOrigin || "https://metalibrarydb.vercel.app";
const outdir = connected ? (pilotOrigin ? "dist-pilot" : "dist-connected") : "dist";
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
  define: {
    "process.env.NODE_ENV": '"production"',
    __EXTENSION_APP_ORIGIN__: JSON.stringify(appOrigin),
    __EXTENSION_SESSION_KEY__:JSON.stringify(pilotOrigin ? "session:"+appOrigin : "session"),
  },
  logLevel: "info",
});
await copyFile(new URL("panel.html", import.meta.url), new URL("panel.html", output));
const manifest = connected ? "manifest.connected.json" : "manifest.json";
const config = JSON.parse(await readFile(new URL(manifest, import.meta.url), "utf8"));
if (pilotOrigin) {
  const production = "https://metalibrarydb.vercel.app";
  config.host_permissions = config.host_permissions.map(value=>value.replace(production,appOrigin));
  config.content_security_policy.extension_pages = config.content_security_policy.extension_pages.replace(production,appOrigin);
}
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
  if (process.argv.includes("--package")) {
    const {utils,write} = await import("cfb");
    const archive = utils.cfb_new();
    const files = ["manifest.json","panel.html","panel.js","panel.css","background.js","library.js","library.css",...Object.values(icons)];
    for (const name of files) utils.cfb_add(archive,name,await readFile(new URL(name,output)));
    const releases = new URL(".release/",import.meta.url);
    await mkdir(releases,{recursive:true});
    const filename = "meta-brand-result-"+config.version+(pilotOrigin ? "-staging" : "")+".zip";
    await writeFile(new URL(filename,releases),write(archive,{fileType:"zip",type:"buffer"}));
    console.log(fileURLToPath(new URL(filename,releases)));
  }
}
