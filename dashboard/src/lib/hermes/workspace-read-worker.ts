import { listWorkspaceFiles, readWorkspaceFile, searchWorkspaceFiles, WorkspaceFileError } from "./workspace-files.ts";

const readers = { workspace_read: readWorkspaceFile, workspace_list: listWorkspaceFiles, workspace_search: searchWorkspaceFiles };
export interface WorkspaceReadJob {
  tool: keyof typeof readers;
  workspace: string;
  args: Record<string, unknown>;
}
export type WorkspaceReadResult = ReturnType<(typeof readers)[keyof typeof readers]>;

process.on("disconnect", () => process.exit(0));
process.on("message", ({ tool, workspace, args }: WorkspaceReadJob) => {
  try {
    process.send!({ result: readers[tool](workspace, args) });
  } catch (error) {
    if (error instanceof WorkspaceFileError) {
      process.send!({ error: error.message, code: error.code, status: error.status });
    } else {
      process.send!({ error: "Could not read the workspace." });
    }
  }
});
