$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$sdk = $env:ANDROID_HOME
if (!$sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (!$sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$android = Join-Path $sdk 'platforms\android-36\android.jar'
$tools = Join-Path $sdk 'build-tools\36.0.0'
$aapt = Join-Path $tools 'aapt2.exe'
$signer = Join-Path $tools 'apksigner.bat'
$align = Join-Path $tools 'zipalign.exe'
$work = Join-Path $root ('tmp/mail-android-' + [Guid]::NewGuid().ToString('N'))
$out = Join-Path $root 'dist/android'
$apk = Join-Path $out 'BebestPM.apk'
$manifest = Join-Path $PSScriptRoot 'AndroidManifest.xml'
$info = ([xml](Get-Content -Raw -LiteralPath $manifest)).manifest
$version = $info.GetAttribute('versionName','http://schemas.android.com/apk/res/android')
$code = [int]$info.GetAttribute('versionCode','http://schemas.android.com/apk/res/android')
if ($version -notmatch '^[1-9][0-9]{0,6}[.][0-9]$' -or [int]$version.Replace('.','') -ne $code) {
    throw 'Mail version must use MAJOR.MINOR, e.g. 2.1 with versionCode 21'
}
function Invoke-MailBuildTool($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE) { throw "$Executable failed ($LASTEXITCODE)" }
}
New-Item -ItemType Directory -Force -Path $out,"$work/res/drawable-nodpi","$work/classes","$work/dex","$work/generated" | Out-Null
Copy-Item -LiteralPath "$PSScriptRoot/res/xml" -Destination "$work/res" -Recurse
Copy-Item -LiteralPath (Join-Path $root 'public/assets/icons/mail-icon-512.png') -Destination "$work/res/drawable-nodpi/mail.png"
Copy-Item -LiteralPath (Join-Path $root 'public/assets/icons/icon-512.png') -Destination "$work/res/drawable-nodpi/pm.png"
Invoke-MailBuildTool $aapt @('compile','--dir',"$work/res",'-o',"$work/res.zip")
Invoke-MailBuildTool $aapt @('link','-I',$android,'--manifest',$manifest,'--java',"$work/generated",'-o',"$work/base.apk","$work/res.zip")
$sources = (Get-ChildItem -Path "$PSScriptRoot/src","$work/generated" -Recurse -Filter '*.java').FullName
Invoke-MailBuildTool 'javac' (@('--release','11','-encoding','UTF-8','-classpath',$android,'-d',"$work/classes") + $sources)
Invoke-MailBuildTool 'jar' @('cf',"$work/classes.jar",'-C',"$work/classes",'.')
Invoke-MailBuildTool (Join-Path $tools 'd8.bat') @('--release','--lib',$android,'--min-api','26','--output',"$work/dex","$work/classes.jar")
Invoke-MailBuildTool 'jar' @('uf',"$work/base.apk",'-C',"$work/dex",'classes.dex')
Invoke-MailBuildTool $align @('-p','4',"$work/base.apk","$work/aligned.apk")

# A separate local key for this app only. Never overwrite an existing signing identity.
$keys = Join-Path $env:LOCALAPPDATA 'SmartTech\MailBebest-Android-Signing'
New-Item -ItemType Directory -Force -Path $keys | Out-Null
$key = Join-Path $keys 'mail.p12'
$protected = Join-Path $keys 'password.dpapi'
if ((Test-Path $key) -xor (Test-Path $protected)) { throw 'Incomplete signing identity. Restore the missing file.' }
try {
    if (!(Test-Path $key)) {
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $env:MAIL_APK_BUILD_PW = [Convert]::ToBase64String($bytes)
        $secret = ConvertTo-SecureString -String $env:MAIL_APK_BUILD_PW -AsPlainText -Force
        ConvertFrom-SecureString $secret | Set-Content -LiteralPath $protected -Encoding ASCII
        Invoke-MailBuildTool 'keytool' @('-genkeypair','-storetype','PKCS12','-keystore',$key,'-alias','mail','-keyalg','RSA','-keysize','3072','-validity','10000','-dname','CN=Mail Bebest Local','-storepass:env','MAIL_APK_BUILD_PW','-noprompt')
    } else {
        $secret = Get-Content -LiteralPath $protected | ConvertTo-SecureString
        $env:MAIL_APK_BUILD_PW = [Net.NetworkCredential]::new('', $secret).Password
    }
    Invoke-MailBuildTool $signer @('sign','--ks',$key,'--ks-key-alias','mail','--ks-pass','env:MAIL_APK_BUILD_PW','--v4-signing-enabled','false','--out',"$work/signed.apk","$work/aligned.apk")
} finally {
    $env:MAIL_APK_BUILD_PW = $null
    if ($secret) { $secret.Dispose() }
}
Invoke-MailBuildTool $signer @('verify','--verbose','--print-certs',"$work/signed.apk")
Invoke-MailBuildTool $align @('-c','4',"$work/signed.apk")
Copy-Item -LiteralPath "$work/signed.apk" -Destination $apk -Force
$hash = Get-FileHash -LiteralPath $apk -Algorithm SHA256
$assets = Join-Path $out 'release'
New-Item -ItemType Directory -Path $assets -Force | Out-Null
[ordered]@{
    packageName = $info.package
    versionName = $version
    versionCode = $code
    sha256 = $hash.Hash
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $assets 'mail-android.json') -Encoding ASCII
$hash
