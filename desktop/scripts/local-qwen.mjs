// Optional development profile, next to the development ChatMock settings.
// The external model belongs to the desktop session, outside the gateway's
// small memory budget. Only stop a process this launcher actually started.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

function listening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

export function qwenArgs({ modelPath, port }, devices) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      !path.isAbsolute(modelPath) || path.basename(modelPath).toLowerCase() !== "qwen3.5-4b-q4_k_m.gguf") {
    throw new Error("Invalid Qwen weights path or port");
  }
  const dir = path.dirname(modelPath);
  const gpu = devices.match(/^\s*(Vulkan\d+): NVIDIA\b/m)?.[1];
  return [
    "--host", "127.0.0.1", "--port", String(port), "-m", modelPath, "--alias", "qwen3.5-4b",
    "-c", "65536", "-np", "1", ...(gpu ? ["--device", gpu, "-ngl", "all"] : ["-ngl", "0"]),
    "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "-ub", "256", "--reasoning", "off",
    "--chat-template-file", path.join(dir, "chat_template.jinja"),
    "--mmproj", path.join(dir, "mmproj-F16.gguf"), "--no-mmproj-offload", "--image-max-tokens", "1024",
    "--cors-origins", "localhost", "--no-cors-credentials", "--no-ui", "--sleep-idle-seconds", "600",
    "--cache-ram", "512", "--no-context-shift", "--temp", "0.3", "--repeat-penalty", "1.05",
  ];
}

export function startLocalQwen(repoRoot) {
  const dir = path.join(repoRoot, ".runtime", "codex-desktop");
  const file = path.join(dir, "local-qwen.json");
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA || !fs.existsSync(file)) return () => {};
  const binary = path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages",
    "ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe", "llama-server.exe");
  let child, timer, stopped = false, failures = 0;
  const retry = () => {
    if (!stopped) timer = setTimeout(launch, 15000).unref();
  };
  async function launch() {
    try {
      const profile = JSON.parse(fs.readFileSync(file, "utf8"));
      const custom = JSON.parse(fs.readFileSync(path.join(dir, "providers.json"), "utf8")).providers?.custom;
      if (!custom?.enabled || custom.base_url !== `http://127.0.0.1:${profile.port}/v1` ||
          !custom.models?.includes("qwen3.5-4b")) return;
      if (!fs.existsSync(profile.modelPath)) return retry(); // removable drive
      if (await listening(profile.port) || stopped) return;
      const { stdout: devices } = await promisify(execFile)(binary, ["--list-devices"], {
        encoding: "utf8", windowsHide: true, timeout: 10000,
      });
      if (stopped) return;
      child = spawn(binary, qwenArgs(profile, devices), {
        windowsHide: true, shell: false, stdio: "ignore",
      });
      child.unref();
      child.once("error", (e) => console.warn("[Qwen]", e.message));
      child.once("close", () => {
        child = undefined;
        if (!stopped && ++failures <= 3) retry();
      });
    } catch (error) {
      console.warn("[Qwen] Local server unavailable:", error.message);
    }
  }
  void launch();
  return () => {
    stopped = true;
    clearTimeout(timer);
    child?.kill();
  };
}
