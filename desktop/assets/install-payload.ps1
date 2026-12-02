# Unpack once on the selected volume. Moving the top-level directories then
# publishes their entire trees without copying each file a second time.
#
# Reinstalls and upgrades never copy new files over old ones (robocopy's
# change detection left stale application files on some machines). Instead the
# installed top-level entries are moved aside, the new ones moved in, and only
# files the package does not contain (extra files in a custom installation
# directory) are copied back before the old entries are deleted.
param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [Parameter(Mandatory = $true)][string]$Archive
)

$ErrorActionPreference = 'Stop'

# Extended literal paths keep deeply nested packages working on PowerShell 5.
function ExtendedPath([string]$path) {
  if ($path.StartsWith('\\')) { return '\\?\UNC\' + $path.Substring(2) }
  return '\\?\' + $path
}

# A just-written file can be held briefly by antivirus or indexing; retry a
# rename for a few seconds before reporting it as locked.
function MoveEntry([string]$from, [string]$to) {
  for ($attempt = 1; ; $attempt++) {
    try {
      if ([IO.Directory]::Exists($from)) { [IO.Directory]::Move($from, $to) } else { [IO.File]::Move($from, $to) }
      return
    } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
      if ($attempt -ge 20) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}

$target = (Get-Item -LiteralPath $InstallDir).FullName
$id = [Guid]::NewGuid().ToString('N')
$stage = Join-Path $target ('.breadboard-setup-' + $id)
$previous = Join-Path $target ('.breadboard-previous-' + $id)
New-Item -ItemType Directory -Path $stage | Out-Null
$movedAside = New-Object System.Collections.Generic.List[string]
$published = $false
try {
  & (Join-Path $PSScriptRoot '7za.exe') x -y -bd -bso0 "-o$stage" -- $Archive
  if ($LASTEXITCODE -ne 0) { throw "7-Zip could not extract the application (exit $LASTEXITCODE). Check the available disk space and retry." }

  $entries = @(Get-ChildItem -LiteralPath $stage -Force)

  # 1. Move every installed entry the package replaces out of the way. Renames
  #    on one volume are atomic per entry; a locked file (Breadboard still
  #    running) fails here, before anything has changed, and is rolled back.
  foreach ($entry in $entries) {
    $destination = Join-Path $target $entry.Name
    if (Test-Path -LiteralPath $destination) {
      if (-not (Test-Path -LiteralPath $previous)) { New-Item -ItemType Directory -Path $previous | Out-Null }
      try {
        MoveEntry $destination (Join-Path $previous $entry.Name)
      } catch {
        throw "Windows could not replace $($entry.Name) ($($_.Exception.Message)). Close Breadboard and retry."
      }
      $movedAside.Add($entry.Name)
    }
  }

  # 2. Publish the new package.
  foreach ($entry in $entries) {
    MoveEntry $entry.FullName (Join-Path $target $entry.Name)
  }
  $published = $true

  # 3. Keep files the package does not contain. /XC /XN /XO (and robocopy's
  #    default of skipping identical files) copy only files that are absent
  #    from the new tree, so no packaged file is ever overwritten here.
  if ($movedAside.Count -gt 0) {
    & "$env:SystemRoot\System32\robocopy.exe" $previous $target /E /XC /XN /XO /XJ /R:2 /W:1 /NP /NFL /NDL /NJH /NJS
    if ($LASTEXITCODE -ge 8) { throw "Windows could not keep extra files from the previous installation (robocopy exit $LASTEXITCODE). They remain in $previous." }
  }
} catch {
  if (-not $published) {
    # Nothing new was published: put every moved entry back where it was.
    foreach ($name in $movedAside) {
      $destination = Join-Path $target $name
      if (-not (Test-Path -LiteralPath $destination)) {
        try { MoveEntry (Join-Path $previous $name) $destination } catch { }
      }
    }
  }
  [Console]::Error.WriteLine($_.Exception.Message)
  if (-not $published -and (Test-Path -LiteralPath $previous) -and @(Get-ChildItem -LiteralPath $previous -Force).Count -eq 0) {
    Remove-Item -LiteralPath $previous -Force
  }
  Remove-Item -LiteralPath (ExtendedPath $stage) -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}
# Only the private directories created for this invocation are removed.
Remove-Item -LiteralPath (ExtendedPath $stage) -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath (ExtendedPath $previous) -Recurse -Force }
exit 0
