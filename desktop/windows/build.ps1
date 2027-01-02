$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$project = Join-Path $PSScriptRoot 'MailBebest.csproj'
$version = ([xml](Get-Content -LiteralPath $project -Raw)).Project.PropertyGroup.Version
$tools = Join-Path $root 'tmp/desktop-tools'
$pack = Join-Path $tools 'vpk.exe'
if (!(Test-Path -LiteralPath $pack)) {
    dotnet tool install vpk --version 1.2.161 --tool-path $tools
    if ($LASTEXITCODE) { throw 'Velopack installation failed' }
}
$publish = Join-Path $root "tmp/mail-win-$version"
$output = Join-Path $root 'dist/windows'
$staging = Join-Path $root ("tmp/win-out-" + [Guid]::NewGuid().ToString("N"))
dotnet publish $project -c Release --self-contained true -r win-x64 -o $publish -p:DebugType=None -p:DebugSymbols=false
if ($LASTEXITCODE) { throw 'Mail Bebest build failed' }
& $pack pack --runtime win-x64 --channel win --packId MailBebest --packTitle 'Bebest PM' --packAuthors 'Smart Tech LLC' --packVersion $version --packDir $publish --outputDir $staging --mainExe MailBebest.exe --icon (Join-Path $PSScriptRoot 'BebestPM.ico') --msi --instLocation PerMachine --delta None
if ($LASTEXITCODE) { throw 'Windows packaging failed' }
New-Item -ItemType Directory -Force -Path $output | Out-Null
foreach ($asset in @("MailBebest-$version-full.nupkg", "releases.win.json")) {
    Copy-Item -LiteralPath (Join-Path $staging $asset) -Destination $output -Force
}
$installer = Join-Path $output 'BebestPM-win.msi'
Copy-Item -LiteralPath (Join-Path $staging 'MailBebest-win.msi') -Destination $installer -Force
Get-FileHash -LiteralPath $installer -Algorithm SHA256
