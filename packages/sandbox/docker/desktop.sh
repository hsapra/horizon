#!/bin/bash
set -eu
umask 077
if [[ ${1-} == ready ]]; then
  until curl -fsS http://127.0.0.1:9222/json/version >/dev/null 2>&1 &&
        socat -u /dev/null TCP:127.0.0.1:5900 2>/dev/null; do sleep .1; done
  exit
fi
if [[ ${1-} == exec ]]; then
  # The terminal follows an ephemeral file, never the shared repository.
  if (( $(stat -c %s /tmp/terminal) > 2000000 )); then : > /tmp/terminal; fi
  command=$(cat)
  printf '\n$ %s\n' "$command" >> /tmp/terminal
  bash -c "$command" > >(tee -a /tmp/terminal) 2> >(tee -a /tmp/terminal >&2)
  exit
fi
Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp &
until xdpyinfo >/dev/null 2>&1; do sleep .1; done
openbox &
touch /tmp/terminal
xterm -geometry 52x46-0+0 -fa Monospace -fs 10 -title /workspace -e tail -n 100 -F /tmp/terminal &
# Both servers are on the private loopback of this network-less container.
# The control plane only tunnels the read-only display.
x11vnc -display "$DISPLAY" -localhost -forever -shared -viewonly -nosel -nopw -rfbport 5900 -noxdamage -quiet &
exec chromium --no-sandbox --disable-gpu --no-first-run --disable-background-networking \
    --no-default-browser-check --disable-dev-shm-usage --disable-session-crashed-bubble \
    --window-position=0,0 --window-size=1000,900 --remote-debugging-port=9222 \
    --user-data-dir="$HOME/chromium" --restore-last-session about:blank
