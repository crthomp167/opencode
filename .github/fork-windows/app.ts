// Fork only: runs the built desktop app in a real window against the source server and works the project folder
// settings through the app's inspect socket. Usage: bun .github/fork-windows/app.ts <opencode-desktop> [log directory]
import { $ } from "bun"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"

const windows = process.platform === "win32"
const repo = path.join(import.meta.dir, "../..")
const exe = path.resolve(process.argv[2]!)
const logs = process.argv[3] ?? os.tmpdir()
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "desktop app ")))
const [api, docs] = ["Api Server", "plain docs"].map((name) => path.join(root, name)) as [string, string]
for (const folder of [api, docs]) await fs.mkdir(folder)

const results: { name: string; ok: boolean; detail?: unknown }[] = []
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`)
}
const until = async <A>(what: string, read: () => Promise<A | undefined | false>, seconds = 30) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(200)) {
    const value = await read()
    if (value) return value
  }
  throw new Error(`timed out waiting for ${what}`)
}

const home = path.join(root, "home")
await fs.mkdir(path.join(home, "config"), { recursive: true })
await fs.writeFile(path.join(home, "config", "opencode.json"), JSON.stringify({ update: "disable" }))
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  OPENCODE_TEST_HOME: home,
  OPENCODE_CONFIG_DIR: path.join(home, "config"),
  OPENCODE_DB: path.join(home, "opencode.db"),
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_CONFIG_HOME: path.join(home, "xdg-config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_STATE_HOME: path.join(home, "state"),
  RUNE_DIRS_ROOT: path.join(home, "desktop"),
  OPENCODE_DESKTOP_CLI_DEV: path.join(repo, "packages/cli"),
  OPENCODE_DESKTOP_SERVER_CHANNEL: "local",
}
const socket = windows ? `\\\\.\\pipe\\fork-windows-${process.pid}` : path.join(root, "inspect.sock")
const app = Bun.spawn([exe, "--live", "--inspect-socket", socket], {
  cwd: root,
  env,
  stdout: Bun.file(path.join(logs, "app.log")),
  stderr: Bun.file(path.join(logs, "app-errors.log")),
})

let connection: net.Socket | undefined
const waiting = new Map<number, (message: { result?: any; error?: { message: string } }) => void>()
const connect = () =>
  new Promise<net.Socket | undefined>((resolve) => {
    const client = net.connect(socket)
    let buffered = ""
    client.once("connect", () => resolve(client))
    client.on("error", () => resolve(undefined))
    client.on("data", (chunk) => {
      const lines = (buffered += chunk.toString()).split("\n")
      buffered = lines.pop()!
      lines.filter(Boolean).forEach((line) => {
        const message = JSON.parse(line)
        waiting.get(message.id)?.(message)
        waiting.delete(message.id)
      })
    })
  })
let next = 0
const call = async (method: string, params: Record<string, unknown> = {}) => {
  const id = ++next
  const reply = new Promise<{ result?: any; error?: { message: string } }>((resolve) => waiting.set(id, resolve))
  connection!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  const message = await Promise.race([reply, Bun.sleep(20_000).then(() => ({ error: { message: "no answer" }, result: undefined }))])
  if (message.error) throw new Error(`${method} ${JSON.stringify(params)}: ${message.error.message}`)
  return message.result
}
const snap = (name: string) => call("snap", { path: path.join(logs, `${name}.png`) })
const desktop = (name: string) =>
  windows
    ? $`powershell -NoProfile -Command ${`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${path.join(logs, `${name}.png`)}')`}`.nothrow().quiet()
    : undefined


/** Chooses `folder` in the open Windows folder dialog, by its own controls. Returns what went wrong, if anything. */
const chooseInDialog = async (title: string, folder: string) => {
  const script = path.join(root, "dialog.ps1")
  await fs.writeFile(
    script,
    `param($title, $folder)
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Dialog {
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string type, string title);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr data);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, string l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  public static IntPtr Find(string title) { return FindWindow("#32770", title); }
  public static bool Type(IntPtr dialog, string text) {
    IntPtr edit = IntPtr.Zero;
    EnumChildWindows(dialog, (window, data) => {
      var name = new StringBuilder(64); GetClassName(window, name, 64);
      if (name.ToString() == "Edit" && IsWindowVisible(window)) { edit = window; return false; }
      return true;
    }, IntPtr.Zero);
    if (edit == IntPtr.Zero) return false;
    SendMessage(edit, 0x000C, IntPtr.Zero, text);
    return true;
  }
  public static void Accept(IntPtr dialog) { PostMessage(dialog, 0x0111, (IntPtr)1, IntPtr.Zero); }
}
'@
for ($i = 0; $i -lt 60; $i++) { $dialog = [Dialog]::Find($title); if ($dialog -ne [IntPtr]::Zero) { break }; Start-Sleep -Milliseconds 250 }
if ($dialog -eq [IntPtr]::Zero) { Write-Output "no dialog titled $title"; exit 1 }
Start-Sleep -Seconds 2
if (-not [Dialog]::Type($dialog, $folder)) { Write-Output "the dialog has no folder field"; exit 1 }
Start-Sleep -Milliseconds 500
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$image = New-Object System.Drawing.Bitmap $screen.Width,$screen.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$image.Save("${path.join(logs, "folder-dialog.png")}")
[Dialog]::Accept($dialog)
`,
  )
  const result = await $`powershell -NoProfile -ExecutionPolicy Bypass -File ${script} ${title} ${folder}`.nothrow().quiet()
  return result.exitCode === 0 ? undefined : result.stdout.toString() + result.stderr.toString()
}

const tap = async (key: string) => {
  await call("wait", { key, timeout: 15 })
  await call("wait", { idle: true, timeout: 5 }).catch(() => {})
  await call("input", { type: "tap", key })
}
/** The folders the open settings page lists, read from the page itself. */
const rows = async () => {
  const found = await call("find", { within: "settings-project-folders-list", role: "button", limit: 60 })
  const buttons: { key?: string }[] = found.match ? [found.match] : (found.candidates ?? [])
  return buttons.map((item) => item.key!.replace("settings-project-folder-remove-", ""))
}
const listed = (wanted: string[], seconds = 15) =>
  until("the folder list", async () => ((await rows()).toSorted().join() === wanted.toSorted().join() ? wanted : undefined), seconds).then(
    () => true,
    () => false,
  )

let service: { url: string; password: string; pid: number } | undefined
try {
  connection = await until(
    "the app's window",
    async () => (app.exitCode === null ? connect() : Promise.reject(new Error(`the app exited with ${app.exitCode}`))),
    60,
  )
  const hello = await call("hello")
  check("the app opens a window", hello.windows?.[0]?.shown === true, hello.windows)
  const registration = path.join(home, "state", "opencode", "service-local.json")
  service = await until("the app to start its server", () => Bun.file(registration).json().catch(() => undefined), 60)
  const request = async (method: string, route: string, body?: unknown) =>
    (
      await fetch(new URL(route, service!.url), {
        method,
        headers: { authorization: `Basic ${btoa(`opencode:${service!.password}`)}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    ).json()
  const project = await until("the default project", async () =>
    ((await request("GET", "/api/project")) as { id: string; canonical: string; folders?: string[] }[]).find((item) =>
      item.canonical.endsWith("Default Project"),
    ),
  )
  const saved = async () =>
    ((await request("GET", "/api/project")) as (typeof project)[]).find((item) => item.id === project.id)!.folders ?? []
  check("the app starts its server and connects", true)

  await tap("home")
  await tap("home-settings")
  await tap("settings-nav-projects")
  await tap("open")
  await call("wait", { key: "settings-project-folders-add", timeout: 15 })
  check("project settings show the folders section", (await rows()).length === 0)

  if (windows) {
    await tap("settings-project-folders-add")
    const problem = await chooseInDialog("Add project folder", api)
    check("Add folder opens the Windows folder dialog", !problem, problem)
    check("the chosen folder is listed", await listed([api]), await rows())
    check("the chosen folder is saved", (await saved()).join() === api, await saved())
  }
  await request("PATCH", `/api/project/${project.id}`, { folders: [api, docs] })
  check("a folder added elsewhere shows up without a reload", await listed([api, docs]), await rows())
  await snap("settings-project-folders")
  await desktop("desktop")
  await tap(`settings-project-folder-remove-${api}`)
  check("Remove takes a folder off the list", await listed([docs]), await rows())
  check("the removal is saved", (await saved()).join() === docs, await saved())
} catch (error) {
  check("the run finishes", false, error instanceof Error ? error.message : String(error))
  if (connection) await snap("app-at-failure").catch(() => {})
  await desktop("desktop-at-failure")
} finally {
  app.kill()
  if (service) process.kill(service.pid)
  await fs.cp(path.join(home, "data", "opencode", "log"), path.join(logs, "app-server-logs"), { recursive: true }).catch(() => {})
}
console.log(`${results.filter((item) => item.ok).length} of ${results.length} passed`)
process.exit(results.every((item) => item.ok) ? 0 : 1)
