; Electron passes /S. NSIS has already skipped its pages by the time Tauri
; calls the install hook. Banner pumps its own messages while nsExec waits.
Var GsmBanner
Var GsmMigrationLog
Var GsmLogEntry
Var GsmMigrationWarning
Var GsmBackup
Var GsmInstall
Var GsmCleanup
Var GsmShortcuts
Var GsmComplete
Var GsmInterrupted

!macro GSM_LOG message
  StrCpy $GsmLogEntry "${message}"
  Call GsmWriteLog
!macroend

Function GsmWriteLog
  ${If} $GsmMigrationLog != ""
    System::Store S
    ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
    FileWriteUTF16LE $GsmMigrationLog "$2-$1-$0 $4:$5:$6  $GsmLogEntry$\r$\n"
    System::Store L
    ClearErrors
  ${EndIf}
FunctionEnd

; The Modern UI verification dialog only has room for about 30 characters.
; Grow both labels by one label width at the current DPI and keep it centered.
Function GsmLayoutBanner
  System::Store S
  GetDlgItem $0 $GsmBanner 1030
  System::Call 'user32::GetClientRect(p r0, @r1)'
  System::Call '*$1(i,i,i.r2,i.r3)'
  IntOp $4 $2 * 2
  System::Call 'user32::SetWindowPos(p r0,p 0,i 0,i 0,i r4,i r3,i 0x16)'
  GetDlgItem $0 $GsmBanner 76
  System::Call 'user32::GetClientRect(p r0, @r1)'
  System::Call '*$1(i,i,i,i.r3)'
  System::Call 'user32::SetWindowPos(p r0,p 0,i 0,i 0,i r4,i r3,i 0x16)'
  System::Call 'user32::GetWindowRect(p $GsmBanner, @r1)'
  System::Call '*$1(i.r3,i.r4,i.r5,i.r6)'
  IntOp $5 $5 - $3
  IntOp $5 $5 + $2
  IntOp $6 $6 - $4
  IntOp $2 $2 / 2
  IntOp $3 $3 - $2
  System::Call 'user32::SetWindowPos(p $GsmBanner,p 0,i r3,i r4,i r5,i r6,i 0x40)'
  System::Store L
FunctionEnd

!macro GSM_STEP number message
  ${If} $InteractiveMigration == 1
    !insertmacro GSM_LOG "[${number}/4] ${message}"
    ${If} ${Silent}
      ${If} $GsmBanner == ""
        ; Resizing can leave part of the original centered text on screen.
        ; Populate both labels only after the banner reaches its final width.
        Banner::show /set 76 "" /set 1030 "" "${PRODUCTNAME} ${VERSION}"
        Banner::getWindow
        Pop $GsmBanner
        Call GsmLayoutBanner
      ${EndIf}
      GetDlgItem $R6 $GsmBanner 76
      SendMessage $R6 ${WM_SETTEXT} 0 "STR:${PRODUCTNAME} ${VERSION}    ·    ${number} / 4"
      GetDlgItem $R6 $GsmBanner 1030
      SendMessage $R6 ${WM_SETTEXT} 0 "STR:${message}"
    ${Else}
      !insertmacro MUI_HEADER_TEXT "${PRODUCTNAME} ${VERSION}    ·    ${number} / 4" "${message}"
      SetDetailsView show
      DetailPrint "${message}"
    ${EndIf}
  ${EndIf}
!macroend

!macro GSM_START_PROGRESS logDir
  StrCpy $GsmMigrationWarning 0
  CreateDirectory "${logDir}"
  ClearErrors
  FileOpen $GsmMigrationLog "${logDir}\electron-migration.log" w
  ${If} ${Errors}
    ; Failure to write a diagnostic log must never prevent a safe backup.
    StrCpy $GsmMigrationLog ""
    ClearErrors
  ${Else}
    FileWriteUTF16LE /BOM $GsmMigrationLog "GameSentenceMiner  $ElectronVersion -> ${VERSION}$\r$\n"
  ${EndIf}
  !insertmacro GSM_STEP 1 "$GsmBackup"
!macroend

Function GsmCloseProgress
  ${If} $GsmBanner != ""
    Banner::destroy
    StrCpy $GsmBanner ""
  ${EndIf}
  ${If} $GsmMigrationLog != ""
    FileClose $GsmMigrationLog
    StrCpy $GsmMigrationLog ""
  ${EndIf}
FunctionEnd

; Also clean up if Tauri's own extraction or install code aborts.
Function .onInstFailed
  !insertmacro GSM_LOG "$GsmInterrupted"
  Call GsmCloseProgress
FunctionEnd
