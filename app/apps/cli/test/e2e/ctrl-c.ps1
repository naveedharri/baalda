# Starts a watching run in a console of its own, sends that console Ctrl-C, and
# ends with the run's exit code (live.mjs, Windows only: Node can't send one).
param([string]$Node, [string]$Bundle, [string]$Folder, [string]$Vault)
$ErrorActionPreference = 'Stop'
$status = Join-Path $Folder '.context/cli-status.json'
Add-Type -Namespace Native -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint type, uint group);
'@
# A shell that ignores Ctrl-C (CI's does) hands that on to what it starts.
$null = [Native.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
$p = Start-Process -FilePath $Node -ArgumentList "`"$Bundle`" sync `"$Folder`" --vault $Vault --watch" -PassThru -WindowStyle Minimized
$null = $p.Handle # keeps the exit code readable
$ready = $false
for ($i = 0; $i -lt 120 -and -not $ready; $i++) {
  Start-Sleep -Milliseconds 500
  if ($p.HasExited) { Write-Output "ended early with $($p.ExitCode)"; exit 90 }
  try {
    $s = Get-Content -Raw $status | ConvertFrom-Json
    $ready = $s.pid -eq $p.Id -and $s.vaultChannel -eq 'synced'
  } catch { }
}
if (-not $ready) { $p.Kill(); Write-Output 'never synced'; exit 91 }
$null = [Native.Console]::FreeConsole()
$attached = [Native.Console]::AttachConsole([uint32]$p.Id)
$null = [Native.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) # not this script
$sent = [Native.Console]::GenerateConsoleCtrlEvent(0, 0)
if (-not $p.WaitForExit(30000)) { $p.Kill(); Write-Output "did not stop (attached $attached, sent $sent)"; exit 92 }
exit $p.ExitCode
