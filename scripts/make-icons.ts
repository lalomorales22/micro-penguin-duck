// Draws the home-screen icons from static/icon.svg. Run it after changing the icon:
//   node scripts/make-icons.ts
// Phones want plain square pictures and round the corners themselves, so the
// mark is drawn full-bleed on the app's ink colour.
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { PROJECT_ROOT } from "../shared/sim/node.ts";

const svg = fs.readFileSync(path.join(PROJECT_ROOT, "static", "icon.svg"), "utf8").replace(/rx="15"/, 'rx="0"');
const browser = await puppeteer.launch({ executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
try {
  const page = await browser.newPage();
  for (const size of [180, 512]) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.setContent(`<style>html,body{margin:0;background:#12233a}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    const file = path.join(PROJECT_ROOT, "static", `icon-${size}.png`);
    await page.screenshot({ path: file as `${string}.png`, type: "png" });
    console.log(`wrote ${path.relative(PROJECT_ROOT, file)}`);
  }
} finally {
  await browser.close();
}
