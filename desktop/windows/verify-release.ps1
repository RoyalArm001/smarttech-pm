[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Directory,
    [Parameter(Mandatory)][ValidatePattern('^[1-9]\d*\.\d\.0$')][string]$Version,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Publisher,
    [string]$CertificateThumbprint
)
$ErrorActionPreference = 'Stop'

function Assert-BebestSignature([string]$File) {
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    $cert = $signature.SignerCertificate
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
        !$signature.TimeStamperCertificate -or !$cert -or $cert.Subject -eq $cert.Issuer -or
        $cert.Subject -cne $Publisher -or ($CertificateThumbprint -and $cert.Thumbprint -ne $CertificateThumbprint)) {
        throw "Untrusted, unexpected or untimestamped signature on $(Split-Path -Leaf $File) ($($signature.Status))"
    }
}

$index = Get-Content -LiteralPath (Join-Path $Directory 'releases.win.json') -Raw | ConvertFrom-Json
$asset = $index.Assets[0]
$file = "MailBebest-$Version-full.nupkg"
if (@($index.Assets).Count -ne 1 -or $asset.PackageId -cne 'MailBebest' -or
    $asset.Version -cne $Version -or $asset.Type -cne 'Full' -or $asset.FileName -cne $file) {
    throw 'Unexpected Windows update identity or version'
}
$package = Get-Item -LiteralPath (Join-Path $Directory $file)
if ($package.Length -ne $asset.Size -or (Get-FileHash -LiteralPath $package.FullName -Algorithm SHA256).Hash -ne $asset.SHA256) {
    throw 'Windows update hash or length mismatch'
}
$installer = (Resolve-Path -LiteralPath (Join-Path $Directory 'BebestPM-win.msi')).Path
Assert-BebestSignature $installer
function Assert-BebestInstaller {
    $engine = New-Object -ComObject WindowsInstaller.Installer
    $database = $engine.OpenDatabase($installer, 0)
    $view = $database.OpenView('SELECT * FROM Property')
    $view.Execute()
    $values = @{}
    while ($row = $view.Fetch()) { $values[$row.StringData(1)] = $row.StringData(2) }
    $view.Close()
    if ($values.ProductName -cne 'Bebest PM' -or $values.ALLUSERS -ne '1' -or
        $values.ProductVersion -notin @($Version, "$Version.0")) { throw 'Unexpected MSI product, scope or version' }
}
Assert-BebestInstaller
Add-Type -AssemblyName System.IO.Compression.FileSystem
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N')))
$archive = [IO.Compression.ZipFile]::OpenRead($package.FullName)
try {
    foreach ($name in 'MailBebest.exe','MailBebest.dll','Squirrel.exe') {
        $matchesFound = @($archive.Entries | Where-Object { $_.FullName.Replace('\','/') -eq "lib/app/$name" })
        if ($matchesFound.Count -ne 1) { throw "Missing or duplicate $name" }
        $path = Join-Path $work.FullName $name
        try {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($matchesFound[0], $path)
            Assert-BebestSignature $path
        } finally {
            if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
        }
    }
} finally {
    $archive.Dispose()
    [IO.Directory]::Delete($work.FullName, $false)
}
Write-Output "Trusted, timestamped Windows installer and application binaries verified ($Version)."
