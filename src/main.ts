import { invoke } from "@tauri-apps/api/core";
import pyodidePackage from "pyodide/package.json";
import "./style.css";
import type {
  CellOutput,
  NotebookCell,
  NotebookDocument,
  ProxyFetchRequest,
  ProxyFetchResponse,
  WorkerRequest,
  WorkerResponse,
  WorkspaceChanges,
  WorkspaceEntry,
  WorkspaceInfo
} from "./types";

const MAX_MIRROR_BYTES = 256 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 128 * 1024 * 1024;
type WorkerRequestPayload = WorkerRequest extends infer Request
  ? Request extends { id: number }
    ? Omit<Request, "id">
    : never
  : never;

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) {
  throw new Error("Application root is missing.");
}

app.innerHTML = `
  <div class="shell">
    <header class="topbar">
      <div>
        <h1>Pyodide Anywhere</h1>
        <div id="workspace-path" class="workspace-path">Starting…</div>
      </div>
      <div class="runtime-state">
        <span id="network-state" class="badge offline">network blocked</span>
        <span id="runtime-state" class="badge">runtime loading</span>
      </div>
    </header>
    <div class="toolbar">
      <button id="new-notebook">New</button>
      <button id="save-notebook">Save</button>
      <button id="reload-workspace">Reload workspace</button>
      <input id="notebook-path" value="notebook.ipynb" aria-label="Notebook path" />
      <div class="package-controls">
        <input id="package-input" placeholder="numpy pandas plotly" aria-label="Packages" />
        <button id="install-packages">Install packages</button>
      </div>
    </div>
    <main class="content">
      <aside class="sidebar">
        <div class="sidebar-title">Workspace</div>
        <div id="file-list" class="file-list"></div>
      </aside>
      <section class="notebook-panel">
        <div id="notice" class="notice">Initializing Pyodide…</div>
        <div id="cells" class="cells"></div>
        <div class="add-row">
          <button id="add-code-cell">+ Code</button>
          <button id="add-markdown-cell">+ Markdown</button>
        </div>
      </section>
    </main>
  </div>
`;

const elements = {
  workspacePath: document.querySelector<HTMLDivElement>("#workspace-path")!,
  networkState: document.querySelector<HTMLSpanElement>("#network-state")!,
  runtimeState: document.querySelector<HTMLSpanElement>("#runtime-state")!,
  notebookPath: document.querySelector<HTMLInputElement>("#notebook-path")!,
  packageInput: document.querySelector<HTMLInputElement>("#package-input")!,
  fileList: document.querySelector<HTMLDivElement>("#file-list")!,
  notice: document.querySelector<HTMLDivElement>("#notice")!,
  cells: document.querySelector<HTMLDivElement>("#cells")!
};

let workspaceInfo: WorkspaceInfo;
let workspaceEntries: WorkspaceEntry[] = [];
let notebook: NotebookDocument = createNotebook();
let runtimeReady = false;
let workerSequence = 0;
let executionCount = 0;
const worker = new Worker(new URL("./pyodide.worker.ts", import.meta.url), { type: "module" });
const pendingWorkerRequests = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason: Error) => void }
>();

function createId(): string {
  return crypto.randomUUID();
}

function emptyOutput(): CellOutput {
  return { stdout: "", stderr: "", result: null, images: [], error: null };
}

function createCell(kind: NotebookCell["kind"] = "code"): NotebookCell {
  return {
    id: createId(),
    kind,
    source: kind === "code" ? "# Write Python here\n" : "## Markdown",
    output: null,
    executionCount: null
  };
}

function createNotebook(): NotebookDocument {
  return { path: null, cells: [createCell()] };
}

function setNotice(message: string, kind: "normal" | "error" = "normal"): void {
  elements.notice.textContent = message;
  elements.notice.classList.toggle("error", kind === "error");
}

function setRuntimeState(message: string, ready: boolean): void {
  elements.runtimeState.textContent = message;
  elements.runtimeState.classList.toggle("ready", ready);
}

function setNetworkState(enabled: boolean): void {
  elements.networkState.textContent = enabled ? "package network enabled" : "network blocked";
  elements.networkState.classList.toggle("online", enabled);
  elements.networkState.classList.toggle("offline", !enabled);
}

function reportStatus(stage: string, detail?: string): void {
  void invoke("report_frontend_status", { stage, detail: detail ?? null });
}

function normalizeBinary(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  }
  if (Array.isArray(value)) {
    return new Uint8Array(value as number[]).buffer;
  }
  throw new Error("Unexpected binary IPC response.");
}

