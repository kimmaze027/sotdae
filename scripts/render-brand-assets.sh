#!/usr/bin/env bash
# Render every raster brand asset from assets/logo.svg and assets/favicon.svg.
# Requires rsvg-convert (librsvg) and magick (ImageMagick 7).
# Re-run after editing either SVG and commit the outputs.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
logo="$root/assets/logo.svg"
favicon="$root/assets/favicon.svg"
app="$root/apps/mobile/assets"
background="#1F2A44"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# logo_on <size> <logo-size> <background|none> <out>
logo_on() {
  local size="$1" logo_size="$2" bg="$3" out="$4"
  rsvg-convert -w "$logo_size" -h "$logo_size" "$logo" -o "$tmp/logo.png"
  magick -size "${size}x${size}" "xc:$bg" "$tmp/logo.png" -gravity center -composite \
    -depth 8 -strip "$out"
}

# Repository-level favicon set.
for s in 16 32 48; do
  rsvg-convert -w "$s" -h "$s" "$favicon" -o "$tmp/favicon-$s.png"
done
magick "$tmp/favicon-16.png" "$tmp/favicon-32.png" "$tmp/favicon-48.png" "$root/assets/favicon.ico"
logo_on 180 150 "$background" "$tmp/touch.png"
magick "$tmp/touch.png" -alpha off -depth 8 "PNG24:$root/assets/apple-touch-icon.png"

mkdir -p "$app"

# iOS / default app icon: opaque, 1024x1024.
logo_on 1024 860 "$background" "$tmp/icon.png"
magick "$tmp/icon.png" -alpha off -depth 8 "PNG24:$app/icon.png"

# Android adaptive icon: the foreground keeps the mark inside the 66% safe zone.
logo_on 512 330 none "PNG32:$app/android-icon-foreground.png"
magick -size 512x512 "xc:$background" -depth 8 -strip "PNG24:$app/android-icon-background.png"
logo_on 432 280 none "$tmp/mono.png"
magick "$tmp/mono.png" -fill white -colorize 100 -depth 8 -strip "PNG32:$app/android-icon-monochrome.png"

# Splash image: transparent mark, shown on the brand background color.
logo_on 1024 1024 none "PNG32:$app/splash-icon.png"

# Web favicon for the Expo web target.
rsvg-convert -w 48 -h 48 "$favicon" -o "$app/favicon.png"

echo "Rendered brand assets into assets/ and apps/mobile/assets/."
