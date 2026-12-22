import { ipcRenderer } from "electron";

document.addEventListener("submit", event => {
  event.preventDefault();
  if (!event.isTrusted || !(event.target instanceof HTMLFormElement)) return;
  const values: Record<string, string> = Object.create(null);
  new FormData(event.target).forEach((value, name) => {
    if (typeof value === "string") values[name] = value;
  });
  ipcRenderer.send("breadboard:secret-dialog:submit", values);
}, true);