function workerCall<T>(
  request: WorkerRequestPayload,
  transfer: Transferable[] = []
): Promise<T> {
  const id = ++workerSequence;
  return new Promise<T>((resolve, reject) => {
    pendingWorkerRequests.set(id, {
      resolve: (value) => resolve(value as T),
      reject
    });
    worker.postMessage({ ...request, id }, transfer);
  });
}

worker.addEventListener("message", async (event: MessageEvent<WorkerResponse | ProxyFetchRequest>) => {
  const message = event.data;
  if ("type" in message && message.type === "proxy-fetch") {
    const response: ProxyFetchResponse = {
      type: "proxy-fetch-result",
      requestId: message.requestId,
      ok: false
    };
    try {
      const raw = await invoke<unknown>("fetch_package_resource", { url: message.url });
      const data = normalizeBinary(raw);
      response.ok = true;
      response.data = data;
      worker.postMessage(response, [data]);
    } catch (caught) {
      response.error = caught instanceof Error ? caught.message : String(caught);
      worker.postMessage(response);
    }
    return;
  }

  const responseMessage = message as WorkerResponse;
  const pending = pendingWorkerRequests.get(responseMessage.id);
  if (!pending) {
    return;
  }
  pendingWorkerRequests.delete(responseMessage.id);
  if (responseMessage.ok) {
    pending.resolve(responseMessage.value);
  } else {
    pending.reject(new Error(responseMessage.error ?? "Worker operation failed."));
  }
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

async function readWorkspaceFile(path: string): Promise<ArrayBuffer> {
  const raw = await invoke<unknown>("read_workspace_file", { path });
  return normalizeBinary(raw);
}

async function writeWorkspaceFile(path: string, data: ArrayBuffer | Uint8Array): Promise<void> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  await invoke("write_workspace_file", { path, data: bytes });
}

async function removeWorkspaceFile(path: string): Promise<void> {
  await invoke("remove_workspace_file", { path });
}

async function readWorkspaceText(path: string): Promise<string> {
  return new TextDecoder().decode(await readWorkspaceFile(path));
}

async function writeWorkspaceText(path: string, text: string): Promise<void> {
  await writeWorkspaceFile(path, new TextEncoder().encode(text));
}

function renderFileList(): void {
  elements.fileList.replaceChildren();
  for (const entry of workspaceEntries) {
    if (entry.kind !== "file") {
      continue;
    }
    const button = document.createElement("button");
    button.className = "file-entry";
    button.textContent = entry.path;
    button.title = `${entry.path} (${formatBytes(entry.size)})`;
    if (entry.path.endsWith(".ipynb")) {
      button.addEventListener("click", () => void openNotebook(entry.path));
    } else {
      button.disabled = true;
    }
    elements.fileList.append(button);
  }
}

function outputBlock(label: string, value: string, className: string): HTMLElement | null {
  if (!value) {
    return null;
  }
  const wrapper = document.createElement("div");
  wrapper.className = `output-block ${className}`;
  const heading = document.createElement("div");
  heading.className = "output-label";
  heading.textContent = label;
  const pre = document.createElement("pre");
  pre.textContent = value;
  wrapper.append(heading, pre);
  return wrapper;
}

function renderOutput(output: CellOutput | null): HTMLElement {
  const container = document.createElement("div");
  container.className = "cell-output";
  if (!output) {
    return container;
  }
  for (const block of [
    outputBlock("stdout", output.stdout, "stdout"),
    outputBlock("stderr", output.stderr, "stderr"),
    outputBlock("result", output.result ?? "", "result"),
    outputBlock("error", output.error ?? "", "error")
  ]) {
    if (block) {
      container.append(block);
    }
  }
  for (const encoded of output.images) {
    const image = document.createElement("img");
    image.className = "plot-output";
    image.src = `data:image/png;base64,${encoded}`;
    image.alt = "Python plot output";
    container.append(image);
  }
  return container;
}

function renderMarkdown(source: string): HTMLElement {
  const output = document.createElement("div");
  output.className = "markdown-preview";
  for (const line of source.split("\n")) {
    const element = document.createElement(line.startsWith("## ") ? "h2" : line.startsWith("# ") ? "h1" : "p");
    element.textContent = line.replace(/^#{1,2}\s+/, "");
    output.append(element);
  }
  return output;
}

function renderNotebook(): void {
  elements.cells.replaceChildren();
  notebook.cells.forEach((cell, index) => {
    const article = document.createElement("article");
    article.className = "cell";
    article.dataset.cellId = cell.id;

    const header = document.createElement("div");
    header.className = "cell-header";
    const counter = document.createElement("span");
    counter.textContent =
      cell.kind === "code" ? `In [${cell.executionCount ?? " "}]:` : "Markdown";
    const controls = document.createElement("div");
    controls.className = "cell-controls";

    const run = document.createElement("button");
    run.textContent = cell.kind === "code" ? "Run" : "Preview";
    run.disabled = !runtimeReady && cell.kind === "code";
    run.addEventListener("click", () => void runCell(cell.id));

    const type = document.createElement("button");
    type.textContent = cell.kind === "code" ? "To Markdown" : "To Code";
    type.addEventListener("click", () => {
      cell.kind = cell.kind === "code" ? "markdown" : "code";
      cell.output = null;
      renderNotebook();
    });

    const remove = document.createElement("button");
    remove.textContent = "Delete";
    remove.disabled = notebook.cells.length === 1;
    remove.addEventListener("click", () => {
      notebook.cells = notebook.cells.filter((candidate) => candidate.id !== cell.id);
      renderNotebook();
    });
    controls.append(run, type, remove);
    header.append(counter, controls);

    const textarea = document.createElement("textarea");
    textarea.className = "cell-editor";
    textarea.value = cell.source;
    textarea.spellcheck = false;
    textarea.rows = Math.max(4, cell.source.split("\n").length + 1);
    textarea.addEventListener("input", () => {
      cell.source = textarea.value;
      textarea.rows = Math.max(4, textarea.value.split("\n").length + 1);
    });
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        void runCell(cell.id);
      }
    });

    article.append(header, textarea);
    if (cell.kind === "markdown" && cell.output) {
      article.append(renderMarkdown(cell.source));
    } else {
      article.append(renderOutput(cell.output));
    }

    if (index === notebook.cells.length - 1) {
      article.classList.add("last-cell");
    }
    elements.cells.append(article);
  });
}

