#!/usr/bin/env bash
# Build from the existing desktop acceptance image under a separate tag:
# docker build -f acceptance/ci/Dockerfile.linux-native-desktop -t beatrice-desktop-linux:native .
# Create a writable evidence directory, then run with a new display and no network:
# docker run --rm --network none --cap-drop ALL --tmpfs /tmp/.X11-unix:mode=1777 \
#   --user "$(id -u):$(id -g)" \
#   -v "$PWD/acceptance/ci/linux_native_desktop_smoke.sh:/smoke.sh:ro" \
#   -v "$PWD/evidence:/evidence" beatrice-desktop-linux:native \
#   dbus-run-session -- xvfb-run -a -s "-screen 0 1440x1000x24" bash /smoke.sh /evidence
set -euo pipefail
out=$(realpath -m "${1:?Provide an evidence directory}")
mkdir -p "$out"
work=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -r "$work"
}
trap cleanup EXIT
export HOME="$work"
export XDG_CONFIG_HOME="$work/config"
export XDG_DATA_HOME="$work/data"
export XDG_RUNTIME_DIR="$work/runtime"
mkdir -m 700 -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME/applications" "$XDG_RUNTIME_DIR"

wait_for_window() {
  timeout 15s xdotool search --sync --onlyvisible "$@" | sed -n '1p'
}

shot() {
  ffmpeg -nostdin -loglevel error -y -f x11grab -video_size 1440x1000 \
    -i "$DISPLAY" -frames:v 1 -threads 1 "$out/$1.png"
}

ffmpeg -nostdin -loglevel error -f lavfi -i color=c=blue:s=320x240 \
  -frames:v 1 -threads 1 "$work/original.png"
xclip -quiet -selection clipboard -t image/png -i "$work/original.png" &
pids+=("$!")
for ((attempt=0; attempt<30; attempt++)); do
  if xclip -selection clipboard -t image/png -o > "$work/pasted.png" 2>/dev/null; then break; fi
  sleep .1
done
cmp "$work/original.png" "$work/pasted.png"
echo "PNG clipboard round trip preserved every byte"

cat > "$XDG_DATA_HOME/applications/test-image-viewer.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Native test image viewer
Exec=feh --title ITKA30NativeViewer %f
MimeType=image/png;
DESKTOP
xdg-mime default test-image-viewer.desktop image/png
xdg-open "$work/pasted.png" >"$work/viewer.log" 2>&1 &
pids+=("$!")
viewer=$(wait_for_window --name 'ITKA30NativeViewer') || { cat "$work/viewer.log" >&2; exit 1; }
shot 01-clipboard-image-in-default-viewer
xdotool windowfocus --sync "$viewer" key --clearmodifiers Escape
echo "Default image viewer opened the PNG"

cat > "$work/browser" <<'BROWSER'
#!/usr/bin/env bash
# The smoke container has no external network or host display.
exec chromium --no-sandbox --disable-dev-shm-usage --no-first-run \
  --disable-background-networking --user-data-dir="$HOME/chromium" "$@"
BROWSER
chmod +x "$work/browser"
cat > "$XDG_DATA_HOME/applications/test-browser.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Native browser smoke
Exec=$work/browser %u
MimeType=x-scheme-handler/http;x-scheme-handler/https;
DESKTOP
xdg-mime default test-browser.desktop x-scheme-handler/http x-scheme-handler/https
export BROWSER="$work/browser"
node --input-type=module - "$work/port" <<'JS' &
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const server = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<!doctype html><title>Native browser smoke</title><h1>Native browser smoke</h1>');
});
server.listen(0, '127.0.0.1', () => writeFileSync(process.argv[2], String(server.address().port)));
JS
pids+=("$!")
for ((attempt=0; attempt<30; attempt++)); do
  [[ -s "$work/port" ]] && break
  sleep .1
done
xdg-open "http://127.0.0.1:$(cat "$work/port")/" >"$work/browser.log" 2>&1 &
pids+=("$!")
browser=$(wait_for_window --name 'Native browser smoke') || { cat "$work/browser.log" >&2; exit 1; }
shot 02-external-browser-opened-loopback
xdotool windowfocus --sync "$browser" key --clearmodifiers ctrl+shift+w
echo "External browser displayed the loopback page"

zenity --file-selection --save --title='Native save confirmation' --filename="$work/suggested-name.png" \
  > "$work/selected" &
dialog_pid=$!
pids+=("$dialog_pid")
dialog=$(wait_for_window --name 'Native save confirmation')
shot 03-save-window-suggested-name
xdotool windowfocus --sync "$dialog" key --clearmodifiers Return
timeout 10s tail --pid="$dialog_pid" -f /dev/null
wait "$dialog_pid"
[[ $(cat "$work/selected") == "$work/suggested-name.png" ]]
echo "System save chooser suggested and returned the requested filename"

zenity --file-selection --save --title='Native save cancellation' --filename="$work/canceled.png" \
  > "$work/canceled" &
dialog_pid=$!
pids+=("$dialog_pid")
dialog=$(wait_for_window --name 'Native save cancellation')
xdotool windowfocus --sync "$dialog" key --clearmodifiers Escape
timeout 10s tail --pid="$dialog_pid" -f /dev/null
status=0
wait "$dialog_pid" || status=$?
[[ "$status" == 1 && ! -s "$work/canceled" && ! -e "$work/canceled.png" ]]
echo "System save cancellation returned no path and created no file"
