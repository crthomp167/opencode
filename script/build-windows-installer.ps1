# Builds the unsigned OpenCode Multi-Folder setup for Windows x64 from this clone. WINDOWS-INSTALLER.md has the steps.
#
#   powershell -ExecutionPolicy Bypass -File script\build-windows-installer.ps1 [-InstallTools]
#
# -InstallTools first installs the build tools on this machine with winget, and needs an administrator window.
# The script never changes a Windows security setting. It is safe to run again after a failure.
param([switch] $InstallTools)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
$repo = Split-Path $PSScriptRoot
$desktop = Join-Path $repo 'packages/desktop'
$cache = Join-Path $repo '.cache/windows-installer'
$out = Join-Path $desktop 'target/installer'

function Run([string] $What, [string] $Folder, [scriptblock] $Command) {
    Write-Host "== $What"
    # Windows PowerShell turns a program's stderr into errors; its exit code is what counts.
    $ErrorActionPreference = 'Continue'
    Push-Location $Folder
    try { & $Command } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE)" }
}

$state = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
if ($state -eq 1) {
    throw 'Smart App Control is on, and it blocks the unsigned helper programs a build makes. Build on another machine, such as a test VM. Nothing was changed.'
}

if ($InstallTools) {
    # Winget has its own exit code for a tool that is already there, so the checks below decide.
    foreach ($tool in 'Git.Git', 'Microsoft.PowerShell', 'OpenJS.NodeJS.LTS', 'Rustlang.Rustup', 'Kitware.CMake', 'LLVM.LLVM') {
        Write-Host "== $tool"
        winget install --id $tool --exact --silent --accept-package-agreements --accept-source-agreements
    }
    Write-Host '== Visual Studio C++ build tools'
    winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --silent --accept-package-agreements --accept-source-agreements --override '--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
}

# Tools installed a moment ago are on the saved path, not yet on this window's.
$saved = 'Machine', 'User' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) }
$env:Path = (@($env:Path, (Join-Path $HOME '.cargo/bin')) + $saved | Where-Object { $_ }) -join [IO.Path]::PathSeparator
$missing = @('git', 'pwsh', 'node', 'rustup' | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) })
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere) -or -not (& $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath)) {
    $missing += 'Visual Studio C++ build tools'
}
if ($missing) { throw "Missing: $($missing -join ', '). Install them, or run this again with -InstallTools in an administrator window." }

# The repository's own Bun version, kept in this clone.
$version = ((Get-Content (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).packageManager -split '@')[1]
$bun = Join-Path $cache "bun-$version/bun-windows-x64-baseline"
if (-not (Test-Path (Join-Path $bun 'bun.exe'))) {
    Write-Host "== Bun $version"
    New-Item -ItemType Directory -Force $cache | Out-Null
    $zip = Join-Path $cache "bun-$version.zip"
    Invoke-WebRequest "https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-windows-x64-baseline.zip" -OutFile $zip -UseBasicParsing
    Expand-Archive $zip (Join-Path $cache "bun-$version") -Force
}
$env:Path = $bun + [IO.Path]::PathSeparator + $env:Path

# What sets this build apart from the regular OpenCode, the same as in .github/workflows/fork-installer.yml.
$base = (Get-Content (Join-Path $repo 'packages/cli/package.json') -Raw | ConvertFrom-Json).version
$release = "$base-multi-folder.$(Get-Date -Format 'yyyyMMddHHmm')"
$settings = @{
    CARGO_INCREMENTAL              = '0'
    OPENCODE_HOME_NAME             = 'opencode-multi-folder'
    OPENCODE_CHANNEL               = 'multi-folder'
    OPENCODE_VERSION               = $release
    OPENCODE_TARGET                = 'windows-x64-baseline'
    OPENCODE_RUNE_VERSION          = $release
    OPENCODE_RUNE_SERVICE_FILE     = 'service-multi-folder.json'
    OPENCODE_RUNE_BUILD_CHANNEL    = 'local'
    OPENCODE_RUNE_WINDOW_TITLE     = 'OpenCode Multi-Folder'
    OPENCODE_RUNE_BUNDLE_ID        = 'crthomp167.opencode-multi-folder'
    OPENCODE_RUNE_URL_SCHEME       = 'opencode-multi-folder'
    OPENCODE_BROWSER_ENGINE_SOURCE = 'https://opencode.ai/update/api/latest/browser-engine/opencode'
    OPENCODE_OFFICE_ENGINE_SOURCE  = 'https://opencode.ai/update/api/latest/office-engine/opencode'
    OPENCODE_RUNE_CLI_BIN          = Join-Path $repo 'packages/cli/dist/cli-windows-x64-baseline/bin/opencode.exe'
}
$previous = @{}
foreach ($name in $settings.Keys) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $settings[$name])
}
# The build stamps its version into these two files. They get their content back afterwards.
$stamped = @{}
foreach ($file in 'Cargo.lock', 'apps/desktop/Cargo.toml') {
    $path = Join-Path $desktop $file
    $stamped[$path] = [IO.File]::ReadAllBytes($path)
}
$bash = Join-Path (Split-Path (Split-Path (Get-Command git).Source)) 'bin/bash.exe'

New-Item -ItemType Directory -Force $cache | Out-Null
Start-Transcript (Join-Path $cache 'build.log') | Out-Null
try {
    Run 'Install the packages' $repo { bun install --frozen-lockfile }
    Run 'Build the bundled server' (Join-Path $repo 'packages/cli') { bun run script/build.ts --skip-web-ui }
    Run 'Install the Rust toolchain' $desktop { rustup toolchain install }
    Run 'Set the version' $desktop { & $bash apps/desktop/scripts/set-crate-version.sh . $release }
    Run 'Build the app and its setup (the long part)' $desktop { pwsh -NoProfile -ExecutionPolicy Bypass -File apps/installer/scripts/package.ps1 -Out $out -Profile release-thin -Arch x64 -NoPgo }
    $setup = Get-Item (Join-Path $out "OpenCode-Rune-$release-windows-x64-setup.exe")
    Write-Host "`nDone: $($setup.FullName)`nSHA-256: $((Get-FileHash $setup.FullName).Hash)"
} finally {
    foreach ($path in $stamped.Keys) { [IO.File]::WriteAllBytes($path, $stamped[$path]) }
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    Stop-Transcript | Out-Null
}
