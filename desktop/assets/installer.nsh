; Breadboard installer customisations (electron-builder includes this file).

; app-builder-lib's embedded-package hook is provided by desktop/patches.
; Its normal registration, shortcut and uninstaller steps follow this.
!macro customInstallEmbeddedAppPackage
  Var /GLOBAL packageArch
  SetDetailsPrint textonly
  DetailPrint "Preparing the ${PRODUCT_NAME} package..."
  !ifdef COMPRESS
    SetCompress off
  !endif
  !insertmacro identify_package
  !insertmacro compute_files_for_current_arch
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif
  File "/oname=$PLUGINSDIR\7za.exe" "${PROJECT_DIR}\node_modules\7zip-bin\win\x64\7za.exe"
  File "/oname=$PLUGINSDIR\install-payload.ps1" "${BUILD_RESOURCES_DIR}\install-payload.ps1"
  DetailPrint "Unpacking ${PRODUCT_NAME}..."
  breadboard_unpack_retry:
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-payload.ps1" -InstallDir "$INSTDIR" -Archive "$PLUGINSDIR\app-$packageArch.${COMPRESSION_METHOD}"`
    Pop $R0
    Pop $R1
    StrCmp $R0 "0" breadboard_unpack_done
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not install ${PRODUCT_NAME}:$\r$\n$R1" /SD IDCANCEL IDRETRY breadboard_unpack_retry
    SetErrorLevel 2
    Quit
  breadboard_unpack_done:
  !insertmacro custom_files_post_decompression
  SetDetailsPrint lastused
!macroend

; Replace the stock "is the app running?" check. See close-breadboard.ps1.
; In setup it also removes the previous app files, because the old version's
; own uninstaller (run next by electron-builder) moves every file one by one
; and turns any busy file into "Breadboard cannot be closed" after five
; full retries. With it gone, setup installs fresh. The uninstaller only
; closes processes.
!ifdef BUILD_UNINSTALLER
  !define BREADBOARD_CLOSE_MODE "close"
!else
  !define BREADBOARD_CLOSE_MODE "replace"
!endif

!macro customCheckAppRunning
  InitPluginsDir
  File "/oname=$PLUGINSDIR\close-breadboard.ps1" "${BUILD_RESOURCES_DIR}\close-breadboard.ps1"
  DetailPrint `Closing "${PRODUCT_NAME}"...`
  breadboard_close_retry:
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-breadboard.ps1" -InstallDir "$INSTDIR" -Mode ${BREADBOARD_CLOSE_MODE}`
    Pop $R0
    Pop $R1
    ; "error" means PowerShell itself could not start; never block setup on that.
    StrCmp $R0 "error" breadboard_close_done
    StrCmp $R0 "0" breadboard_close_done
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Windows has not finished closing ${PRODUCT_NAME}:$\r$\n$\r$\n$R1$\r$\nWait a few seconds and click Retry. If this keeps appearing, end it in Task Manager (Details tab) or restart Windows, then run setup again." /SD IDCANCEL IDRETRY breadboard_close_retry
    Quit
  breadboard_close_done:
!macroend

; The previous version's uninstaller was removed above (or could not run);
; that is expected, so never stop setup over its result.
!macro customUnInstallCheck
  ClearErrors
!macroend
!macro customUnInstallCheckCurrentUser
  ClearErrors
!macroend

; Uninstall: remove the application files with `rd` on a \\?\ path first.
; The 7-Zip unpack creates package files whose paths exceed 260 characters,
; which NSIS's RMDir /r cannot delete; the stock removal left them behind.
; (Setup never relies on this: close-breadboard.ps1 -Mode replace already
; removes the previous files the same way before installing.)
!macro customRemoveFiles
  StrLen $R0 "$INSTDIR"
  ${if} $R0 > 3
    nsExec::Exec `"$SYSDIR\cmd.exe" /d /c rd /s /q "\\?\$INSTDIR"`
    Pop $R0
  ${endif}
  RMDir /r $INSTDIR
!macroend
