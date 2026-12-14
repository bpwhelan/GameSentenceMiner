!include LogicLib.nsh
!include FileFunc.nsh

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

!macro NSIS_HOOK_PREINSTALL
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

  ${If} $ElectronUpdate == 1
  ${OrIf} $HasElectron == 1
    ${If} $ElectronUpdate == 1
    ${OrIf} $R5 == 0
      MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION|MB_SETFOREGROUND "Switch to the new GSM desktop?$\r$\n$\r$\nVersion ${VERSION} replaces the Electron desktop with Tauri. This is a major rewrite by one developer. Some features may behave differently or still have rough edges.$\r$\n$\r$\nYes backs up your GSM database and settings, replaces Electron with the new GSM, and keeps your existing data folder. Choose No to cancel and stay on Electron." IDYES gsm_handoff_accepted
      ${If} $ElectronUpdate == 1
      ${AndIf} ${FileExists} "$ElectronLaunch"
        nsis_tauri_utils::RunAsUser "$ElectronLaunch" ""
      ${EndIf}
      SetOutPath "$TEMP"
      RMDir "$INSTDIR"
      SetErrorLevel 1
      Abort
      gsm_handoff_accepted:
      StrCpy $InteractiveMigration 1
    ${EndIf}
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
        MessageBox MB_OK|MB_ICONSTOP "GSM could not prepare the migration. Close GSM, check the data folder and available disk space, then retry.$\r$\n$\r$\n$R1"
        SetOutPath "$TEMP"
        RMDir "$INSTDIR"
        SetErrorLevel 1
        Abort
      ${EndIf}
    ${ElseIf} $HasLegacyBeta == 1
      nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" check-legacy-beta "$INSTDIR" "$LegacyBetaExe"'
      Pop $R0
      Pop $R1
      SetOutPath "$INSTDIR"
      ${If} $R0 != "0"
        MessageBox MB_OK|MB_ICONSTOP "Could not prepare the GSM update. Close GSM and retry.$\r$\n$\r$\n$R1"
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

!macro NSIS_HOOK_POSTINSTALL
  ${If} $NeedElectronRemoval == 1
  ${AndIf} $HandoffExtracted == 1
    nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" remove-electron "$INSTDIR"'
    Pop $R0
    Pop $R1
    StrCpy $RemovedOldApp 1
    ${If} $R0 != "0"
    ${AndIf} $InteractiveMigration == 1
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_SETFOREGROUND "${PRODUCTNAME} ${VERSION} was installed, but the old Electron app could not be removed automatically.$\r$\n$\r$\n$R1$\r$\n$\r$\nUninstall the old GameSentenceMiner entry from Windows Settings > Apps to avoid opening the old version."
    ${EndIf}
  ${EndIf}

  ${If} $NeedLegacyBetaRemoval == 1
  ${AndIf} $HandoffExtracted == 1
    nsExec::ExecToStack '"$PLUGINSDIR\gsm-handoff.exe" remove-legacy-beta "$INSTDIR"'
    Pop $R0
    Pop $R1
    StrCpy $RemovedOldApp 1
  ${EndIf}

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

  ${If} ${Silent}
    ClearErrors
    ${GetOptions} $CMDLINE "--force-run" $R0
    ${IfNot} ${Errors}
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
!macroend
