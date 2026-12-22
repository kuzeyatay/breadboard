function Get-BreadboardSessionRole($ProcessRow) {
  # Never persist raw command lines, titles, URLs or profile paths. Only
  # classify a process after the job reports its PID as a live member.
  switch ($ProcessRow.Name) {
    'Breadboard.exe' {
      if ($ProcessRow.CommandLine -match '(?:^|\s)--type=(renderer|gpu-process|utility|crashpad-handler)(?:\s|$)') {
        return $Matches[1].ToLowerInvariant()
      }
      return 'shell'
    }
    'breadboard-runtime.exe' { return 'controller' }
    'runtime-supervisor.exe' { return 'supervisor' }
    'node.exe' { return 'node' }
    'python.exe' { return 'python' }
    'screenpipe.exe' { return 'screenpipe' }
    'msedge.exe' { return 'edge' }
    default { return 'other' }
  }
}

# Distinguish the recurring workers using a closed set of labels. Keep the
# process role for comparisons and never export a matched argument or path.
function Get-BreadboardSessionService($ProcessRow) {
  if ($ProcessRow.Name -eq 'node.exe') {
    switch -Regex ($ProcessRow.CommandLine) {
      'runtime-v2-(?:hot-)?dashboard\.mjs(?:["\s]|$)' { return 'dashboard' }
      'runtime-v2-background-executor\.mjs(?:["\s]|$)' { return 'background' }
      'chat-notifications[\\/]poll-worker\.ts(?:["\s]|$)' { return 'chat-poll' }
      'semantic-lexical-worker\.ts(?:["\s]|$)' { return 'lexical' }
      'semantic-index-worker\.ts(?:["\s]|$)' { return 'index' }
      'breadboard-search-worker\.ts(?:["\s]|$)' { return 'search' }
      'quartz-read-worker\.ts(?:["\s]|$)' { return 'quartz-read' }
      'bootstrap-cli\.mjs(?:["\s]|$)' { return 'quartz-publish' }
      'voicebox' { return 'voicebox' }
    }
  } elseif ($ProcessRow.Name -eq 'python.exe') {
    switch -Regex ($ProcessRow.CommandLine) {
      'chatmock' { return 'chatmock' }
      'voicebox' { return 'voicebox' }
      'hermes' { return 'hermes' }
    }
  }
  return $null
}

