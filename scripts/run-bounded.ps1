<#
.SYNOPSIS
  Run a command under an independent OS-level watchdog (Windows). For agent sessions: it can
  never block the caller longer than -TimeoutSec plus a few seconds.

.DESCRIPTION
  Why this exists: a tool that runs a command and waits for its stdout pipe to close hangs
  forever if any descendant process (a test worker, a leaked server, a detached grandchild)
  inherits that pipe and keeps running. Killing the shell does not close it.

  This script therefore:
    * starts the command through WMI (Win32_Process.Create). The process tree is NOT a
      descendant of the calling shell and inherits none of its handles, so it cannot hold the
      caller's output pipe open;
    * sends all output to a log file (no pipeline waits on the stream);
    * polls the process, and records every descendant it sees (pid + creation time) so
      orphaned grandchildren can be found after their parent exits;
    * at the deadline kills the whole tree; afterwards it always kills recorded descendants
      that are still alive (PID reuse is guarded by the creation time);
    * prints a bounded tail of the log and the exit code.

.EXAMPLE
  pwsh -NoProfile -File scripts/run-bounded.ps1 -Command "npx vitest run tests/jobs.test.ts" -TimeoutSec 300
#>
param(
  [Parameter(Mandatory = $true)][string]$Command,
  [int]$TimeoutSec = 300,
  [string]$Log = '.tmp/bounded.log',
  [int]$Tail = 120,
  [string]$Cwd = (Get-Location).Path
)
$ErrorActionPreference = 'Stop'
$Cwd = (Resolve-Path $Cwd).Path
$logFull = [IO.Path]::GetFullPath((Join-Path $Cwd $Log))
$dir = Split-Path $logFull
New-Item -ItemType Directory -Force $dir | Out-Null
$exitFile = "$logFull.exit"
$bat = "$logFull.cmd"
Remove-Item $logFull, $exitFile -ErrorAction SilentlyContinue
Set-Content -Path $bat -Encoding ascii -Value @(
  '@echo off',
  "cd /d `"$Cwd`"",
  # a nested cmd /c runs the whole line (incl. && chains): batch shims such as npm.cmd and
  # npx.cmd then return normally and the exit code below is always recorded
  "cmd /d /s /c `"$Command`" > `"$logFull`" 2>&1",
  "echo %ERRORLEVEL% > `"$exitFile`""
)

$startup = New-CimInstance -CimClass (Get-CimClass Win32_ProcessStartup) -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "cmd.exe /d /c `"$bat`""
  CurrentDirectory = $Cwd
  ProcessStartupInformation = $startup
}
if ($r.ReturnValue -ne 0) { Write-Output "run-bounded: could not start (WMI code $($r.ReturnValue))"; exit 125 }
$rootPid = [int]$r.ProcessId
$rootProc = Get-CimInstance Win32_Process -Filter "ProcessId=$rootPid" -ErrorAction SilentlyContinue
$seen = @{}  # pid -> creation date of every process seen in the tree
if ($rootProc) { $seen[$rootPid] = $rootProc.CreationDate }

function Update-Tree {
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate -ErrorAction SilentlyContinue
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      if ($seen.ContainsKey($id)) { continue }
      $parent = [int]$p.ParentProcessId
      # a child of a recorded process, created after it (guards against PID reuse)
      if ($seen.ContainsKey($parent) -and $p.CreationDate -ge $seen[$parent]) {
        $seen[$id] = $p.CreationDate
        $changed = $true
      }
    }
  }
}

function Stop-Recorded {
  $killed = 0
  foreach ($id in @($seen.Keys)) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ProcessId, CreationDate -ErrorAction SilentlyContinue
    if ($p -and $p.CreationDate -eq $seen[$id]) {
      try { Stop-Process -Id $id -Force -ErrorAction Stop; $killed++ } catch { }
    }
  }
  return $killed
}

$sw = [Diagnostics.Stopwatch]::StartNew()
$timedOut = $false
while ($true) {
  Update-Tree
  if (-not (Get-Process -Id $rootPid -ErrorAction SilentlyContinue)) { break }
  if ($sw.Elapsed.TotalSeconds -ge $TimeoutSec) { $timedOut = $true; break }
  Start-Sleep -Milliseconds 700
}
Update-Tree
$leftover = Stop-Recorded
Remove-Item $bat -ErrorAction SilentlyContinue

if (Test-Path $logFull) {
  $esc = [char]27
  Get-Content -Path $logFull -Tail $Tail | ForEach-Object { ($_ -replace "$esc\[[0-9;]*[A-Za-z]", '') }
}
$code = if (Test-Path $exitFile) { (Get-Content $exitFile -Raw).Trim() } else { 'none' }
Write-Output ''
Write-Output ("run-bounded: {0} after {1:N1}s; exit code {2}; {3} leftover process(es) killed; full log {4}" -f ($(if ($timedOut) { 'TIMED OUT (tree killed)' } else { 'finished' })), $sw.Elapsed.TotalSeconds, $code, $leftover, $logFull)
if ($timedOut) { exit 124 }
if ($code -match '^\d+$') { exit [int]$code }
exit 1
