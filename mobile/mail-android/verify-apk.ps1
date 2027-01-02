[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Apk,
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]{0,6}[.][0-9]$')][string]$Version,
    [string]$ExpectedHash
)
$ErrorActionPreference = 'Stop'
$sdk = $env:ANDROID_HOME
if (!$sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (!$sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$tools = Join-Path $sdk 'build-tools\36.0.0'
$certificate = '333e2abd7a219e9d1c265f3909f3413b15f89458d77abcaf4d3e2ac20e4425c4'
if ($ExpectedHash -and (Get-FileHash -LiteralPath $Apk -Algorithm SHA256).Hash -ne $ExpectedHash) {
    throw 'APK digest does not match the release index.'
}
$info = & (Join-Path $tools 'apksigner.bat') verify --verbose --print-certs $Apk
if ($LASTEXITCODE -or !($info -contains 'Number of signers: 1') -or
    !($info -contains "Signer #1 certificate SHA-256 digest: $certificate") -or
    !($info -contains 'Verified using v2 scheme (APK Signature Scheme v2): true') -or
    !($info -contains 'Verified using v3 scheme (APK Signature Scheme v3): true')) {
    throw 'APK must have valid v2 and v3 signatures from the original Bebest signer.'
}
$details = & (Join-Path $tools 'aapt.exe') dump badging $Apk
$expected = "package: name='com.royalarm.mailbebest' versionCode='$($Version.Replace('.',''))' versionName='$Version' "
if ($LASTEXITCODE -or !$details[0].StartsWith($expected) -or
    !($details -contains "application-label:'Bebest PM'") -or
    !($details -match "^launchable-activity: name='com\.royalarm\.mailbebest\.PmActivity' ") -or
    ($details -match '^application-debuggable')) {
    throw 'Unexpected application identity, version or debug build.'
}
$permissions = & (Join-Path $tools 'aapt.exe') dump permissions $Apk
$requested = @($permissions | Where-Object { $_ -match '^uses-permission' })
$required = @("uses-permission: name='android.permission.INTERNET'")
if ([int]$Version.Replace('.','') -ge 28) {
    $required += "uses-permission: name='android.permission.ACCESS_NETWORK_STATE'"
    $required += "uses-permission: name='android.permission.POST_NOTIFICATIONS'"
}
if ([int]$Version.Replace('.','') -ge 29) {
    $required += "uses-permission: name='android.permission.REQUEST_INSTALL_PACKAGES'"
    $required += "uses-permission: name='android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION'"
}
if ($LASTEXITCODE -or $requested.Count -ne $required.Count -or
    (Compare-Object -CaseSensitive -ReferenceObject $required -DifferenceObject $requested)) {
    throw 'Unexpected Android permissions. Review manifest changes before release.'
}
Write-Output "Verified Bebest PM V$Version, pinned signer, v2/v3 signatures and exact permission list ($($required.Count))."
