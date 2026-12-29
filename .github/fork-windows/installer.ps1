# Fork only: installs the regular OpenCode and this fork's build side by side on a throwaway Windows machine and checks
# that neither touches the other. Usage: pwsh .github/fork-windows/installer.ps1 <our setup.exe> <version> <log folder>
param([Parameter(Mandatory)] [string] $Setup, [Parameter(Mandatory)] [string] $Version, [Parameter(Mandatory)] [string] $Logs)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This installs, stops and uninstalls apps: run it on a throwaway machine only.' }
New-Item -ItemType Directory -Force $Logs | Out-Null
$script:failed = 0
function Check([string] $Name, [bool] $Ok, $Detail) {
    if ($Ok) { Write-Host "PASS  $Name"; return }
    $script:failed++
    Write-Host "FAIL  $Name"
    if ($null -ne $Detail) { $Detail | Out-String | Write-Host }
}
function Until([string] $What, [scriptblock] $Read, [int] $Seconds = 60) {
    $end = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $end) {
        $value = & $Read
        if ($value) { return $value }
        Start-Sleep -Milliseconds 500
    }
    Write-Host "timed out waiting for $What"
}

$programs = "$env:LOCALAPPDATA\Programs"
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$official = @{
    Id = 'ai.opencode.desktop'; Scheme = 'opencode'; Service = "$HOME\.local\state\opencode\service.json"
    Data = @("$env:APPDATA\ai.opencode.desktop", "$env:APPDATA\rune-opencode.stable", "$env:LOCALAPPDATA\rune-opencode.stable",
        "$env:LOCALAPPDATA\co.anomaly.opencode", "$env:APPDATA\co.anomaly.opencode", "$HOME\.config\opencode",
        "$HOME\.local\share\opencode", "$HOME\.local\state\opencode", "$HOME\.cache\opencode")
}
$ours = @{
    Id = 'crthomp167.opencode-multi-folder'; Scheme = 'opencode-multi-folder'
    Service = "$HOME\.local\state\opencode-multi-folder\service-multi-folder.json"
    Data = @("$env:APPDATA\opencode-multi-folder", "$env:LOCALAPPDATA\opencode-multi-folder", "$env:LOCALAPPDATA\opencode-multi-folder.engines",
        "$HOME\.config\opencode-multi-folder", "$HOME\.local\share\opencode-multi-folder", "$HOME\.local\state\opencode-multi-folder")
}
function Entry($App) { Get-ItemProperty "$uninstall\$($App.Id)" -ErrorAction SilentlyContinue }
function Handler($App) { (Get-ItemProperty "HKCU:\Software\Classes\$($App.Scheme)\shell\open\command" -ErrorAction SilentlyContinue).'(default)' }
function Shortcuts { Get-ChildItem "$env:APPDATA\Microsoft\Windows\Start Menu\Programs", ([Environment]::GetFolderPath('Desktop')) -Recurse -Filter *.lnk | Where-Object Name -Like '*OpenCode*' }
# Every file with its content, so any write shows.
function Files([string[]] $Folders) {
    $Folders | Where-Object { Test-Path $_ } | ForEach-Object { Get-ChildItem $_ -Recurse -File -Force } | ForEach-Object { "$($_.FullName)|$((Get-FileHash $_.FullName).Hash)" }
}
function Registration($App) { Get-Content $App.Service -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json -ErrorAction SilentlyContinue }
function Alive($Service) { $Service -and (Get-Process -Id $Service.pid -ErrorAction SilentlyContinue) }
function Info($Service) {
    $auth = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$($Service.password)"))
    Invoke-RestMethod "$($Service.url.TrimEnd('/'))/api/info" -Headers @{ Authorization = "Basic $auth" } -TimeoutSec 10
}
function Start-App($App) {
    Start-Process (Join-Path $App.Root 'opencode-desktop.exe') | Out-Null
    Until "$($App.Id) to start its server" { $s = Registration $App; if (Alive $s) { try { if (Info $s) { $s } } catch {} } } 120
}
function Running($App) { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$($App.Root)\", 'OrdinalIgnoreCase') } }
function Stop-App($App) {
    $service = Registration $App
    Running $App | Stop-Process -Force
    if (Alive $service) { Stop-Process -Id $service.pid -Force }
    Start-Sleep 3
}
function Screenshot([string] $Name) {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $size = [Windows.Forms.SystemInformation]::VirtualScreen
    $image = [Drawing.Bitmap]::new($size.Width, $size.Height)
    [Drawing.Graphics]::FromImage($image).CopyFromScreen($size.Location, [Drawing.Point]::Empty, $size.Size)
    $image.Save("$Logs\$Name.png")
    "PNG $Name $([Convert]::ToBase64String([IO.File]::ReadAllBytes("$Logs\$Name.png")))" | Write-Host
}

Write-Host '== the regular OpenCode'
$regular = "$env:RUNNER_TEMP\opencode-regular-setup.exe"
curl.exe -sSfL --retry 3 -o $regular https://github.com/anomalyco/opencode/releases/latest/download/opencode-desktop-win-x64.exe
if ($LASTEXITCODE -ne 0) { throw 'downloading the regular OpenCode failed' }
Start-Process $regular -ArgumentList '/S', '--desktop-shortcut' -Wait
$official.Root = "$programs\$($official.Id)"
Get-ChildItem $official.Root | Format-Table Name, Length | Out-String | Write-Host
Check 'the regular OpenCode installs' ((Test-Path $official.Root) -and (Entry $official)) (Get-ChildItem $uninstall | ForEach-Object Name)
$service = Start-App $official
Check 'the regular OpenCode starts its server' ([bool]$service)
if ($service) { Write-Host "regular server: $(Info $service | ConvertTo-Json -Compress -Depth 4)" }
Start-Sleep 15
Stop-App $official
$before = @{ Entry = Entry $official | Out-String; Handler = Handler $official; Shortcuts = (Shortcuts | ForEach-Object { "$($_.Name) $((Get-FileHash $_).Hash)" }); Files = Files (@($official.Root) + $official.Data) }
Write-Host "regular handler: $($before.Handler); files: $($before.Files.Count)"
function Check-Regular([string] $When) {
    Check "$When, the regular uninstall entry is unchanged" ((Entry $official | Out-String) -eq $before.Entry) (Entry $official)
    Check "$When, opencode:// still opens the regular app" ((Handler $official) -eq $before.Handler -and $before.Handler) (Handler $official)
    $now = Shortcuts | ForEach-Object { "$($_.Name) $((Get-FileHash $_).Hash)" }
    Check "$When, the regular shortcuts are unchanged" (-not ($before.Shortcuts | Where-Object { $_ -notin $now })) $now
    $changes = Compare-Object @($before.Files) @(Files (@($official.Root) + $official.Data))
    Check "$When, no file of the regular app, its settings or its server changed" (-not $changes) ($changes | Select-Object -First 20)
}

Write-Host '== our build, beside it'
Start-Process $Setup -ArgumentList '/S', '--desktop-shortcut', '--log', "$Logs\setup.log" -Wait
$entry = Entry $ours
Check 'our build installs under its own entry' ([bool]$entry) (Get-ChildItem $uninstall | ForEach-Object Name)
if (-not $entry) { Get-Content "$Logs\setup.log" -ErrorAction SilentlyContinue; exit 1 }
$ours.Root = $entry.InstallLocation.Trim('"').TrimEnd('\')
$entry | Format-List DisplayName, DisplayVersion, Publisher, InstallLocation, UninstallString, QuietUninstallString, EstimatedSize | Out-String | Write-Host
Shortcuts | ForEach-Object FullName | Write-Host
Check 'our build has its own folder' ($ours.Root -ne $official.Root -and (Test-Path "$($ours.Root)\opencode-cli.exe")) $ours.Root
Check 'our build has its own link scheme' ((Handler $ours) -like "*$($ours.Root)*") (Handler $ours)
Check-Regular 'after installing ours'

$service = Start-App $ours
Check 'our app starts its own bundled server' ([bool]$service) (Get-ChildItem "$HOME\.local\state" -Recurse | ForEach-Object FullName)
if ($service) {
    $info = Info $service
    Write-Host "our server: $($info | ConvertTo-Json -Compress -Depth 4)"
    Check 'our server is our version' ($info.version -eq $Version) $info
}
Start-Sleep 45
Check 'our app stays open' ([bool](Running $ours))
Check 'our settings are in our own folders' ((Test-Path $ours.Data[0]) -and (Test-Path $ours.Data[4])) ($ours.Data | Where-Object { Test-Path $_ })
Check-Regular 'after running ours'
Screenshot 'ours'

Write-Host '== both at once'
$regularService = Start-App $official
$service = Registration $ours
Check 'both servers run at once' ((Alive $regularService) -and (Alive $service))
Check 'they use different ports and processes' ($regularService.url -ne $service.url -and $regularService.pid -ne $service.pid) "$($regularService.url) $($service.url)"
Start-Sleep 5
Check 'both apps are open' ((Running $official) -and (Running $ours))
Screenshot 'both'
Stop-App $official
Stop-App $ours
Check 'our version was not replaced by an update' ((Entry $ours).DisplayVersion -eq $entry.DisplayVersion -and -not (Get-ChildItem $programs -Force -Filter ".$(Split-Path -Leaf $ours.Root).*" | Where-Object Name -NotLike '*.install.lock')) (Get-ChildItem $programs -Force | ForEach-Object Name)

Write-Host '== installing ours again, then uninstalling it'
$before.Files = Files (@($official.Root) + $official.Data)
Start-Process $Setup -ArgumentList '/S', '--log', "$Logs\setup-again.log" -Wait
Check 'our setup installs over itself' ((Entry $ours).InstallLocation -eq $entry.InstallLocation)
$removal = Start-Process "$($ours.Root)\opencode-desktop.exe" -ArgumentList '--uninstall', '--quiet', '--delete-data', '--log', "$Logs\uninstall.log" -Wait -PassThru
Write-Host "uninstaller exit code: $($removal.ExitCode)"
Get-Content "$Logs\uninstall.log" -ErrorAction SilentlyContinue | Write-Host
Until 'our folder to go' { -not (Test-Path $ours.Root) } 60 | Out-Null
Check 'uninstalling removes our app, entry, link scheme and settings' (-not (Test-Path $ours.Root) -and -not (Entry $ours) -and -not (Handler $ours) -and -not (Test-Path $ours.Data[0])) (Get-Content "$Logs\uninstall.log" -ErrorAction SilentlyContinue)
Write-Host "left behind: $(($ours.Data | Where-Object { Test-Path $_ }) -join ', ')"
Check-Regular 'after uninstalling ours'
Check 'the regular OpenCode still starts' ([bool](Start-App $official))
Stop-App $official
Write-Host "$script:failed failed"
exit [int]($script:failed -gt 0)
