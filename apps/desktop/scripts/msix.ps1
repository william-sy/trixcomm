# The Microsoft Store package: the built program (target/release) with the manifest and tile
# icons, packed by the Windows SDK's MakeAppx into target/release/bundle/msix. Not signed: the
# Store signs what it publishes. The identity comes from Partner Center (MSIX_IDENTITY_NAME,
# MSIX_PUBLISHER, MSIX_PUBLISHER_NAME); without it a test identity is used, which checks the
# package but can't be submitted.
$ErrorActionPreference = "Stop"
$desktop = Resolve-Path "$PSScriptRoot/.."
$root = Resolve-Path "$desktop/../.."
$version = (Get-Content "$desktop/package.json" -Raw | ConvertFrom-Json).version

$name = if ($env:MSIX_IDENTITY_NAME) { $env:MSIX_IDENTITY_NAME } else { "Trixcomm.Test" }
$publisher = if ($env:MSIX_PUBLISHER) { $env:MSIX_PUBLISHER } else { "CN=Trixcomm Test" }
$publisherName = if ($env:MSIX_PUBLISHER_NAME) { $env:MSIX_PUBLISHER_NAME } else { "Trixcomm" }
$escape = { param($s) [System.Security.SecurityElement]::Escape($s) }

$out = "$root/target/release/bundle/msix"
$layout = "$out/layout"
Remove-Item -Recurse -Force $layout -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force "$layout/Assets" | Out-Null

Copy-Item "$root/target/release/ms-trix-desktop.exe" "$layout/Trixcomm.exe"
foreach ($icon in "Square44x44Logo", "Square150x150Logo", "StoreLogo") {
  Copy-Item "$desktop/src-tauri/icons/$icon.png" "$layout/Assets/$icon.png"
}

# MSIX versions have four parts.
$manifest = (Get-Content "$desktop/msix/AppxManifest.xml" -Raw).
  Replace("{{NAME}}", (& $escape $name)).
  Replace("{{PUBLISHER}}", (& $escape $publisher)).
  Replace("{{PUBLISHER_NAME}}", (& $escape $publisherName)).
  Replace("{{VERSION}}", "$version.0")
[System.IO.File]::WriteAllText("$layout/AppxManifest.xml", $manifest, (New-Object System.Text.UTF8Encoding $false))

$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" | Sort-Object FullName -Descending | Select-Object -First 1
if (-not $makeappx) { throw "MakeAppx (Windows SDK) not found" }
$package = "$out/Trixcomm_${version}_x64.msix"
& $makeappx.FullName pack /d $layout /p $package /o
if ($LASTEXITCODE -ne 0) { throw "MakeAppx failed ($LASTEXITCODE)" }
Write-Host "Store package: $package ($name, $publisher)"
