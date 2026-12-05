const fs = require("node:fs");
const path = require("node:path");
const { Data, NtExecutable, NtExecutableResource, Resource } = require("resedit");

// NSIS Modern UI uses its primary icon (103) for the taskbar and for a static
// icon control in IDD_VERIFY (111). Change only that control's resource ID.
const header = process.argv[2];
const executable = NtExecutable.from(fs.readFileSync(header));
const resources = NtExecutableResource.from(executable);
const dialogs = resources.entries.filter(entry => entry.type === 5 && entry.id === 111);
const dialogIcon = 200;
const iconPath = path.join(__dirname, "../assets/installer-artwork/breadboard.ico");
const frames = Data.IconFile.from(fs.readFileSync(iconPath)).icons.map(frame => frame.data);
// A dialog template encodes both the STATIC class (0x82) and icon (103) as ordinals.
const staticAppIcon = Buffer.from([0xff, 0xff, 0x82, 0, 0xff, 0xff, 103, 0]);
if (!dialogs.length || resources.entries.some(entry => entry.type === 14 && entry.id === dialogIcon)) {
  throw new Error("Unexpected NSIS verification dialog or icon resources");
}
for (const dialog of dialogs) {
  const template = Buffer.from(dialog.bin);
  const offset = template.indexOf(staticAppIcon);
  if (offset < 0 || offset !== template.lastIndexOf(staticAppIcon)) {
    throw new Error("Expected one shell icon control in the NSIS verification dialog");
  }
  template.writeUInt16LE(dialogIcon, offset + 6);
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, dialogIcon, dialog.lang, frames);
}
resources.outputResource(executable);
fs.writeFileSync(header, Buffer.from(executable.generate()));
