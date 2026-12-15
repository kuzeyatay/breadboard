/** Mirror the desktop's final quit sequence while the parent HWND still owns its views. */
async function closeTabFixture(tabs, window) {
  tabs.freezeSession();
  tabs.prepareForQuit();
  if (process.platform === "win32") {
    tabs.detachViewsForQuit();
    // Let Windows retire the accessibility providers before destroying their parent.
    await new Promise(setImmediate);
  }
  if (!window.isDestroyed()) window.destroy();
}

module.exports = { closeTabFixture };
