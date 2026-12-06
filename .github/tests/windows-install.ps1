# Integration test on a disposable Windows runner. No bot or provider secrets.
$ErrorActionPreference = 'Stop'
$repo = (Get-Location).Path
$source = Join-Path $repo 'scripts\windows'
$fixture = Join-Path $repo '.github\tests'
$distro = 'Skoobi-CI'
$user = 'skoobici'
function Assert-Native($Step) { if ($LASTEXITCODE -ne 0) { throw "$Step failed ($LASTEXITCODE)." } }

wsl.exe --install Ubuntu-24.04 --web-download --name $distro --version 2 --no-launch
Assert-Native 'Ubuntu registration'
wsl.exe -d $distro -u root --cd $fixture --exec /bin/bash ./windows-install-fixture.sh init
Assert-Native 'Test account'

# Exercise the package from a Windows path with spaces and non-ASCII text.
# Windows PowerShell 5.1 reads BOM-less scripts in the system code page.
$package = Join-Path $env:RUNNER_TEMP ('Skoobi ' + [char]0x0416 + ' test')
Copy-Item -LiteralPath $source -Destination $package -Recurse
$setup = Join-Path $package 'install.ps1'
$pin = Join-Path $package 'release.txt'
$original = [IO.File]::ReadAllText($pin)
[IO.File]::WriteAllText($pin, ($original -replace '[0-9a-f]{64}', ('0' * 64)))
$rejected = $false
try { & $setup -Mode Prepare -Distribution $distro -LinuxUser $user } catch {
    if ($_.Exception.Message -notmatch 'exit 65\)') { throw }
    $rejected = $true
}
if (-not $rejected) { throw 'Accepted an incorrect release checksum.' }
wsl.exe -d $distro -u $user --exec /usr/bin/test ! -e /home/skoobici/.skoobi/app/skoobi-agent
Assert-Native 'No application after failed preparation'
[IO.File]::WriteAllText($pin, $original)
& $setup -Mode Prepare -Distribution $distro -LinuxUser $user
wsl.exe -d $distro -u root --cd $fixture --exec /bin/bash ./windows-install-fixture.sh prepared
Assert-Native 'Prepared release'
wsl.exe -d $distro -u $user --exec systemctl --user is-active --quiet skoobi-default.service
if ($LASTEXITCODE -eq 0) { throw 'Preparation started the bot.' }
$report = wsl.exe -d $distro -u $user --cd $package --exec /bin/bash ./setup-wsl.sh Status
if ($LASTEXITCODE -eq 0 -or ($report -join "`n") -notmatch 'overall: needs attention') {
    throw 'Expected the stopped, unconfigured instance to print the doctor report and fail its readiness check.'
}

. $setup
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$definition = Get-SkoobiTaskDefinition $distro $user $id.User.Value
if (Get-SkoobiTask $definition) { throw 'Preparation registered a logon task.' }
wsl.exe --terminate $distro
Assert-Native 'Cold stop of the test distribution'
Start-SkoobiLogonTask $definition $id.Name
Start-SkoobiLogonTask $definition $id.Name
$task = Get-SkoobiTask $definition
if ($task.State -ne 'Running' -or $task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger') {
    throw 'Expected a running task with a logon trigger.'
}
wsl.exe -d $distro -u $user --exec pgrep -fx '/usr/bin/sleep infinity'
Assert-Native 'The task started WSL and holds it open'
& $setup -Mode Uninstall -Distribution $distro -LinuxUser $user
if (Get-SkoobiTask $definition) { throw 'The logon task survived uninstall.' }
wsl.exe -d $distro -u root --cd $fixture --exec /bin/bash ./windows-install-fixture.sh removed
Assert-Native 'Uninstall preserved instance data'

# The source pin refers to the last public release until the new zip exists.
# Exercise this checkout's Node and SQLite pair too, inside the same WSL kernel.
wsl.exe -d $distro -u $user --cd $repo --exec /bin/bash .github/tests/windows-install-node.sh
Assert-Native 'Candidate Node, native SQLite and systemd executable'
