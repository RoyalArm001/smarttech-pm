# Use -WhatIf for offline validation. Only the signed APK and public metadata leave this PC.
[CmdletBinding(SupportsShouldProcess)]
param([Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,6}[.][0-9]$')][string]$Version)
$ErrorActionPreference = 'Stop'
$repo = 'RoyalArm001/smarttech-pm'
$tag = 'mail-android'
$folder = Join-Path $PSScriptRoot '../../dist/android/release'
$index = Join-Path $folder 'mail-android.json'
$asset = Join-Path $folder "MailBebest-V$Version.apk"
$release = Get-Content -LiteralPath $index -Raw | ConvertFrom-Json
if ($release.versionName -cne $Version -or $release.packageName -cne 'com.royalarm.mailbebest' -or
    $release.versionCode -ne [int]$Version.Replace('.','') -or
    (Get-FileHash -LiteralPath $asset).Hash -ne $release.sha256) {
    throw 'APK, requested version and release manifest must match'
}
$sdk = $env:ANDROID_HOME
if (!$sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (!$sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$tools = Join-Path $sdk 'build-tools\36.0.0'
$signatures = & (Join-Path $tools 'apksigner.bat') verify --print-certs $asset
if ($LASTEXITCODE -or !($signatures -match '^Signer #1 certificate SHA-256 digest: 333e2abd7a219e9d1c265f3909f3413b15f89458d77abcaf4d3e2ac20e4425c4$')) {
    throw 'The APK must use the original Mail Bebest signing certificate'
}
$details = & (Join-Path $tools 'aapt.exe') dump badging $asset
$expected = "package: name='com.royalarm.mailbebest' versionCode='$($release.versionCode)' versionName='$Version' "
if ($LASTEXITCODE -or !$details[0].StartsWith($expected)) { throw 'APK identity mismatch' }
Write-Output "Verified Mail Bebest V$Version ($($release.sha256))"
if (!$PSCmdlet.ShouldProcess("$repo / $tag", "Publish Mail Bebest V$Version for Android")) { return }
Get-Command gh -ErrorAction Stop | Out-Null
$existing = gh release view $tag --repo $repo --json assets,isPrerelease
if ($LASTEXITCODE) {
    gh release create $tag --repo $repo --prerelease --latest=false --title 'Mail Bebest for Android' --notes 'Mail Bebest Android updates'
    if ($LASTEXITCODE) { throw 'Could not create the Android release' }
} else {
    $meta = $existing | ConvertFrom-Json
    if (!$meta.isPrerelease) { throw 'Expected a dedicated prerelease' }
    if ($meta.assets.name -contains 'mail-android.json') {
        $previous = Join-Path $folder ([Guid]::NewGuid().ToString('N'))
        gh release download $tag --repo $repo -p mail-android.json -D $previous
        if ($LASTEXITCODE) { throw 'Could not verify current Android release' }
        $old = Get-Content (Join-Path $previous 'mail-android.json') -Raw | ConvertFrom-Json
        if (!$old.versionCode -or [int]$old.versionCode -ge [int]$release.versionCode) { throw 'Expected a newer version' }
    }
}
gh release upload $tag --repo $repo $asset --clobber
if ($LASTEXITCODE) { throw 'APK upload failed' }
gh release upload $tag --repo $repo $index --clobber
if ($LASTEXITCODE) { throw 'Android release index upload failed' }
