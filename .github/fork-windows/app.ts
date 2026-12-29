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
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`,
  )
}
const until = async <A>(what: string, read: () => Promise<A | undefined | false>, seconds = 30) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(200)) {
    const value = await read()
    if (value) return value
  }
  throw new Error(`timed out waiting for ${what}`)
}

const environment = (home: string) => ({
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
})
type Reply = { result?: any; error?: { message: string } }
type Project = { id: string; canonical: string; folders?: string[] }

/** Where each control sat when the inspected app was used, for the later run that is worked by mouse. */
const places: Record<string, [number, number]> = {}

/** Starts the app on `home`. With `inspect` it answers `call`, but then it never shows Windows' own dialogs. */
const launch = async (name: string, home: string, inspect: boolean) => {
  await fs.mkdir(path.join(home, "config"), { recursive: true })
  await fs.writeFile(path.join(home, "config", "opencode.json"), JSON.stringify({ update: "disable" }))
  const registration = path.join(home, "state", "opencode", "service-local.json")
  const before = (
    await Bun.file(registration)
      .json()
      .catch(() => undefined)
  )?.pid
  const socket = windows ? `\\\\.\\pipe\\fork-windows-${process.pid}-${name}` : path.join(root, `${name}.sock`)
  const app = Bun.spawn([exe, "--live", ...(inspect ? ["--inspect-socket", socket] : [])], {
    cwd: root,
    env: environment(home),
    stdout: Bun.file(path.join(logs, `${name}.log`)),
    stderr: Bun.file(path.join(logs, `${name}-errors.log`)),
  })
  const waiting = new Map<number, (message: Reply) => void>()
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
  let service: { url: string; password: string; pid: number } | undefined
  const stop = async () => {
    app.kill()
    await app.exited
    const running =
      service ??
      (await Bun.file(registration)
        .json()
        .catch(() => undefined))
    if (running && running.pid !== before) {
      try {
        process.kill(running.pid)
      } catch {}
    }
    await fs
      .cp(path.join(home, "data", "opencode", "log"), path.join(logs, `${name}-server-logs`), { recursive: true })
      .catch(() => {})
  }
  try {
    const connection = inspect
      ? await until(
          "the app's window",
          async () =>
            app.exitCode === null ? connect() : Promise.reject(new Error(`the app exited with ${app.exitCode}`)),
          60,
        )
      : undefined
    let next = 0
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      const id = ++next
      const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve))
      connection!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      const message = await Promise.race([
        reply,
        Bun.sleep(20_000).then((): Reply => ({ error: { message: "no answer" } })),
      ])
      if (message.error) throw new Error(`${method} ${JSON.stringify(params)}: ${message.error.message}`)
      return message.result
    }
    const started = await until(
      "the app to start its server",
      async () => {
        const found = await Bun.file(registration)
          .json()
          .catch(() => undefined)
        return found?.pid !== before && found
      },
      90,
    )
    service = started
    const request = async (method: string, route: string, body?: unknown) =>
      (
        await fetch(new URL(route, started.url), {
          method,
          headers: {
            authorization: `Basic ${btoa(`opencode:${started.password}`)}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      ).json()
    // Right after it registers, a server can still answer that it is starting.
    let answer: unknown
    const project = await until("the default project", async () => {
      answer = await request("GET", "/api/project").catch(String)
      return Array.isArray(answer) && (answer as Project[]).find((item) => item.canonical.endsWith("Default Project"))
    }).catch((error) => Promise.reject(new Error(`${error.message}; last answer: ${JSON.stringify(answer)}`)))
    const saved = async () =>
      ((await request("GET", "/api/project")) as Project[]).find((item) => item.id === project.id)!.folders ?? []
    const tap = async (key: string) => {
      await call("wait", { key, timeout: 15 })
      await call("wait", { idle: true, timeout: 5 }).catch(() => {})
      const [x, y, width, height] = (await call("find", { key })).match.rect
      places[key] ??= [x + width / 2, y + height / 2]
      await call("input", { type: "tap", key })
    }
    /** The folders the open settings page lists, read from the page itself. */
    const rows = async () => {
      const found = await call("find", { within: "settings-project-folders-list", role: "button", limit: 60 })
      const buttons: { key?: string }[] = found.match ? [found.match] : (found.candidates ?? [])
      return buttons.map((item) => item.key!.replace("settings-project-folder-remove-", ""))
    }
    const listed = (wanted: string[]) =>
      until("the folder list", async () => (await rows()).toSorted().join() === wanted.toSorted().join(), 15).then(
        () => true,
        () => false,
      )
    // The app only writes pictures under its working or temp directory.
    const snap = async (picture: string) => {
      const file = path.join(root, `${picture}.png`)
      await call("snap", { path: file })
      await fs.copyFile(file, path.join(logs, `${picture}.png`))
    }
    const openProjectSettings = async () => {
      // An app that is still restoring its last tab goes back to it, so Home can take a second tap.
      await tap("home")
      await call("wait", { key: "home-settings", timeout: 5 }).catch(() => tap("home"))
      for (const key of ["home-settings", "settings-nav-projects"]) await tap(key)
      const row = `settings-project-${project.canonical}`
      // A project this app hasn't used yet, or hadn't noted as used when it was stopped, is under a fold.
      await call("wait", { key: row, timeout: 5 }).catch(() => tap("settings-projects-others"))
      await call("wait", { key: row, timeout: 15 })
      const [x, y, width, height] = (await call("find", { key: "open", within: row })).match.rect
      places.open ??= [x + width / 2, y + height / 2]
      await call("input", { type: "tap", x: x + width / 2, y: y + height / 2 })
      await call("wait", { key: "settings-project-folders-add", timeout: 15 })
    }
    return { app, call, project, request, saved, tap, rows, listed, snap, openProjectSettings, stop }
  } catch (error) {
    await desktop(`${name}-did-not-start`)
    await stop()
    throw error
  }
}

