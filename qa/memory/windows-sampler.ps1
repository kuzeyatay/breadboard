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

while (($request = [Console]::In.ReadLine()) -ne $null) {
  # The desktop benchmark requests an isolated tree. Leave the normal
  # supervision sampler inexpensive and its wire format unchanged.
  $tree = $request -match '^sample-resource-tree:([1-9][0-9]{0,8})$'
  if ($tree) { $rootId = [int]$Matches[1] }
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
    Get-CimInstance Win32_Process | ForEach-Object {
      $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId
      if ($tree) { $birth[[int]$_.ProcessId] = $_.CreationDate }
    }
    if ($tree) {
      if (!$parents.ContainsKey($rootId)) { throw 'Fixture no longer running' }
      $owned = @{ $rootId = $true }
      do {
        $count = $owned.Count
        foreach ($childId in $parents.Keys) {
          $parentId = $parents[$childId]
          if ($owned.ContainsKey($parentId) -and $birth[$childId] -ge $birth[$parentId]) { $owned[$childId] = $true }
        }
      } while ($owned.Count -gt $count)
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
    [pscustomobject]@{
      sampledAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      commitTotalMb = ([uint64]$performance.CommitTotal * $page) / 1MB
      commitLimitMb = ([uint64]$performance.CommitLimit * $page) / 1MB
      physicalTotalMb = ([uint64]$performance.PhysicalTotal * $page) / 1MB
      physicalAvailableMb = ([uint64]$performance.PhysicalAvailable * $page) / 1MB
      processCount = [uint32]$performance.ProcessCount
      processes = $processes
      listeningPorts = $listeners
    } | ConvertTo-Json -Compress -Depth 4
  } catch {
    [pscustomobject]@{ error = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  }
}
