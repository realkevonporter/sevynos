# SevynOS v2 — Fabric (React Native 0.88.1 renderer) Linux host build.
#
# Builds the cross-platform Fabric renderer core + components from the
# vendored react-native 0.88.1 package (v2/rn/vendor/react-native-0.88)
# as static archives, for linking into the RN host in B1. W1's gate is
# that the lib BUILDS in CI; nothing here is linked into sevyn-rn-host
# yet (B1), and no app runs against it yet.
#
# This is a Linux host build, not the Android build:
# - The `ANDROID` variable is deliberately NOT set, so every
#   `react_native_android_selector` in the vendored CMakeLists picks its
#   `platform/cxx/` sources, and every `#ifdef ANDROID` / `#ifdef
#   __ANDROID__` block (android/log.h, fbjni, JNI) is compiled out.
# - The Android-only components are EXCLUDED: rrc_progressbar and
#   rrc_switch glob `android/` / `androidswitch/` sources unconditionally
#   (ProgressBarAndroid / AndroidSwitch measurements managers, JNI) and
#   have no cxx fallback. They are Android-specific components; the
#   cross-platform Switch/ProgressBar surface comes from codegen rncore
#   in B1, not from these targets. rrc_textinput is built here WITHOUT
#   its `platform/android/` sources (same reason — they override
#   base-class virtuals that only exist under ANDROID and call
#   Android-only helpers); only the platform-independent sources
#   compile, so the AndroidTextInput component itself is absent on the
#   host — W6 provides the SevynOS host text-input component instead
#   (sevyn-text-input.{h,cc}, registered in sevyn-fabric.cc).
# - The Android-only link deps are empty INTERFACE stubs
#   (log, fbjni, mapbufferjni, reactnativejni): a static archive
#   carries undefined symbols, so the gate is that every target
#   COMPILES. fbjni / mapbufferjni / reactnativejni are JNI bridges
#   with no host equivalent — the cxx sources never call them.
# - react_codegen_rncore is REAL here, not a stub: the generated
#   FBReactNativeSpec sources (EventEmitters / Props / ShadowNodes /
#   States / ComponentDescriptors) from the npm react-native 0.88.1
#   tarball — the codeload tree ships the JS specs, not the generated
#   C++, so build-fabric.sh fetches the published npm tarball (the
#   canonical generated output for this exact version, sha256-pinned)
#   and extracts FBReactNativeSpec into ${CODEGEN_DIR}. The codegen
#   headers are on the include path for every target in this build.
# - `yoga` is an INTERFACE target carrying the Yoga include dir; the
#   objects come from the `yogacore` STATIC target (vendored Yoga from
#   the 0.88.1 package). SevynOS's reconciler keeps its own Yoga
#   @41118bd pin (build-deps.sh); unifying the two Yogas is a B1
#   link-time question (duplicate-symbol / ODR hazard), NOT done here.
# - `jsi` is built STATIC here (the vendored ReactCommon/jsi target is
#   SHARED, for the Android .so). Same sources, same flags.
# - folly is built as an OBJECT target here, NOT via the vendored
#   third-party CMakeLists: that file hardcodes -DFOLLY_USE_LIBCPP=1
#   (Android NDK libc++) which is wrong under libstdc++. The source
#   list below must match
#   ReactAndroid/src/main/jni/third-party/folly/CMakeLists.txt at this
#   pin; build-fabric.sh verifies the match and fails loudly on drift.
# - glog is built via UPSTREAM glog CMake (add_subdirectory on the
#   extracted glog-0.3.5 source), NOT the vendored third-party
#   CMakeLists: the vendored one needs a pre-generated `exported/`
#   header dir + an Android config.h (SIZEOF_VOID_P 4 — wrong on a
#   64-bit host). Upstream CMake generates both correctly for Linux.
#   glog is built WITHOUT gflags, as RN does (WITH_GFLAGS=OFF).
#
# add_subdirectory order matters: the vendored CMakeLists call
# target_link_libraries at configure time, so every target must be
# defined before anything links it. The order below is the topological
# order of the link closure (computed from the vendored CMakeLists).
#
# Usage (via v2/rn/host/build-fabric.sh, not directly):
#   cmake -S v2/rn/host/fabric -B <build-dir>
#     -DREACT_NATIVE_DIR=v2/rn/vendor/react-native-0.88
#     -DTHIRD_PARTY_DIR=<prepared third-party dir>
#     -DCODEGEN_DIR=<extracted FBReactNativeSpec dir>
#     -DANDROID_ABI=x86_64
#     -DCMAKE_BUILD_TYPE=Release

cmake_minimum_required(VERSION 3.21)
project(sevyn-fabric CXX C ASM)

set(REACT_NATIVE_DIR "" CACHE PATH "Vendored react-native package dir")
set(THIRD_PARTY_DIR "" CACHE PATH "Prepared third-party sources dir")
set(CODEGEN_DIR "" CACHE PATH "Extracted FBReactNativeSpec dir (npm tarball)")
set(MAPLIBRE_DIR "" CACHE PATH "Fetched MapLibre Native SDK dir (Sevyn Maps S1/S2)")
set(ANDROID_ABI "x86_64" CACHE STRING "Host ABI for the boost asm sources")
if(REACT_NATIVE_DIR STREQUAL "" OR THIRD_PARTY_DIR STREQUAL "" OR CODEGEN_DIR STREQUAL "" OR MAPLIBRE_DIR STREQUAL "")
  message(FATAL_ERROR "REACT_NATIVE_DIR, THIRD_PARTY_DIR, CODEGEN_DIR and MAPLIBRE_DIR are required")
endif()
set(REACT_COMMON_DIR ${REACT_NATIVE_DIR}/ReactCommon)
set(REACT_ANDROID_DIR ${REACT_NATIVE_DIR}/ReactAndroid)

