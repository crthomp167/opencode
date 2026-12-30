# Build the Windows installer

This fork lets one OpenCode project span several folders. These steps build it as **OpenCode Multi-Folder**, a separate Windows app that installs beside the regular OpenCode. The two have their own settings, sign-ins, sessions, background server, shortcuts and uninstall entry.

This is a personal fork. It is not built by the OpenCode team and is not affiliated with them.

## What you need

- A 64-bit (x64) Windows PC or virtual machine. Allow about 60 GB of free disk space and 16 GB of memory.
- **Smart App Control off on the machine that builds.** The build compiles and runs many small unsigned programs, and Smart App Control blocks them. If yours is on, leave it on and build in a virtual machine instead. The script checks this first and stops if it is on.
- An hour or more. Compiling the app took about 40 minutes on a 4-core GitHub machine.

## Build it

1. Install [Git](https://git-scm.com/download/win), then clone into a short path outside synced folders such as Dropbox or OneDrive:

   ```powershell
   git clone -c core.longpaths=true --branch multi-folder-projects https://github.com/crthomp167/opencode C:\oc
   cd C:\oc
   ```

2. Open PowerShell **as administrator** in that folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File script\build-windows-installer.ps1 -InstallTools
   ```

   `-InstallTools` uses winget to install PowerShell 7, Node.js, Rust, CMake, LLVM and the Visual Studio C++ build tools. Leave it out if you have them already, or for later builds. Without it, an ordinary window is enough.

3. When it finishes, it prints the installer's path and SHA-256. The installer is in `packages\desktop\target\installer` and its name ends in `-setup.exe`.

If it stops, the last lines say which step failed, and the full log is `.cache\windows-installer\build.log`. You can run the script again.

## Install it

Copy the `-setup.exe` file to the PC you want it on and open it. It installs for your user only and needs no administrator rights.

The installer is **not signed**. Windows may warn about it, or Smart App Control may block it, and that can differ from one build to the next. A copy downloaded from the internet is more likely to get a warning than one copied from your own machine.

- **Settings:** the app starts fresh, so connect your providers again. Its configuration file is `%USERPROFILE%\.config\opencode-multi-folder\opencode.json`. You can copy provider settings there from `%USERPROFILE%\.config\opencode\opencode.json`. API keys you entered in the regular app are stored elsewhere and don't come along.
- **Still shared:** files inside your projects, such as a project's `.opencode` folder, are used by both apps.
- **Updates:** the app never updates itself, so a regular OpenCode release can't replace it. To update, run `git pull`, build again and install over the top.
- **Uninstall:** use Windows Settings > Apps > OpenCode Multi-Folder. Removing it while the regular app is installed hasn't had a full test yet.

## Make your own variant

The app's name, ID, link type and folder names are in the `$settings` block of [`script/build-windows-installer.ps1`](script/build-windows-installer.ps1). Give a variant its own values for `OPENCODE_HOME_NAME`, `OPENCODE_RUNE_WINDOW_TITLE`, `OPENCODE_RUNE_BUNDLE_ID` and `OPENCODE_RUNE_URL_SCHEME`, or it will replace or share files with this one. `OPENCODE_RUNE_SERVICE_FILE` must be `service-<OPENCODE_CHANNEL>.json`.
