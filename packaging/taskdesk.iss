; 任务台 TaskDesk 安装程序（Inno Setup 6）
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{8E3C2B7A-5D4F-4C1E-9A6B-2F7D1E0C3A91}
AppName=任务台 TaskDesk
AppVersion={#AppVersion}
AppVerName=任务台 {#AppVersion}
AppPublisher=Unclesam-13
AppPublisherURL=https://github.com/Unclesam-13/TeskDesk
DefaultDirName={localappdata}\Programs\TaskDesk
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
OutputDir=..\dist-installer
OutputBaseFilename=TaskDesk-Setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\TaskDesk.exe
UninstallDisplayName=任务台 TaskDesk
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes

[Languages]
#if FileExists(AddBackslash(SourcePath) + "ChineseSimplified.isl")
Name: "chs"; MessagesFile: "ChineseSimplified.isl"
#else
Name: "en"; MessagesFile: "compiler:Default.isl"
#endif

[Tasks]
Name: "desktopicon"; Description: "在桌面放一个任务台图标"
Name: "startup"; Description: "开机后自动在后台启动（托盘里）"; Flags: unchecked

[Files]
Source: "..\dist\TaskDesk\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\任务台"; Filename: "{app}\TaskDesk.exe"
Name: "{autodesktop}\任务台"; Filename: "{app}\TaskDesk.exe"; Tasks: desktopicon
Name: "{userstartup}\任务台"; Filename: "{app}\TaskDesk.exe"; Parameters: "--no-open"; Tasks: startup

[Run]
Filename: "{app}\TaskDesk.exe"; Description: "现在打开任务台"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM TaskDesk.exe"; Flags: runhidden; RunOnceId: "StopTaskDesk"
