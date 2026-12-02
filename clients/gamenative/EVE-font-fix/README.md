# EVE burst error R fonts in GameNative

From this directory in Visual Studio's **x86 Native Tools Command Prompt**, build the installer with the following command.

```bat
cl /nologo /std:c++17 /utf-8 /EHsc /MT /O2 eve-fonts.cpp /link /SUBSYSTEM:WINDOWS user32.lib gdi32.lib advapi32.lib
```

Copy `eve-fonts.exe`, `ipag.ttf`, `ipam.ttf`, the IPA license and the IPA release notes to `Internal storage/Android/media/app.gamenative/EVE-font-fix` on the phone. Open the EVE burst error R game page in GameNative and choose **Options → Open container**. In the Wine file manager, navigate to `Z:\sdcard\Android\media\app.gamenative\EVE-font-fix` and open **eve-fonts.exe**. Exit the container and start the game normally. Under **System → Text → フォント設定**, ゴシック体 selects IPA Gothic and 明朝体 selects IPA Mincho.

The installer copies two unmodified IPA fonts into the Wine Fonts folder and maps the MS Gothic and MS Mincho family names in this Wine prefix. It records each original registry value before changing it. To undo, open the same container and run `Z:\sdcard\Android\media\app.gamenative\EVE-font-fix\eve-fonts.exe undo` in its Wine command prompt. Exit and relaunch the game. The helper restores the original aliases if they still point to the installed families, and removes its font files.

The fonts are distributed with their original license and release notes. [Official IPAfont 003.03 package](https://moji.or.jp/ipafont/ipa00303/)
