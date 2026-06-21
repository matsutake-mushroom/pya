/// <reference lib="webworker" />

import type { PyodideInterface } from "pyodide";
import type {
  CellOutput,
  ProxyFetchResponse,
  WorkerRequest,
  WorkerResponse,
  WorkspaceChanges
} from "./types";

declare const self: DedicatedWorkerGlobalScope;

let pyodide: PyodideInterface | null = null;
let pyodideBaseUrl = "";
let pyodideVersion = "";
let stdout: string[] = [];
let stderr: string[] = [];
let proxySequence = 0;
const proxyRequests = new Map<
  number,
  { resolve: (response: Response) => void; reject: (reason: Error) => void }
>();
const baseline = new Map<string, number>();
const nativeFetch = self.fetch.bind(self);
const bundledRuntimeFiles = new Set([
  "package.json",
  "pyodide-lock.json",
  "pyodide.asm.js",
  "pyodide.asm.wasm",
  "pyodide.js",
  "pyodide.mjs",
  "python_stdlib.zip"
]);

function postResponse(response: WorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(response, transfer);
}

function normalizeUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return new URL(input, self.location.href).href;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function proxyFetch(url: string): Promise<Response> {
  const requestId = ++proxySequence;
  return new Promise((resolve, reject) => {
    proxyRequests.set(requestId, { resolve, reject });
    self.postMessage({ type: "proxy-fetch", requestId, url });
  });
}

async function controlledFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = normalizeUrl(input);
  const parsed = new URL(url);
  const currentOrigin = new URL(self.location.href).origin;

  if (parsed.origin === currentOrigin) {
    if (parsed.pathname.startsWith("/pyodide/")) {
      const fileName = parsed.pathname.split("/").pop();
      if (fileName && !bundledRuntimeFiles.has(fileName)) {
        return proxyFetch(
          `https://cdn.jsdelivr.net/pyodide/v${pyodideVersion}/full/${encodeURIComponent(fileName)}`
        );
      }
    }
    const response = await nativeFetch(input, init);
    if (response.ok || !parsed.pathname.startsWith("/pyodide/")) {
      return response;
    }

    const fileName = parsed.pathname.split("/").pop();
    if (!fileName) {
      return response;
    }
    return proxyFetch(
      `https://cdn.jsdelivr.net/pyodide/v${pyodideVersion}/full/${encodeURIComponent(fileName)}`
    );
  }

  if (init?.method && init.method.toUpperCase() !== "GET") {
    throw new Error("Only GET requests are permitted for package acquisition.");
  }
  return proxyFetch(url);
}

self.fetch = controlledFetch;

function requirePyodide(): PyodideInterface {
  if (!pyodide) {
    throw new Error("Pyodide is not initialized.");
  }
  return pyodide;
}

function ensureParentDirectories(path: string): void {
  const runtime = requirePyodide();
  const parent = path.slice(0, path.lastIndexOf("/"));
  if (parent) {
    runtime.FS.mkdirTree(parent);
  }
}