async function synchronizeWorkspace(): Promise<void> {
  const changes = await workerCall<WorkspaceChanges>({ type: "collect-changes" });
  for (const file of changes.files) {
    await writeWorkspaceFile(file.path, file.data);
  }
  for (const path of changes.deleted) {
    await removeWorkspaceFile(path);
  }
  if (changes.files.length || changes.deleted.length) {
    workspaceEntries = await invoke<WorkspaceEntry[]>("list_workspace_entries");
    renderFileList();
  }
}

async function runCell(cellId: string): Promise<void> {
  const cell = notebook.cells.find((candidate) => candidate.id === cellId);
  if (!cell) {
    return;
  }
  if (cell.kind === "markdown") {
    cell.output = emptyOutput();
    renderNotebook();
    return;
  }
  if (!runtimeReady) {
    setNotice("Pyodide is still loading.", "error");
    return;
  }

  setNotice("Running cell…");
  try {
    const output = await workerCall<CellOutput>({ type: "execute", code: cell.source });
    cell.output = output;
    cell.executionCount = ++executionCount;
    await synchronizeWorkspace();
    setNotice("Execution finished. Network remained blocked.");
  } catch (caught) {
    cell.output = { ...emptyOutput(), error: caught instanceof Error ? caught.message : String(caught) };
    setNotice("Cell execution failed.", "error");
  }
  renderNotebook();
}

function notebookToIpynb(): object {
  return {
    cells: notebook.cells.map((cell) => {
      if (cell.kind === "markdown") {
        return {
          cell_type: "markdown",
          metadata: {},
          source: cell.source.split(/(?<=\n)/)
        };
      }
      const outputs: object[] = [];
      if (cell.output?.stdout) {
        outputs.push({ output_type: "stream", name: "stdout", text: [cell.output.stdout] });
      }
      if (cell.output?.stderr) {
        outputs.push({ output_type: "stream", name: "stderr", text: [cell.output.stderr] });
      }
      if (cell.output?.result) {
        outputs.push({
          output_type: "execute_result",
          execution_count: cell.executionCount,
          metadata: {},
          data: { "text/plain": [cell.output.result] }
        });
      }
      for (const image of cell.output?.images ?? []) {
        outputs.push({
          output_type: "display_data",
          metadata: {},
          data: { "image/png": image }
        });
      }
      if (cell.output?.error) {
        outputs.push({
          output_type: "error",
          ename: "PythonError",
          evalue: cell.output.error,
          traceback: [cell.output.error]
        });
      }
      return {
        cell_type: "code",
        execution_count: cell.executionCount,
        metadata: {},
        outputs,
        source: cell.source.split(/(?<=\n)/)
      };
    }),
    metadata: {
      kernelspec: {
        display_name: "Python (Pyodide)",
        language: "python",
        name: "python"
      },
      language_info: {
        name: "python"
      }
    },
    nbformat: 4,
    nbformat_minor: 5
  };
}

