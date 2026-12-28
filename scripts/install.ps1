$ErrorActionPreference = 'Stop'

$Version = $env:CANON_VERSION
$InstallRoot = if ($env:CANON_INSTALL) { $env:CANON_INSTALL } else { Join-Path $HOME '.canon' }
$InstallDir = if ($env:CANON_INSTALL_DIR) { $env:CANON_INSTALL_DIR } else { Join-Path $InstallRoot 'bin' }

$BaseUrl = if ($env:CANON_RELEASE_BASE_URL) {
  $env:CANON_RELEASE_BASE_URL.TrimEnd('/')
} elseif (-not $Version -or $Version -eq 'latest') {
  'https://github.com/laros-labs/canon/releases/latest/download'
} else {
  $CleanVer = $Version.TrimStart('v')
  "https://github.com/laros-labs/canon/releases/download/v$CleanVer"
}

$RawArch = try {
  [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
} catch {
  if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
}
$Arch = switch ($RawArch.ToUpperInvariant()) {
  'ARM64' { 'arm64' }
  'X64'   { 'x64' }
  'AMD64' { 'x64' }
  default { throw "Unsupported Windows architecture '$RawArch'. Supported: x64, arm64." }
}
$Archive = "canon-windows-$Arch.zip"
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("canon-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
  $ArchivePath = Join-Path $TmpDir $Archive
  $SumsPath = Join-Path $TmpDir 'SHA256SUMS.txt'

  Write-Host "Downloading $Archive from $BaseUrl..."
  Invoke-WebRequest -Uri "$BaseUrl/$Archive" -OutFile $ArchivePath -UseBasicParsing
  Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing

  $ExpectedSha = $null
  foreach ($Line in Get-Content -Path $SumsPath) {
    $Parts = ($Line.Trim() -split '\s+')
    if ($Parts.Length -ge 2) {
      $Name = $Parts[1].TrimStart('*')
      if ($Name -eq $Archive) {
        $ExpectedSha = $Parts[0].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $ExpectedSha) {
    throw "Checksum entry for '$Archive' not found in SHA256SUMS.txt"
  }

  $ActualSha = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA-256 mismatch for $Archive (expected $ExpectedSha, got $ActualSha)"
  }

  Expand-Archive -Path $ArchivePath -DestinationPath $TmpDir -Force
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $TargetExe = Join-Path $InstallDir 'canon.exe'
  Copy-Item -Path (Join-Path $TmpDir 'canon.exe') -Destination $TargetExe -Force

  if ($env:CANON_NO_MODIFY_PATH -ne '1') {
    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $Segments = if ($UserPath) { $UserPath -split ';' } else { @() }
    if ($Segments -notcontains $InstallDir) {
      $NextPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
      [Environment]::SetEnvironmentVariable('Path', $NextPath, 'User')
      Write-Host "Added $InstallDir to user PATH (open a new terminal to pick it up)."
    }
  }

  $InstalledVer = & $TargetExe --version
  Write-Host ""
  Write-Host "Canon v$InstalledVer installed to $TargetExe"
  Write-Host "Next steps:"
  Write-Host "  canon check           # check .canon specs in your repo"
  Write-Host "  canon docs            # print offline LLM language & SpecAdapter reference"
  Write-Host "  canon skill install   # install coding-agent skill into .agents/ & .claude/"
} finally {
  Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
