#!/bin/sh
set -eu
umask 077
if [ "$(id -u)" = 0 ]; then
  mkdir -p /data
  # Restore can introduce root-owned files; avoid rewriting ownership of every
  # cache file on ordinary starts.
  find /data -xdev ! -type l ! -user pwuser -exec chown pwuser:pwuser {} +
  exec runuser -u pwuser -- /bin/sh /app/server/container-entrypoint.sh
fi
mkdir -p /data/config /data/logs /data/uploads /data/output
# Every managed account has its own profile. These locks belong to a stopped
# container and must never be copied into a migration bundle.
find /data -xdev -type l \( -name SingletonLock -o -name SingletonSocket -o -name SingletonCookie \) -delete
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/dev/null 2>&1 &
ready=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if [ -S /tmp/.X11-unix/X99 ]; then ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || { echo 'Xvfb did not start' >&2; exit 1; }
# Bound the diagnostic logs on every restart.
for file in vnc.log novnc.log; do
  if [ -f "/data/logs/$file" ]; then mv -f "/data/logs/$file" "/data/logs/$file.1"; fi
done
x11vnc -display :99 -nopw -forever -shared -listen 127.0.0.1 -rfbport 5900 -bg -o /data/logs/vnc.log
websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >> /data/logs/novnc.log 2>&1 &
exec node /app/server/server.js
