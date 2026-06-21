import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "node_modules", "pyodide");
const destination = resolve(root, "public", "pyodide");

if (!existsSync(source)) {
  throw new Error("pyodide is not installed. Run npm install first.");
}

rmSync(destination, { recursive: true, force: true });
mkdirSync(destination, { recursive: true });

for (const name of [
  "package.json",
  "pyodide-lock.json",
  "pyodide.asm.js",
  "pyodide.asm.wasm",
  "pyodide.js",
  "pyodide.mjs",
  "python_stdlib.zip"
]) {
  const path = resolve(source, name);
  if (existsSync(path)) {
    cpSync(path, resolve(destination, name));
  }
}