# The platform selector: some vendored CMakeLists (jserrorhandler,
# react/utils) call react_native_android_selector without including it —
# on Android the parent build includes it first. Define it here so
# every subdirectory sees it.
include(${REACT_COMMON_DIR}/cmake-utils/internal/react-native-platform-selector.cmake)

set(CMAKE_BUILD_TYPE Release)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# --- Android-only link deps: empty INTERFACE stubs -------------------------
# See the header comment: these names must exist for CMake to configure,
# but no compiled source in this closure calls them on the cxx path.
foreach(stub log fbjni mapbufferjni reactnativejni)
  add_library(${stub} INTERFACE)
endforeach()
# `yoga` carries the Yoga include dir; the objects come from yogacore.
add_library(yoga INTERFACE)
target_include_directories(yoga INTERFACE ${REACT_COMMON_DIR}/yoga)

# The generated FBReactNativeSpec headers (from the npm tarball, see the
# header comment) are included as <react/renderer/components/
# FBReactNativeSpec/...> by rncore, modal, and other component targets.
# Directory-level so every target in this build resolves them.
include_directories(${CODEGEN_DIR})

# --- third-party ------------------------------------------------------------
# glog first: upstream CMake defines the `glog` target + generates its
# config.h / exported headers for the host. WITHOUT gflags (as RN does).
set(WITH_GFLAGS OFF CACHE BOOL "" FORCE)
set(WITH_GTEST OFF CACHE BOOL "" FORCE)
set(WITH_UNWIND OFF CACHE BOOL "" FORCE)
add_subdirectory(${THIRD_PARTY_DIR}/glog/glog-0.3.5 glog)
# Narrow glog's PUBLIC includes: upstream exposes its whole src/ dir,
# which holds glog's PRIVATE demangle.h; folly's
# __has_include(<demangle.h>) then finds that header instead of the
# system one, and folly's Demangle.cpp fails to compile (it expects
# binutils libiberty's demangle.h API: cplus_demangle_v3_callback,
# DMGL_*). Consumers only need the generated headers (glog's binary
# dir) + src/glog/. Keep src/ PRIVATE so glog's own .cc files still
# find their private headers. NOTE: with no libiberty-dev on the
# builders, folly takes its cxxabi-only demangle path; if libiberty-dev
# is ever installed on a builder, folly switches to the libiberty path
# and B1's host link gains a -liberty need — keep the builder image
# free of it, or pin the path explicitly then.
set_target_properties(glog PROPERTIES INTERFACE_INCLUDE_DIRECTORIES
  "$<BUILD_INTERFACE:${CMAKE_CURRENT_BINARY_DIR}/glog>;$<INSTALL_INTERFACE:include>")
target_include_directories(glog PRIVATE
  ${THIRD_PARTY_DIR}/glog/glog-0.3.5/src)
# The generated logging.h includes <glog/log_severity.h>, the one plain
# header in src/glog/ (the other four are generated into the binary
# dir). Stage it next to the generated headers so the include resolves
# from the binary dir, not from src/ (which would re-expose demangle.h).
file(COPY ${THIRD_PARTY_DIR}/glog/glog-0.3.5/src/glog/log_severity.h
     DESTINATION ${CMAKE_CURRENT_BINARY_DIR}/glog/glog)

add_subdirectory(${THIRD_PARTY_DIR}/double-conversion double-conversion)
add_subdirectory(${THIRD_PARTY_DIR}/fmt fmt)
add_subdirectory(${THIRD_PARTY_DIR}/fast_float fast_float)
add_subdirectory(${THIRD_PARTY_DIR}/boost boost)

# folly_runtime: OBJECT target with Linux flags. Source list copied from
# ReactAndroid/src/main/jni/third-party/folly/CMakeLists.txt (pin
# folly 2024.11.18.00); build-fabric.sh verifies the match on drift.
set(folly_runtime_SRC
  folly/Conv.cpp
  folly/Demangle.cpp
  folly/FileUtil.cpp
  folly/Format.cpp
  folly/ScopeGuard.cpp
  folly/SharedMutex.cpp
  folly/String.cpp
  folly/Unicode.cpp
  folly/concurrency/CacheLocality.cpp
  folly/container/detail/F14Table.cpp
  folly/detail/FileUtilDetail.cpp
  folly/detail/Futex.cpp
  folly/detail/SplitStringSimd.cpp
  folly/detail/UniqueInstance.cpp
  folly/hash/SpookyHashV2.cpp
  folly/json/dynamic.cpp
  folly/json/json_pointer.cpp
  folly/json/json.cpp
  folly/lang/CString.cpp
  folly/lang/Exception.cpp
  folly/lang/SafeAssert.cpp
  folly/lang/ToAscii.cpp
  folly/memory/detail/MallocImpl.cpp
  folly/net/NetOps.cpp
  folly/portability/SysUio.cpp
  folly/synchronization/SanitizeThread.cpp
  folly/synchronization/ParkingLot.cpp
  folly/system/AtFork.cpp
  folly/system/ThreadId.cpp
)
# The vendored flags, minus -DFOLLY_USE_LIBCPP=1 (NDK libc++ only).
# FOLLY_MOBILE=1 is kept: it is what RN ships on every platform.
set(folly_FLAGS
  -DFOLLY_NO_CONFIG=1
  -DFOLLY_HAVE_CLOCK_GETTIME=1
  -DFOLLY_CFG_NO_COROUTINES=1
  -DFOLLY_MOBILE=1
  -DFOLLY_HAVE_RECVMMSG=1
  -DFOLLY_HAVE_PTHREAD=1
  -DFOLLY_HAVE_XSI_STRERROR_R=1)
