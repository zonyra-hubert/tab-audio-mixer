#!/bin/sh
# Builds build/tab-audio-mixer_VERSION_ARCH.deb. Run through `make deb`, which compiles first.
set -eu
cd "$(dirname "$0")"
id=io.github.zonyra_hubert.TabAudioMixer
version=$(sed -n 's/^VERSION = "\(.*\)"/\1/p' tab_audio_mixer/__init__.py)
arch=$(dpkg --print-architecture)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
chmod 755 "$root"

install -Dsm755 build/tab-audio-mixer-engine "$root/usr/libexec/tab-audio-mixer/tab-audio-mixer-engine"
install -Dm644 -t "$root/usr/share/tab-audio-mixer/tab_audio_mixer" tab_audio_mixer/*.py
install -Dm644 -t "$root/usr/share/applications" "data/$id.desktop"
install -Dm644 -t "$root/usr/share/icons/hicolor/scalable/apps" "data/icons/hicolor/scalable/apps/$id.svg"
for size in 16 32 48; do
	install -Dm644 "../public/icons/$size.png" "$root/usr/share/icons/hicolor/${size}x$size/apps/$id.png"
done
install -d "$root/usr/bin" "$root/DEBIAN"
cat > "$root/usr/bin/tab-audio-mixer" <<'EOF'
#!/bin/sh
PYTHONPATH=/usr/share/tab-audio-mixer PYTHONDONTWRITEBYTECODE=1 exec /usr/bin/python3 -m tab_audio_mixer "$@"
EOF
chmod 755 "$root/usr/bin/tab-audio-mixer"

cat > "$root/DEBIAN/control" <<EOF
Package: tab-audio-mixer
Version: $version
Architecture: $arch
Maintainer: zonyra-hubert <zonyra-hubert@users.noreply.github.com>
Section: sound
Priority: optional
Installed-Size: $(du -sk "$root/usr" | cut -f1)
Depends: libc6, libpipewire-0.3-0t64 (>= 1.6), pipewire, wireplumber (>= 0.5), python3 (>= 3.12), python3-gi, gir1.2-gtk-4.0, gir1.2-adw-1 (>= 1.5)
Description: Volume, EQ and output devices for every app
 Gives each app that plays sound its own volume, EQ and night mode, plays it
 on one or more devices, and lowers other apps while someone speaks in a call.
EOF
dpkg-deb --root-owner-group --build "$root" "build/tab-audio-mixer_${version}_$arch.deb"
