/* Browser navigator.getGamepads() via a custom WPEGamepadManager
 * fed by sevyn-gamepadd (see gamepad_client.h for the contract).
 *
 * The seam: WebKit's GamepadProvider asks the WPEDisplay for a
 * manager through the WPEDisplayClass.create_gamepad_manager
 * vfunc (wpe_display_create_gamepad_manager). The headless display
 * webd uses is a final class and provides no vfunc, so without
 * this file WebKit either falls back to its built-in libmanette
 * manager (evdev reads inside the tab process — exactly the
 * keylogger surface we refuse) or, when the WPE artifact was built
 * without ENABLE_MANETTE, gets NULL and pages see no gamepads.
 *
 * sevyn_gamepad_install() therefore installs our factory into
 * that one vfunc slot on the display's class, before the
 * WebKitWebView is created. That is the public platform-
 * implementation seam (the same slot a Wayland/DRM display fills
 * by subclassing); headless being final is the only reason it is
 * installed on the class instead of overridden in a subclass.
 * Rendering, views and buffers are untouched. Each tab process
 * has exactly one display, so the class-wide slot has exactly one
 * user. No JS is injected and getGamepads is never faked: pads
 * reach the page only through WebKit's own GamepadProvider.
 *
 * Artifact requirement: the WPE build must have the Gamepad API
 * compiled in (ENABLE_GAMEPAD=ON, the WPE default) for pages to
 * see navigator.getGamepads at all; ENABLE_MANETTE should be OFF
 * so libmanette/evdev is not even linked into the fallback. See
 * README "Gamepads".
 */
#ifndef SEVYN_WEBD_GAMEPAD_WPE_H
#define SEVYN_WEBD_GAMEPAD_WPE_H

#include <glib.h>
#include <wpe/wpe-platform.h>

/* Install the sevyn-gamepadd-backed manager factory on display's
 * class. Call once, after wpe_display_connect() and before
 * creating the WebKitWebView. Safe to call again (no-op). */
void sevyn_gamepad_install(WPEDisplay *display);

#endif