# GCC 13 vs folly 2024.11.18.00: F14MapFallback.h memcpy's std iterators,
# which GCC 13 flags -Wclass-memaccess (false positive in practice — the
# iterators are trivially copyable in libstdc++; folly upstream fixed it
# by avoiding the memcpy in later releases). -Werror reaches folly via
# fast_float's INTERFACE reactnative flags, so a PRIVATE -Wno-error on
# folly_runtime would sort BEFORE -Werror on the compile line and lose;
# this INTERFACE lib is linked LAST, so its -Wno-error sorts after.
# PUBLIC on purpose: any TU including folly's F14 headers can hit the
# same warning, and the -Wno-error must sort after each consumer's own
# -Werror the same way.
add_library(folly_linux_quirks INTERFACE)
target_compile_options(folly_linux_quirks INTERFACE -Wno-error=class-memaccess)
# Shared quirks for ReactCommon targets whose -Werror arrives via a
# link interface (so a PRIVATE -Wno-error would sort before it and
# lose): link this LAST into the affected target and its -Wno-error
# flags sort after the inherited -Werror.
add_library(react_common_linux_quirks INTERFACE)
target_compile_options(react_common_linux_quirks INTERFACE
  # NetworkIOAgent.h deliberately forward-declares Stream inside an
  # anonymous namespace (it is defined in NetworkIOAgent.cpp, same TU);
  # GCC's -Wsubobject-linkage flags the resulting internal-linkage
  # member type. Safe in practice: the type is only ever named in
  # that one TU, so the layout is consistent; Clang (RN's supported
  # compiler) has no such diagnostic.
  -Wno-error=subobject-linkage
  # CSSTokenizer.h:161 declares `float value` and passes it by
  # reference to fast_float::from_chars_advanced, which writes it —
  # but GCC cannot prove that across the library call, so
  # -Wmaybe-uninitialized fires (cascading into CSSSyntaxParser.h's
  # variant). consumeNumber is only reached when the input is a
  # number, so the value is written in practice. Any target including
  # the CSS headers can hit this; link this lib into it.
  -Wno-error=maybe-uninitialized
  # Exhaustive enum switches with a return in every case and no
  # default (RawProps::toDynamic over Mode, conversions.h over
  # PositionType/YGDisplay/LayoutDirection). Clang accepts them;
  # GCC's -Wreturn-type does not. The enums can only hold the covered
  # values, so control cannot fall off the end in practice.
  -Wno-error=return-type
  # cxxreact's legacy-architecture types are [[deprecated]] and are
  # used by their own implementation and by consumers (uimanager).
  # Defining RCT_REMOVE_LEGACY_ARCH is not an option — the closure
  # needs this code.
  -Wno-error=deprecated-declarations
  # int-vs-size_t comparisons where both sides are non-negative by
  # construction (loop counters vs .size(), offsets vs sizes).
  -Wno-error=sign-compare
  # glog's COMPILE_ASSERT macro defines a typedef
  # (INVALID_REQUESTED_LOG_SEVERITY) as a compile-time assert
  # mechanism; the typedef name is never referenced by design, and
  # GCC 13 flags it as an unused local typedef.
  -Wno-error=unused-local-typedefs)
list(TRANSFORM folly_runtime_SRC PREPEND ${THIRD_PARTY_DIR}/folly/)
add_library(folly_runtime OBJECT ${folly_runtime_SRC})
target_include_directories(folly_runtime PUBLIC ${THIRD_PARTY_DIR}/folly)
target_compile_options(folly_runtime
  PRIVATE
    -fexceptions
    -fno-omit-frame-pointer
    -frtti
    -Wno-sign-compare
    ${folly_FLAGS})
target_compile_options(folly_runtime PUBLIC ${folly_FLAGS})
target_link_libraries(folly_runtime
  PUBLIC glog double-conversion boost fmt fast_float folly_linux_quirks)

# glog_init: the vendored first-party init (logcat sink compiled out
# off Android; stderr fallback kept).
add_subdirectory(
  ${REACT_ANDROID_DIR}/src/main/jni/first-party/fbgloginit fbgloginit)

