# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# GStreamer for WPE WebKit's media, kept lean: the core, gst-plugins-base and gst-plugins-good (playback, demuxers,
# audio and video output), and gst-libav for codecs. WebKit links gst-plugins-bad's mpegts library for video, so that
# package is built with its libraries only and every plugin feature off: its full build carries libcamera, AJA, RIST
# and much more into the closure. GStreamer's own package keeps its plugin documentation helper, a Python script, from
# naming Python's store path, which alone carried Python (137 MiB) into every app's closure; the plugins are built against that GStreamer.
{ gst_all_1, orc }:

let
  gstreamer = gst_all_1.gstreamer.overrideAttrs (old: {
    # The plugins' builds look for the script, so it stays, run through env rather than naming Python's store path.
    # A cross build does not install it.
    postFixup = (old.postFixup or "") + ''
      helper=$out/libexec/gstreamer-1.0/gst-plugins-doc-cache-generator
      if [ -e "$helper" ]; then sed -i '1s|.*|#!/usr/bin/env python3|' "$helper"; fi
    '';
  });
  base = gst_all_1.gst-plugins-base.override { inherit gstreamer; };
  good = gst_all_1.gst-plugins-good.override { inherit gstreamer; gst-plugins-base = base; };
  libav = gst_all_1.gst-libav.override { inherit gstreamer; gst-plugins-base = base; };
  libs-bad = (gst_all_1.gst-plugins-bad.override { inherit gstreamer; gst-plugins-base = base; }).overrideAttrs (old: {
    pname = "gst-plugins-bad-libs";
    buildInputs = [ base orc ];
    # Drop the package's own feature switches; turn every feature off, so meson builds the libraries alone.
    mesonFlags = builtins.filter (flag: !(builtins.match "-D[^=]+=(enabled|true)" flag != null)) (old.mesonFlags or [ ]) ++ [
      "-Dauto_features=disabled"
      "-Dgpl=disabled"
      "-Dexamples=disabled"
      "-Dtests=disabled"
      "-Ddoc=disabled"
      "-Dintrospection=disabled"
    ];
    outputs = [ "out" "dev" ];
  });
in
{
  # Every package by name, so CI can build them before WebKit (.#wpewebkit-armv7l.gstreamer.good, say).
  packages = { inherit gstreamer base good libav libs-bad; };
  build = [ gstreamer base libs-bad ];
  plugins = [ base good libav ];
}
