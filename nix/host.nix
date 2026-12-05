# wpe-node-host, the shared WPE WebKit UI process. `sanitize = true` builds it with AddressSanitizer and
# UndefinedBehaviorSanitizer for the tests.
{
  lib,
  stdenv,
  meson,
  ninja,
  pkg-config,
  nodejs,
  glib,
  json-glib,
  wpewebkit,
  sanitize ? false,
}:

stdenv.mkDerivation {
  pname = "wpe-node-host" + lib.optionalString sanitize "-sanitized";
  version = "0.1.0";
  src = ../host;

  nativeBuildInputs = [ meson ninja pkg-config ];
  buildInputs = [ glib json-glib wpewebkit ];
  nativeCheckInputs = [ nodejs ];

  mesonFlags = lib.optionals sanitize [ "-Db_sanitize=address,undefined" "-Db_lundef=false" ];

  # The protocol test runs the daemon with WPE's headless backend; WebKit's own processes need a writable home.
  doCheck = true;
  preCheck = ''
    export HOME=$TMPDIR
  '' + lib.optionalString sanitize ''
    export ASAN_OPTIONS=detect_leaks=0:abort_on_error=1
    export UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1
  '';

  meta = {
    description = "WPE-Node's host daemon: one WPE WebKit UI process for every running app";
    license = lib.licenses.mit;
    mainProgram = "wpe-node-host";
    platforms = lib.platforms.linux;
  };
}
