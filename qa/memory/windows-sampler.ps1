param([int]$SessionDriverId = 0)
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Runtime.InteropServices;
public static class BreadboardMemoryQaPerformanceInfo {
  [StructLayout(LayoutKind.Sequential)] public struct PERFORMANCE_INFORMATION {
    public uint cb; public UIntPtr CommitTotal; public UIntPtr CommitLimit; public UIntPtr CommitPeak;
    public UIntPtr PhysicalTotal; public UIntPtr PhysicalAvailable; public UIntPtr SystemCache;
    public UIntPtr KernelTotal; public UIntPtr KernelPaged; public UIntPtr KernelNonpaged;
    public UIntPtr PageSize; public uint HandleCount; public uint ProcessCount; public uint ThreadCount;
  }
  [DllImport("psapi.dll", SetLastError=true)]
  public static extern bool GetPerformanceInfo(out PERFORMANCE_INFORMATION value, uint size);
}
'@
Add-Type -TypeDefinition $source
if ($SessionDriverId) {
  . (Join-Path $PSScriptRoot 'session-job.ps1')
  $sessionJob = New-SessionAccountingJob $SessionDriverId
  $sessionCounters = New-BreadboardSessionCounters
}

while (($request = [Console]::In.ReadLine()) -ne $null) {
  # The desktop benchmark requests an isolated tree. Leave the normal
  # supervision sampler inexpensive and its wire format unchanged.
  $tree = $request -match '^sample-resource-tree:([1-9][0-9]{0,8})$'
  if ($tree) { $rootId = [int]$Matches[1] }
  $session = $SessionDriverId -and $request -eq 'sample-session'
  if ($session) { $tree = $true }
  if ($SessionDriverId -and $request -eq 'session-totals') {
    $sessionJob.Totals() | ConvertTo-Json -Compress
    continue
  }
  if (!$tree -and $request -ne 'sample' -and $request -ne 'sample-with-listeners') {
    [Console]::Out.WriteLine('{"error":"malformed_request"}')
    continue
  }
  try {
    $performance = New-Object BreadboardMemoryQaPerformanceInfo+PERFORMANCE_INFORMATION
    $performance.cb = [Runtime.InteropServices.Marshal]::SizeOf($performance)
    if (-not [BreadboardMemoryQaPerformanceInfo]::GetPerformanceInfo([ref]$performance, $performance.cb)) {
      throw 'GetPerformanceInfo failed'
    }
    $page = [uint64]$performance.PageSize
    $parents = @{}
    if ($tree) { $birth = @{} }
    $snapshot = $null
    if ($session) {
      $members = $sessionJob.Children()
      $membersById = @{}
      $snapshot = Read-BreadboardSessionCounters $sessionCounters $members
    }
    if (!$snapshot) {
      Get-CimInstance Win32_Process | ForEach-Object {
        $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId
        if ($tree) { $birth[[int]$_.ProcessId] = $_.CreationDate }
        if ($session -and $members -contains [int]$_.ProcessId) {
          $membersById[[int]$_.ProcessId] = $_
        }
      }
    }
    if ($tree -and !$snapshot) {
      if (!$session) {
        if (!$parents.ContainsKey($rootId)) { throw 'Fixture no longer running' }
        $owned = @{ $rootId = $true }
        do {
          $count = $owned.Count
          foreach ($childId in $parents.Keys) {
            $parentId = $parents[$childId]
            if ($owned.ContainsKey($parentId) -and $birth[$childId] -ge $birth[$parentId]) { $owned[$childId] = $true }
          }
        } while ($owned.Count -gt $count)
      }
      $private = @{}
      Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate | ForEach-Object {
        $private[[int]$_.IDProcess] = [uint64]$_.WorkingSetPrivate
      }
      $gpu = @{}
      $gpuSupported = $false
      try {
        Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -Property Name,DedicatedUsage,SharedUsage | ForEach-Object {
          if ($_.Name -match '^pid_([0-9]+)_') {
            $gpuId = [int]$Matches[1]
            if (!$gpu.ContainsKey($gpuId)) { $gpu[$gpuId] = @{ dedicated = 0L; shared = 0L } }
            $gpu[$gpuId].dedicated += [int64]$_.DedicatedUsage
            $gpu[$gpuId].shared += [int64]$_.SharedUsage
          }
        }
        $gpuSupported = $gpu.Count -gt 0
      } catch { $gpuSupported = $false }
    }
    if ($snapshot) {
      $processes = $snapshot.rows
      $private = @{}
      foreach ($row in $processes) {
        $birth[$row.pid] = $row.started
        $private[$row.pid] = $row.privateWorkingSetBytes
      }
    } elseif ($session) {
      # Use the same Win32_Process observation for identity, CPU, commit
      # and handles. Get-Process.StartTime is inaccessible for some sandboxed
      # renderers even when PerfProc and CIM both expose their counters.
      $processes = @(foreach ($pidValue in $membersById.Keys) {
        $row = $membersById[$pidValue]
        if (!$private.ContainsKey($pidValue)) {
          $direct = $sessionJob.PrivateWorkingSet($pidValue)
          if ($null -ne $direct) { $private[$pidValue] = $direct }
        }
        if ($null -eq $row.CreationDate -or $null -eq $row.UserModeTime -or
            $null -eq $row.KernelModeTime -or $null -eq $row.PrivatePageCount -or
            $null -eq $row.HandleCount -or $null -eq $row.PageFaults) { continue }
        [pscustomobject]@{
          pid = $pidValue
          parentPid = $parents[$pidValue]
          started = $row.CreationDate.ToUniversalTime().Ticks.ToString()
          privateBytes = [uint64]$row.PrivatePageCount
          privateWorkingSetBytes = $private[$pidValue]
          cpuSeconds = ([uint64]$row.UserModeTime + [uint64]$row.KernelModeTime) / 10000000.0
          handles = [int]$row.HandleCount
          role = Get-BreadboardSessionRole $row
          service = Get-BreadboardSessionService $row
          pageFaults = [uint64]$row.PageFaults
          gpuDedicatedBytes = if ($gpuSupported) { [uint64]$gpu[$pidValue].dedicated } else { $null }
          gpuSharedBytes = if ($gpuSupported) { [uint64]$gpu[$pidValue].shared } else { $null }
        }
      })
    } else {
    $processes = @(Get-Process | ForEach-Object {
      $pidValue = [int]$_.Id
      if ($tree) {
        if ($owned.ContainsKey($pidValue) -and !$_.HasExited -and
            [Math]::Abs(($_.StartTime - $birth[$pidValue]).TotalMilliseconds) -lt 1) {
          [pscustomobject]@{
            pid = $pidValue
            parentPid = $parents[$pidValue]
            started = $_.StartTime.ToUniversalTime().Ticks.ToString()
            privateBytes = [uint64]$_.PrivateMemorySize64
            privateWorkingSetBytes = $private[$pidValue]
            cpuSeconds = $_.TotalProcessorTime.TotalSeconds
            handles = $_.HandleCount
            gpuDedicatedBytes = if ($gpuSupported) { [uint64]$gpu[$pidValue].dedicated } else { $null }
            gpuSharedBytes = if ($gpuSupported) { [uint64]$gpu[$pidValue].shared } else { $null }
          }
        }
        return
      }
      [pscustomobject]@{
        pid = $pidValue
        parentPid = if ($parents.ContainsKey($pidValue)) { $parents[$pidValue] } else { 0 }
        name = [string]$_.ProcessName
        privateBytes = [uint64]$_.PrivateMemorySize64
        workingSetBytes = [uint64]$_.WorkingSet64
      }
    })
    }
    $listeners = @()
    if ($request -eq 'sample-with-listeners') {
      try {
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object {
          [pscustomobject]@{
            localAddress = [string]$_.LocalAddress
            port = [uint16]$_.LocalPort
            ownerPid = [int]$_.OwningProcess
          }
        })
      } catch {
        # Process and commit evidence remains useful on Windows editions where
        # the NetTCPIP provider is unavailable. Callers that need listener
        # ownership fail that gate explicitly instead of treating it as a skip.
      }
    }
    $result = [pscustomobject]@{
      sampledAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      commitTotalMb = ([uint64]$performance.CommitTotal * $page) / 1MB
      commitLimitMb = ([uint64]$performance.CommitLimit * $page) / 1MB
      physicalTotalMb = ([uint64]$performance.PhysicalTotal * $page) / 1MB
      physicalAvailableMb = ([uint64]$performance.PhysicalAvailable * $page) / 1MB
      processCount = [uint32]$performance.ProcessCount
      processes = $processes
      listeningPorts = $listeners
    }
    if ($session) {
      # Processes ending during enumeration still contribute to job CPU.
      # Require complete private counters for those alive at both boundaries.
      $stillLive = $sessionJob.Children()
      $result.processes = @($processes | Where-Object { $stillLive -contains $_.pid })
      foreach ($member in $members) {
        if ($stillLive -contains $member -and ($result.processes.pid -notcontains $member -or !$private.ContainsKey($member))) {
          throw "Missing working set for session process $member (birth=$($birth.ContainsKey($member)), sampled=$($result.processes.pid -contains $member), counter=$($private.ContainsKey($member)))"
        }
      }
      $result | Add-Member -NotePropertyName session -NotePropertyValue $sessionJob.Totals()
    }
    $result | ConvertTo-Json -Compress -Depth 4
  } catch {
    [pscustomobject]@{ error = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  }
}
if ($SessionDriverId) { $sessionJob.Dispose() }
