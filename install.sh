#!/bin/bash
# Installs the kelda harness (venv + launcher) and its GNOME Shell extension.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
UUID=claude-desk@nick.local

[ -d .venv ] || python3 -m venv --system-site-packages .venv
.venv/bin/pip install -q --upgrade anthropic pillow mcp

EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
mkdir -p "$(dirname "$EXT_DIR")"
rm -rf "$EXT_DIR"
cp -r "gnome-extension/$UUID" "$EXT_DIR"

# Enable it (works before the shell has loaded it; takes effect at next login).
python3 - "$UUID" <<'PY'
import sys
from gi.repository import Gio
s = Gio.Settings.new('org.gnome.shell')
uuid = sys.argv[1]
on = list(s.get_strv('enabled-extensions'))
if uuid not in on:
    s.set_strv('enabled-extensions', on + [uuid])
off = [u for u in s.get_strv('disabled-extensions') if u != uuid]
s.set_strv('disabled-extensions', off)
PY

chmod +x kelda
mkdir -p "$HOME/.local/bin"
ln -sfn "$PWD/kelda" "$HOME/.local/bin/kelda"

mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/kelda"
chmod 700 "${XDG_CONFIG_HOME:-$HOME/.config}/kelda"

if gdbus introspect --session --dest org.nick.ClaudeDesk --object-path /org/nick/ClaudeDesk >/dev/null 2>&1; then
    echo "Installed. NOTE: the running shell still has the old extension code; log out and back in to load changes."
else
    echo "Installed. Log out and back in once so GNOME Shell loads the extension (Wayland can't hot-load it)."
fi
