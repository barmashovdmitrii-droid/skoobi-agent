# Skoobi Phone for Android

Skoobi Phone runs a Telegram bot and a Node.js runtime on your Android device.
It requires Android 8.0 or newer and an ARM64 processor.

[Download the signed APK](https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/android-v0.7.15/skoobi-phone-0.7.15-release.apk)
to update an existing Skoobi Phone installation and keep its settings and chat history.

## Build from source

Set `UNITY_ANDROID` to the AndroidPlayer directory of a Unity installation with
OpenJDK, Android SDK Build Tools 36.0.0, and the Android 34 SDK platform. Then run
from the repository root.

```sh
bash phone-app/build.sh --release
```

The build writes `phone-app/build/skoobi-phone-release.apk` and generates a local
signing key under `phone-app/signing/` on the first run. Use the signed release
APK to update an installation signed with the official key.

## Bundled native libraries

The ARM64 native libraries match these Termux packages. The pinned recipes
specify the corresponding source versions, patches, and build instructions.

- PRoot 5.1.107.104. [Source and Termux build recipe](https://github.com/termux/termux-packages/tree/db2fe1d0b7ab2678496502de144a9bed7c628f5c/packages/proot) · [License notice](licenses/proot.txt)
- libtalloc 2.5.0. [Source and Termux build recipe](https://github.com/termux/termux-packages/tree/bddd9721910e56bc36412a764b4b4f7bbdbb1eb1/packages/libtalloc) · [GPLv3 text](licenses/libtalloc.txt)
- libandroid-shmem 0.7. [Source and Termux build recipe](https://github.com/termux/termux-packages/tree/18e1ade601f424b7b2690607c50f5ca1fc6de0de/packages/libandroid-shmem) · [License notice](licenses/libandroid-shmem.txt)
