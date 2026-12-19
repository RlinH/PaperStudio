Unicode true
RequestExecutionLevel user
Name "PaperStudio"
OutFile "..\dist\releases\PaperStudio-Setup-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\PaperStudio"
Icon "..\public\app-ios.ico"
UninstallIcon "..\public\app-ios.ico"
SetCompressor /SOLID lzma
AutoCloseWindow true
!include "x64.nsh"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperStudio"
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

Section
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "PaperStudio 需要 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
  SetOutPath "$INSTDIR"
  File "..\dist\PaperStudio.exe"
  File "..\LICENSE"
  File "..\NOTICE"
  File "..\THIRD_PARTY_NOTICES.md"
  SetOutPath "$INSTDIR\runtime"
  File "..\dist\runtime\node.exe"
  File "..\dist\runtime\LICENSE"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\PaperStudio.lnk" "$INSTDIR\PaperStudio.exe"
  CreateShortcut "$DESKTOP\PaperStudio.lnk" "$INSTDIR\PaperStudio.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "PaperStudio"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\PaperStudio.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  IfSilent +2
  Exec '"$INSTDIR\PaperStudio.exe"'
SectionEnd

Section "Uninstall"
  Delete "$INSTDIR\PaperStudio.exe"
  Delete "$INSTDIR\runtime\node.exe"
  Delete "$INSTDIR\runtime\LICENSE"
  RMDir "$INSTDIR\runtime"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\NOTICE"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\PaperStudio.lnk"
  Delete "$DESKTOP\PaperStudio.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
