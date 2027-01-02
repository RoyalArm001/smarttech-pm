$ErrorActionPreference = 'Stop'
$work = Join-Path $PSScriptRoot '../../tmp/android-test'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$json = Join-Path $work 'json.jar'
if (!(Test-Path -LiteralPath $json)) {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://repo.maven.apache.org/maven2/org/json/json/20250517/json-20250517.jar' -OutFile $json
}
if ((Get-FileHash -LiteralPath $json).Hash -ne '3EA61B2A06E31EDF1C91134FE9106B0EBB16628BE169F3DB75BC7A2B06B45796') {
    throw 'Unexpected JVM test library'
}
javac --release 11 -encoding UTF-8 -classpath $json -d $work "$PSScriptRoot/src/com/royalarm/mailbebest/AlertState.java" "$PSScriptRoot/src/com/royalarm/mailbebest/Ui.java" "$PSScriptRoot/src/com/royalarm/mailbebest/DirectMail.java" "$PSScriptRoot/src/com/royalarm/mailbebest/MailClient.java" "$PSScriptRoot/src/com/royalarm/mailbebest/MailUpdate.java" "$PSScriptRoot/tests/MailClientTest.java"
if ($LASTEXITCODE) { throw 'Mail test compilation failed' }
java -classpath "$work;$json" com.royalarm.mailbebest.MailClientTest "$PSScriptRoot/../../resources/native-ui.json"
if ($LASTEXITCODE) { throw 'Offline mail test failed' }
