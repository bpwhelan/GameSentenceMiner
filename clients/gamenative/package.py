"""Build the shared GameNative folder from GSM's verified local engine package."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import sqlite3
import subprocess
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TARGET = "i686-pc-windows-msvc"
MODELS = {
    "meiki.text.detect.v0.1.320x192.onnx": "8cdc5daa5c13a5f93adb40ee2e53ad1a3d2f7e372584c5c665b038adeb74ae6d",
    "meiki.text.rec.v0.960x32.onnx": "3e96bc772fbee9717e536a6353032bb944c3382dd2f6960ef4890decda43b000",
    "meiki.text.rec.v0.vertical.32x480.onnx": "2c2a83a23bc3b7e6c63962175f507ecc6c5e85cc174f17bdec37d9bbd0bf895a",
    "mida_l_alpha_v0.0.2.onnx": "7a09988b2596ef3fda2e5dfa815bfebbba6d3dcc385cc905cbb329cd8c95a4fa",
    "large-fast.onnx": "c1a36ae7313d3ff39a2100bbd6aa88509836fb22e947d08c2b5d8fe06e47c4bc",
}

def digest(path):
    with path.open("rb") as data:
        hash_value = hashlib.sha256()
        for chunk in iter(lambda: data.read(1024 * 1024), b""):
            hash_value.update(chunk)
        return hash_value.hexdigest()

def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))

def export_config(source, key, dest):
    config = read(source)
    if not isinstance(config, dict) or not {"executablePath","wineVersion"} <= config.keys():
        raise ValueError("Use GameNative's Export Config on the Wine container. Session reports cannot be imported here.")
    if key == "eve-r" and (config["wineVersion"] != "proton-11.0-3-arm64ec-932" or
                           PureWindowsPath(config["executablePath"]).name.lower() != "eve_r.exe"):
        raise ValueError("Export the working EVE_R container with the handoff Proton version and original game executable.")
    if not re.fullmatch(r"[\w-]{1,80}", key, re.ASCII):
        raise ValueError("Invalid profile name")
    config.update(executablePath=r"Z:\sdcard\Android\media\app.gamenative\GSM-Lite\gsm-lite.exe", execArgs=key)
    with dest.open("x", encoding="utf8") as output:
        json.dump(config,output,indent=2,ensure_ascii=False)

def dictionary(source, work):
    path = work / "dictionary.db"
    with ZipFile(source) as z, sqlite3.connect(path) as db:
        info = json.loads(z.read("index.json"))
        if info.get("format") != 3 or "JMdict" not in info["title"]:
            raise ValueError("Supply a Yomitan JMdict format-3 dictionary.")
        db.execute("CREATE TABLE terms(expression TEXT,reading TEXT,rules TEXT,glossary TEXT)")
        for name in sorted(z.namelist()):
            if re.fullmatch(r"term_bank_\d+\.json",name):
                db.executemany("INSERT INTO terms VALUES(?,?,?,?)", (
                    (row[0],row[1] or row[0],row[3],json.dumps(row[5],ensure_ascii=False,separators=(",",":")))
                    for row in json.loads(z.read(name))))
        if not db.execute("SELECT 1 FROM terms LIMIT 1").fetchone():
            raise ValueError("Missing dictionary entries.")
        db.execute("CREATE INDEX terms_written ON terms(expression)")
        db.execute("CREATE INDEX terms_reading ON terms(reading)")
    return path,info

def widget_settings(data):
    config_path = data / "config.json"
    overlay_path = data / "Overlay/settings.json"
    stats = read(config_path).get("stats", {}) if config_path.exists() else {}
    overlay = read(overlay_path) if overlay_path.exists() else {}
    return {"scope": "today" if overlay.get("liveStatsScope") == "today" else "session",
            "session_gap_seconds": stats.get("session_gap_seconds", 1800),
            "day_rollover_hour": stats.get("day_rollover_hour", 4),
            "extra_punctuation_regex": stats.get("extra_punctuation_regex", ""),
            "regex_out_repetitions": stats.get("regex_out_repetitions", False)}

def package(args):
    cargo = ["cargo","build","--locked","--release","-p","gsm-lite","--target",TARGET]
    subprocess.run(cargo,cwd=ROOT,check=True)
    target = json.loads(subprocess.check_output(["cargo","metadata","--no-deps","--format-version","1"],cwd=ROOT))["target_directory"]
    binary = Path(target)/TARGET/"release/gsm-lite.exe"
    manifest = read(ROOT/"texthook_manifest_v2.json")
    release = next(r for r in manifest["releases"] if r["version"]==manifest["recommendedVersion"])
    sources = [args.engines] if args.engines else sorted((args.gsm_data/"texthook/packages").iterdir())
    engines = next((folder for folder in sources if all((folder/f["path"]).is_file() and
                  digest(folder/f["path"])==f["sha256"] for f in release["files"])),None)
    if engines is None: raise ValueError("Install the recommended GSM text hook engines or supply --engines.")
    args.output.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output) as temp:
        work = Path(temp)
        archive = work/"GSM-Lite.zip"
        with ZipFile(archive,"w",ZIP_DEFLATED,compresslevel=4) as z:
            base = "GSM-Lite/"
            for directory in ("state/","journal/","assets/"):
                z.writestr(base+directory,b"")
            z.write(binary,base+"gsm-lite.exe")
            z.write(HERE/"README.md",base+"README.md")
            z.writestr(base+"live-stats.json",json.dumps(widget_settings(args.gsm_data),ensure_ascii=False))
            for profile in sorted((HERE/"profiles").glob("*.json")):
                z.write(profile,base+"profiles/"+profile.name)
            for preset in sorted((HERE/"configs"/"eve-r").glob("*.json")):
                z.write(preset,base+"configs/eve-r/"+preset.name)
            for file in release["files"]:
                z.write(engines/file["path"],base+"engines/"+file["path"])
            hashes={}
            if args.models:
                for name,sha in MODELS.items():
                    path=ROOT/"resources/assets/vocr"/name if name=="large-fast.onnx" else args.gsm_data/"ocr"/name
                    if digest(path)!=sha: raise ValueError("Invalid model checksum: "+name)
                    z.write(path,base+"assets/"+name);hashes[name]=sha
                for name in ("COPYING","NOTICE.md","VOCR6-ATTRIBUTION.md"):
                    z.write(ROOT/"resources/assets/vocr"/name,base+"licenses/vocr/"+name)
            if args.dictionary:
                path,info=dictionary(args.dictionary,work)
                z.write(path,base+"assets/dictionary.db");hashes[path.name]=digest(path)
                z.writestr(base+"licenses/JMdict.json",json.dumps(info,ensure_ascii=False,indent=2))
            z.writestr(base+"assets/manifest.json",json.dumps(hashes,indent=2))
        archive.replace(args.output/archive.name)
    if args.apk: shutil.copyfile(args.apk,args.output/"GSM-Remote.apk")
    print(args.output.resolve())

if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    commands=parser.add_subparsers(dest="command",required=True)
    pack=commands.add_parser("pack")
    pack.add_argument("--output",type=Path,default=ROOT/"build/gamenative")
    pack.add_argument("--gsm-data",type=Path,default=Path(os.environ.get("APPDATA","."))/"GameSentenceMiner")
    pack.add_argument("--engines",type=Path)
    pack.add_argument("--models",action="store_true")
    pack.add_argument("--dictionary",type=Path)
    pack.add_argument("--apk",type=Path)
    config=commands.add_parser("config")
    config.add_argument("source",type=Path)
    config.add_argument("dest",type=Path)
    config.add_argument("--profile",default="eve-r")
    args=parser.parse_args()
    if args.command=="pack": package(args)
    else: export_config(args.source,args.profile,args.dest)
