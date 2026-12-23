!include LogicLib.nsh
!include FileFunc.nsh
!include "${__FILEDIR__}\nsis\migration-progress.nsh"

!define GSM_ELECTRON_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\3de24769-8950-58da-81a5-294931fe92a6"
!define GSM_ELECTRON_WOW64_KEY "Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\3de24769-8950-58da-81a5-294931fe92a6"
!define GSM_LEGACY_BETA_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GSM"

Var ElectronVersion
Var ElectronLaunch
Var ElectronUpdate
Var HasElectron
Var HasLegacyBeta
Var LegacyBetaExe
Var NeedElectronRemoval
Var NeedLegacyBetaRemoval
Var InteractiveMigration
Var HadDesktopShortcut
Var HandoffExtracted
Var RemovedOldApp
Var GsmSwitch
Var GsmMigrationFailed
Var GsmUpdateFailed
Var GsmRemovalFailed

!macro GSM_MIGRATION_STRINGS
  ${Select} $LANGUAGE
    ${Case} ${LANG_JAPANESE}
      StrCpy $GsmBackup "データベースと設定をバックアップしています…"
      StrCpy $GsmInstall "新しいデスクトップ版をインストールしています…"
      StrCpy $GsmCleanup "Electron 版を削除しています…"
      StrCpy $GsmShortcuts "ショートカットを更新しています…"
      StrCpy $GsmComplete "移行が完了しました。"
      StrCpy $GsmInterrupted "移行が中断されました。"
      StrCpy $GsmSwitch "新しい GSM デスクトップに切り替えますか？$\r$\n$\r$\nバージョン ${VERSION} では Electron から Tauri に移行します。開発者が一人で全面的に書き直したため、一部の機能は動作が変わったり、不具合が残っていたりする場合があります。$\r$\n$\r$\n「はい」を選ぶと、GSM のデータベースと設定をバックアップしてから、既存のデータフォルダーを保持したまま Electron 版を新しい GSM に置き換えます。「いいえ」を選ぶと、移行を中止して Electron 版を使い続けます。"
      StrCpy $GsmMigrationFailed "移行の準備ができませんでした。GSM を終了し、データフォルダーとディスクの空き容量を確認してから、もう一度お試しください。"
      StrCpy $GsmUpdateFailed "GSM の更新を準備できませんでした。GSM を終了してから、もう一度お試しください。"
      StrCpy $GsmRemovalFailed "GameSentenceMiner ${VERSION} をインストールしました。旧版を自動で削除できませんでした。Windows の設定から旧版を削除する前に、旧版のインストール先にある GSM のデータをバックアップしてください。"
    ${Case} ${LANG_UKRAINIAN}
      StrCpy $GsmBackup "Резервне копіювання бази даних і налаштувань…"
      StrCpy $GsmInstall "Встановлення нової настільної версії…"
      StrCpy $GsmCleanup "Видалення версії Electron…"
      StrCpy $GsmShortcuts "Оновлення ярликів…"
      StrCpy $GsmComplete "Перехід завершено."
      StrCpy $GsmInterrupted "Перехід перервано."
      StrCpy $GsmSwitch "Перейти на нову настільну версію GSM?$\r$\n$\r$\nУ версії ${VERSION} замість Electron використовується Tauri. Один розробник переписав програму з нуля. Деякі функції можуть працювати інакше або мати недоліки.$\r$\n$\r$\nНатисніть «Так», щоб створити резервну копію бази даних і налаштувань GSM та замінити версію Electron на нову, зберігши поточну теку даних. Натисніть «Ні», щоб скасувати перехід і залишитися на Electron."
      StrCpy $GsmMigrationFailed "Не вдалося підготувати перехід. Закрийте GSM, перевірте теку даних і вільне місце на диску та повторіть спробу."
      StrCpy $GsmUpdateFailed "Не вдалося підготувати оновлення GSM. Закрийте GSM та повторіть спробу."
      StrCpy $GsmRemovalFailed "GameSentenceMiner ${VERSION} встановлено. Не вдалося автоматично видалити стару версію. Перш ніж видаляти її в параметрах Windows, створіть резервну копію всіх даних GSM з теки встановлення старої версії."
    ${Case} ${LANG_SIMPCHINESE}
      StrCpy $GsmBackup "正在备份数据库和设置…"
      StrCpy $GsmInstall "正在安装新版桌面应用…"
      StrCpy $GsmCleanup "正在卸载 Electron 版…"
      StrCpy $GsmShortcuts "正在更新快捷方式…"
      StrCpy $GsmComplete "迁移已完成。"
      StrCpy $GsmInterrupted "迁移已中断。"
      StrCpy $GsmSwitch "要切换到新版 GSM 桌面应用吗？$\r$\n$\r$\n版本 ${VERSION} 将从 Electron 迁移到 Tauri。此次重写由一名开发者独立完成，部分功能的表现可能有所变化，或仍有待完善。$\r$\n$\r$\n选择“是”将备份 GSM 数据库和设置，用新版 GSM 替换 Electron 版，并保留现有数据文件夹。选择“否”将取消更新，继续使用 Electron 版。"
      StrCpy $GsmMigrationFailed "无法准备迁移。请关闭 GSM，检查数据文件夹和磁盘可用空间，然后重试。"
      StrCpy $GsmUpdateFailed "无法准备 GSM 更新。请关闭 GSM 后重试。"
      StrCpy $GsmRemovalFailed "已安装 GameSentenceMiner ${VERSION}。无法自动卸载旧版应用。通过 Windows 设置卸载旧版之前，请先备份其安装文件夹中的所有 GSM 数据。"
    ${Case} ${LANG_KOREAN}
      StrCpy $GsmBackup "데이터베이스와 설정을 백업하는 중…"
      StrCpy $GsmInstall "새 데스크톱 앱을 설치하는 중…"
      StrCpy $GsmCleanup "Electron 앱을 제거하는 중…"
      StrCpy $GsmShortcuts "바로 가기를 업데이트하는 중…"
      StrCpy $GsmComplete "이전이 완료되었습니다."
      StrCpy $GsmInterrupted "이전이 중단되었습니다."
      StrCpy $GsmSwitch "새 GSM 데스크톱으로 전환하시겠습니까?$\r$\n$\r$\n${VERSION} 버전에서는 Electron에서 Tauri로 전환합니다. 개발자 한 명이 전면적으로 다시 작성한 만큼 일부 기능의 동작이 달라지거나 미흡한 부분이 있을 수 있습니다.$\r$\n$\r$\n‘예’를 선택하면 GSM 데이터베이스와 설정을 백업한 뒤 기존 데이터 폴더를 유지하면서 Electron 버전을 새 GSM으로 교체합니다. ‘아니요’를 선택하면 전환을 취소하고 Electron 버전을 계속 사용합니다."
      StrCpy $GsmMigrationFailed "이전 준비에 실패했습니다. GSM을 종료하고 데이터 폴더와 디스크 여유 공간을 확인한 뒤 다시 시도하세요."
      StrCpy $GsmUpdateFailed "GSM 업데이트를 준비하지 못했습니다. GSM을 종료한 뒤 다시 시도하세요."
      StrCpy $GsmRemovalFailed "GameSentenceMiner ${VERSION} 설치를 완료했지만 이전 앱을 자동으로 제거하지 못했습니다. Windows 설정에서 이전 앱을 제거하기 전에 해당 설치 폴더에 있는 모든 GSM 데이터를 백업하세요."
    ${Case} ${LANG_SPANISH}
      StrCpy $GsmBackup "Creando una copia de la base de datos y los ajustes…"
      StrCpy $GsmInstall "Instalando la nueva aplicación de escritorio…"
      StrCpy $GsmCleanup "Desinstalando la aplicación Electron…"
      StrCpy $GsmShortcuts "Actualizando los accesos directos…"
      StrCpy $GsmComplete "Migración completada."
      StrCpy $GsmInterrupted "Migración interrumpida."
      StrCpy $GsmSwitch "¿Quieres cambiar a la nueva aplicación de escritorio de GSM?$\r$\n$\r$\nLa versión ${VERSION} pasa de Electron a Tauri. Un solo desarrollador ha reescrito la aplicación. Algunas funciones pueden comportarse de otra manera o necesitar ajustes.$\r$\n$\r$\nElige «Sí» para crear una copia de seguridad de la base de datos y la configuración de GSM y sustituir la versión de Electron por la nueva, conservando la carpeta de datos actual. Elige «No» para cancelar y seguir usando Electron."
      StrCpy $GsmMigrationFailed "No se pudo preparar la migración. Cierra GSM, comprueba la carpeta de datos y el espacio libre en el disco y vuelve a intentarlo."
      StrCpy $GsmUpdateFailed "No se pudo preparar la actualización de GSM. Cierra GSM y vuelve a intentarlo."
      StrCpy $GsmRemovalFailed "Se instaló GameSentenceMiner ${VERSION}. No se pudo desinstalar automáticamente la versión anterior. Antes de quitarla desde la configuración de Windows, haz una copia de seguridad de todos los datos de GSM que haya en su carpeta de instalación."
    ${CaseElse}
      StrCpy $GsmBackup "Backing up your database and settings…"
      StrCpy $GsmInstall "Installing the new desktop…"
      StrCpy $GsmCleanup "Removing the Electron app…"
      StrCpy $GsmShortcuts "Updating shortcuts…"
      StrCpy $GsmComplete "Migration complete."
      StrCpy $GsmInterrupted "Migration interrupted."
      StrCpy $GsmSwitch "Switch to the new GSM desktop?$\r$\n$\r$\nVersion ${VERSION} replaces the Electron desktop with Tauri. This is a major rewrite by one developer. Some features may behave differently or still have rough edges.$\r$\n$\r$\nYes backs up your GSM database and settings, replaces Electron with the new GSM, and keeps your existing data folder. Choose No to cancel and stay on Electron."
      StrCpy $GsmMigrationFailed "GSM could not prepare the migration. Close GSM, check the data folder and available disk space, then retry."
      StrCpy $GsmUpdateFailed "Could not prepare the GSM update. Close GSM and retry."
      StrCpy $GsmRemovalFailed "GameSentenceMiner ${VERSION} was installed. The older app could not be removed automatically. Before removing it in Windows Settings, back up any GSM data inside its installation folder."
  ${EndSelect}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro GSM_MIGRATION_STRINGS
  StrCpy $ElectronVersion ""
  StrCpy $ElectronLaunch ""
  StrCpy $ElectronUpdate 0
  StrCpy $HasElectron 0
  StrCpy $HasLegacyBeta 0
  StrCpy $LegacyBetaExe ""
  StrCpy $NeedElectronRemoval 0
  StrCpy $NeedLegacyBetaRemoval 0
  StrCpy $InteractiveMigration 0
  StrCpy $HadDesktopShortcut 0
  StrCpy $HandoffExtracted 0
  StrCpy $RemovedOldApp 0

  ClearErrors
  ${GetOptions} $CMDLINE "--updated" $R0
  ${IfNot} ${Errors}
    StrCpy $ElectronUpdate 1
  ${EndIf}

  ReadRegStr $ElectronVersion HKCU "${GSM_ELECTRON_KEY}" "DisplayVersion"
  ReadRegStr $R1 HKCU "${GSM_ELECTRON_KEY}" "UninstallString"
  ${If} $ElectronVersion != ""
  ${OrIf} $R1 != ""
    StrCpy $HasElectron 1
    ReadRegStr $ElectronLaunch HKCU "${GSM_ELECTRON_KEY}" "DisplayIcon"
  ${EndIf}

  ReadRegStr $R2 HKLM "${GSM_ELECTRON_KEY}" "DisplayVersion"
  ReadRegStr $R3 HKLM "${GSM_ELECTRON_KEY}" "UninstallString"
  ${If} $R2 != ""
  ${OrIf} $R3 != ""
    StrCpy $HasElectron 1
    ${If} $ElectronVersion == ""
      StrCpy $ElectronVersion $R2
    ${EndIf}
    ${If} $ElectronLaunch == ""
      ReadRegStr $ElectronLaunch HKLM "${GSM_ELECTRON_KEY}" "DisplayIcon"
    ${EndIf}
  ${EndIf}

  ReadRegStr $R2 HKLM "${GSM_ELECTRON_WOW64_KEY}" "DisplayVersion"
  ReadRegStr $R3 HKLM "${GSM_ELECTRON_WOW64_KEY}" "UninstallString"
  ${If} $R2 != ""
  ${OrIf} $R3 != ""
    StrCpy $HasElectron 1
    ${If} $ElectronVersion == ""
      StrCpy $ElectronVersion $R2
    ${EndIf}
    ${If} $ElectronLaunch == ""
      ReadRegStr $ElectronLaunch HKLM "${GSM_ELECTRON_WOW64_KEY}" "DisplayIcon"
    ${EndIf}
  ${EndIf}

  ; electron-builder records DisplayIcon as an executable path followed by ,0.
  StrCpy $R0 $ElectronLaunch 2 -2
  ${If} $R0 == ",0"
    StrCpy $ElectronLaunch $ElectronLaunch -2
  ${EndIf}
  StrCpy $R0 $ElectronLaunch 1
  ${If} $R0 == '"'
    StrCpy $ElectronLaunch $ElectronLaunch "" 1
  ${EndIf}
  StrCpy $R0 $ElectronLaunch 1 -1
  ${If} $R0 == '"'
    StrCpy $ElectronLaunch $ElectronLaunch -1
  ${EndIf}

  ; Detect an earlier Tauri beta installed under the previous "GSM" product name.
  ReadRegStr $R1 HKCU "${GSM_LEGACY_BETA_KEY}" "Publisher"
  ReadRegStr $R2 HKCU "${GSM_LEGACY_BETA_KEY}" "MainBinaryName"
  ${If} $R1 == "Beangate"
  ${AndIf} $R2 == "gsm-desktop.exe"
    StrCpy $HasLegacyBeta 1
    ReadRegStr $R3 HKCU "${GSM_LEGACY_BETA_KEY}" "InstallLocation"
    StrCpy $R4 $R3 1
    ${If} $R4 == '"'
      StrCpy $R3 $R3 "" 1
    ${EndIf}
    StrCpy $R4 $R3 1 -1
    ${If} $R4 == '"'
      StrCpy $R3 $R3 -1
    ${EndIf}
    ${If} $R3 != ""
      StrCpy $LegacyBetaExe "$R3\$R2"
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
  ${OrIf} ${FileExists} "$DESKTOP\GSM.lnk"
    StrCpy $HadDesktopShortcut 1
  ${EndIf}

  ; Treat either the current Tauri install or the legacy GSM beta as already on Tauri.
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "MainBinaryName"
  StrCpy $R5 0
  ${If} $R0 != ""
  ${OrIf} $HasLegacyBeta == 1
    StrCpy $R5 1
  ${EndIf}

  ; Electron only launches --updated after the user accepts the download.
  ; A standalone installer still asks before replacing another app.
  ${If} $ElectronUpdate == 1
    StrCpy $InteractiveMigration 1
  ${ElseIf} $HasElectron == 1
  ${AndIf} $R5 == 0
    MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION|MB_SETFOREGROUND "$GsmSwitch" IDYES gsm_handoff_accepted
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
    SetErrorLevel 1
    Abort
    gsm_handoff_accepted:
    StrCpy $InteractiveMigration 1
  ${EndIf}

  ${If} $InteractiveMigration == 1
    !insertmacro GSM_START_PROGRESS "$LOCALAPPDATA\GameSentenceMiner\logs"
  ${EndIf}

  ${If} $InteractiveMigration == 1
  ${OrIf} $HasElectron == 1
  ${OrIf} $HasLegacyBeta == 1
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File /oname=gsm-handoff.exe "$%GSM_HANDOFF_HELPER%"
    StrCpy $HandoffExtracted 1

    ${If} $InteractiveMigration == 1
      ; Pass paths as arguments. The helper resolves the profile without migrating it.
      nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" prepare "$ElectronVersion" "${VERSION}" "$INSTDIR" "$ElectronLaunch"'
      Pop $R0
      Pop $R1
      SetOutPath "$INSTDIR"
      ${If} $R0 != "0"
        !insertmacro GSM_LOG "$GsmMigrationFailed $R1"
        Call GsmCloseProgress
        MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "$GsmMigrationFailed$\r$\n$\r$\n$R1"
        SetOutPath "$TEMP"
        RMDir "$INSTDIR"
        SetErrorLevel 1
        Abort
      ${EndIf}
      !insertmacro GSM_STEP 2 "$GsmInstall"
    ${ElseIf} $HasLegacyBeta == 1
      nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" check-legacy-beta "$INSTDIR" "$LegacyBetaExe"'
      Pop $R0
      Pop $R1
      SetOutPath "$INSTDIR"
      ${If} $R0 != "0"
        MessageBox MB_OK|MB_ICONSTOP "$GsmUpdateFailed$\r$\n$\r$\n$R1"
        SetOutPath "$TEMP"
        RMDir "$INSTDIR"
        SetErrorLevel 1
        Abort
      ${EndIf}
    ${Else}
      SetOutPath "$INSTDIR"
    ${EndIf}

    ${If} $HasElectron == 1
      StrCpy $NeedElectronRemoval 1
    ${EndIf}
    ${If} $HasLegacyBeta == 1
      StrCpy $NeedLegacyBetaRemoval 1
    ${EndIf}
  ${EndIf}
