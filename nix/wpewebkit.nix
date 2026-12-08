# WPE WebKit, the GTK-free port of WebKit, built lean for WPE-Node's host daemon: the daemon is C on the WPE Platform API,
# so there is no GObject introspection, and pages get no media (GStreamer), speech, spellcheck, accessibility bridge or
# sandbox. The WPE Platform API draws through Wayland, straight to the screen (DRM) or offscreen (headless).
{
  lib,
  clangStdenv,
  fetchurl,
  bison,
  cmake,
  gettext,
  gperf,
  ninja,
  perl,
  pkg-config,
  python3,
  ruby,
  unifdef,
  wayland-scanner,
  glib,
  harfbuzzFull,
  libsysprof-capture,
  icu,
  libjpeg,
  libepoxy,
  libgcrypt,
  libgpg-error,
  libsoup_3,
  libtasn1,
  libxkbcommon,
  libxml2,
  libxslt,
  libpng,
  sqlite,
  libwebp,
  zlib,
  freetype,
  fontconfig,
  woff2,
  lcms2,
  hyphen,
  libinput,
  systemdLibs,
  wayland,
  wayland-protocols,
  libdrm,
  libgbm,
}:

clangStdenv.mkDerivation (finalAttrs: {
  pname = "wpewebkit";
  version = "2.54.3";

  outputs = [
    "out"
    "dev"
  ];

  src = fetchurl {
    url = "https://wpewebkit.org/releases/wpewebkit-${finalAttrs.version}.tar.xz";
    hash = "sha256-eHr9Mq4j6sBhYhRlOQ9EpGLodKnrq6C2VSHXI3+opeQ=";
  };

  # One process showing many apps' windows: an app id per toplevel, and wlr-layer-shell surfaces for desktop shells
  # (panels, docks, backgrounds). Written to be offered upstream.
  patches = [ ./patches/wpewebkit-wayland.patch ./patches/wpewebkit-drm.patch ];

  nativeBuildInputs = [
    bison
    cmake
    gettext
    gperf
    ninja
    perl
    pkg-config
    python3
    ruby
    unifdef
    wayland-scanner
    glib # for gdbus-codegen and glib-mkenums
  ];

  buildInputs = [
    harfbuzzFull
    libsysprof-capture
    icu
    libjpeg
    libepoxy
    libgcrypt
    libgpg-error
    libtasn1
    libxml2
    libxslt
    libpng
    sqlite
    libwebp
    zlib
    freetype
    fontconfig
    woff2
    lcms2
    hyphen
    libinput
    systemdLibs # libudev, for the DRM platform's input
    wayland
    wayland-protocols
    libdrm
    libgbm
  ];

  # WPE Platform's public headers include xkbcommon's, and its Wayland headers wayland-client's.
  propagatedBuildInputs = [
    glib
    libsoup_3
    libxkbcommon
    wayland
  ];

  cmakeFlags = [
    "-DPORT=WPE"
    "-DENABLE_WPE_PLATFORM=ON"
    "-DENABLE_WPE_PLATFORM_DRM=ON"
    "-DENABLE_WPE_PLATFORM_HEADLESS=ON"
    "-DENABLE_WPE_PLATFORM_WAYLAND=ON"
    "-DENABLE_WPE_LEGACY_API=OFF"
    "-DENABLE_INTROSPECTION=OFF"
    "-DENABLE_DOCUMENTATION=OFF"
    "-DENABLE_MINIBROWSER=OFF"
    "-DENABLE_WEBDRIVER=OFF"
    "-DENABLE_BUBBLEWRAP_SANDBOX=OFF"
    "-DENABLE_SPELLCHECK=OFF"
    "-DENABLE_SPEECH_SYNTHESIS=OFF"
    "-DENABLE_JOURNALD_LOG=OFF"
    "-DUSE_GSTREAMER=OFF"
    "-DUSE_ATK=OFF"
    "-DUSE_AVIF=OFF"
    "-DUSE_JPEGXL=OFF"
    "-DUSE_LIBBACKTRACE=OFF"
  ];

  postPatch = ''
    patchShebangs .
  '';

  requiredSystemFeatures = [ "big-parallel" ];

  meta = {
    description = "Web content rendering engine, WPE port, built lean for WPE-Node";
    homepage = "https://wpewebkit.org/";
    license = lib.licenses.bsd2;
    platforms = lib.platforms.linux;
  };
})
