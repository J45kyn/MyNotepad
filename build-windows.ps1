# Builds MyNotepad with the portable Windows SDK in E:\WindowsSDK-portable.
# Usage: build-windows.ps1            builds src-tauri\target\release\MyNotepad.exe
#        build-windows.ps1 cargo ...  runs one cargo command with the same setup
$ErrorActionPreference = 'Stop'
$sdk = 'E:\WindowsSDK-portable'
$sdkVersion = '10.0.28000.0'
$msvc = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC" -Directory | Sort-Object Name | Select-Object -Last 1 -ExpandProperty FullName
$headers = "$sdk\microsoft.windows.sdk.cpp\c\Include\$sdkVersion"
$libs = "$sdk\microsoft.windows.sdk.cpp.x64\c"

$env:LIB = "$msvc\lib\x64;$libs\ucrt\x64;$libs\um\x64"
$env:INCLUDE = "$msvc\include;$headers\ucrt;$headers\um;$headers\shared;$headers\winrt"
$env:PATH = "$msvc\bin\Hostx64\x64;$sdk\microsoft.windows.sdk.cpp\c\bin\$sdkVersion\x64;$env:PATH"
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = "$msvc\bin\Hostx64\x64\link.exe"
$env:RC = "$sdk\microsoft.windows.sdk.cpp\c\bin\$sdkVersion\x64\rc.exe"

$ErrorActionPreference = 'Continue' # Cargo reports progress as errors.
if ($args.Count -gt 0) {
  Set-Location "$PSScriptRoot\src-tauri"
  $rest = @($args | Select-Object -Skip 1)
  & $args[0] @rest
} else {
  Set-Location $PSScriptRoot
  & npm run build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Set-Location src-tauri
  & cargo build --release
}
exit $LASTEXITCODE
