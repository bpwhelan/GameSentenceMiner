"""Package the built frontend and Linux x86-64 capture helper for Decky's ZIP installer."""
import json
from pathlib import Path
import sys
import zipfile

root = Path(__file__).resolve().parent
out = root / "out"
out.mkdir(exist_ok=True)
version = json.loads((root / "package.json").read_text())["version"]
archive = out / f"GSM-Remote-{version}.zip"
binary = Path(sys.argv[1])
with binary.open("rb") as helper:
    header = helper.read(20)
if header[:6] != b"\x7fELF\x02\x01" or int.from_bytes(header[18:20], "little") != 62:
    raise SystemExit("Build gsm-deck-capture for Linux x86-64 first.")
files = {
    name: root / name for name in [
        "main.py", "plugin.json", "package.json", "dist/index.js",
        "py_modules/gsm_connection.py", "py_modules/gsm_capture.py", "py_modules/gsm_grips.py", "README.md",
    ]
}
files["bin/gsm-deck-capture"] = binary
files["LICENSE"] = root.parents[1] / "LICENSE"
files["licenses/kimochi-capture"] = root.parents[1] / "native/gsm-replay/vendor/kimochi-capture/LICENSE"
popup = root.parent / "android/app/src/main/assets/reader/dictionary-popup"
for name in ("LICENSE", "SOURCE.txt", "hachidori/ATTRIBUTION.md", "hachidori/LICENSE.fluent-icons"):
    files["licenses/dictionary-popup/" + name] = popup / name
with zipfile.ZipFile(archive.with_suffix(".tmp"), "w") as bundle:
    for name, path in files.items():
        entry = zipfile.ZipInfo("GSMRemote/" + name)
        entry.create_system = 3
        entry.external_attr = (0o100755 if name.startswith("bin/") else 0o100644) << 16
        bundle.writestr(entry, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
archive.with_suffix(".tmp").replace(archive)
print(archive)
