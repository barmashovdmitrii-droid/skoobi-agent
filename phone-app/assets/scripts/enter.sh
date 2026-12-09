#!/system/bin/sh
# Runs a command in the app's Ubuntu through proot, as the app itself.
#   enter.sh [command args...]          as the skoobi user (the app's own uid)
#   enter.sh --root [command args...]   as root, faked by proot: for apt
# The app sets SKOOBI_FILES (its files folder), SKOOBI_NATIVE (its native
# library folder, where proot is) and SKOOBI_PIDFILE when it wants proot's pid
# (exec keeps the pid of this shell).
F="${SKOOBI_FILES:?SKOOBI_FILES is not set}"
# One spelling of that folder everywhere. An app sees its data as
# /data/data/<package>, and /data/user/0 as a link to it; adb's run-as on
# Android 14 and later sees /data/user/0 as a folder of its own. proot writes
# the full path into the stand-ins it makes for hard links, and a stand-in made
# under one spelling does not open under the other.
case "$F" in
  /data/user/0/*) F="/data/data/${F#/data/user/0/}" ;;
esac
NATIVE="${SKOOBI_NATIVE:?SKOOBI_NATIVE is not set}"
# libtalloc.so.2 is a link the app makes to libtalloc.so in $NATIVE: Android
# extracts only lib*.so names from an APK.
export LD_LIBRARY_PATH="$F/proot/lib:$NATIVE"
export PROOT_LOADER="$NATIVE/libproot-loader.so"
unset PROOT_LOADER_32
export PROOT_TMP_DIR="$F/tmp"
unset LD_PRELOAD
mkdir -p "$F/tmp/shm"
[ -n "$SKOOBI_PIDFILE" ] && echo $$ > "$SKOOBI_PIDFILE"
# The app thread that started this shell may be pinned to a few cores
# (HyperOS pinned it to 2 of 8), and proot with all of Ubuntu would inherit
# that. Allow every core again; if that fails, run as we are.
[ -x /system/bin/taskset ] && /system/bin/taskset -p ffffffff $$ >/dev/null 2>&1

binds="-b /dev -b /proc -b /sys -b $F/tmp/shm:/dev/shm"
# The phone's shared folder (photos, downloads, documents) as /sdcard, and
# /storage with memory cards. Android opens it to this app, and so to Ubuntu's
# programs, only while the owner allows (the app's card about files): until
# then the folder is there and Android refuses what is asked of it.
shared="${EXTERNAL_STORAGE:-/sdcard}"
if [ -d "$shared" ]; then
  mkdir -p "$F/rootfs/sdcard" "$F/rootfs/storage"
  binds="$binds -b /storage -b $shared:/sdcard"
fi
# Android hides some /proc files from apps; programs that read them get
# stand-ins, written by the app (Userland.writeFakeProc).
for p in loadavg stat uptime version vmstat sys/kernel/cap_last_cap \
    sys/fs/inotify/max_user_watches sys/crypto/fips_enabled; do
  if [ -f "$F/fake-proc/$p" ] && ! cat "/proc/$p" >/dev/null 2>&1; then
    binds="$binds -b $F/fake-proc/$p:/proc/$p"
  fi
done

if [ "$1" = "--root" ]; then
  shift
  [ $# -eq 0 ] && set -- /bin/bash -l
  exec "$NATIVE/libproot.so" --link2symlink --kill-on-exit -0 -r "$F/rootfs" \
    $binds -w /root \
    /usr/bin/env -i HOME=/root TERM=xterm-256color LANG=C.UTF-8 \
    PATH=/opt/skoobi/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$@"
fi
[ $# -eq 0 ] && set -- /bin/bash -l
exec "$NATIVE/libproot.so" --link2symlink --kill-on-exit -r "$F/rootfs" \
  $binds -w /home/skoobi \
  /usr/bin/env -i HOME=/home/skoobi USER=skoobi LOGNAME=skoobi \
  TERM=xterm-256color LANG=C.UTF-8 \
  PATH=/opt/skoobi/node/bin:/home/skoobi/.local/bin:/usr/local/bin:/usr/bin:/bin "$@"