function sourceText(source: unknown): string {
  if (Array.isArray(source)) {
    return source.join("");
  }
  return typeof source === "string" ? source : "";
}

function ipynbToNotebook(path: string, raw: unknown): NotebookDocument {
  const document = raw as {
    cells?: Array<{
      cell_type?: string;
      source?: unknown;
      execution_count?: number | null;
      outputs?: Array<{
        output_type?: string;
        name?: string;
        text?: unknown;
        data?: Record<string, unknown>;
        traceback?: unknown;
        evalue?: string;
      }>;
    }>;
  };
  const cells = (document.cells ?? []).map<NotebookCell>((cell) => {
    const output = emptyOutput();
    for (const item of cell.outputs ?? []) {
      if (item.output_type === "stream") {
        const text = sourceText(item.text);
        if (item.name === "stderr") {
          output.stderr += text;
        } else {
          output.stdout += text;
        }
      } else if (item.output_type === "execute_result" || item.output_type === "display_data") {
        const plain = item.data?.["text/plain"];
        if (plain) {
          output.result = sourceText(plain);
        }
        const image = item.data?.["image/png"];
        if (typeof image === "string") {
          output.images.push(image);
        } else if (Array.isArray(image)) {
          output.images.push(image.join(""));
        }
      } else if (item.output_type === "error") {
        output.error = sourceText(item.traceback) || item.evalue || "Python error";
      }
    }
    const hasOutput = Boolean(
      output.stdout || output.stderr || output.result || output.images.length || output.error
    );
    return {
      id: createId(),
      kind: cell.cell_type === "markdown" ? "markdown" : "code",
      source: sourceText(cell.source),
      output: hasOutput ? output : null,
      executionCount: cell.execution_count ?? null
    };
  });
  return { path, cells: cells.length ? cells : [createCell()] };
}

async function openNotebook(path: string): Promise<void> {
  try {
    notebook = ipynbToNotebook(path, JSON.parse(await readWorkspaceText(path)));
    elements.notebookPath.value = path;
    renderNotebook();
    setNotice(`Opened ${path}`);
  } catch (caught) {
    setNotice(`Could not open ${path}: ${String(caught)}`, "error");
  }
}

async function saveNotebook(): Promise<void> {
  const path = elements.notebookPath.value.trim();
  if (!path.endsWith(".ipynb")) {
    setNotice("Notebook path must end with .ipynb.", "error");
    return;
  }
  try {
    await writeWorkspaceText(path, `${JSON.stringify(notebookToIpynb(), null, 2)}\n`);
    notebook.path = path;
    workspaceEntries = await invoke<WorkspaceEntry[]>("list_workspace_entries");
    renderFileList();
    setNotice(`Saved ${path}`);
  } catch (caught) {
    setNotice(`Save failed: ${String(caught)}`, "error");
  }
}

async function mirrorWorkspace(): Promise<void> {
  workspaceEntries = await invoke<WorkspaceEntry[]>("list_workspace_entries");
  renderFileList();
  await workerCall<void>({ type: "reset-workspace" });

  let total = 0;
  let mounted = 0;
  const skipped: string[] = [];
  for (const entry of workspaceEntries) {
    if (entry.kind !== "file") {
      continue;
    }
    if (entry.size > MAX_SINGLE_FILE_BYTES || total + entry.size > MAX_MIRROR_BYTES) {
      skipped.push(entry.path);
      continue;
    }
    const data = await readWorkspaceFile(entry.path);
    total += data.byteLength;
    await workerCall<void>({ type: "mount-file", path: entry.path, data }, [data]);
    mounted += 1;
  }
  await workerCall<void>({ type: "finish-mount" });
  if (skipped.length) {
    setNotice(
      `Mounted ${mounted} files (${formatBytes(total)}). ${skipped.length} oversized files were skipped.`,
      "error"
    );
  } else {
    setNotice(`Mounted ${mounted} files (${formatBytes(total)}).`);
  }
}

