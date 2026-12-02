import json
from pathlib import Path
import tempfile
import unittest
from package import export_config

class ConfigTests(unittest.TestCase):
    def test_eve_presets_launch_the_game_reader_and_font_helper(self):
        root = Path(__file__).resolve().parent
        presets = root / "configs" / "eve-r"
        direct = json.loads((presets / "direct.json").read_text(encoding="utf-8"))
        reader = json.loads((presets / "gsm-lite.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as temporary:
            converted = Path(temporary) / "reader.json"
            export_config(presets / "direct.json", "eve-r", converted)
            self.assertEqual(json.loads(converted.read_text(encoding="utf-8")), reader)
        profile = root / "profiles" / (reader["execArgs"] + ".json")
        self.assertEqual(json.loads(profile.read_text(encoding="utf-8"))["executable"], r"A:\EVE_R.exe")
        for name, args in (("font-setup", ""), ("font-undo", "undo")):
            with self.subTest(preset=name):
                actual = json.loads((presets / (name + ".json")).read_text(encoding="utf-8"))
                self.assertEqual(actual, {
                    **direct,
                    "executablePath": r"Z:\sdcard\Android\media\app.gamenative\EVE-font-fix\eve-fonts.exe",
                    "execArgs": args,
                })

    def test_convert_only_launch_fields(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, target = root/"working.json", root/"lite.json"
            original = dict(wineVersion="proton-11.0-3-arm64ec-932", executablePath="EVE_R.exe",
                            execArgs="", locale="ja_JP", envVars="LC_ALL=ja_JP.UTF-8", custom={"preserve":True})
            source.write_text(json.dumps(original))
            export_config(source, "eve-r", target)
            self.assertEqual(json.loads(source.read_text()), original)
            self.assertEqual(json.loads(target.read_text()), {
                **original,
                "executablePath": r"Z:\sdcard\Android\media\app.gamenative\GSM-Lite\gsm-lite.exe",
                "execArgs": "eve-r",
            })
            with self.assertRaises(FileExistsError):
                export_config(source, "eve-r", target)
            for bad in ({"configuration":original}, {**original,"wineVersion":"proton-11.0-2-arm64ec-13"}):
                source.write_text(json.dumps(bad))
                with self.assertRaises(ValueError):
                    export_config(source, "eve-r", root/"bad.json")
                self.assertFalse((root/"bad.json").exists())

if __name__ == "__main__":
    unittest.main()
