# sevyn-webd — Sevyn Browser engine daemon (WPE WebKit 2.54).
#
# Real build (against the WPE prefix built on the KVM box):
#   make WPE_PREFIX=/usr/share/sevyn/wpe
# produces build/sevyn-webd + build/sevyn-web. The prefix must
# provide pkg-config modules wpe-webkit-2.0 / wpe-platform-2.0 /
# wpe-platform-headless-2.0 (ENABLE_WPE_PLATFORM_HEADLESS=ON,
# ENABLE_WPE_LEGACY_API=OFF in wpe-build/configure-wpe.sh).
#
# Local checks without WPE installed:
#   make test        stub-engine daemon + CLI + unit/integration tests
#   make syntax      tab_wpe.c syntax-check against stub-headers/
# The stub binary is build/sevyn-webd-test and reports
# engine:"stub-test"; it must never be packaged as sevyn-webd.

CC ?= cc
CFLAGS ?= -O2 -g
WARN = -Wall -Wextra -Wno-unused-parameter
STD = -std=c11
BUILD = build

WPE_PREFIX ?= /usr/share/sevyn/wpe
WPE_VERSION ?= 2.54.4
PKG_CONFIG ?= pkg-config
WPE_RPATH ?= $(WPE_PREFIX)/lib
WPE_PC_PATH = $(WPE_PREFIX)/lib/pkgconfig:$(WPE_PREFIX)/lib64/pkgconfig:$(WPE_PREFIX)/share/pkgconfig
# The env assignment must ride inside every $(...) expansion: a
# recipe-level PKG_CONFIG_PATH=... prefix does not reach command
# substitutions, so --cflags/--libs silently came back empty.
# The artifact .pc files hardcode prefix=/usr/share/sevyn/wpe (and
# an absolute libdir); when the prefix is extracted elsewhere the
# image builder rewrites those paths in the extracted .pc files
# (build-genesis-image.sh) — --define-variable cannot be used
# here, it would also rewrite glib/libsoup prefixes.
WPE_PKG_CONFIG = PKG_CONFIG_PATH="$(WPE_PC_PATH):$$PKG_CONFIG_PATH" $(PKG_CONFIG)

GLIB_CFLAGS := $(shell $(PKG_CONFIG) --cflags glib-2.0 gio-2.0 gobject-2.0 2>/dev/null)
GLIB_LIBS := $(shell $(PKG_CONFIG) --libs glib-2.0 gio-2.0 gobject-2.0 2>/dev/null)

COMMON_SRC = src/json.c src/util.c src/store.c src/proto.c src/pwa.c \
             src/pwa_catalog.c
SUPERVISOR_SRC = src/supervisor.c $(COMMON_SRC)
# Gamepad: WPE-free daemon client (unit-tested) + WPE manager glue.
GAMEPAD_SRC = src/gamepad_client.c src/gamepad_wpe.c

.PHONY: all test syntax clean check-wpe
all: check-wpe $(BUILD)/sevyn-webd $(BUILD)/sevyn-web $(BUILD)/sevyn-bwrap

check-wpe:
	@$(WPE_PKG_CONFIG) --exists wpe-webkit-2.0 wpe-platform-2.0 \
	    wpe-platform-headless-2.0 2>/dev/null || { \
	  echo "error: WPE pkg-config modules not found under $(WPE_PREFIX)"; \
	  echo "       build WPE first (../wpe-build/) or run: make test"; \
	  exit 1; }

$(BUILD):
	mkdir -p $(BUILD)

$(BUILD)/sevyn-webd: $(SUPERVISOR_SRC) src/tab_wpe.c $(GAMEPAD_SRC) src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) \
	  -DSEVYN_WEBD_ENGINE='"wpe-webkit"' \
	  -DSEVYN_WEBD_VERSION='"$(WPE_VERSION)"' \
	  $$($(WPE_PKG_CONFIG) --cflags wpe-webkit-2.0 wpe-platform-2.0 wpe-platform-headless-2.0 glib-2.0 gio-2.0) \
	  -o $@ $(SUPERVISOR_SRC) src/tab_wpe.c $(GAMEPAD_SRC) \
	  $$($(WPE_PKG_CONFIG) --libs wpe-webkit-2.0 wpe-platform-2.0 wpe-platform-headless-2.0 glib-2.0 gio-2.0) \
	  -lm -Wl,-rpath,$(WPE_RPATH)

# sevyn-bwrap: bubblewrap-compatible chroot sandbox launcher.
# Upstream bwrap pivot_root always EINVALs on the initramfs
# rootfs (Browser round 9, QEMU-proven); this is staged as
# /usr/bin/bwrap in the image, upstream kept as bwrap.real.
$(BUILD)/sevyn-bwrap: src/sevyn_bwrap.c | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) -Wno-format-truncation -o $@ src/sevyn_bwrap.c

$(BUILD)/sevyn-web: src/cli.c src/json.c src/util.c src/proto.c src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) -o $@ src/cli.c src/json.c src/util.c src/proto.c -lm

# --- local test build: stub tab engine, no WPE libraries -----------
$(BUILD)/sevyn-webd-test: $(SUPERVISOR_SRC) src/tab_stub.c src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) \
	  -DSEVYN_WEBD_ENGINE='"stub-test"' -DSEVYN_WEBD_VERSION='"0"' \
	  -DSEVYN_WEBD_ALLOW_TAB_EXE_OVERRIDE \
	  -o $@ $(SUPERVISOR_SRC) src/tab_stub.c -lm

$(BUILD)/test-unit: tests/test_unit.c $(COMMON_SRC) src/gamepad_client.c src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) -Isrc -o $@ tests/test_unit.c $(COMMON_SRC) src/gamepad_client.c -lm

# Gamepad WPE glue against fake WPE base types (tests/test_gamepad_wpe.c
# implements the stub-header symbols): proves subclassing, the
# create_gamepad_manager install, daemon->event translation and
# rumble without a WPE install. Real headers win in the real build.
$(BUILD)/test-gamepad-wpe: tests/test_gamepad_wpe.c $(GAMEPAD_SRC) src/json.c src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) -Istub-headers -Isrc $(GLIB_CFLAGS) \
	  -o $@ tests/test_gamepad_wpe.c $(GAMEPAD_SRC) src/json.c $(GLIB_LIBS) -lm

$(BUILD)/test-frame-client: tests/frame_client.c src/json.c src/util.c src/proto.c src/*.h | $(BUILD)
	$(CC) $(STD) $(CFLAGS) $(WARN) -Isrc -o $@ tests/frame_client.c \
	  src/json.c src/util.c src/proto.c -lm

syntax: | $(BUILD)
	$(CC) $(STD) -fsyntax-only $(WARN) -Istub-headers -Isrc \
	  $(GLIB_CFLAGS) src/tab_wpe.c src/gamepad_wpe.c src/gamepad_client.c
	@echo "syntax: tab_wpe.c + gamepad glue OK against stub headers (real headers win)"

test: $(BUILD)/sevyn-webd-test $(BUILD)/sevyn-web $(BUILD)/test-unit \
      $(BUILD)/test-gamepad-wpe $(BUILD)/test-frame-client $(BUILD)/sevyn-bwrap syntax
	./$(BUILD)/test-unit
	./$(BUILD)/test-gamepad-wpe
	bash tests/run-tests.sh
	bash tests/test-bwrap.sh ./$(BUILD)/sevyn-bwrap

clean:
	rm -rf $(BUILD)