function hashBytes(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function walkFiles(path: string): string[] {
  const runtime = requirePyodide();
  const output: string[] = [];
  for (const name of runtime.FS.readdir(path)) {
    if (name === "." || name === "..") {
      continue;
    }
    const child = `${path}/${name}`;
    const stat = runtime.FS.stat(child);
    if (runtime.FS.isDir(stat.mode)) {
      output.push(...walkFiles(child));
    } else if (runtime.FS.isFile(stat.mode)) {
      output.push(child);
    }
  }
  return output;
}

function relativeWorkspacePath(path: string): string {
  return path.replace(/^\/workspace\/?/, "");
}

function removeTree(path: string): void {
  const runtime = requirePyodide();
  if (!runtime.FS.analyzePath(path).exists) {
    return;
  }
  for (const name of runtime.FS.readdir(path)) {
    if (name === "." || name === "..") {
      continue;
    }
    const child = `${path}/${name}`;
    const stat = runtime.FS.stat(child);
    if (runtime.FS.isDir(stat.mode)) {
      removeTree(child);
      runtime.FS.rmdir(child);
    } else {
      runtime.FS.unlink(child);
    }
  }
}

function updateBaseline(): void {
  const runtime = requirePyodide();
  baseline.clear();
  for (const path of walkFiles("/workspace")) {
    const bytes = runtime.FS.readFile(path);
    baseline.set(relativeWorkspacePath(path), hashBytes(bytes));
  }
}

async function initialize(baseUrl: string, version: string): Promise<void> {
  pyodideBaseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  pyodideVersion = version;
  const runtimeModule = (await import(
    /* @vite-ignore */ `${pyodideBaseUrl}pyodide.mjs`
  )) as typeof import("pyodide");
  pyodide = await runtimeModule.loadPyodide({ indexURL: pyodideBaseUrl });
  pyodide.FS.mkdirTree("/workspace");
  pyodide.runPython(`
import os
os.chdir("/workspace")
`);
  pyodide.setStdout({ batched: (message) => stdout.push(message) });
  pyodide.setStderr({ batched: (message) => stderr.push(message) });
}

async function execute(code: string): Promise<CellOutput> {
  const runtime = requirePyodide();
  stdout = [];
  stderr = [];
  let result: string | null = null;
  let error: string | null = null;
  let value: unknown;

  try {
    value = await runtime.runPythonAsync(code);
    if (value !== undefined && value !== null) {
      result = String(value);
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    if (
      typeof value === "object" &&
      value !== null &&
      "destroy" in value &&
      typeof value.destroy === "function"
    ) {
      value.destroy();
    }
  }

  let images: string[] = [];
  try {
    const imageJson = runtime.runPython(`
import base64
import io
import json
import sys

_pya_images = []
if "matplotlib.pyplot" in sys.modules:
    import matplotlib.pyplot as _pya_plt
    for _pya_number in _pya_plt.get_fignums():
        _pya_figure = _pya_plt.figure(_pya_number)
        _pya_buffer = io.BytesIO()
        _pya_figure.savefig(_pya_buffer, format="png", bbox_inches="tight")
        _pya_images.append(base64.b64encode(_pya_buffer.getvalue()).decode("ascii"))
    _pya_plt.close("all")
json.dumps(_pya_images)
`);
    images = JSON.parse(String(imageJson)) as string[];
  } catch (caught) {
    stderr.push(`Figure rendering failed: ${String(caught)}`);
  }

  return {
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    result,
    images,
    error
  };
}

async function installPackages(packages: string[]): Promise<string[]> {
  const runtime = requirePyodide();
  await runtime.loadPackage("micropip");
  const micropip = runtime.pyimport("micropip");
  try {
    await micropip.install(packages, { keep_going: true });
    const freezeResult = await micropip.freeze();
    const frozen =
      freezeResult && typeof freezeResult.toJs === "function"
        ? (freezeResult.toJs() as Map<string, string>)
        : null;
    return frozen ? Array.from(frozen.entries()).map(([name, version]) => `${name}==${version}`) : [];
  } finally {
    micropip.destroy();
  }
}

function collectChanges(): WorkspaceChanges {
  const runtime = requirePyodide();
  const currentPaths = new Set<string>();
  const files: WorkspaceChanges["files"] = [];
  const transfer: Transferable[] = [];

  for (const absolutePath of walkFiles("/workspace")) {
    const path = relativeWorkspacePath(absolutePath);
    const bytes = runtime.FS.readFile(absolutePath);
    const hash = hashBytes(bytes);
    currentPaths.add(path);
    if (baseline.get(path) !== hash) {
      const copy = bytes.slice().buffer;
      files.push({ path, data: copy });
      transfer.push(copy);
      baseline.set(path, hash);
    }
  }

  const deleted = Array.from(baseline.keys()).filter((path) => !currentPaths.has(path));
  for (const path of deleted) {
    baseline.delete(path);
  }

  return { files, deleted };
}

self.addEventListener("message", async (event: MessageEvent<WorkerRequest | ProxyFetchResponse>) => {
  const message = event.data;

  if (message.type === "proxy-fetch-result") {
    const pending = proxyRequests.get(message.requestId);
    if (!pending) {
      return;
    }
    proxyRequests.delete(message.requestId);
    if (message.ok && message.data) {
      pending.resolve(new Response(message.data, { status: 200 }));
    } else {
      pending.reject(new Error(message.error ?? "Package fetch failed."));
    }
    return;
  }

  try {
    switch (message.type) {
      case "initialize":
        await initialize(message.pyodideBaseUrl, message.pyodideVersion);
        postResponse({ id: message.id, ok: true });
        return;
      case "reset-workspace":
        removeTree("/workspace");
        baseline.clear();
        postResponse({ id: message.id, ok: true });
        return;
      case "mount-file": {
        const path = `/workspace/${message.path}`;
        ensureParentDirectories(path);
        requirePyodide().FS.writeFile(path, new Uint8Array(message.data));
        postResponse({ id: message.id, ok: true });
        return;
      }
      case "finish-mount":
        updateBaseline();
        postResponse({ id: message.id, ok: true });
        return;
      case "execute": {
        const output = await execute(message.code);
        postResponse({ id: message.id, ok: true, value: output });
        return;
      }
      case "install": {
        const installed = await installPackages(message.packages);
        postResponse({ id: message.id, ok: true, value: installed });
        return;
      }
      case "collect-changes": {
        const changes = collectChanges();
        postResponse(
          { id: message.id, ok: true, value: changes },
          changes.files.map((file) => file.data)
        );
        return;
      }
    }
  } catch (caught) {
    postResponse({
      id: message.id,
      ok: false,
      error: caught instanceof Error ? caught.message : String(caught)
    });
  }
});
