param(
    [Parameter(Mandatory = $true)][string]$RuntimeZip,
    [Parameter(Mandatory = $true)][string]$Output
)

$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'MigrationWizard.cs'
$payload = (Resolve-Path -LiteralPath $RuntimeZip).Path

$compilerArgs = @(
    '/nologo', '/codepage:65001', '/target:winexe', '/platform:x64', '/optimize+',
    "/out:$Output", "/resource:$payload,MigrationRuntime.zip",
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    '/reference:System.Core.dll', '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Web.Extensions.dll',
    $source
)
& $compiler @compilerArgs
if ($LASTEXITCODE -ne 0) { throw "C# compiler exited with $LASTEXITCODE." }
