[CmdletBinding()]
param(
    [string]$CertificateThumbprint = $env:BEBEST_SIGNING_THUMBPRINT,
    [switch]$AzureSigning,
    [string]$Publisher = $env:BEBEST_SIGNING_PUBLISHER
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$project = Join-Path $PSScriptRoot 'MailBebest.csproj'
$version = ([xml](Get-Content -LiteralPath $project -Raw)).Project.PropertyGroup.Version
$staging = Join-Path $root ("tmp/win-out-" + [Guid]::NewGuid().ToString("N"))
if ($AzureSigning) {
    if ($CertificateThumbprint) { throw 'Choose only one Windows signing provider.' }
    if ([string]::IsNullOrWhiteSpace($Publisher) -or
        $env:BEBEST_SIGNING_ENDPOINT -notmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$' -or
        $env:BEBEST_SIGNING_ACCOUNT -notmatch '^[a-zA-Z0-9-]+$' -or
        $env:BEBEST_SIGNING_PROFILE -notmatch '^[a-zA-Z0-9_-]+$') {
        throw 'Set the Azure Artifact Signing endpoint, account, profile and expected publisher subject.'
    }
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    $metadata = Join-Path $staging 'signing.json'
    @{
        Endpoint = $env:BEBEST_SIGNING_ENDPOINT
        CodeSigningAccountName = $env:BEBEST_SIGNING_ACCOUNT
        CertificateProfileName = $env:BEBEST_SIGNING_PROFILE
    } | ConvertTo-Json | Set-Content -LiteralPath $metadata -Encoding ASCII
    $signArgs = @('--azureTrustedSignFile', $metadata)
} else {
    if ($CertificateThumbprint -notmatch '^[A-Fa-f0-9]{40}$') {
        throw 'Signing required. Supply a trusted Windows Code Signing certificate thumbprint or use -AzureSigning.'
    }
    $cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
        Where-Object { $_.Thumbprint -eq $CertificateThumbprint }
    if (!$cert -or !$cert.HasPrivateKey -or $cert.Subject -eq $cert.Issuer -or !$cert.Verify() -or
        ($Publisher -and $cert.Subject -cne $Publisher)) {
        throw 'A trusted, valid, non-self-signed Code Signing identity with a private key is required.'
    }
    $Publisher = $cert.Subject
    $signArgs = @('--signParams', "/sha1 $CertificateThumbprint /fd SHA256 /tr http://timestamp.digicert.com /td SHA256")
}
$tools = Join-Path $root 'tmp/desktop-tools'
$pack = Join-Path $tools 'vpk.exe'
if (!(Test-Path -LiteralPath $pack)) {
    dotnet tool install vpk --version 1.2.161 --tool-path $tools
    if ($LASTEXITCODE) { throw 'Velopack installation failed' }
}
$publish = Join-Path $root ("tmp/mail-win-" + [guid]::NewGuid().ToString("N"))
$output = Join-Path $root 'dist/windows'
dotnet publish $project -c Release --self-contained true -r win-x64 -o $publish -p:DebugType=None -p:DebugSymbols=false
if ($LASTEXITCODE) { throw 'Mail Bebest build failed' }
& $pack pack --runtime win-x64 --channel win --packId MailBebest --packTitle 'Bebest PM' --packAuthors 'Smart Tech LLC' --packVersion $version --packDir $publish --outputDir $staging --mainExe MailBebest.exe --icon (Join-Path $PSScriptRoot 'BebestPM.ico') --msi --instLocation PerMachine --delta None @signArgs
if ($LASTEXITCODE) { throw 'Windows packaging failed' }
Rename-Item -LiteralPath (Join-Path $staging 'MailBebest-win.msi') -NewName 'BebestPM-win.msi'
& (Join-Path $PSScriptRoot 'verify-release.ps1') -Directory $staging -Version $version -Publisher $Publisher -CertificateThumbprint $CertificateThumbprint
New-Item -ItemType Directory -Force -Path $output | Out-Null
foreach ($asset in @("MailBebest-$version-full.nupkg", "BebestPM-win.msi", "releases.win.json")) {
    Copy-Item -LiteralPath (Join-Path $staging $asset) -Destination $output -Force
}
Get-FileHash -LiteralPath (Join-Path $output 'BebestPM-win.msi') -Algorithm SHA256