const powershell = async (name: string, script: string, ...args: string[]) => {
  const file = path.join(root, `${name}.ps1`)
  await fs.writeFile(file, script)
  const result = await $`powershell -NoProfile -ExecutionPolicy Bypass -File ${file} ${args}`.nothrow().quiet()
  return { ok: result.exitCode === 0, output: (result.stdout.toString() + result.stderr.toString()).trim() }
}
const desktop = (name: string) =>
  windows
    ? powershell(
        "desktop",
        `param($file)
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$image = New-Object System.Drawing.Bitmap $screen.Width,$screen.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$image.Save($file)
`,
        path.join(logs, `${name}.png`),
      )
    : $`import -window root ${path.join(logs, `${name}.png`)}`.nothrow().quiet()

/** Clicks a point inside the app's window with the real mouse. */
const click = ([x, y]: [number, number], pid: number) =>
  windows
    ? powershell(
        "click",
        `param([int]$app, [double]$x, [double]$y)
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Mouse {
  public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
}
'@
[void][Mouse]::SetProcessDPIAware()
$window = (Get-Process -Id $app).MainWindowHandle
if ($window -eq [IntPtr]::Zero) { Write-Output "the app has no main window"; exit 1 }
$scale = [Mouse]::GetDpiForWindow($window) / 96
$point = New-Object Mouse+Point
$point.X = [int]($x * $scale); $point.Y = [int]($y * $scale)
[void][Mouse]::ClientToScreen($window, [ref]$point)
[void][Mouse]::SetForegroundWindow($window)
[void][Mouse]::SetCursorPos($point.X, $point.Y)
Start-Sleep -Milliseconds 200
[Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
Write-Output "clicked $($point.X),$($point.Y) at scale $scale"
`,
        String(pid),
        String(x),
        String(y),
      )
    : $`xdotool search --onlyvisible --all --pid ${pid} --name . mousemove --window %1 ${Math.round(x)} ${Math.round(y)} sleep 0.2 click 1`
        .nothrow()
        .quiet()
        .then(() => ({ ok: true, output: "" }))

/** Chooses `folder` in the open Windows folder dialog, by its own controls. Returns what went wrong, if anything. */
const chooseInDialog = async (title: string, folder: string) => {
  const result = await powershell(
    "dialog",
    `param($title, $folder, $picture)
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Dialog {
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string type, string title);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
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
  public static string All() {
    var all = new StringBuilder();
    EnumWindows((window, data) => {
      if (!IsWindowVisible(window)) return true;
      var type = new StringBuilder(128); var text = new StringBuilder(256);
      GetClassName(window, type, 128); GetWindowText(window, text, 256);
      all.Append("[" + type + "] " + text + "; ");
      return true;
    }, IntPtr.Zero);
    return all.ToString();
  }
  public static void Accept(IntPtr dialog) { PostMessage(dialog, 0x0111, (IntPtr)1, IntPtr.Zero); }
}
'@
for ($i = 0; $i -lt 60; $i++) { $dialog = [Dialog]::Find($title); if ($dialog -ne [IntPtr]::Zero) { break }; Start-Sleep -Milliseconds 250 }
if ($dialog -eq [IntPtr]::Zero) { Write-Output "no dialog titled $title; open windows: $([Dialog]::All())"; exit 1 }
Start-Sleep -Seconds 2
if (-not [Dialog]::Type($dialog, $folder)) { Write-Output "the dialog has no folder field"; exit 1 }
Start-Sleep -Milliseconds 500
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$image = New-Object System.Drawing.Bitmap $screen.Width,$screen.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$image.Save($picture)
# A typed path first takes the dialog into that folder; Select Folder then chooses it.
for ($press = 0; $press -lt 3; $press++) {
  [Dialog]::Accept($dialog)
  for ($i = 0; $i -lt 12; $i++) { Start-Sleep -Milliseconds 250; if ([Dialog]::Find($title) -eq [IntPtr]::Zero) { exit 0 } }
}
Write-Output "the dialog stayed open; open windows: $([Dialog]::All())"; exit 1
`,
    title,
    folder,
    path.join(logs, "folder-dialog.png"),
  )
  return result.ok ? undefined : result.output
}

