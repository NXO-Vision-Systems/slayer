#!/bin/zsh
# Builds Slayer.app (default: ~/Applications/Slayer.app).
#   macapp/build.sh [path/to/Slayer.app]
set -euo pipefail

HERE=${0:A:h}
PROJECT=${HERE:h}
APP=${1:-$HOME/Applications/Slayer.app}
[[ $APP == *.app ]] || { echo "target must end in .app" >&2; exit 1; }

# The Command Line Tools compiler works without accepting the full Xcode license.
export DEVELOPER_DIR=/Library/Developer/CommandLineTools

if [[ ! -f $HERE/AppIcon.icns ]]; then
    "${PYTHON_311:-$HOME/.venvs/slayer/bin/python}" "$HERE/make_icon.py"
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos13.0 \
    "$HERE/Slayer.swift" -o "$APP/Contents/MacOS/Slayer"
sed "s|__PROJECT_DIR__|$PROJECT|" "$HERE/Info.plist" > "$APP/Contents/Info.plist"
cp "$HERE/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$APP"

echo "Built $APP"
