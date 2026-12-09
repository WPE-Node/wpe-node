# GStreamer for WPE WebKit's media, kept lean: the core, gst-plugins-base and gst-plugins-good (playback, demuxers,
# audio and video output), and gst-libav for codecs. WebKit links gst-plugins-bad's mpegts library for video, so that
# package is built with its libraries only and every plugin feature off: its full build carries libcamera, AJA, RIST
# and much more into the closure.
{ gst_all_1, orc }:

let
  libs-bad = gst_all_1.gst-plugins-bad.overrideAttrs (old: {
    pname = "gst-plugins-bad-libs";
    buildInputs = [ gst_all_1.gst-plugins-base orc ];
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
  inherit libs-bad;
  build = [ gst_all_1.gstreamer gst_all_1.gst-plugins-base libs-bad ];
  plugins = [ gst_all_1.gst-plugins-base gst_all_1.gst-plugins-good gst_all_1.gst-libav ];
}
