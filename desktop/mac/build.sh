#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$ROOT_DIR/../.." && pwd)"
BUILD_DIR="$ROOT_DIR/build"
DIST_DIR="$REPO_ROOT/dist/mac"
PLIST_PATH="$ROOT_DIR/Info.plist"
ICON_SRC="$REPO_ROOT/public/assets/icons/icon-512.png"

VERSION="${BEBEST_MAC_VERSION:-$(plutil -extract CFBundleShortVersionString raw "$PLIST_PATH")}"
if [[ ! "$VERSION" =~ ^[1-9][0-9]*\.[0-9]$ ]]; then
  echo "Invalid macOS version '$VERSION' (expected X.Y)" >&2
  exit 1
fi

rm -rf "$BUILD_DIR" "$DIST_DIR"
mkdir -p "$BUILD_DIR" "$DIST_DIR"

APP_DIR="$BUILD_DIR/BebestPM.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RES_DIR="$CONTENTS_DIR/Resources"
mkdir -p "$MACOS_DIR" "$RES_DIR"

cp "$PLIST_PATH" "$CONTENTS_DIR/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$CONTENTS_DIR/Info.plist"
plutil -replace CFBundleVersion -string "${VERSION//./}" "$CONTENTS_DIR/Info.plist"

if [ -f "$ICON_SRC" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET="$BUILD_DIR/BebestPM.iconset"
  mkdir -p "$ICONSET"
  for px in 16 32 128 256 512; do
    sips -z "$px" "$px" "$ICON_SRC" --out "$ICONSET/icon_${px}x${px}.png" >/dev/null
    px2=$((px * 2))
    sips -z "$px2" "$px2" "$ICON_SRC" --out "$ICONSET/icon_${px}x${px}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$RES_DIR/BebestPM.icns"
fi

BIN_ARM="$BUILD_DIR/BebestPM-arm64"
BIN_X64="$BUILD_DIR/BebestPM-x86_64"
SWIFT_FLAGS=(-O "$ROOT_DIR/Sources/main.swift" -sdk "$(xcrun --sdk macosx --show-sdk-path)" -framework Cocoa -framework WebKit)

swiftc -target arm64-apple-macos13.0 "${SWIFT_FLAGS[@]}" -o "$BIN_ARM"
swiftc -target x86_64-apple-macos13.0 "${SWIFT_FLAGS[@]}" -o "$BIN_X64"
lipo -create "$BIN_ARM" "$BIN_X64" -output "$MACOS_DIR/BebestPM"
lipo "$MACOS_DIR/BebestPM" -verify_arch arm64 x86_64
chmod +x "$MACOS_DIR/BebestPM"

if [ -n "${APPLE_SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$APPLE_SIGN_IDENTITY" "$APP_DIR"
else
  codesign --force --deep --sign - "$APP_DIR"
fi

ZIP_PATH="$DIST_DIR/BebestPM-mac.zip"
DMG_PATH="$DIST_DIR/BebestPM-mac.dmg"
ditto -c -k --sequesterRsrc --keepParent "$APP_DIR" "$ZIP_PATH"

DMG_STAGE="$BUILD_DIR/dmg-stage"
mkdir -p "$DMG_STAGE"
cp -R "$APP_DIR" "$DMG_STAGE/Bebest PM.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -volname "Bebest PM" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null

DMG_SHA="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
ZIP_SHA="$(shasum -a 256 "$ZIP_PATH" | awk '{print $1}')"
DMG_SIZE="$(wc -c < "$DMG_PATH" | tr -d ' ')"
ZIP_SIZE="$(wc -c < "$ZIP_PATH" | tr -d ' ')"

(cd "$DIST_DIR" && shasum -a 256 BebestPM-mac.dmg BebestPM-mac.zip > SHA256SUMS.txt)
cat > "$DIST_DIR/releases.mac.json" <<EOF
{
  "product": "Bebest PM",
  "version": "$VERSION",
  "assets": [
    { "fileName": "BebestPM-mac.dmg", "sha256": "$DMG_SHA", "size": $DMG_SIZE },
    { "fileName": "BebestPM-mac.zip", "sha256": "$ZIP_SHA", "size": $ZIP_SIZE }
  ]
}
EOF

echo "Built macOS Bebest PM v$VERSION ($DMG_PATH)"
