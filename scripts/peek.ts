// Look at the running app the way a person would: open it in Chrome at a given
// size, optionally click around, and save a picture. Used while building.
//   node scripts/peek.ts --out shot.png [--url http://localhost:4747] [--size 390x844] [--wait 2500] [--do "js"]...
import puppeteer from "puppeteer-core";

const args = process.argv.slice(2);
const opt = (name: string, fallback = ""): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const all = (name: string): string[] => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));

const [width, height] = opt("size", "1280x800").split("x").map(Number);
const mobile = width < 700;
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", "--hide-scrollbars", "--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: Number(opt("scale", "2")), isMobile: mobile, hasTouch: mobile });
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warn") problems.push(`${message.type()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${(error as Error).message}`));
  page.on("requestfailed", (request) => problems.push(`failed: ${request.url()} ${request.failure()?.errorText ?? ""}`));
  // Helpers the --do steps can use: shot("file.png"), tap("Button text" or "css selector"), sleep(ms), type(selector, text).
  const dir = opt("dir", ".");
  await page.exposeFunction("shot", async (name: string) => {
    await page.screenshot({ path: `${dir}/${name}` as `${string}.png` });
    console.log(`saved ${dir}/${name}`);
  });
  await page.evaluateOnNewDocument(`
    window.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.find = (what, scope) => {
      const root = scope ? document.querySelector(scope) : document;
      if (!root) return null;
      try { const hit = root.querySelector(what); if (hit) return hit; } catch {}
      const all = [...root.querySelectorAll('button, a, [role=tab], [role=menuitem], summary, label')];
      return all.find((el) => el.textContent.trim() === what) ?? all.find((el) => el.textContent.trim().startsWith(what)) ?? all.find((el) => (el.getAttribute('aria-label') ?? '').startsWith(what)) ?? null;
    };
    window.tap = async (what, scope) => {
      const el = window.find(what, scope);
      if (!el) throw new Error('nothing to tap: ' + what);
      el.scrollIntoView({ block: 'center' });
      el.click();
      await window.sleep(350);
      return 'tapped ' + what;
    };
    window.type = async (selector, text) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error('nothing to type in: ' + selector);
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await window.sleep(150);
    };
  `);
  await page.goto(opt("url", "http://localhost:4747"), { waitUntil: "networkidle2", timeout: 30_000 });
  await new Promise((r) => setTimeout(r, Number(opt("wait", "2500"))));
  let n = 0;
  for (const step of all("do")) {
    const result = await page.evaluate(`(async () => { ${step} })()`).catch((error: Error) => `FAILED: ${error.message.split("\n")[0]}`);
    if (result !== undefined && result !== null) console.log(`do[${n}] →`, JSON.stringify(result));
    n++;
    await new Promise((r) => setTimeout(r, Number(opt("pause", "900"))));
  }
  const out = opt("out");
  if (out) await page.screenshot({ path: out as `${string}.png` });
  for (const problem of problems) console.log(problem);
  console.log(out ? `saved ${out}` : "done");
} finally {
  await browser.close();
}