# --- jsi (STATIC; the vendored target is SHARED for the Android .so) -------
file(GLOB jsi_SRC CONFIGURE_DEPENDS ${REACT_COMMON_DIR}/jsi/jsi/*.cpp)
add_library(jsi STATIC ${jsi_SRC})
target_include_directories(jsi PUBLIC ${REACT_COMMON_DIR}/jsi)
target_link_libraries(jsi PUBLIC folly_runtime glog)
include(${REACT_COMMON_DIR}/cmake-utils/react-native-flags.cmake)
target_compile_reactnative_options(jsi PRIVATE)
target_compile_options(jsi PRIVATE -O3 -Wno-unused-lambda-capture)

# --- react_codegen_rncore (REAL): the generated FBReactNativeSpec --------
# The five generated sources from the npm 0.88.1 tarball (extracted by
# build-fabric.sh into ${CODEGEN_DIR}). Compiled as STATIC; the merge
# step in build-fabric.sh globs every .a into libfabric.a, and the
# aggregate links it below. Its link libs are set after the
# ReactCommon block, once its dependencies exist.
add_library(react_codegen_rncore STATIC
  ${CODEGEN_DIR}/react/renderer/components/FBReactNativeSpec/ComponentDescriptors.cpp
  ${CODEGEN_DIR}/react/renderer/components/FBReactNativeSpec/EventEmitters.cpp
  ${CODEGEN_DIR}/react/renderer/components/FBReactNativeSpec/FBReactNativeSpecProps.cpp
  ${CODEGEN_DIR}/react/renderer/components/FBReactNativeSpec/ShadowNodes.cpp
  ${CODEGEN_DIR}/react/renderer/components/FBReactNativeSpec/States.cpp)
target_include_directories(react_codegen_rncore PUBLIC ${CODEGEN_DIR} ${REACT_COMMON_DIR})
# FBReactNativeSpecJSI.h (a codegen header) includes
# <ReactCommon/TurboModule.h>, which lives at
# react/nativemodule/core/ReactCommon/TurboModule.h in the vendor
# tree — so that dir is part of the codegen target's public interface.
# (The TurboModule .cpp itself — react_nativemodule_core — is NOT in
# this closure; B1 must add it if the host instantiates the JSI specs.)
target_include_directories(react_codegen_rncore PUBLIC ${REACT_COMMON_DIR}/react/nativemodule/core)
target_compile_reactnative_options(react_codegen_rncore PRIVATE)
# The directory-level host accommodations (-include cstdint,
# -Wno-unknown-pragmas, -Wno-changes-meaning) sit below this target
# — they must not move above jsi/folly, where -include cstdint would
# hit C/ASM compilations — so this target carries them as PRIVATE
# options instead. Its generated sources include EventDispatcher.h
# and BaseViewEventEmitter.h, which use the stdint types and
# `#pragma mark`.
target_compile_options(react_codegen_rncore PRIVATE
  -include cstdint -Wno-unknown-pragmas -Wno-changes-meaning)

# Host accommodation (applies to every ReactCommon target below):
# several vendored headers use stdint types without including
# <cstdint> (AnsiParser.h: uint8_t, HttpUtils.h: uint16_t, ...). The
# missing include is latent — Clang/libc++ pulls <cstdint> in
# transitively, GCC 13/libstdc++ does not. Force-include it rather
# than patching vendored headers. The header is idempotent, so this
# changes no TU that already includes it.
# Also silence -Wunknown-pragmas for the block: RN uses `#pragma
# mark` (205 sites, organizational section markers), `#pragma clang
# diagnostic` (Clang-only warning suppressions) and `#pragma region`
# (IDE folding) throughout ReactCommon. GCC ignores all three — they
# carry no GCC semantics — so the diagnostic is pure noise at 200+
# sites. `-Wno-unknown-pragmas` (not `-Wno-error=`) is used because a
# directory-level `-Wno-error=` would sort before each target's own
# `-Werror` and lose; disabling the diagnostic is order-independent.
# Same reasoning for -Wno-changes-meaning: ConcreteShadowNode.h
# (included by nearly every renderer target) deliberately aliases
# `ConcreteState` and defines a `Props(...)` factory, shadowing the
# outer template/base names by design. That is correct C++ and the
# changed meaning is the intent; the diagnostic is GCC-13-only
# (Clang has no equivalent).
# NOTE: this must precede the ReactCommon block, and must NOT move
# above jsi/folly — -include cstdint is a C++ header and the C/ASM
# compilations in this build (boost .S, glog C sources) do not have
# it. The one target defined above this line that needs these
# options, react_codegen_rncore, carries them as PRIVATE options.
add_compile_options(-include cstdint -Wno-unknown-pragmas -Wno-changes-meaning)

# --- ReactCommon, in topological (deps-first) order -------------------------
# Each add_subdirectory defines one target; the dir comments name it.
add_subdirectory(${REACT_COMMON_DIR}/react/cxxstableapi react_cxxstableapi) # react_cxxstableapi
add_subdirectory(${REACT_COMMON_DIR}/react/debug react_debug) # react_debug
add_subdirectory(${REACT_COMMON_DIR}/react/featureflags react_featureflags) # react_featureflags
# Host accommodation: ReactNativeFeatureFlags.cpp has
# `#pragma GCC diagnostic ignored "-Wglobal-constructors"`, a
# Clang-only warning name; GCC errors on the unknown option under
# -Werror=pragmas. Downgrade just that diagnostic for this target.
# (The closure's only other such pragmas, -Wsign-compare and
# -Wreturn-type-c-linkage, are valid GCC names.)
target_compile_options(react_featureflags PRIVATE -Wno-error=pragmas)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/debug react_renderer_debug) # react_renderer_debug
add_subdirectory(${REACT_COMMON_DIR}/react/utils react_utils) # react_utils
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/graphics react_renderer_graphics) # react_renderer_graphics
# Paint-time dynamic/platform colours: shadow the vendored cxx
# PlatformColorParser.h (transparent black for every platform
# colour object) with the SevynOS parser in include/, the same
# platform-layer replacement iOS/Android ship. BEFORE so it wins
# over platform/cxx in every target that includes propsConversions;
# the fabric dir itself rides along for sevyn-dynamic-color.h.
target_include_directories(react_renderer_graphics BEFORE PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}/include
  ${CMAKE_CURRENT_SOURCE_DIR})
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/mapbuffer react_renderer_mapbuffer) # react_renderer_mapbuffer
# Host accommodation: MapBuffer.cpp:188 compares `curLen + sizeof(...)`
# (size_t) against an int32_t length under -Werror=sign-compare. Both
# sides are non-negative by construction (curLen starts 0 and only
# grows; the length is clamped to the buffer bounds), so the comparison
# is safe — downgrade just this diagnostic for this target.
target_compile_options(react_renderer_mapbuffer PRIVATE -Wno-error=sign-compare)
add_subdirectory(${REACT_COMMON_DIR}/callinvoker callinvoker) # callinvoker
add_subdirectory(${REACT_COMMON_DIR}/logger logger) # logger
add_subdirectory(${REACT_COMMON_DIR}/jserrorhandler jserrorhandler) # jserrorhandler
add_subdirectory(${REACT_COMMON_DIR}/jsinspector-modern/cdp jsinspector_cdp) # jsinspector_cdp
add_subdirectory(${REACT_COMMON_DIR}/jsinspector-modern/network jsinspector_network) # jsinspector_network
# -Werror reaches this target via folly_runtime's link interface; the
# quirks lib (linked last) sorts its -Wno-error after that -Werror.
# Plain signature: the vendored CMakeLists already used it for this
# target, and CMake forbids mixing plain and keyword signatures.
target_link_libraries(jsinspector_network react_common_linux_quirks)
add_subdirectory(${REACT_COMMON_DIR}/oscompat oscompat) # oscompat
add_subdirectory(${REACT_COMMON_DIR}/react/timing react_timing) # react_timing
add_subdirectory(${REACT_COMMON_DIR}/jsinspector-modern/tracing jsinspector_tracing) # jsinspector_tracing
add_subdirectory(${REACT_COMMON_DIR}/reactperflogger reactperflogger) # reactperflogger
add_subdirectory(${REACT_COMMON_DIR}/runtimeexecutor runtimeexecutor) # runtimeexecutor
add_subdirectory(${REACT_COMMON_DIR}/jsinspector-modern jsinspector) # jsinspector
# Host accommodations: Utf8.h:37 compares an int count against a
# size_t length (both non-negative by construction — the count is
# bounded to 0..3); RuntimeTargetConsole.cpp:390 does
# `return std::move(retVal)` (missed NRVO only, not a correctness
# issue). Both are vendored code; downgrade just these diagnostics.
target_compile_options(jsinspector PRIVATE
  -Wno-error=sign-compare -Wno-error=pessimizing-move)
add_subdirectory(${REACT_COMMON_DIR}/react/performance/timeline react_performance_timeline) # react_performance_timeline
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/consistency react_renderer_consistency) # react_renderer_consistency
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/runtimescheduler react_renderer_runtimescheduler) # react_renderer_runtimescheduler
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/core react_renderer_core) # react_renderer_core
# Host accommodation: RawProps::toDynamic switches over all three
# Mode enumerators with a return in each case and no default. Clang
# accepts the exhaustive switch; GCC's -Wreturn-type does not.
# mode_ can only hold one of the three values (set by the
# constructors), so control cannot actually fall off the end.
# Downgrade just this diagnostic for this target.
target_compile_options(react_renderer_core PRIVATE -Wno-error=return-type)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/css react_renderer_css) # react_renderer_css
# Host accommodation: CSSTokenizer.h:161 declares `float value` and
# passes it by reference to fast_float::from_chars_advanced, which
# writes it — but GCC cannot prove that across the library call, so
# -Wmaybe-uninitialized fires (and cascades into CSSSyntaxParser.h's
# variant). consumeNumber is only reached when the input is a number
# (the tokenizer's state machine guards it), so the value is written
# in practice. Downgrade just this diagnostic for this target.
target_compile_options(react_renderer_css PRIVATE -Wno-error=maybe-uninitialized)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/view rrc_view) # rrc_view
# This target includes the CSS headers (CSSSyntaxParser.h via
# conversions.h) and hits the -Wmaybe-uninitialized false positive
# in CSSTokenizer.h. Plain signature: the vendored CMakeLists used it
# for this target.
target_link_libraries(rrc_view react_common_linux_quirks)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/legacyviewmanagerinterop rrc_legacyviewmanagerinterop) # rrc_legacyviewmanagerinterop
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/componentregistry react_renderer_componentregistry) # react_renderer_componentregistry
add_subdirectory(${REACT_COMMON_DIR}/cxxreact react_cxxreact) # react_cxxreact
# Host accommodation: cxxreact still implements the legacy architecture,
# whose types carry [[deprecated("...removed along with the legacy
# architecture.")]]; the implementation itself uses those types, so
# -Wdeprecated-declarations fires on every use. Downgrade just that
# diagnostic for this target (defining RCT_REMOVE_LEGACY_ARCH is not
# an option — the closure needs this code). JSBigString.cpp:73 also
# compares an off_t page offset against a size_t size (both
# non-negative by construction — the CHECK itself asserts sanity).
target_compile_options(react_cxxreact PRIVATE
  -Wno-error=deprecated-declarations -Wno-error=sign-compare)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/bridging react_renderer_bridging) # react_renderer_bridging
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/root rrc_root) # rrc_root
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/attributedstring react_renderer_attributedstring) # react_renderer_attributedstring
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/telemetry react_renderer_telemetry) # react_renderer_telemetry
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/scrollview rrc_scrollview) # rrc_scrollview
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/mounting react_renderer_mounting) # react_renderer_mounting
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/textlayoutmanager react_renderer_textlayoutmanager) # react_renderer_textlayoutmanager
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/text rrc_text) # rrc_text
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/dom react_renderer_dom) # react_renderer_dom
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/leakchecker react_renderer_leakchecker) # react_renderer_leakchecker
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/uimanager/consistency react_renderer_uimanager_consistency) # react_renderer_uimanager_consistency
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/uimanager react_renderer_uimanager) # react_renderer_uimanager
# Links the shared quirks lib (last): deprecated legacy-arch uses,
# sign-compare, and glog's COMPILE_ASSERT typedef. Plain signature:
# the vendored CMakeLists used it for this target.
target_link_libraries(react_renderer_uimanager react_common_linux_quirks)
add_subdirectory(${REACT_COMMON_DIR}/react/performance/cdpmetrics react_performance_cdpmetrics) # react_performance_cdpmetrics
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/animationbackend react_renderer_animationbackend) # react_renderer_animationbackend
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/observers/events react_renderer_observers_events) # react_renderer_observers_events
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/viewtransition react_renderer_viewtransition) # react_renderer_viewtransition
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/scheduler react_renderer_scheduler) # react_renderer_scheduler
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/imagemanager react_renderer_imagemanager) # react_renderer_imagemanager
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/animated react_renderer_animated) # react_renderer_animated
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/animations react_renderer_animations) # react_renderer_animations
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/element react_renderer_element) # react_renderer_element
add_subdirectory(${REACT_COMMON_DIR}/react/bridging react_bridging) # react_bridging
# W5: react_nativemodule_core — the TurboModule base (TurboModule.cpp
# + TurboModuleWithJSIBindings.cpp). The fabric CMakeLists anticipated
# this ("B1 must add it if the host instantiates the JSI specs"): W5
# instantiates Meta's real AnimatedModule, so the base must be in the
# closure. OBJECT target (vendored CMakeLists); its objects join the
# `fabric` aggregate below. Placed after react_bridging (a link dep)
# and after the other ReactCommon targets it links.
add_subdirectory(${REACT_COMMON_DIR}/react/nativemodule/core react_nativemodule_core) # react_nativemodule_core
# Host accommodation: the vendored TurboModuleBinding.cpp uses the
# deprecated TurboModuleProviderFunctionType (TurboModule.h:151) in its
# own implementation, so -Wdeprecated-declarations fires on every use.
# Downgrade just that diagnostic for this target. -Werror is the
# target's own option (vendored target_compile_reactnative_options),
# not a link-interface flag, so a PRIVATE -Wno-error sorts after it
# and wins — the same shape as react_cxxreact above.
target_compile_options(react_nativemodule_core PRIVATE
  -Wno-error=deprecated-declarations)
# Fix 2: react_nativemodule_dom — Meta's real NativeDOM TurboModule.
# The new event pipeline's responder negotiation walks the tap
# target's ancestors through NativeDOM.getParentNode; without this
# target the host cannot instantiate the module and a Pressable
# tapped on a child View never fires onPress. OBJECT target
# (vendored CMakeLists); its objects join the `fabric` aggregate
# below. Placed after react_nativemodule_core (its sibling) — all
# its link deps (react_cxxstableapi, rrc_root, react_codegen_rncore,
# react_cxxreact, react_renderer_bridging, react_renderer_dom,
# react_renderer_uimanager) already exist by here.
add_subdirectory(${REACT_COMMON_DIR}/react/nativemodule/dom react_nativemodule_dom) # react_nativemodule_dom
# Host accommodation: react/bridging/Convert.h:57 does
# `return std::move(value)` in a conversion operator (missed NRVO
# only, not a correctness issue). The header is instantiated by this
# target's NativeDOM.cpp (via FBReactNativeSpecJSI.h); downgrade just
# that diagnostic here — the same shape as rrc_native below.
target_compile_options(react_nativemodule_dom PRIVATE
  -Wno-error=pessimizing-move)
# NativeIdleCallbacks / NativeMicrotasks — Meta's real TurboModules
# for requestIdleCallback (RuntimeScheduler idle queue) and
# queueMicrotask (Hermes job queue). OBJECT targets (vendored
# CMakeLists); their objects join the `fabric` aggregate below.
# Placed after react_nativemodule_dom — all their link deps
# (react_codegen_rncore, react_cxxreact, react_cxxstableapi,
# react_renderer_runtimescheduler) already exist by here.
add_subdirectory(${REACT_COMMON_DIR}/react/nativemodule/idlecallbacks react_nativemodule_idlecallbacks) # react_nativemodule_idlecallbacks
add_subdirectory(${REACT_COMMON_DIR}/react/nativemodule/microtasks react_nativemodule_microtasks) # react_nativemodule_microtasks
# Host accommodation: react/bridging/Convert.h:57 pessimizing-move,
# instantiated by NativeIdleCallbacks.cpp via FBReactNativeSpecJSI.h
# — same downgrade as react_nativemodule_dom above.
target_compile_options(react_nativemodule_idlecallbacks PRIVATE
  -Wno-error=pessimizing-move)
target_compile_options(react_nativemodule_microtasks PRIVATE
  -Wno-error=pessimizing-move)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/observers/intersection react_renderer_observers_intersection) # react_renderer_observers_intersection
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/observers/mutation react_renderer_observers_mutation) # react_renderer_observers_mutation
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/observers/resize react_renderer_observers_resize) # react_renderer_observers_resize
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/image rrc_image) # rrc_image
# rrc_textinput is defined here, NOT via the vendored CMakeLists: that
# file globs platform/android/.../*.cpp unconditionally (Android-only
# sources — they override base-class virtuals that only exist under
# ANDROID and call Android-only helpers like toAndroidRepr). The host
# build compiles only the platform-independent sources; the
# AndroidTextInput component itself is absent on the host — W6
# provides the SevynOS host text-input component instead
# (sevyn-text-input.{h,cc}, registered in sevyn-fabric.cc). The only
# references to it elsewhere are a comment
# (BaseParagraphProps.cpp) and a component-name string (DOM.cpp), so
# nothing else breaks.
file(GLOB rrc_textinput_SRC CONFIGURE_DEPENDS ${REACT_COMMON_DIR}/react/renderer/components/textinput/*.cpp)
add_library(rrc_textinput OBJECT ${rrc_textinput_SRC})
target_include_directories(rrc_textinput PUBLIC ${REACT_COMMON_DIR}/react/renderer/components/textinput ${REACT_COMMON_DIR})
target_link_libraries(rrc_textinput
        glog
        folly_runtime
        glog_init
        jsi
        react_debug
        react_renderer_attributedstring
        react_renderer_componentregistry
        react_renderer_core
        react_renderer_debug
        react_renderer_graphics
        react_renderer_imagemanager
        react_renderer_mapbuffer
        react_renderer_mounting
        react_renderer_textlayoutmanager
        react_renderer_uimanager
        react_utils
        rrc_image
        rrc_text
        rrc_view
        yoga
)
target_compile_reactnative_options(rrc_textinput PRIVATE)
target_compile_options(rrc_textinput PRIVATE -Wpedantic)
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/modal rrc_modal) # rrc_modal
# Native Modal: drop the vendored platform/cxx ModalHostViewUtils
# (ModalHostViewScreenSize() returns {0,0} — the collapsed-modal
# root cause); sevyn-modal.cc provides the real surface size.
get_target_property(rrc_modal_SOURCES rrc_modal SOURCES)
list(FILTER rrc_modal_SOURCES EXCLUDE REGEX "ModalHostViewUtils\\.cpp$")
set_target_properties(rrc_modal PROPERTIES SOURCES "${rrc_modal_SOURCES}")
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/safeareaview rrc_safeareaview) # rrc_safeareaview
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/components/unimplementedview rrc_unimplementedview) # rrc_unimplementedview
add_subdirectory(${REACT_COMMON_DIR}/react/renderer/componentregistry/native rrc_native) # rrc_native
# Host accommodation: react/bridging/Convert.h:57 does
# `return std::move(value)` in a conversion operator (missed NRVO
# only, not a correctness issue). The header is instantiated by this
# target's NativeComponentRegistryBinding.cpp; downgrade just that
# diagnostic here. (Other includers of the header hit the same
# branch only if they convert to jsi::Value — add the same flag to
# them if they appear.)
target_compile_options(rrc_native PRIVATE -Wno-error=pessimizing-move)
add_subdirectory(${REACT_COMMON_DIR}/yoga yogacore) # yogacore

# react_codegen_rncore's link libs, set now that its dependencies exist.
target_link_libraries(react_codegen_rncore PUBLIC
  jsi react_renderer_core react_renderer_componentregistry rrc_view react_debug folly_runtime)

# --- aggregate: one archive from every OBJECT target ------------------------
# STATIC targets (yogacore, rrc_scrollview, scheduler, animations, ...)
# produce their own .a files; build-fabric.sh merges those objects into
# this archive with `ar`, so the deliverable is a single libfabric.a.
# The PUBLIC link interface is the complete set a B1 consumer needs.
add_library(fabric STATIC
  $<TARGET_OBJECTS:logger>
  $<TARGET_OBJECTS:react_debug>
  $<TARGET_OBJECTS:react_featureflags>
  $<TARGET_OBJECTS:react_renderer_debug>
  $<TARGET_OBJECTS:react_utils>
  $<TARGET_OBJECTS:react_renderer_graphics>
  $<TARGET_OBJECTS:react_renderer_mapbuffer>
  $<TARGET_OBJECTS:jserrorhandler>
  $<TARGET_OBJECTS:jsinspector_cdp>
  $<TARGET_OBJECTS:jsinspector_network>
  $<TARGET_OBJECTS:oscompat>
  $<TARGET_OBJECTS:jsinspector_tracing>
  $<TARGET_OBJECTS:reactperflogger>
  $<TARGET_OBJECTS:runtimeexecutor>
  $<TARGET_OBJECTS:jsinspector>
  $<TARGET_OBJECTS:react_performance_timeline>
  $<TARGET_OBJECTS:react_renderer_consistency>
  $<TARGET_OBJECTS:react_renderer_core>
  $<TARGET_OBJECTS:rrc_view>
  $<TARGET_OBJECTS:rrc_legacyviewmanagerinterop>
  $<TARGET_OBJECTS:react_renderer_componentregistry>
  $<TARGET_OBJECTS:react_cxxreact>
  $<TARGET_OBJECTS:rrc_root>
  $<TARGET_OBJECTS:react_renderer_attributedstring>
  $<TARGET_OBJECTS:react_renderer_telemetry>
  $<TARGET_OBJECTS:react_renderer_mounting>
  $<TARGET_OBJECTS:react_renderer_textlayoutmanager>
  $<TARGET_OBJECTS:rrc_text>
  $<TARGET_OBJECTS:react_renderer_dom>
  $<TARGET_OBJECTS:react_renderer_uimanager_consistency>
  $<TARGET_OBJECTS:react_renderer_uimanager>
  $<TARGET_OBJECTS:react_performance_cdpmetrics>
  $<TARGET_OBJECTS:react_renderer_animationbackend>
  $<TARGET_OBJECTS:react_renderer_observers_events>
  $<TARGET_OBJECTS:react_renderer_imagemanager>
  $<TARGET_OBJECTS:react_renderer_animated>
  $<TARGET_OBJECTS:react_renderer_element>
  $<TARGET_OBJECTS:react_bridging>
  $<TARGET_OBJECTS:react_nativemodule_core>
  $<TARGET_OBJECTS:react_nativemodule_dom>
  $<TARGET_OBJECTS:react_nativemodule_idlecallbacks>
  $<TARGET_OBJECTS:react_nativemodule_microtasks>
  $<TARGET_OBJECTS:react_renderer_observers_intersection>
  $<TARGET_OBJECTS:react_renderer_observers_mutation>
  $<TARGET_OBJECTS:react_renderer_observers_resize>
  $<TARGET_OBJECTS:rrc_image>
  $<TARGET_OBJECTS:rrc_textinput>
  $<TARGET_OBJECTS:rrc_native>
  $<TARGET_OBJECTS:folly_runtime>
  $<TARGET_OBJECTS:glog_init>
)
target_link_libraries(fabric PUBLIC
  jsi
  yogacore
  react_codegen_rncore
  react_renderer_runtimescheduler
  rrc_scrollview
  react_renderer_leakchecker
  react_renderer_viewtransition
  react_renderer_scheduler
  react_renderer_animations
  rrc_modal
  rrc_safeareaview
  rrc_unimplementedview
  glog
  double-conversion
  fmt
  boost
  fast_float
)

# B1d: the SevynOS ImageManager decodes PNG through libpng (the
# painter's existing decoder, shared via image-decode.h) — the builder
# needs the headers; the final host link resolves -lpng via
# build-host.sh's pkg-config line. JPEG is the vendored stb_image (no
# system lib). Fail at configure time, not 40 minutes into the build,
# when the headers are missing.
find_package(PNG REQUIRED)

# B2: the remote image fetch (sevyn-http-fetch.cc) speaks HTTPS
# through OpenSSL — same verified transport model as `sevyn net
# fetch` (explicit CA bundle + SSL_set1_host, fail-closed). The
# builder needs the headers; the final host link resolves -lssl
# -lcrypto via build-host.sh. Fail at configure time when the
# headers are missing.
find_package(OpenSSL REQUIRED)

# --- SevynOS platform layer (B1b/B1c/B1d/B1e/B2) -------------------------------
# The Fabric bootstrap + SchedulerDelegate + TextLayoutManager +
# EventBeat (B1b) + the mount application (B1c: ShadowViewMutation →
# DrawOps) + the ImageManager (B1d: PNG + JPEG decoding for <Image>;
# M2: + WebP via vendored webpdec.h — still images plus the first
# frame of an animated WebP)
# + the frame clock (B1e: AnimationChoreographer driven from
# the present path, v2/rn/host/fabric/sevyn-*.cc) + the remote image
# fetch (B2: HTTPS GET for <Image source={{uri: 'https://...'}}>,
# sevyn-http-fetch.cc). A STATIC target so its objects land in a
# libsevyn_fabric.a, which build-fabric.sh's glob merges into
# libfabric.a alongside the `fabric` target's archive.
# It links `fabric` (inheriting all Fabric include dirs + C++20) and
# the host dir (for painter.h / common.h — the TextLayoutManager
# re-expresses the painter's FreeType measurement, and the delegate
# logs through logLine). build-fabric.sh builds this target alongside
# `fabric`, so its libsevyn_fabric.a is picked up by the merge glob
# and lands in libfabric.a. The host itself never includes a Fabric
# header: sevyn-rn-host.cc includes only the pimpl sevyn-fabric.h
# (no Fabric includes, no C++20), so build-host.sh stays C++17.
add_library(sevyn_fabric STATIC
  sevyn-fabric.cc
  sevyn-scheduler-delegate.cc
  sevyn-text-layout-manager.cc
  sevyn-text-input.cc
  sevyn-event-beat.cc
  sevyn-frame-clock.cc
  sevyn-mount.cc
  sevyn-modal.cc
  sevyn-image-manager.cc
  ../third_party/webpdec-impl.cc
  sevyn-http-fetch.cc
  sevyn-map-backend.cc
  sevyn-blur-view.cc
  sevyn-controls.cc
  sevyn-view-props.cc
  sevyn-game-view.cc
  sevyn-map-view.cc
  sevyn-web-view.cc
)
target_link_libraries(sevyn_fabric PUBLIC fabric PRIVATE PNG::PNG OpenSSL::SSL OpenSSL::Crypto)
target_include_directories(sevyn_fabric PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/..)
# Sevyn Maps S2: the map backend (sevyn-map-backend.cc) compiles
# against the fetched MapLibre SDK headers. The public headers reach
# deep into the vendored tree (mapbox/std, variant, geometry,
# rapidjson, ...), so the include set is the mbgl-core target's own
# compile include set — the same list quality.yml's MapLibre tests
# use; keep the two in sync if the SDK's vendor layout changes. The
# core archive itself is built externally by build-fabric.sh and
# merged into libfabric.a there (S1); this target only needs the
# headers. Since S3 the Fabric MapView sessions (sevyn-map-view.cc)
# reference the backend, so the host link pulls the MapLibre core
# in wholesale (the S1 whole-archive member) — the documented
# binary growth.
foreach(maplibre_inc
    include platform/default/include platform/linux/include src
    vendor/freetype/include vendor/harfbuzz/src vendor/kdbush.hpp/include
    vendor/maplibre-native-base/deps/shelf-pack-cpp/include
    vendor/maplibre-native-base/deps/geojson-vt-cpp/include
    vendor/maplibre-native-base/deps/cheap-ruler-cpp/include
    vendor/boost/include vendor/earcut.hpp/include vendor/eternal/include
    vendor/parsedate vendor/PMTiles/cpp vendor/polylabel/include
    vendor/protozero/include vendor/supercluster/include vendor/unique_resource
    vendor/vector-tile/include vendor/wagyu/include
    vendor/maplibre-tile-spec/cpp/include
    vendor/maplibre-tile-spec/cpp/vendor/fastpfor vendor/csscolorparser
    vendor/maplibre-native-base/include
    vendor/maplibre-native-base/deps/geojson.hpp/include
    vendor/maplibre-native-base/deps/geometry.hpp/include
    vendor/maplibre-native-base/deps/jni.hpp/include
    vendor/maplibre-native-base/deps/pixelmatch-cpp/include
    vendor/maplibre-native-base/deps/variant/include
    vendor/expected-lite/include vendor/rapidjson/include
    vendor/unordered_dense/include vendor/nunicode/include
    vendor/sqlite/include)
  target_include_directories(sevyn_fabric PRIVATE ${MAPLIBRE_DIR}/${maplibre_inc})
endforeach()
# SEVYN_HAVE_WEBP=1: image-decode.h decodes WebP; the implementation TU
# (webpdec-impl.cc, above) is compiled into this target, so the host
# resolves its WebP calls from libfabric.a. The inline image builds
# never define it and never compile the TU, so they build without WebP.
target_compile_definitions(sevyn_fabric PRIVATE SEVYN_HAVE_WEBP=1)
target_compile_reactnative_options(sevyn_fabric PRIVATE)
