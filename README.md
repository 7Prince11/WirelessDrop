# WirelessDrop

Send a file or image from Android to Windows over the same local Wi-Fi network. On Windows, you can accept or decline each transfer. Accepted files are streamed in chunks and saved to `Downloads\WirelessDrop`. A duplicate name gets a numbered suffix.

## Start the Windows receiver

Open PowerShell in the WirelessDrop folder. The project uses Python 3.12. Run these two commands for first-time setup.

```powershell
if (!(Test-Path .\windows\.venv\Scripts\python.exe)) { py -3.12 -m venv .\windows\.venv }
& .\windows\.venv\Scripts\python.exe -m pip install -r .\windows\requirements.txt
```

Once the dependencies are installed, use this command to open WirelessDrop.

```powershell
& .\windows\.venv\Scripts\python.exe .\windows\desktop.py
```

Wait for the WirelessDrop window to appear and keep it open during transfers. PowerShell stays occupied while the app runs. Close the WirelessDrop window when you’re done. If Windows asks about network access, allow Python on the private network you use for the demo. The receiver uses TCP port `8765` and automatic discovery uses mDNS on UDP port `5353`.

## Install on an Android phone

The Android app uses React Native, TypeScript and the system file picker. To build it, install Node.js 22.11 or later, a JDK, and Android Studio with Android SDK Platform 37, Build-Tools 37, and Platform-Tools. Gradle can install the required NDK and CMake versions.

Enable USB debugging on the phone. Plug it into the PC and accept the debugging prompt. In a separate PowerShell window, from the WirelessDrop folder:

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$adb = "$env:ANDROID_HOME\platform-tools\adb.exe"
& $adb devices -l

Set-Location .\WirelessDropMobile
npm.cmd ci
Set-Location .\android
.\gradlew.bat :app:assembleRelease '-PreactNativeArchitectures=arm64-v8a'
& $adb install -r .\app\build\outputs\apk\release\app-release.apk
```

The build command targets typical 64-bit Android phones. Omit the architecture argument to build for every ABI configured in the project. The demo APK uses the project's debug signing key and bundles JavaScript, so it runs without Metro.

## Send a file

1. Connect the phone and PC to the same private Wi-Fi, or connect the phone to Windows Mobile Hotspot. Campus and guest Wi-Fi can isolate clients.
2. Open WirelessDrop on both devices. Select your PC on Android. If nothing appears, tap **Enter PC address** and use the Wi-Fi or hotspot address shown in the Windows app.
3. Tap **Choose file or image**, pick one file, then tap **Request transfer**.
4. On Windows, select **Accept file** or **Decline**. An accepted transfer starts automatically. Use **Open receive folder** to find the saved file.

The first version supports one active Android-to-Windows transfer. It uses local HTTP on a trusted network. The current development mDNS identifier is `_wirelessdrop._tcp`. HTTPS/TLS, SHA-256 integrity verification, and Windows-to-Android transfer are later project milestones.
