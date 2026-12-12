# Build only the GPL host CLI. The engine DLLs come from the baseline package.
param(
    [Parameter(Mandatory)][string]$UpstreamDirectory,
    [Parameter(Mandatory)][string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$revision = 'df5b830d1757a66aa162f8081e99d42c9bd50488'
$overlay = (Resolve-Path "$PSScriptRoot/../native/gsm-texthook/textractor").Path
$upstream = (Resolve-Path $UpstreamDirectory).Path
$out = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $out) { throw 'Choose a fresh output directory.' }
$src = New-Item -ItemType Directory -Path "$out/source"
$runtime = New-Item -ItemType Directory -Path "$out/textractor_builds"
# Archive the pinned commit, independent of the upstream working tree.
git -C $upstream archive --format=zip "--output=$out/upstream.zip" $revision -- LICENSE include host texthook/texthook.h text.cpp
Expand-Archive -LiteralPath "$out/upstream.zip" -DestinationPath $src.FullName
git -C $src.FullName init --quiet
git -C $src.FullName apply --whitespace=nowarn "$overlay/host.patch"
Copy-Item -LiteralPath "$overlay/CMakeLists.txt","$overlay/buffer_test.cpp" -Destination $src.FullName
git -C $src.FullName -c core.autocrlf=false add -- .
$tree = git -C $src.FullName write-tree
git -C $src.FullName archive --format=zip --mtime=2000-01-01T00:00:00Z "--output=$($runtime.FullName)/cli-source.zip" $tree
foreach ($arch in @('Win32','x64')) {
    $build = "$out/build-$arch"
    cmake -S $src.FullName -B $build -G 'Visual Studio 17 2022' -A $arch
    cmake --build $build --config Release --parallel 4
    ctest --test-dir $build -C Release --output-on-failure --verbose
    $name = if ($arch -eq 'Win32') { '_x86' } else { '_x64' }
    $destination = New-Item -ItemType Directory -Path "$($runtime.FullName)/$name"
    Copy-Item -LiteralPath "$build/Release/TextractorCLI.exe" -Destination $destination.FullName
}