function parsePackages(value: string): string[] {
  const requirements = value
    .split(/[\n,]+/)
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return [];
      }
      if (/[<>=!~;@[\]]/.test(trimmed)) {
        return [trimmed];
      }
      return trimmed.split(/\s+/);
    })
    .map((item) => item.trim())
    .filter(Boolean);
  return Array.from(new Set(requirements));
}

async function withPackageNetwork<T>(operation: () => Promise<T>): Promise<T> {
  await invoke("set_package_network", { enabled: true });
  setNetworkState(true);
  try {
    return await operation();
  } finally {
    await invoke("set_package_network", { enabled: false });
    setNetworkState(false);
  }
}

async function installPackages(packages: string[], persist: boolean): Promise<void> {
  if (!packages.length) {
    return;
  }
  setNotice(`Preparing packages: ${packages.join(", ")}`);
  try {
    const frozen = await withPackageNetwork(() =>
      workerCall<string[]>({ type: "install", packages })
    );
    if (persist) {
      const existing = workspaceEntries.some(
        (entry) => entry.kind === "file" && entry.path === ".pya/requirements.txt"
      )
        ? (await readWorkspaceText(".pya/requirements.txt"))
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line && !line.startsWith("#"))
        : [];
      const requirements = Array.from(new Set([...existing, ...packages]));
      await writeWorkspaceText(".pya/requirements.txt", `${requirements.join("\n")}\n`);
      workspaceEntries = await invoke<WorkspaceEntry[]>("list_workspace_entries");
      renderFileList();
    }
    setNotice(
      frozen.length
        ? `Packages ready. Environment contains ${frozen.length} installed distributions.`
        : "Packages ready."
    );
  } catch (caught) {
    setNotice(`Package installation failed: ${String(caught)}`, "error");
    throw caught;
  }
}

async function installSavedRequirements(): Promise<void> {
  const requirement = workspaceEntries.find(
    (entry) => entry.kind === "file" && entry.path === ".pya/requirements.txt"
  );
  if (!requirement) {
    return;
  }
  const packages = (await readWorkspaceText(requirement.path))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (packages.length) {
    await installPackages(packages, false);
  }
}

async function initialize(): Promise<void> {
  try {
    reportStatus("initializing");
    workspaceInfo = await invoke<WorkspaceInfo>("workspace_info");
    elements.workspacePath.textContent = workspaceInfo.root;
    document.title = `${workspaceInfo.displayName} — Pyodide Anywhere`;
    setNetworkState(false);
    await workerCall<void>({
      type: "initialize",
      pyodideBaseUrl: new URL("/pyodide/", window.location.href).href,
      pyodideVersion: pyodidePackage.version
    });
    const smokeTest = await workerCall<CellOutput>({
      type: "execute",
      code: "from pathlib import Path\nf'{1 + 1}|{Path.cwd().as_posix()}'"
    });
    if (smokeTest.error || smokeTest.result !== "2|/workspace") {
      throw new Error(smokeTest.error ?? `Unexpected Pyodide smoke-test result: ${smokeTest.result}`);
    }
    reportStatus("pyodide-ready", pyodidePackage.version);
    await mirrorWorkspace();
    reportStatus("workspace-mounted", `${workspaceEntries.length} entries`);
    await installSavedRequirements();
    runtimeReady = true;
    setRuntimeState(`Pyodide ${pyodidePackage.version} ready`, true);
    setNotice("Ready. Python execution has no external network access.");
    reportStatus("ready");
    renderNotebook();
  } catch (caught) {
    reportStatus("failed", caught instanceof Error ? caught.message : String(caught));
    setRuntimeState("runtime failed", false);
    setNotice(`Initialization failed: ${String(caught)}`, "error");
  }
}

document.querySelector("#new-notebook")!.addEventListener("click", () => {
  notebook = createNotebook();
  elements.notebookPath.value = "notebook.ipynb";
  renderNotebook();
});

document.querySelector("#save-notebook")!.addEventListener("click", () => void saveNotebook());

document.querySelector("#reload-workspace")!.addEventListener("click", () => {
  void mirrorWorkspace().catch((caught) => setNotice(`Reload failed: ${String(caught)}`, "error"));
});

document.querySelector("#add-code-cell")!.addEventListener("click", () => {
  notebook.cells.push(createCell("code"));
  renderNotebook();
});

document.querySelector("#add-markdown-cell")!.addEventListener("click", () => {
  notebook.cells.push(createCell("markdown"));
  renderNotebook();
});

document.querySelector("#install-packages")!.addEventListener("click", () => {
  const packages = parsePackages(elements.packageInput.value);
  void installPackages(packages, true);
});

renderNotebook();
void initialize();
