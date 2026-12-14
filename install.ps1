# Build (and optionally install) the "Rich Annotations (Markdown + KaTeX)" Zotero add-on.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -BuildOnly
#
# What it does:
#   1. packs this folder into dist\rich-annotations-<version>.xpi
#      (only manifest.json / bootstrap.js / prefs.js / content\** are packed)
#   2. finds the Zotero profile under %APPDATA%\Zotero\Zotero\Profiles
#   3. copies the xpi to <profile>\extensions\rich-annotations@dsh.local.xpi
#   4. adds / refreshes the entry in <profile>\extensions.json
#   5. restarts Zotero when it was running
param(
  [switch]$BuildOnly,
  [string]$ProfileDir = '',
  [string]$ZoteroExe = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$AddonId = 'rich-annotations@dsh.local'
# Zotero 10 refuses to load a plugin whose manifest has no update_url, so this
# must match manifest.json exactly.
$UpdateUrl = 'https://raw.githubusercontent.com/YaleShaw-XY/zotero-rich-annotations/main/update.json'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$DistDir = Join-Path $Root 'dist'

if (-not (Test-Path (Join-Path $Root 'manifest.json'))) {
  throw 'manifest.json not found next to install.ps1'
}

$manifest = Get-Content (Join-Path $Root 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$manifest.version
if (-not $Version) { $Version = '0.0.0' }

# ---------------------------------------------------------------- build ----
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
$Xpi = Join-Path $DistDir ("rich-annotations-$Version.xpi")
if (Test-Path $Xpi) { Remove-Item $Xpi -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Allow-list: .git, README, dist and scripts must never end up inside the xpi.
$files = @()
foreach ($name in @('manifest.json', 'bootstrap.js', 'prefs.js')) {
  $p = Join-Path $Root $name
  if (Test-Path $p) { $files += (Get-Item $p) }
}
$contentDir = Join-Path $Root 'content'
if (Test-Path $contentDir) { $files += (Get-ChildItem $contentDir -Recurse -File) }

# Build the zip by hand: .NET Framework's CreateFromDirectory writes backslash
# entry names, which Zotero's jar loader cannot resolve.
$srcRoot = (Resolve-Path $Root).Path
$zipStream = [System.IO.File]::Open($Xpi, [System.IO.FileMode]::Create)
$archive = New-Object System.IO.Compression.ZipArchive($zipStream, [System.IO.Compression.ZipArchiveMode]::Create)
foreach ($f in ($files | Sort-Object FullName)) {
  $rel = $f.FullName.Substring($srcRoot.Length + 1).Replace('\', '/')
  $entry = $archive.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
  $target = $entry.Open()
  $input = [System.IO.File]::OpenRead($f.FullName)
  $input.CopyTo($target)
  $input.Close()
  $target.Close()
}
$archive.Dispose()
$zipStream.Close()
Write-Host "xpi: $Xpi ($((Get-Item $Xpi).Length) bytes)" -ForegroundColor Green

if ($BuildOnly) { return }

# -------------------------------------------------------------- profile ----
function Find-ZoteroProfile {
  if ($ProfileDir) {
    if (-not (Test-Path $ProfileDir)) { throw "profile not found: $ProfileDir" }
    return (Resolve-Path $ProfileDir).Path
  }
  $bases = @(
    (Join-Path $env:APPDATA 'Zotero\Zotero\Profiles'),
    (Join-Path $env:USERPROFILE '.zotero\zotero')
  )
  foreach ($base in $bases) {
    if (-not (Test-Path $base)) { continue }
    $candidates = Get-ChildItem $base -Directory |
      Where-Object { (Test-Path (Join-Path $_.FullName 'extensions.json')) -or (Test-Path (Join-Path $_.FullName 'prefs.js')) } |
      Sort-Object LastWriteTime -Descending
    if ($candidates) { return $candidates[0].FullName }
  }
  throw 'Zotero profile not found. Start Zotero once, then re-run, or pass -ProfileDir.'
}

$profile = Find-ZoteroProfile
Write-Host "profile: $profile"

# ------------------------------------------------------------ stop Zotero ----
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class RichInstallWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  public static List<IntPtr> WindowsOf(uint target) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pid == target && IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
}
"@

$wasRunning = @(Get-Process zotero -ErrorAction SilentlyContinue).Count -gt 0
if ($wasRunning) {
  Get-Process zotero -ErrorAction SilentlyContinue | ForEach-Object {
    foreach ($window in [RichInstallWin]::WindowsOf([uint32]$_.Id)) {
      [void][RichInstallWin]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    }
  }
  Start-Sleep -Seconds 4
  Get-Process zotero -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force }
  Start-Sleep -Seconds 1
  Write-Host 'Zotero closed for the update.'
}

# --------------------------------------------------------- display metadata ----
# Zotero's add-on manager renders the *cached* entry in extensions.json, not the
# manifest inside the xpi. If the cache says the wrong name (or points at icons
# that are not in our xpi) the plugin list lies about what is installed, so
# always derive name/description/creator/icons from the manifest we just packed.
$Locale = [ordered]@{}
$Locale.name = if ($manifest.name) { [string]$manifest.name } else { $AddonId }
$Locale.description = if ($manifest.description) { [string]$manifest.description } else { $null }
$Locale.creator = if ($manifest.author) { [string]$manifest.author } else { $null }
$Locale.homepageURL = if ($manifest.homepage_url) { [string]$manifest.homepage_url } else { $null }
$ManifestIcons = $null
if ($manifest.PSObject.Properties.Name -contains 'icons') { $ManifestIcons = $manifest.icons }

# ----------------------------------------------------------- copy + register ----
$extensionsDir = Join-Path $profile 'extensions'
New-Item -ItemType Directory -Force -Path $extensionsDir | Out-Null
$installedXpi = Join-Path $extensionsDir "$AddonId.xpi"
Copy-Item $Xpi $installedXpi -Force
Write-Host "copied: $installedXpi"

$extensionsJson = Join-Path $profile 'extensions.json'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$json = [System.IO.File]::ReadAllText($extensionsJson, [System.Text.Encoding]::UTF8)

if ($json -match [regex]::Escape('"' + $AddonId + '"')) {
  Copy-Item $extensionsJson ($extensionsJson + '.bak') -Force
  $data = $json | ConvertFrom-Json
  $entry = @($data.addons) | Where-Object { $_.id -eq $AddonId } | Select-Object -First 1
  if ($entry) {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $entry.version = $Version
    $entry.path = $installedXpi
    $entry.sourceURI = ('file:///' + ($installedXpi -replace '\\', '/'))
    $entry.rootURI = ('jar:file:///' + ($installedXpi -replace '\\', '/') + '!/')
    $entry.updateDate = $now
    $entry.updateURL = $UpdateUrl
    $entry.active = $true
    $entry.userDisabled = $false
    $entry.appDisabled = $false
    $entry.softDisabled = $false
    $entry.visible = $true
    $entry.defaultLocale = [pscustomobject]$Locale
    $entry.iconURL = $null
    if ($ManifestIcons) { $entry.icons = $ManifestIcons }
    elseif ($entry.PSObject.Properties.Name -contains 'icons') { $entry.PSObject.Properties.Remove('icons') }
    $json = $data | ConvertTo-Json -Depth 24 -Compress
    [System.IO.File]::WriteAllText($extensionsJson, $json, $utf8)
    Write-Host "extensions.json entry refreshed (version $Version)." -ForegroundColor Green
  }
  else {
    Write-Host 'extensions.json mentions the add-on but no entry was found (left as is).' -ForegroundColor Yellow
  }
}
else {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $rootUri = 'jar:file:///' + ($installedXpi -replace '\\', '/') + '!/'
  $entry = [ordered]@{
    id = $AddonId
    syncGUID = '{1c3f8e42-6d0b-4a51-9d8e-2f7b41c9a5d3}'
    version = $Version
    type = 'extension'
    loader = $null
    updateURL = $UpdateUrl
    installOrigins = $null
    manifestVersion = 2
    optionsURL = $null
    defaultLocale = $Locale
    visible = $true
    active = $true
    userDisabled = $false
    appDisabled = $false
    embedderDisabled = $false
    installDate = $now
    updateDate = $now
    applyBackgroundUpdates = 1
    path = $installedXpi
    skinnable = $false
    sourceURI = ('file:///' + ($installedXpi -replace '\\', '/'))
    releaseNotesURI = $null
    softDisabled = $false
    foreignInstall = $true
    strictCompatibility = $true
    location = 'app-profile'
    targetApplications = @([ordered]@{ id = 'zotero@zotero.org'; minVersion = '6.999'; maxVersion = '10.*' })
    signedState = 0
    seen = $true
    dependencies = @()
    rootURI = $rootUri
    installTelemetryInfo = [ordered]@{ source = 'about:addons'; method = 'install-from-file' }
  }
  if ($ManifestIcons) { $entry['icons'] = $ManifestIcons }
  $entryJson = $entry | ConvertTo-Json -Depth 12 -Compress
  $index = $json.LastIndexOf(']')
  if ($index -lt 0) { throw 'extensions.json is not the expected {"schemaVersion":..,"addons":[..]} shape.' }
  $prefix = $json.Substring(0, $index).TrimEnd()
  if ($prefix.EndsWith('[')) {
    $json = $prefix + $entryJson + ']' + $json.Substring($index + 1)
  }
  else {
    $json = $prefix + ',' + $entryJson + ']' + $json.Substring($index + 1)
  }
  [System.IO.File]::WriteAllText($extensionsJson, $json, $utf8)
  Write-Host 'extensions.json updated.' -ForegroundColor Green
}

# ------------------------------------------------------------- restart ----
if ($wasRunning) {
  if (-not $ZoteroExe) {
    $ZoteroExe = @(
      (Join-Path $env:ProgramFiles 'Zotero\zotero.exe'),
      'D:\Program Files\Zotero\zotero.exe'
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  }
  if ($ZoteroExe) {
    Start-Process -FilePath $ZoteroExe
    Write-Host 'Zotero restarted.'
  }
  else {
    Write-Host 'Zotero was closed; start it again manually.' -ForegroundColor Yellow
  }
}
else {
  Write-Host 'Zotero was not running: start it to load the add-on.' -ForegroundColor Yellow
}
