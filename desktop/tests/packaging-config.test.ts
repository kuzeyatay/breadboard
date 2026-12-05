import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const desktopRoot = path.resolve(__dirname, "..", "..");

test("Windows packages embed the Breadboard application icon", () => {
  const config = fs.readFileSync(
    path.join(desktopRoot, "electron-builder.yml"),
    "utf8",
  );
  const iconPath = path.join(desktopRoot, "assets", "icon.ico");
  const icon = fs.readFileSync(iconPath);

  assert.match(config, /^  icon: assets\/icon\.ico$/m);
  assert.match(config, /^  signAndEditExecutable: true$/m);
  assert.equal(icon.readUInt16LE(0), 0, "ICO reserved header must be zero");
  assert.equal(icon.readUInt16LE(2), 1, "asset must be a Windows icon");
  assert.ok(icon.readUInt16LE(4) >= 7, "icon must include the full Windows size set");
});

test("Breadboard icon keeps the white mark large and the canvas transparent", () => {
  const source = fs.readFileSync(
    path.join(desktopRoot, "src", "startup", "breadboard-icon.svg"),
    "utf8",
  );

  assert.match(source, /viewBox="2 2 96 96"/);
  assert.doesNotMatch(source, /fill="#0b0b0f"/);
  assert.doesNotMatch(
    source,
    /<rect\s+x="0"\s+y="0"\s+width="100"\s+height="100"/,
  );
});

test("Windows Setup uses the white shell icon and black artwork inside its windows", () => {
  const config = fs.readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
  const artwork = "assets/installer-artwork";
  for (const [option, file] of Object.entries({
    installerIcon: "assets/icon.ico",
    uninstallerIcon: "assets/icon.ico",
    installerHeaderIcon: `${artwork}/breadboard.ico`,
    installerHeader: `${artwork}/header.bmp`,
    installerSidebar: `${artwork}/sidebar.bmp`,
    uninstallerSidebar: `${artwork}/sidebar.bmp`,
  })) {
    assert.ok(config.split(/\r?\n/).includes(`  ${option}: ${file}`), option);
  }
  const icon = fs.readFileSync(path.join(desktopRoot, artwork, "breadboard.ico"));
  const frames = Array.from({ length: icon.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16;
    assert.equal(icon[entry], icon[entry + 1], "icon frame must be square");
    return icon[entry] || 256;
  });
  assert.deepEqual(frames, [16, 24, 32, 48, 64, 128, 256]);
  for (const [file, width, height] of [
    ["header.bmp", 150, 57],
    ["sidebar.bmp", 164, 314],
  ] as const) {
    const bitmap = fs.readFileSync(path.join(desktopRoot, artwork, file));
    assert.equal(bitmap.readInt32LE(18), width);
    assert.equal(bitmap.readInt32LE(22), height);
    assert.equal(bitmap.readUInt16LE(28), 24);
    let black = 0;
    let white = 0;
    const stride = Math.ceil(width * 3 / 4) * 4;
    for (let y = 0; y < height; y++) {
      const row = bitmap.readUInt32LE(10) + y * stride;
      for (let x = 0; x < width; x++) {
        const pixel = bitmap.readUIntLE(row + x * 3, 3);
        if (pixel === 0) black++;
        if (pixel === 0xffffff) white++;
      }
    }
    assert.ok(black > 100 && white > width * height / 2, `${file} must have a black logo on white`);
  }
});
