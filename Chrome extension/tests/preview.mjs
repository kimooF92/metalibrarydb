import assert from "node:assert/strict";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const context = await chromium.launchPersistentContext("", {
  channel: "chromium", headless: true,
  args: ["--disable-extensions-except=" + dist, "--load-extension=" + dist],
});
try {
  context.setDefaultTimeout(6000);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const config = await worker.evaluate(async () => ({
    permissions: chrome.runtime.getManifest().permissions,
    panel: await chrome.sidePanel.getOptions({}),
    behavior: await chrome.sidePanel.getPanelBehavior(),
  }));
  assert.deepEqual(config.permissions, ["sidePanel"]);
  assert.equal(config.panel.path, "panel.html");
  assert.equal(config.behavior.openPanelOnActionClick, true);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
  const button = name => page.getByRole("button", {name, exact:true});
  const tab = name => page.getByRole("tab", {name});
  async function checkHoverContrast(control) {
    await control.hover();
    const ratio = await control.evaluate(element => {
      const style = getComputedStyle(element);
      const ctx = document.createElement("canvas").getContext("2d");
      function luminance(color) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r,g,b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const c = channel / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126*r + 0.7152*g + 0.0722*b;
      }
      const fg = luminance(style.color);
      const bg = luminance(style.backgroundColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    assert.ok(ratio >= 4.5, control + " hover contrast " + ratio);
  }
  await page.goto(new URL("panel.html", worker.url()).href);
  await page.locator(".metrics").waitFor();
  assert.deepEqual(await page.locator(".metrics strong").allTextContents(), ["15","7","5","3"]);
  const scan = button("Start Apify scan Demo");
  await scan.click();
  await button("Cancel").click();
  await page.getByText(/Preview cancelled/).waitFor();
  await scan.click();
  await tab("Ads").click();
  await page.getByRole("combobox", {name:"Sort by"}).selectOption("Most copies");
  await page.locator("article").first().getByText(/3 copies/).waitFor();
  await tab("Summary").click();
  await page.getByText(/Preview complete/).waitFor();
  await page.getByRole("textbox", {name:"Download folder"}).fill("Test creatives");
  await tab("Download").click();
  assert.equal(await page.getByRole("textbox", {name:"Download folder"}).inputValue(), "Test creatives");
  await tab("Summary").click();
  await button("Image Winners 4").click();
  assert.equal(await page.locator("article").count(), 4);
  await button("Save Image1").click();
  await tab("Saved").click();
  assert.equal(await page.locator("article").count(), 1);
  await tab("Saved").press("ArrowRight");
  await page.getByLabel("Winner days").fill("8");
  await button("Apply thresholds").click();
  await page.getByText("Scaling days must be below Winner days.").waitFor();
  await page.getByLabel("Winner days").fill("40");
  await button("Apply thresholds").click();
  await tab("Summary").click();
  assert.equal(await page.locator(".metrics strong").nth(1).textContent(), "3");
  await page.locator(".destination").first().click();
  assert.equal(await page.locator("article").count(), 5);
  await button("Summary").click();
  await button("Dark theme").click();
  await page.reload();
  await button("Light theme").waitFor();
  assert.equal(await button("Dark theme").getAttribute("aria-pressed"), "true");
  await tab("Saved").click();
  assert.equal(await page.locator("article").count(), 1);
  await button("Save Image1").click();
  await page.getByText("No saved ads yet").waitFor();
  await button("Explore sample ads").click();
  await button("Save Image1").click();
  await tab("Download").click();
  await button("Winners").click();
  await button("Images").click();
  await page.getByText("7 ads", {exact:true}).waitFor();
  await page.getByText("1 ZIP · 4 files").waitFor();
  await button("Separate files").click();
  await page.getByText("4 files selected").waitFor();
  const output = new URL("../.test-output/", import.meta.url);
  await mkdir(output, {recursive:true});
  for (const theme of ["dark","light"]) {
    if (theme === "light") await button("Light theme").click();
    await tab("Summary").click();
    await checkHoverContrast(scan);
    await tab("Settings").click();
    await checkHoverContrast(button("Apply thresholds"));
    await checkHoverContrast(button(theme === "light" ? "Light" : "Dark"));
    for (const width of [320,340,380,420]) {
      await page.setViewportSize({width,height:800});
      for (const name of ["Settings","Saved","Download","Ads","Summary"]) {
        await tab(name).click();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " " + width);
        if (name === "Summary") {
          const tops = await page.locator(".metrics strong").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
          assert.equal(new Set(tops).size, 1);
        }
        if (width === 340) await page.screenshot({path:fileURLToPath(new URL(theme + name + ".png",output)), fullPage:true});
      }
      await page.screenshot({path:fileURLToPath(new URL(theme + width + ".png",output)),fullPage:true});
    }
  }
  assert.deepEqual(errors, []);
  console.log("Unpacked MV3, toolbar behavior, sample filters, settings, bookmarks, theme, layouts and offline checks passed.");
} finally {
  await context.close();
}
