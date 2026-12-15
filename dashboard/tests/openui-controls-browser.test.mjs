import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const program = `root = Col([rate, choices, result, picture])
$x = 0.25
$mode = "Small"
rate = Slider($x, -2, 2, 0.25, "Offset", "V", [{value: -1, label: "Negative"}, {value: 1, label: "Positive"}])
choices = SegmentedControl($mode, ["Small", "Medium", "Large", "Extra large"], true)
result = Text($mode + " at " + $x)
picture = Plot([PlotCurve([[-4, 0], [-1, $x], [0, 0], [1, $x], [4, 0]], "Signal")], -2, 2, -2, 2, "Time", "Volts", "Signal", true)`;

test("OpenUI keeps typing, range, presets, keyboard choices and plot values in sync", { timeout: 60000 }, async () => {
  const bundle = await build({
    bundle: true, write: false, outdir: "out", platform: "browser", format: "iife", jsx: "automatic",
    alias: { "@": path.join(root, "src") }, logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".woff2": "empty", ".woff": "empty", ".ttf": "empty", ".png": "dataurl", ".svg": "dataurl" },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { createRoot } from 'react-dom/client';
      import OpenUiAnswer from './src/app/components/hermes/openui-answer';
      const resource = { id: 'openui:controls', title: 'Signal', data: { program: ${JSON.stringify(program)} } };
      createRoot(document.getElementById('root')).render(<OpenUiAnswer resource={resource} />);
    ` },
  });
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 300, height: 800 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setContent('<html data-theme="dark"><body style="background:#141719"><div id="root"></div></body></html>');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
    const input = page.getByRole("spinbutton", { name: /Offset/ });
    const slider = page.getByRole("slider", { name: "Offset" });
    await expect(input).toHaveValue("0.25");
    await input.fill("-0.63");
    await input.press("Enter");
    await expect(slider).toHaveValue("-0.75");
    await expect(page.getByText("Small at -0.75")).toBeVisible();
    await input.fill("1.5");
    await input.press("Escape");
    await expect(input).toHaveValue("-0.75");
    await input.fill("14");
    await input.blur();
    await expect(slider).toHaveValue("2");
    await page.getByRole("button", { name: "Negative" }).click();
    await expect(input).toHaveValue("-1");
    await page.getByRole("button", { name: /Reset Offset/ }).click();
    await expect(input).toHaveValue("0.25");
    await slider.press("ArrowRight");
    await expect(input).toHaveValue("0.5");
    await page.getByRole("radio", { name: "Small" }).press("ArrowRight");
    await expect(page.getByText("Medium at 0.5")).toBeVisible();
    await page.getByRole("button", { name: "Next point" }).press("Enter");
    const readout = page.locator(".bb-plot-inspector output");
    await expect(readout).toContainText("Time = −1");
    await expect(readout).toContainText("Volts = 0.5");
    await slider.press("ArrowRight");
    await expect(readout).toContainText("Volts = 0.75");
    const graph = await page.getByRole("img", { name: "Signal" }).boundingBox();
    await page.mouse.click(graph.x + graph.width * 0.75, graph.y + graph.height * 0.35);
    await expect(readout).toContainText("Time = 1");
    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect(readout).not.toContainText("Volts");
    assert.equal(await page.locator("#root").evaluate(el => el.scrollWidth - el.clientWidth), 0);
    await page.setViewportSize({ width: 720, height: 900 });
    await page.evaluate(() => document.documentElement.dataset.theme = "light");
    await expect(page.locator('[data-openui-intelligent-mode="light"]')).toBeAttached();
    await page.getByText("Extra large").click();
    await expect(page.getByText("Extra large at 0.75")).toBeVisible();
    assert.equal(await page.locator("#root").evaluate(el => el.scrollWidth - el.clientWidth), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