# Only the dedicated Playwright worker is assigned. Its sampler was spawned
# first, so neither the sampler nor the test runner is a member. No job limits,
# priority changes or kill-on-close policy are applied.
function New-SessionAccountingJob([int] $DriverId) {
  $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
  $driver = Get-Process -Id $DriverId
  if ($DriverId -ne $parentId -or $driver.ProcessName -ne 'node') {
    throw 'Session accounting requires the direct Node test parent'
  }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public sealed class BreadboardSessionJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long user, kernel, periodUser, periodKernel;
    public uint faults, total, active, terminated;
  }
  // PROCESS_MEMORY_COUNTERS_EX2, with a sentinel for older Windows versions
  // that return only the shorter PROCESS_MEMORY_COUNTERS_EX prefix.
  [StructLayout(LayoutKind.Sequential)]
  struct MemoryCounters {
    public uint size, faults;
    public UIntPtr peakWorkingSet, workingSet, peakPaged, paged, peakNonPaged, nonPaged;
    public UIntPtr pagefile, peakPagefile, commit, privateWorkingSet;
    public ulong sharedCommit;
  }
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern SafeFileHandle OpenProcess(uint access, bool inherit, int id);
  [DllImport("psapi.dll", SetLastError=true)]
  static extern bool GetProcessMemoryInfo(SafeFileHandle process, ref MemoryCounters counters, uint size);
  public ulong? PrivateWorkingSet(int id) {
    using (var handle = OpenProcess(0x1000, false, id)) {
      if (handle.IsInvalid) return null;
      var c = new MemoryCounters { size = (uint)Marshal.SizeOf(typeof(MemoryCounters)),
        privateWorkingSet = new UIntPtr(UInt32.MaxValue) };
      if (!GetProcessMemoryInfo(handle, ref c, c.size) ||
          c.privateWorkingSet.ToUInt64() == UInt32.MaxValue ||
          c.privateWorkingSet.ToUInt64() > c.workingSet.ToUInt64()) return null;
      return c.privateWorkingSet.ToUInt64();
    }
  }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true, EntryPoint="QueryInformationJobObject")]
  static extern bool ReadAccounting(SafeFileHandle job, int infoClass, out Accounting value, int size, IntPtr length);
  [DllImport("kernel32.dll", SetLastError=true, EntryPoint="QueryInformationJobObject")]
  static extern bool ReadIds(SafeFileHandle job, int infoClass, [Out] byte[] value, int size, IntPtr length);
  readonly SafeFileHandle job;
  readonly Process driver;
  readonly long initial;
  readonly uint faults;
  Accounting Sample() {
    Accounting info;
    if (!ReadAccounting(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
      throw new Win32Exception();
    return info;
  }
  long Net(Accounting info) {
    return info.user + info.kernel - driver.TotalProcessorTime.Ticks;
  }
  public BreadboardSessionJob(Process parent) {
    driver = parent;
    job = CreateJobObject(IntPtr.Zero, null);
    if (job.IsInvalid || !AssignProcessToJobObject(job, driver.Handle)) throw new Win32Exception();
    var start = Sample();
    initial = Net(start);
    faults = start.faults;
  }
  public int[] Children() {
    var ids = new byte[8 + IntPtr.Size * 4096];
    if (!ReadIds(job, 3, ids, ids.Length, IntPtr.Zero)) throw new Win32Exception();
    int n = BitConverter.ToInt32(ids, 4);
    var result = new System.Collections.Generic.List<int>();
    for (int i = 0; i < n; ++i) {
      int id = BitConverter.ToInt32(ids, 8 + i * IntPtr.Size);
      if (id != driver.Id) result.Add(id);
    }
    return result.ToArray();
  }
  public object Totals() {
    var current = Sample();
    return new { cpuSeconds = (Net(current) - initial) / 10000000.0,
      launched = current.total - 1, live = current.active - 1,
      jobFaults = current.faults - faults };
  }
  public void Dispose() { job.Dispose(); driver.Dispose(); }
}
'@
  return [BreadboardSessionJob]::new($driver)
}

# A complete session takes over 1,800 readings. Repeatedly asking WMI to
# enumerate every process and both performance providers introduced multi-
# second stalls into otherwise steady samples. Read each category directly,
# retaining only the job's rows. A localized or unavailable counter set
# falls back to the original CIM path. All warm-up happens before launch.
function New-BreadboardSessionCounters {
  try {
    $proc = [Diagnostics.PerformanceCounterCategory]::new('Process')
    $fields = $proc.ReadCategory()
    foreach ($key in @('ID Process','Creating Process ID','Elapsed Time','Private Bytes',
        'Working Set - Private','% Processor Time','Handle Count','Page Faults/sec')) {
      if ($null -eq $fields[$key]) { return $null }
    }
    $current = $fields['ID Process'].Values | Where-Object RawValue -eq $PID | Select-Object -First 1
    if (!$current -or [math]::Abs($fields['Elapsed Time'][$current.InstanceName].RawValue -
        (Get-Process -Id $PID).StartTime.ToFileTimeUtc()) -ge 10000) { return $null }
    $gpu = [Diagnostics.PerformanceCounterCategory]::new('GPU Process Memory')
    $video = $gpu.ReadCategory()
    if ($null -eq $video['Shared Usage'] -or $null -eq $video['Dedicated Usage']) { return $null }
    return @{ proc = $proc; gpu = $gpu; identities = @{} }
  } catch { return $null }
}

