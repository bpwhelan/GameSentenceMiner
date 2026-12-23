param(
    [Parameter(Mandatory)][ValidateSet('Prepare', 'Verify', 'Metadata')][string]$Operation,
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

# Stamp the *copies* of the standalone helpers. They are compiled and cached
# independently of the release version. Keep existing manifests and icons.
if ($Operation -eq 'Prepare') {
    $rc = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\rc.exe" |
        Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
    if (!$rc) { throw 'Windows SDK resource compiler (rc.exe) not found' }
    Add-Type -Namespace GSM -Name Resources -MemberDefinition @'
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        public static extern IntPtr BeginUpdateResource(string path, bool deleteExisting);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        public static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr id,
            ushort language, byte[] data, uint length);
        [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
        public static extern bool EndUpdateResource(IntPtr handle, bool discard);
'@
}

function Set-HelperVersion([System.IO.FileInfo]$File) {
    $name = $File.Name
    $type = if ($File.Extension -eq '.dll') { 2 } else { 1 }
    $numericVersion = $Version.Replace('.', ',') + ',0'
    $source = [IO.Path]::ChangeExtension([IO.Path]::GetRandomFileName(), '.rc')
    $source = Join-Path $env:TEMP $source
    $resource = [IO.Path]::ChangeExtension($source, '.res')
    try {
        @"
1 VERSIONINFO
FILEVERSION $numericVersion
PRODUCTVERSION $numericVersion
FILEOS 0x40004
FILETYPE $type
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "ProductName", "GameSentenceMiner"
            VALUE "ProductVersion", "$Version"
            VALUE "FileVersion", "$Version"
            VALUE "FileDescription", "GameSentenceMiner - $name"
            VALUE "OriginalFilename", "$name"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x409, 1200
    END
END
"@ | Set-Content -LiteralPath $source -Encoding ascii
        & $rc.FullName /nologo /fo $resource $source
        # A Win32 .res starts with an empty record followed by our single
        # RT_VERSION (16) record. UpdateResource takes only the record data.
        $bytes = [IO.File]::ReadAllBytes($resource)
        $offset = [BitConverter]::ToUInt32($bytes, 4)
        $size = [BitConverter]::ToUInt32($bytes, $offset)
        $start = $offset + [BitConverter]::ToUInt32($bytes, $offset + 4)
        if ([BitConverter]::ToUInt16($bytes, $offset + 10) -ne 16 -or !$size -or $start + $size -gt $bytes.Length) {
            throw "Unexpected version resource for $name"
        }
        $handle = [GSM.Resources]::BeginUpdateResource($File.FullName, $false)
        if ($handle -eq [IntPtr]::Zero) { throw "Cannot open $name for version metadata" }
        $ok = [GSM.Resources]::UpdateResource($handle, 16, 1, 0x409, $bytes[$start..($start + $size - 1)], $size)
        if (![GSM.Resources]::EndUpdateResource($handle, !$ok) -or !$ok) { throw "Cannot stamp $name" }
    } finally {
        Remove-Item -LiteralPath $source, $resource -Force -ErrorAction SilentlyContinue
    }
}

$files = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force)
if (!$files.Count) { throw "No files to check in $Path" }
foreach ($file in $files) {
    if ($Operation -eq 'Prepare' -and $file.Name -notin 'gsm-desktop.exe', 'uninstall.exe') {
        if ((Get-AuthenticodeSignature -LiteralPath $file.FullName).Status -ne 'NotSigned') {
            throw "Expected an unsigned GSM helper before adding version metadata: $file"
        }
        Set-HelperVersion $file
    }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($file.FullName)
    if ($info.ProductName -cne 'GameSentenceMiner' -or $info.ProductVersion -cne $Version) {
        throw "Unexpected product or version for $file ($($info.ProductName) $($info.ProductVersion))"
    }
    if ($Operation -eq 'Verify') {
        $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
        if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
            $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'SignPath Foundation') {
            throw "Expected timestamped SignPath Foundation signature on $file ($($signature.StatusMessage) $($signature.SignerCertificate.Subject))"
        }
    }
    Write-Host "$Operation $file ($Version)"
}