const attempt = async (what: string, run: () => Promise<void>) =>
  run().catch((error) => check(what, false, error instanceof Error ? error.message : String(error)))

const home = path.join(root, "home")
await attempt("the inspected run finishes", async () => {
  const app = await launch("app", home, true)
  try {
    const hello = await app.call("hello")
    check("the app opens a window, starts its server and connects", hello.windows?.[0]?.shown === true, hello.windows)
    await app.openProjectSettings()
    check("project settings show the folders section", (await app.rows()).length === 0)
    const [x, y, width, height] = (await app.call("find", { key: "settings-project-folders-add" })).match.rect
    places["settings-project-folders-add"] = [x + width / 2, y + height / 2]
    await app.request("PATCH", `/api/project/${app.project.id}`, { folders: [api, docs] })
    check("a folder added elsewhere shows up without a reload", await app.listed([api, docs]), await app.rows())
    await app.snap("settings-project-folders")
    await app.tap(`settings-project-folder-remove-${api}`)
    check("Remove takes a folder off the list", await app.listed([docs]), await app.rows())
    check("the removal is saved", (await app.saved()).join() === docs, await app.saved())
  } catch (error) {
    await app.snap("app-at-failure").catch(() => {})
    throw error
  } finally {
    await app.stop()
  }
})
await attempt("the restarted run finishes", async () => {
  const app = await launch("restarted", home, true)
  try {
    await app.openProjectSettings()
    check("the folder is still there after a restart", await app.listed([docs]), await app.rows())
  } catch (error) {
    await app.snap("restarted-at-failure").catch(() => {})
    throw error
  } finally {
    await app.stop()
  }
})
// The inspect socket keeps the app from showing Windows' own dialogs, so this run has none and is worked by mouse.
await attempt("the run by mouse finishes", async () => {
  const app = await launch("by-mouse", path.join(root, "home by mouse"), false)
  try {
    await Bun.sleep(8000)
    await desktop("mouse-0-start")
    const keys = ["home", "home-settings", "settings-nav-projects", "open", "settings-project-folders-add"]
    for (const [index, key] of keys.entries()) {
      const result = await click(places[key]!, app.app.pid)
      if (!result.ok) throw new Error(`${key}: ${result.output}`)
      console.log(`      ${key} ${result.output}`)
      await Bun.sleep(2500)
      await desktop(`mouse-${index + 1}-${key}`)
    }
    if (!windows) return
    const problem = await chooseInDialog("Add project folder", api)
    check("Add folder opens the Windows folder dialog, and it takes a folder", !problem, problem)
    const kept = await until("the folder", async () => (await app.saved()).join() === api, 15).catch(() => false)
    check("the folder chosen in the dialog is saved", kept, await app.saved())
    await desktop("mouse-6-after-dialog")
  } finally {
    await app.stop()
  }
})

// Artifacts can't be read from everywhere the log can, so the pictures are in the log too.
if (process.env.CI)
  for (const file of (await fs.readdir(logs)).filter((name) => name.endsWith(".png")).toSorted()) {
    const data = Buffer.from(await Bun.file(path.join(logs, file)).arrayBuffer()).toString("base64")
    console.log(`::group::${file}`)
    for (let at = 0; at < data.length; at += 8000) console.log(`PNG ${file} ${data.slice(at, at + 8000)}`)
    console.log("::endgroup::")
  }
console.log(`${results.filter((item) => item.ok).length} of ${results.length} passed`)
process.exit(results.every((item) => item.ok) ? 0 : 1)
