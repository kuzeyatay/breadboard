# Breadboard Coding Agent API

Any local coding agent that can make HTTP requests can control Breadboard Desktop. Open the app and sign in first. The desktop publishes `coding-agent-api.json` in its Electron user-data directory. It contains the API version and a loopback URL ending in `/v1/coding-agent`. The usual Windows development location is `%APPDATA%\breadboard-desktop\coding-agent-api.json`. Use the selected profile directory when running a custom instance.

## Pair a local client

`POST /pair` takes an `application/json` body. Breadboard opens an approval dialog that displays the requested access. A grant lasts up to three hours. In the application menu, choose **Breadboard → Disconnect coding agents** to revoke grants and close their background tabs.

```json
{
  "label": "Codex",
  "origins": ["https://tue.video.yuja.com"],
  "downloadDirectory": "D:\\PowerSystems\\YuJaLectures",
  "garden": "power-systems"
}
```

Provide only the access needed. `origins` lists exact website origins. A grant can interact with its own tabs using the existing browser sign-ins on those sites. `app: true` separately enables Breadboard app pages. `downloadDirectory` allows HLS downloads into one existing folder. `garden` allows listing and uploading files in one garden owned by the signed-in account.

The response contains `token`, `expiresAt` in Unix milliseconds, and the approved `scope`. Pass `Authorization: Bearer <token>` on subsequent requests. Keep the token local to the client. The endpoint accepts loopback HTTP clients and rejects browser-origin requests. Desktop credentials stay inside Breadboard. Changing accounts invalidates access.

## Control Breadboard

All paths below are relative to the discovered URL.

| Request | Purpose |
|---|---|
| `POST /actions` | Run an action and return `{ "data": … }`. |
| `GET /garden/files` | List files in the approved Garden. |
| `POST /garden/files` | Upload a raw file stream to the approved Garden. |
| `GET /garden/videos` | List jobs in the approved Garden’s Videos panel. |
| `POST /garden/videos` | Register a local video with `{"filename":"relative/path.mp4"}`. Set `"analysis":"watch"` to save and analyze video frames. Playback references the original in the approved download folder. |
| `DELETE /session` | Revoke this client's grant and clean up its tabs. |

Use the following action bodies. Take a fresh snapshot after interacting and use its returned refs. A newly opened page may take a moment to appear in `state`.

| Action | Arguments |
|---|---|
| `open` | `surface: "browser"` with an approved `url`, or an approved app surface such as `profile`, `settings`, `dashboard`, or `garden`. To open a Garden workspace, supply its slug as `garden` with `surface: "garden"`. |
| `state` | List this session's open targets. |
| `snapshot`, `screenshot` | `targetId`, plus optional `offset` for additional snapshot controls. |
| `click`, `fill`, `set_checked` | `targetId`, `snapshotId`, `ref`, and `text` or `checked` when needed. |
| `press`, `scroll` | `targetId`, `snapshotId`, and `key` or `direction`. An optional `ref` selects the control. |
| `mouse_click`, `mouse_move`, `mouse_drag`, `mouse_wheel`, `type_text` | Use `targetId` and take a screenshot first. Pointer actions use its pixel coordinates. |
| `navigate`, `activate`, `close` | `targetId` and an approved `url` for browser navigation. |
| `request_sign_in` | An approved HTTPS `url`. Asks the user to open a protected sign-in tab and returns `{ "opened": true }` if accepted. Reload the website in the agent tab after sign-in. |
| `set_muted` | `targetId` and `muted: true` or `false`. Browser tabs created by this API start muted unless opened with `muted: false`. |
| `hls_list` | A browser `targetId`. Start playing the video in that tab to detect streams. |
| `hls_start` | `targetId` and `streamId` returned by `hls_list`. Returns a download `id`. |
| `hls_status` | Poll the download `id` until it completes or fails. The completed result includes the saved path. |

Each upload requires the actual byte count in `Content-Length` and a percent-encoded Garden-relative filename in `X-File-Path`. Supply a stable `X-File-Import-Key` on retries. Compare the receipt and a fresh file listing before retrying an uncertain upload.

## Website sign-in

Add a password through **Breadboard → Add website password…** or choose **Save** when Breadboard offers after a manual sign-in. Use the actual HTTPS sign-in origin. For a third-party identity provider, that may be different from the website you open.

An agent calls `request_sign_in` with the website's login URL when it needs a session. The user approves opening a protected tab in the persistent Breadboard browser. In that tab, Breadboard can ask to use a matching saved account and submit a standard sign-in form on an approved HTTPS origin. It can also ask the user to enter a one-time code and submit it to a standard verification form. A site may instead require its own sign-in controls, an authenticator confirmation, a passkey, or a redirect to an identity provider outside the approved origins. Complete those steps in the protected tab. The API returns whether the tab opened. It has no password or code parameters, and the protected tab is absent from agent state.

## Example CLI

The repository includes a Node 22+ client that keeps the token in the session file you choose and prints only command results. Save the example pairing JSON as `scope.json`. In PowerShell, run:

```powershell
$env:BREADBOARD_AGENT_SESSION = Join-Path $env:TEMP ("breadboard-agent-" + [guid]::NewGuid().ToString() + ".json")
node desktop/scripts/coding-agent.mjs pair scope.json
'{"action":"open","surface":"browser","url":"https://tue.video.yuja.com/"}' | node desktop/scripts/coding-agent.mjs action -
'{"action":"state"}' | node desktop/scripts/coding-agent.mjs action -
node desktop/scripts/coding-agent.mjs garden-list
node desktop/scripts/coding-agent.mjs disconnect
```

Set `BREADBOARD_AGENT_ENDPOINT_FILE` for a custom profile. Run `node desktop/scripts/coding-agent.mjs --help` for upload and other commands.
