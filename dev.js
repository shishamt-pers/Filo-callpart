import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const children = [
  spawn(process.execPath, [
    path.join(root, "node_modules/vite/bin/vite.js"),
    "--host", "0.0.0.0", ...process.argv.slice(2),
  ], { cwd: root, stdio: "inherit" }),
  spawn(process.execPath, [path.join(root, "worker.js")], { cwd: root, stdio: "inherit" }),
];

let stopping = false;
let exitCode = 0;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}

for (const child of children) {
  child.on("error", error => {
    console.error("Could not start development service:", error.message);
    stop(1);
  });
  child.on("exit", code => {
    if (!stopping) stop(code || 0);
    if (children.every(process => process.exitCode !== null || process.signalCode !== null)) {
      process.exitCode = exitCode;
    }
  });
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
