// Usage: node .claude/skills/verify/screenshot.js <path> <out.png> [width]
// Screenshots a page of the running dev server and fails on page errors.
const { chromium } = require("playwright");

(async () => {
  const [path = "/studio", out = "screenshot.png", width = "1280"] = process.argv.slice(2);
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: Number(width), height: 800 },
    deviceScaleFactor: 2,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`http://localhost:5173${path}`, { waitUntil: "networkidle" });
  await page.screenshot({ path: out });
  await browser.close();
  console.log(`${path} -> ${out}`);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
})();
