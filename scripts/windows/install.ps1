#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Install', 'Prepare', 'Activate', 'Status', 'Uninstall')]
    [string] $Mode = 'Install',
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z')]
    [string] $Distribution = 'Skoobi',
    [ValidatePattern('^[a-z_][a-z0-9_-]{0,31}\z')]
    [string] $LinuxUser
)

$ErrorActionPreference = 'Stop'

function Get-SkoobiTaskDefinition($Distro, $User, $Sid) {
    # These names also become arguments to the fixed logon command.
    if ($Distro -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z' -or
        $User -cnotmatch '^[a-z_][a-z0-9_-]{0,31}\z' -or $User -eq 'root') {
        throw 'Expected a WSL distribution name and a regular Linux user.'
    }
    $command = "& ([IO.Path]::Combine([Environment]::SystemDirectory,'wsl.exe')) --distribution '$Distro' --user '$User' --cd / --exec /usr/bin/sleep infinity; exit 1"
    @{
        Name = "Skoobi WSL - $Sid - $Distro - $User"
        Sid = $Sid
        Description = "Keep WSL running for Skoobi ($Distro/$User) while this Windows user is signed in."
        Executable = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
        Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command + '"'
    }
}

function Get-SkoobiTask($Definition) {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $Definition.Name -ErrorAction SilentlyContinue
    if (-not $task) { return }
    $owner = $task.Principal.UserId
    if ($owner -notmatch '^S-1-') {
        $owner = ([Security.Principal.NTAccount]::new($owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    if ($owner -ne $Definition.Sid -or $task.Principal.LogonType -ne 'Interactive' -or
        $task.Description -cne $Definition.Description -or
        @($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ne $Definition.Executable -or
        $task.Actions[0].Arguments -cne $Definition.Arguments -or $task.Principal.RunLevel -ne 'Limited') {
        throw "An unexpected task already uses the name '$($Definition.Name)'. Review it in Task Scheduler."
    }
    return $task
}

function Start-SkoobiLogonTask($Definition, $Account) {
    $task = Get-SkoobiTask $Definition
    if (-not $task) {
        $action = New-ScheduledTaskAction -Execute $Definition.Executable -Argument $Definition.Arguments
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $Account
        $principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
            -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
        $task = Register-ScheduledTask -TaskPath '\' -TaskName $Definition.Name -Description $Definition.Description `
            -Action $action -Trigger $trigger -Principal $principal -Settings $settings
    }
    if ($task.State -eq 'Disabled') { throw "Enable the task '$($Definition.Name)' in Task Scheduler to use logon startup." }
    if ($task.State -ne 'Running') { Start-ScheduledTask -InputObject $task }
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
        if ((Get-SkoobiTask $Definition).State -eq 'Running') { return }
        Start-Sleep -Seconds 1
    }
    throw "The logon task did not stay running. Check '$($Definition.Name)' in Task Scheduler."
}

function Invoke-SkoobiSetup {
    if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or
        [Environment]::OSVersion.Version.Build -lt 22000) {
        throw 'Use 64-bit PowerShell on Windows 11 x64.'
    }
    $wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
    $enableWsl = 'In an administrator terminal run: wsl --install --no-distribution. Apply pending Windows updates, restart Windows, then run this installer again as your usual Windows user.'
    if (-not (Test-Path -LiteralPath $wsl)) { throw $enableWsl }
    & $wsl --version
    if ($LASTEXITCODE -ne 0 -or -not (Get-Service vmcompute -ErrorAction SilentlyContinue)) { throw $enableWsl }

    # Read the current user's registration, then actually boot it below. WSL's
    # formatted list and "no distributions" messages differ by Windows locale.
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    $registration = Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue |
        Get-ItemProperty | Where-Object { $_.DistributionName -eq $Distribution }
    if (-not $registration) {
        if ($Distribution -ne 'Skoobi' -or $Mode -notin 'Install', 'Prepare') {
            throw "WSL distribution '$Distribution' is not registered for this Windows user. Check wsl --list --verbose."
        }
        & $wsl --install Ubuntu-24.04 --name $Distribution --version 2 --no-launch
        if ($LASTEXITCODE -ne 0) { throw "Ubuntu registration failed. Check wsl --update, virtualization and pending restarts. $enableWsl" }
        Write-Host 'Create your regular Ubuntu user and password in the following shell. At the Linux prompt type exit to continue setup.'
        & $wsl --distribution $Distribution --cd '~'
        if ($LASTEXITCODE -ne 0) { throw "Finish Ubuntu setup with: wsl -d $Distribution. Then rerun this installer." }
    } elseif ($registration.Version -ne 2) {
        throw "'$Distribution' uses WSL 1. Use a separate Ubuntu 24.04 WSL 2 distribution."
    }

    $target = @('--distribution', $Distribution)
    if ($LinuxUser) { $target += @('--user', $LinuxUser) }
    $user = & $wsl @target --cd / --exec /usr/bin/id -un
    if ($LASTEXITCODE -ne 0 -or -not $user) {
        throw "Ubuntu did not start with a regular user. Open wsl -d $Distribution and finish initial setup. Check vmcompute if Windows reports HCS_E_SERVICE_NOT_AVAILABLE."
    }
    $user = ([string]$user).Trim()
    if ($user -eq 'root') { throw 'Choose a regular Ubuntu account with -LinuxUser, or finish the Ubuntu first-run setup.' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $definition = Get-SkoobiTaskDefinition $Distribution $user $identity.User.Value
    $task = Get-SkoobiTask $definition
    if ($Mode -eq 'Status') {
        $state = if ($task) { $task.State } else { 'not registered' }
        Write-Host "Windows logon task: $state"
        Write-Host "WSL 2: $Distribution / $user"
    }
    # --cd accepts an absolute Windows directory. Each argument is separate;
    # the console stays attached for Linux sudo, Codex and hidden token input.
    & $wsl --distribution $Distribution --user $user --cd $PSScriptRoot --exec /bin/bash ./setup-wsl.sh $Mode
    if ($LASTEXITCODE -ne 0) { throw "The Ubuntu $Mode step failed (exit $LASTEXITCODE). See the message above." }
    if ($Mode -in 'Install', 'Activate') {
        Start-SkoobiLogonTask $definition $identity.Name
        Write-Host "Windows logon startup is active. Open wsl -d $Distribution -u $user to bind your private owner chat."
    } elseif ($Mode -eq 'Uninstall' -and $task) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
        Unregister-ScheduledTask -InputObject $task -Confirm:$false
    }
}

if ($MyInvocation.InvocationName -ne '.') { Invoke-SkoobiSetup }
