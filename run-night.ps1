# Supervisor for the night shift: restarts it after a crash and keeps Windows awake until the shift is over.
# Run from the agent repo folder in PowerShell:
#   powershell -ExecutionPolicy Bypass -File .\run-night.ps1
# Stop the shift cleanly:   New-Item .omega\STOP   (finishes the current task, writes the report, exits)
param(
    [int]$MaxRestarts = 30,         # crashes in a row before giving up
    [int]$HealthyMinutes = 30       # a run that lasted this long resets the crash count
)
$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot

# Keep the PC from sleeping while this script runs (the screen may still turn off).
Add-Type -Namespace NightShift -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[NightShift.Power]::SetThreadExecutionState([uint32]2147483649) | Out-Null  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED

# One log file for the whole night, shared with the Node process (see src/log.ts).
New-Item -ItemType Directory -Force -Path logs | Out-Null
if (-not $env:NIGHTSHIFT_LOG) {
    $env:NIGHTSHIFT_LOG = Join-Path "logs" ("run-" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HHmm'Z'") + ".log")
}

function Write-Log([string]$Message) {
    $line = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'") + " [supervisor] " + $Message
    Write-Host $line
    # AppendAllText writes UTF-8 without a BOM, the same as Node's appendFileSync.
    [System.IO.File]::AppendAllText((Join-Path $PSScriptRoot $env:NIGHTSHIFT_LOG), $line + "`n")
}

Write-Log "Supervisor started; logging to $env:NIGHTSHIFT_LOG"
$crashes = 0
try {
    while ($true) {
        $startedAt = Get-Date
        Write-Log "Starting the night shift (crashes in a row so far: $crashes)"
        & npm.cmd run night
        $code = $LASTEXITCODE

        if ($code -eq 0) {
            Write-Log "Night shift exited cleanly; supervisor done"
            break
        }

        $ranMinutes = ((Get-Date) - $startedAt).TotalMinutes
        if ($ranMinutes -ge $HealthyMinutes) { $crashes = 0 }
        $crashes++
        if ($crashes -gt $MaxRestarts) {
            Write-Log "Night shift crashed $MaxRestarts times in a row; giving up"
            break
        }
        # 30s, 60s, 120s, 240s, then 300s between restarts
        $wait = [int][Math]::Min(300, 30 * [Math]::Pow(2, [Math]::Min($crashes - 1, 4)))
        Write-Log ("Night shift crashed (exit {0}) after {1:N1} min; restarting in {2}s" -f $code, $ranMinutes, $wait)
        Start-Sleep -Seconds $wait
    }
}
finally {
    [NightShift.Power]::SetThreadExecutionState([uint32]2147483648) | Out-Null  # let Windows sleep again
}
