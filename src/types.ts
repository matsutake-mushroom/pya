export type WorkspaceEntry = {
  path: string;
  kind: "file" | "directory";
  size: number;
  modifiedMs: number | null;
};

export type WorkspaceInfo = {
  root: string;
  displayName: string;
};

export type CellOutput = {
  stdout: string;
  stderr: string;
  result: string | null;
  images: string[];
  error: string | null;
};

export type NotebookCell = {
  id: string;
  kind: "code" | "markdown";
  source: string;
  output: CellOutput | null;
  executionCount: number | null;
};

export type NotebookDocument = {
  path: string | null;
  cells: NotebookCell[];
};

export type WorkerRequest =
  | { id: number; type: "initialize"; pyodideBaseUrl: string; pyodideVersion: string }
  | { id: number; type: "reset-workspace" }
  | { id: number; type: "mount-file"; path: string; data: ArrayBuffer }
  | { id: number; type: "finish-mount" }
  | { id: number; type: "execute"; code: string }
  | { id: number; type: "install"; packages: string[] }
  | { id: number; type: "collect-changes" };

export type ChangedFile = {
  path: string;
  data: ArrayBuffer;
};

export type WorkspaceChanges = {
  files: ChangedFile[];
  deleted: string[];
};

export type WorkerResponse = {
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
};

export type ProxyFetchRequest = {
  type: "proxy-fetch";
  requestId: number;
  url: string;
};

export type ProxyFetchResponse = {
  type: "proxy-fetch-result";
  requestId: number;
  ok: boolean;
  data?: ArrayBuffer;
  error?: string;
};

