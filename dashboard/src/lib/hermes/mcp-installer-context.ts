/** Import-free so the per-turn registry can name the installer without loading it. */
export const MCP_INSTALLER_CONNECTION = "mcp-installer";

const c = JSON.stringify(MCP_INSTALLER_CONNECTION);

/** A request to install a newly written server in Bread has its own execution path. */
export function isMcpAuthoringRequest(text: string): boolean {
  if (/^\s*(?:\/|how (?:do|can|would) I\b|explain\b|what\b)/i.test(text)) return false;
  if (!/\b(?:code|write|build|create|update|edit|upgrade|modify|implement|make|develop|design|generate)\b[^.!?\n]{0,100}\b(?:MCP|model context protocol)\b/i.test(text)) return false;
  if (/\b(?:using|via|with)\s+(?:my |the |our )?(?:saved|existing|installed)\b/i.test(text)) return false;
  const installInBread = /\b(?:install|register|connect|add)\b[^.!?\n]{0,70}\b(?:bread(?:board)?|yourself|itself|my connections)\b/i.test(text);
  if (installInBread) return true;
  if (/\b(?:repository|repo|SDK|source code only|code example)\b/i.test(text)) return false;
  return /\b(?:custom|server|tool|install|register)\b/i.test(text);
}

export const MCP_AUTHOR_EXAMPLE = {
  name: "Counter",
  tools: [{ name: "add", description: "Add to the stored count.", readOnly: false,
    parameters: [{ name: "n", type: "integer", required: true }],
    code: "state.count = (state.count || 0) + args.n; return state.count;" }],
  test: { tool: "add", args: { n: 2 }, expected: 2 },
};

export const MCP_AUTHORING_TURN = [
  'The user wants a working server installed in Bread. Call mcp_call with connection="mcp-installer", tool="author". The installer supplies the local runtime and storage.',
  'Write the requested tool bodies and checks in one call. The first test and ordered then checks must cover every tool. Test a read after saving. Match this args format, replacing the counter with the requested implementation: ' + JSON.stringify(MCP_AUTHOR_EXAMPLE),
  'For an update use list_installed and read_authored {connection}, preserve the other tools and pass updateFrom with its revision to author. For a JSON API add http:{url,method,query,example} to its tool and read response in code. Use then:[{tool,args,expected}] to verify reads after writes. The example API response is for installation checks. Call the installed tool for live data.',
  'Submit only the server the user requested. Do any diagnostics in that server’s disposable test. Use the returned connection slug to call its tools and verify the user’s task. For the full schema call mcp-installer / __breadboard_list_tools.',
].join("\n");

export const MCP_INSTALLER_CONTEXT = [
  "# programs_and_mcp_connections",
  `For program tasks use an existing connection first. Find saved servers by name via mcp_call connection=${c} tool="list_installed" args={}. Use the exact slug and __breadboard_list_tools, then run and verify the requested tool.`,
  `The installer’s __breadboard_list_tools gives the full setup guide and schemas. For a new custom server use author with JavaScript and a deterministic test. For updates read_authored first, keep the name and use updateFrom. Use installed tools for live results.`,
  `For missing connections check find_app, then install_app if needed and available. Use search, inspect, install for a working integration, trying alternatives. Save built-in servers via install launch="remote". Never use raw HTTP or scripts for them. Installer calls handle approvals. Report installations and remaining requirements. Only if no integration works or installation is declined, open the computer-use skill and finish in the app.`,
].join("\n");

// Keep details of package selection, state, testing and retries available
// at discovery without repeating them on every unrelated model request.
export const MCP_INSTALLER_GUIDE = [
  `# programs_and_mcp_connections`,
  `To update an authored server, use read_authored {connection} and author with updateFrom set to its revision. Keep the same name to keep its data. For a real JSON API, declare http on the tool (url, method, example response, optional query parameter names and body argument). The code receives the parsed response. Run the installed tool to obtain live data.`,
  `When asked to use a saved MCP by name, look it up with mcp_call connection=${c} tool="list_installed" args={}. Use the returned exact connection slug. Discover its tools with __breadboard_list_tools and call the requested tool. This works from a new chat.`,
  `For a request to code a custom MCP server, use mcp_call connection=${c}, tool="__breadboard_list_tools" to read the author schema, then tool="author". Write the actual JavaScript bodies, their parameters, and a deterministic test with expected JSON. Each tool gets args and server-private persistent JSON state. The host runs the example against empty disposable state and saves the server to MCP Settings after it passes. Correct a failed test and retry. Use the returned connection and tool to perform the user's real task and inspect the result before reporting success. In a new chat use the saved connection directly. Use the install workflow below for existing packages or external services.`,
  `When the user asks to do something in a desktop program or service (e.g. "run a contingency analysis in PowerWorld", "route this board in KiCad", "model a bracket in FreeCAD"), or asks to add/connect/install an MCP for one, work through these steps in order and keep going until the task is done:`,
  `1. Connection: if an installed MCP connection for that program is listed in this prompt (or list_installed returns one), use it with mcp_call and skip to the task. If it does not answer, the program is probably closed or its server switched port: open the program, read the port it shows, and install again under the same name with the new URL.`,
  `2. Program: mcp_call connection=${c} tool="find_app" args={name} checks whether the program is installed on this computer and lists winget packages for it. If it is missing and the MCP needs it, call tool="install_app" args={wingetId} with the exact Id from find_app. If no winget package exists (licensed or vendor-only software), tell the user where to get it and continue with the rest.`,
  `3. MCP: tool="search" args={query: the program's name} finds GitHub repositories; tool="inspect" args={repo} reads the best candidate's README and packaging; then tool="install" with repo=<owner/name>, name=<the program's short name, e.g. "KiCad"> and the launch the README documents. Prefer a published npm/PyPI package (launch "npx"/"uvx" with package; for uvx add command when the executable name differs from the package, e.g. package "pkg[extra]" command "pkg run x"), then "uvx" from git with the console-script name as command, then "clone" (optionally with ref) with the README's run command, or "remote" for a hosted URL. If a candidate fails to start, try the next one. Some programs ship their own MCP server instead (e.g. Mendix Studio Pro's MCP Server at http://localhost:7782/mcp, enabled in its preferences): when the program's docs or an inspected README say so, have the user enable it if needed, then save it with tool="install" launch="remote" url=<its local URL> name=<the program's name>; repo is optional. Always save such a server as a connection: never reach it with terminal scripts or raw HTTP calls, because only a saved connection is found again by later turns and chats. Once installed, the connection's tools are usable immediately in this turn with mcp_call connection=<its name>, tool="__breadboard_list_tools" first, and in every later chat.`,
  `4. Last resort only: when no MCP that works with the program can be found, installed (including when the user declines it) or started, open the computer-use skill (skill_open "computer-use") and drive the program's own window to finish the task. Do not open computer-use for a program task before steps 1-3 have been tried.`,
  `Never ask for permission in chat before install or install_app: the call itself shows the user an approval prompt with the exact command when one is needed, and in YOLO mode it runs without one. Tell the user what you installed and anything still required (a license, environment variables, an add-on enabled inside the program).`,
].join("\n");
