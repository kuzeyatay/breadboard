# Unpack once on the selected volume. Moving the top-level directories then
# publishes their entire trees without copying each file a second time.
param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [Parameter(Mandatory = $true)][string]$Archive
)

$ErrorActionPreference = 'Stop'
$target = (Get-Item -LiteralPath $InstallDir).FullName
$stage = Join-Path $target ('.breadboard-setup-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  & (Join-Path $PSScriptRoot '7za.exe') x -y -bd -bso0 "-o$stage" -- $Archive
  if ($LASTEXITCODE -ne 0) { throw "7-Zip could not extract the application (exit $LASTEXITCODE). Check the available disk space and retry." }

  $merge = $false
  foreach ($entry in Get-ChildItem -LiteralPath $stage -Force) {
    $destination = Join-Path $target $entry.Name
    if (Test-Path -LiteralPath $destination) {
      # A custom installation directory may already contain other files.
      $merge = $true
    } elseif ($entry.PSIsContainer) {
      [IO.Directory]::Move($entry.FullName, $destination)
    } else {
      [IO.File]::Move($entry.FullName, $destination)
    }
  }
  if ($merge) {
    # Overlay the remaining entries, preserving unrelated destination files.
    # /IS and /IT also replace stale files with matching sizes and dates.
    & "$env:SystemRoot\System32\robocopy.exe" $stage $target /E /IS /IT /XJ /R:2 /W:1 /NP /NFL /NDL /NJH /NJS
    if ($LASTEXITCODE -ge 8) { throw "Windows could not replace existing application files (robocopy exit $LASTEXITCODE). Close Breadboard and retry." }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
} finally {
  # Use an extended literal path for deeply nested packages on PowerShell 5.
  # Only the private directory created for this invocation is removed.
  $longPath = if ($stage.StartsWith('\\')) { '\\?\UNC\' + $stage.Substring(2) } else { '\\?\' + $stage }
  Remove-Item -LiteralPath $longPath -Recurse -Force
}
exit 0
