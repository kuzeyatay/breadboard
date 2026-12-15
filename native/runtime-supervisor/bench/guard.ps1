# Windows-only. This starts isolated supervisors with sleeping targets, never
# the desktop or any deployed process. Run from PowerShell 7 after building
# the helper. Add --features guard-bench to the build for stage timings.
param(
    [Parameter(Mandatory = $true)][string]$Supervisor,
    [ValidateRange(1,20)][int]$Pairs = 5,
    [ValidateRange(2,120)][int]$Seconds = 12
)
$ErrorActionPreference = 'Stop'
$executable = (Resolve-Path -LiteralPath $Supervisor).Path
$sleeper = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Measure-BreadboardGuard([bool]$Fast) {
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $executable
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $arguments = @('--hard-limit-bytes','536870912','--expected-commit-bytes','134217728',
        '--system-commit-reserve-bytes','1073741824','--cwd',$env:SystemRoot)
    if ($Fast) { $arguments += '--fast-commit-probe' }
    $arguments += @('--',$sleeper,'-NoLogo','-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 180')
    foreach ($arg in $arguments) { $psi.ArgumentList.Add($arg) }
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $stdout = $p.StandardOutput.ReadToEndAsync()
        $stderr = $p.StandardError.ReadToEndAsync()
        $p.StandardInput.WriteLine('{"type":"activate","protocolVersion":1}')
        $p.StandardInput.Flush()
        Start-Sleep -Milliseconds 1500
        if ($p.HasExited) { throw "Early supervisor exit $($p.ExitCode) $($stdout.Result)" }
        $p.Refresh()
        $before = $p.TotalProcessorTime
        $kernel = $p.PrivilegedProcessorTime
        $handles = $p.HandleCount
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Start-Sleep -Seconds $Seconds
        $timer.Stop()
        $p.Refresh()
        $cpuMs = ($p.TotalProcessorTime - $before).TotalMilliseconds
        $kernelMs = ($p.PrivilegedProcessorTime - $kernel).TotalMilliseconds
        $handleChange = $p.HandleCount - $handles
        $privateKiB = [math]::Round($p.PrivateMemorySize64 / 1KB)
        $stopping = [Diagnostics.Stopwatch]::StartNew()
        $p.StandardInput.WriteLine('{"type":"stop","force":true}')
        $p.StandardInput.Flush()
        if (!$p.WaitForExit(6000)) { throw "Stop deadline exceeded" }
        $stopping.Stop()
        $events = @($stdout.Result.Trim() -split "\r?\n" | ForEach-Object { $_ | ConvertFrom-Json })
        $samples = @($events | Where-Object type -eq 'memory')
        $terminal = $events[-1]
        if ($terminal.type -ne 'exit' -or !$terminal.treeExitConfirmed -or !$terminal.peakJobCommitAccountingComplete -or
            $terminal.resourceExhausted -or !$terminal.systemCommitGuard -or $samples.Count -lt ($Seconds * 3)) {
            throw "Unexpected lifecycle or memory guard result $($stdout.Result)"
        }
        for ($j = 0; $j -lt $samples.Count; $j++) {
            $sample = $samples[$j]
            # A final sample may race the forced stop and see the empty job.
            if (($j -lt $samples.Count - 1 -and (!$sample.accountingComplete -or $sample.processCount -ne 1)) -or
                $sample.systemCommitBytes -le 0 -or $sample.systemCommitLimitBytes -lt $sample.systemCommitBytes) {
                throw "Invalid memory event $($sample | ConvertTo-Json -Compress)"
            }
        }
        $profile = if ($stderr.Result.Trim()) { $stderr.Result | ConvertFrom-Json }
        if ($profile -and ($profile.wait.count -ne $profile.job.count -or
            $profile.job.count -ne ($profile.full.count + $profile.fast.count) -or
            $profile.telemetry.count -ne $samples.Count -or (!$Fast -and $profile.fast.count))) {
            throw 'Unexpected guard counters'
        }
        [PSCustomObject]@{
            fast = $Fast
            elapsedMs = $timer.ElapsedMilliseconds
            cpuMs = $cpuMs
            kernelMs = $kernelMs
            privateKiB = $privateKiB
            handleChange = $handleChange
            memorySamples = $samples.Count
            stopMs = $stopping.ElapsedMilliseconds
            profile = $profile
        }
    } finally {
        if (!$p.HasExited) {
            $p.StandardInput.Close()
            [void]$p.WaitForExit(5000)
        }
        $p.Dispose()
    }
}

for ($i=0; $i -lt $Pairs; $i++) {
    $candidateFirst = $i % 2 -eq 1
    Measure-BreadboardGuard $candidateFirst | ConvertTo-Json -Compress
    Measure-BreadboardGuard (!$candidateFirst) | ConvertTo-Json -Compress
}
