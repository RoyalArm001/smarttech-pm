# Use -WhatIf for offline validation. Only the signed APK and public metadata leave this PC.
[CmdletBinding(SupportsShouldProcess)]
param([Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,6}[.][0-9]$')][string]$Version)
$ErrorActionPreference = 'Stop'
$repo = 'RoyalArm001/smarttech-pm'
$tag = 'mail-android'
$folder = Join-Path $PSScriptRoot '../../dist/android/release'
$index = Join-Path $folder 'mail-android.json'
$asset = Join-Path $folder '../BebestPM.apk'
$release = Get-Content -LiteralPath $index -Raw | ConvertFrom-Json
if ($release.versionName -cne $Version -or $release.packageName -cne 'com.royalarm.mailbebest' -or
    $release.versionCode -ne [int]$Version.Replace('.','') -or
    (Get-FileHash -LiteralPath $asset).Hash -ne $release.sha256) {
    throw 'APK, requested version and release manifest must match'
}
$verifier = Join-Path $PSScriptRoot 'verify-apk.ps1'
& $verifier -Apk $asset -Version $Version -ExpectedHash $release.sha256
Write-Output "Verified Bebest PM V$Version ($($release.sha256))"
if (!$PSCmdlet.ShouldProcess("$repo / $tag", "Publish Bebest PM V$Version for Android")) { return }
Get-Command gh -ErrorAction Stop | Out-Null
$existing = gh release view $tag --repo $repo --json assets,isPrerelease
if ($LASTEXITCODE) {
    gh release create $tag --repo $repo --prerelease --latest=false --title 'Bebest PM for Android' --notes 'Bebest PM with Mail Bebest'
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
# Older installed versions derive the GitHub asset name from this stable identifier.
$upload = Join-Path $PSScriptRoot "../../tmp/MailBebest-V$Version.apk"
Copy-Item -LiteralPath $asset -Destination $upload -Force
& $verifier -Apk $upload -Version $Version -ExpectedHash $release.sha256
gh release upload $tag --repo $repo $upload --clobber
if ($LASTEXITCODE) { throw 'APK upload failed' }
# Verify the actual uploaded APK before making this version discoverable.
$checkDir = Join-Path $PSScriptRoot ("../../tmp/android-release-check-" + [guid]::NewGuid().ToString('N'))
$remoteName = "MailBebest-V$Version.apk"
gh release download $tag --repo $repo -p $remoteName -D $checkDir
if ($LASTEXITCODE) { throw 'Cannot verify the remote APK. Update index was not published.' }
& $verifier -Apk (Join-Path $checkDir $remoteName) -Version $Version -ExpectedHash $release.sha256
gh release upload $tag --repo $repo $index --clobber
if ($LASTEXITCODE) { throw 'Android release index upload failed' }
gh release edit $tag --repo $repo --title "Bebest PM v$Version for Android" --notes "Install MailBebest-V$Version.apk on Android 8 or later. Includes the full Bebest PM workspace and Mail Bebest. The APK keeps the original Mail package ID and signing certificate for upgrades."
if ($LASTEXITCODE) { throw 'Android release description update failed' }