!macroend

!macro GSM_CHECK_REMOVAL oldApp
  Pop $R0
  Pop $R1
  StrCpy $RemovedOldApp 1
  ${If} $R0 != "0"
    StrCpy $GsmMigrationWarning 1
    !insertmacro GSM_LOG "$GsmRemovalFailed ${oldApp} $R1"
    ${If} $InteractiveMigration == 1
    ${OrIfNot} ${Silent}
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_SETFOREGROUND "$GsmRemovalFailed$\r$\n$\r$\n${oldApp}$\r$\n$R1"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $NeedElectronRemoval == 1
  ${AndIf} $HandoffExtracted == 1
    !insertmacro GSM_STEP 3 "$GsmCleanup"
    nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" remove-electron "$INSTDIR"'
    !insertmacro GSM_CHECK_REMOVAL "Electron"
  ${EndIf}

  ${If} $NeedLegacyBetaRemoval == 1
  ${AndIf} $HandoffExtracted == 1
    nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" remove-legacy-beta "$INSTDIR"'
    !insertmacro GSM_CHECK_REMOVAL "GSM Beta"
  ${EndIf}

  !insertmacro GSM_STEP 4 "$GsmShortcuts"
  ; Removing Electron deletes $DESKTOP\GameSentenceMiner.lnk, and /UPDATE skips
  ; creating new shortcuts when migrating from the earlier "GSM" beta product name.
  ${If} $RemovedOldApp == 1
  ${AndIf} $NoShortcutMode <> 1
    !if "${STARTMENUFOLDER}" != ""
      CreateDirectory "$SMPROGRAMS\$AppStartMenuFolder"
      CreateShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
    !else
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !endif
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
    ${OrIf} $HadDesktopShortcut == 1
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
  ${EndIf}

  ${If} $InteractiveMigration == 1
    ${If} $GsmMigrationWarning == 0
      !insertmacro GSM_LOG "$GsmComplete"
    ${EndIf}
    Call GsmCloseProgress
  ${EndIf}

  ${If} ${Silent}
    ClearErrors
    ${GetOptions} $CMDLINE "--force-run" $R0
    ${IfNot} ${Errors}
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
!macroend
