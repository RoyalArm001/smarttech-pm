#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$ROOT_DIR/../.." && pwd)"
BUILD_DIR="$ROOT_DIR/build"
DIST_DIR="$REPO_ROOT/dist/linux"
ICON_SRC="$REPO_ROOT/public/assets/icons/icon-512.png"

VERSION="${BEBEST_LINUX_VERSION:-$(tr -d ' \r\n' < "$ROOT_DIR/VERSION")}"
if [[ ! "$VERSION" =~ ^[1-9][0-9]*\.[0-9]$ ]]; then
  echo "Invalid Linux version '$VERSION' (expected X.Y)" >&2
  exit 1
fi

WEBKIT_PKG=""
if pkg-config --exists webkit2gtk-4.1 gtk+-3.0; then
  WEBKIT_PKG="webkit2gtk-4.1"
elif pkg-config --exists webkit2gtk-4.0 gtk+-3.0; then
  WEBKIT_PKG="webkit2gtk-4.0"
else
  echo "Missing libwebkit2gtk-4.1-dev or libwebkit2gtk-4.0-dev and libgtk-3-dev" >&2
  exit 1
fi

rm -rf "$BUILD_DIR" "$DIST_DIR"
mkdir -p "$BUILD_DIR" "$DIST_DIR"

BIN_PATH="$BUILD_DIR/bebest-pm"
# shellcheck disable=SC2046
gcc -O2 -Wall -Wextra -Werror \
  -DAPP_VERSION="\"${VERSION}\"" \
  "$ROOT_DIR/src/main.c" \
  $(pkg-config --cflags --libs gtk+-3.0 "$WEBKIT_PKG") \
  -o "$BIN_PATH"
chmod +x "$BIN_PATH"

ARCH="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
DEB_ROOT="$BUILD_DIR/deb-pkg"
mkdir -p "$DEB_ROOT/DEBIAN" "$DEB_ROOT/usr/bin" "$DEB_ROOT/usr/share/applications" "$DEB_ROOT/usr/share/icons/hicolor/512x512/apps"
cp "$BIN_PATH" "$DEB_ROOT/usr/bin/bebest-pm"
cp "$ROOT_DIR/bebest-pm.desktop" "$DEB_ROOT/usr/share/applications/bebest-pm.desktop"
if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$DEB_ROOT/usr/share/icons/hicolor/512x512/apps/bebest-pm.png"
fi

cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: bebest-pm
Version: ${VERSION}
Section: net
Priority: optional
Architecture: ${ARCH}
Maintainer: Smart Tech LLC <it@smarttechllc.am>
Depends: libgtk-3-0, libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37
Description: Bebest PM & Mail Bebest native Linux desktop client
EOF

DEB_PATH="$DIST_DIR/BebestPM-linux.deb"
dpkg-deb --build --root-owner-group "$DEB_ROOT" "$DEB_PATH" >/dev/null

TAR_STAGE="$BUILD_DIR/BebestPM-linux"
mkdir -p "$TAR_STAGE"
cp "$BIN_PATH" "$TAR_STAGE/bebest-pm"
cp "$ROOT_DIR/bebest-pm.desktop" "$TAR_STAGE/bebest-pm.desktop"
if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$TAR_STAGE/bebest-pm.png"
fi
cat > "$TAR_STAGE/install.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
install -d "$HOME/.local/bin" "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/512x512/apps"
install -m 755 "$SRC/bebest-pm" "$HOME/.local/bin/bebest-pm"
[ -f "$SRC/bebest-pm.png" ] && install -m 644 "$SRC/bebest-pm.png" "$HOME/.local/share/icons/hicolor/512x512/apps/bebest-pm.png"
sed "s|Exec=/usr/bin/bebest-pm|Exec=$HOME/.local/bin/bebest-pm|g" "$SRC/bebest-pm.desktop" > "$HOME/.local/share/applications/bebest-pm.desktop"
EOF
chmod +x "$TAR_STAGE/install.sh"

TAR_PATH="$DIST_DIR/BebestPM-linux.tar.gz"
tar -C "$BUILD_DIR" -czf "$TAR_PATH" "BebestPM-linux"

DEB_SHA="$(sha256sum "$DEB_PATH" | awk '{print $1}')"
TAR_SHA="$(sha256sum "$TAR_PATH" | awk '{print $1}')"
DEB_SIZE="$(wc -c < "$DEB_PATH" | tr -d ' ')"
TAR_SIZE="$(wc -c < "$TAR_PATH" | tr -d ' ')"

(cd "$DIST_DIR" && sha256sum BebestPM-linux.deb BebestPM-linux.tar.gz > SHA256SUMS.txt)
cat > "$DIST_DIR/releases.linux.json" <<EOF
{
  "product": "Bebest PM",
  "version": "$VERSION",
  "assets": [
    { "fileName": "BebestPM-linux.deb", "sha256": "$DEB_SHA", "size": $DEB_SIZE },
    { "fileName": "BebestPM-linux.tar.gz", "sha256": "$TAR_SHA", "size": $TAR_SIZE }
  ]
}
EOF

echo "Built Linux Bebest PM v$VERSION ($DEB_PATH)"