function Read-BreadboardSessionCounters($Reader, [int[]] $Members) {
  if (!$Reader) { return $null }
  try {
    $fields = $Reader.proc.ReadCategory()
    $video = $Reader.gpu.ReadCategory()
    $rows = @{}
    $identities = @{}
    $birthTimes = @{}
    $unknown = @()
    foreach ($entry in $fields['ID Process'].Values) {
      $id = [int]$entry.RawValue
      if ($Members -notcontains $id) { continue }
      $name = $entry.InstanceName
      # Elapsed Time is a FILETIME start instant. Processor Time is the
      # cumulative number of 100 ns ticks, before any rate calculation.
      $born = $fields['Elapsed Time'][$name].RawValue
      $cpu = $fields['% Processor Time'][$name].RawValue
      if ($born -le 0 -or $null -eq $cpu -or $null -eq $fields['Creating Process ID'][$name] -or
          $null -eq $fields['Working Set - Private'][$name] -or $null -eq $fields['Private Bytes'][$name] -or
          $null -eq $fields['Handle Count'][$name] -or $null -eq $fields['Page Faults/sec'][$name]) { return $null }
      $rows[$id] = [pscustomobject]@{
        pid = $id
        parentPid = [int]$fields['Creating Process ID'][$name].RawValue
        started = $null
        privateBytes = [uint64]$fields['Private Bytes'][$name].RawValue
        privateWorkingSetBytes = [uint64]$fields['Working Set - Private'][$name].RawValue
        cpuSeconds = $cpu / 10000000.0
        handles = [int]$fields['Handle Count'][$name].RawValue
        pageFaults = [uint64]$fields['Page Faults/sec'][$name].RawValue
        role = $null
        service = $null
        gpuDedicatedBytes = $null
        gpuSharedBytes = $null
      }
      $birthTimes[$id] = $born
      $identity = $Reader.identities[$id]
      if ($identity -and $identity.born -eq $born) {
        $rows[$id].started = $identity.started
        $identities[$id] = $identity
        $rows[$id].role = $identity.role
        $rows[$id].service = $identity.service
      } else { $unknown += $id }
    }
    if ($unknown.Count) {
      # Query only new members. Never retain a command line or reuse a role
      # across PID recycling. WMI truncates the creation time to microseconds.
      $filter = ($unknown | ForEach-Object { "ProcessId=$_" }) -join ' OR '
      $newRows = Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CreationDate,Name,CommandLine
      foreach ($process in $newRows) {
        $id = [int]$process.ProcessId
        if (!$rows.ContainsKey($id) -or !$process.CreationDate) { continue }
        $born = $birthTimes[$id]
        if ([math]::Abs($process.CreationDate.ToFileTimeUtc() - $born) -ge 10000) { continue }
        $rows[$id].role = Get-BreadboardSessionRole $process
        $rows[$id].service = Get-BreadboardSessionService $process
        $rows[$id].started = $process.CreationDate.ToUniversalTime().Ticks.ToString()
        $identities[$id] = @{ born = $born; role = $rows[$id].role; service = $rows[$id].service; started = $rows[$id].started }
      }
    }
    $Reader.identities = $identities
    $supported = $false
    foreach ($entry in $video['Shared Usage'].Values) {
      if ($entry.InstanceName -notmatch '^pid_([0-9]+)_') { continue }
      $supported = $true
      $id = [int]$Matches[1]
      if (!$rows.ContainsKey($id)) { continue }
      if ($null -eq $video['Dedicated Usage'][$entry.InstanceName]) { return $null }
      $rows[$id].gpuSharedBytes = [uint64]$rows[$id].gpuSharedBytes + [uint64]$entry.RawValue
      $rows[$id].gpuDedicatedBytes = [uint64]$rows[$id].gpuDedicatedBytes + [uint64]$video['Dedicated Usage'][$entry.InstanceName].RawValue
    }
    if ($supported) {
      foreach ($row in $rows.Values) {
        if ($null -eq $row.gpuSharedBytes) { $row.gpuSharedBytes = 0; $row.gpuDedicatedBytes = 0 }
      }
    }
    return @{ rows = @($rows.Values | Where-Object role) }
  } catch { return $null }
}
