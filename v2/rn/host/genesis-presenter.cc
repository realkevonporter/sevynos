// SevynOS v2 M12 — Genesis: the GPU present path (see genesis-presenter.h).
#include "genesis-presenter.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <sys/stat.h>
#include <utility>

#ifdef SEVYN_HAVE_EGL
#include <EGL/egl.h>
#include <GLES2/gl2.h>
#include <wayland-egl.h>
#endif

namespace sevyn {

#ifdef SEVYN_HAVE_EGL

namespace {

// Decode one UTF-8 codepoint. Mirrors painter.cc (file-static there);
// returns bytes consumed (1 on bad input).
size_t utf8DecodeLocal(const std::string& s, size_t i, uint32_t& cp) {
  unsigned char c = static_cast<unsigned char>(s[i]);
  if (c < 0x80) {
    cp = c;
    return 1;
  }
  if ((c & 0xE0) == 0xC0 && i + 1 < s.size()) {
    cp = ((c & 0x1F) << 6) |
        (static_cast<unsigned char>(s[i + 1]) & 0x3F);
    return 2;
  }
  if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) {
    cp = ((c & 0x0F) << 12) |
        ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 6) |
        (static_cast<unsigned char>(s[i + 2]) & 0x3F);
    return 3;
  }
  if ((c & 0xF8) == 0xF0 && i + 3 < s.size()) {
    cp = ((c & 0x07) << 18) |
        ((static_cast<unsigned char>(s[i + 1]) & 0x3F) << 12) |
        ((static_cast<unsigned char>(s[i + 2]) & 0x3F) << 6) |
        (static_cast<unsigned char>(s[i + 3]) & 0x3F);
    return 4;
  }
  cp = '?';
  return 1;
}

} // namespace

#endif // SEVYN_HAVE_EGL

GenesisPresenter::GenesisPresenter() = default;

GenesisPresenter::~GenesisPresenter() { shutdown(); }

#ifdef SEVYN_HAVE_EGL

namespace {

// Vertex shader, shared by both programs: pixel coords (y-down) +
// UVs, orthographic projection to clip space.
// a_pos is LAYOUT space; u_affine/u_affine_t map it to screen
// (RN transform, identity by default — the blit sets identity).
// v_pos stays layout (SDFs/clips/gradient in layout space),
// v_screen is where the pixel lands (backdrop-blur sampling).
const char* kVertexShader =
    "attribute vec2 a_pos;\n"
    "attribute vec2 a_uv;\n"
    "uniform mat4 u_proj;\n"
    "uniform vec4 u_affine;\n"
    "uniform vec2 u_affine_t;\n"
    "varying vec2 v_uv;\n"
    "varying vec2 v_pos;\n"
    "varying vec2 v_screen;\n"
    "void main() {\n"
    "  vec2 sp = vec2(u_affine.x * a_pos.x + u_affine.z * a_pos.y,"
    " u_affine.y * a_pos.x + u_affine.w * a_pos.y) + u_affine_t;\n"
    "  gl_Position = u_proj * vec4(sp, 0.0, 1.0);\n"
    "  v_uv = a_uv;\n"
    "  v_pos = a_pos;\n"
    "  v_screen = sp;\n"
    "}\n";

// Fragment precision: highp where available. mediump is fp16 on
// many GPUs; v_pos reaches ~1000px, where fp16 quantizes to
// ~0.5-1px steps, so the SDF distance (and every rounded corner /
// clip edge) came out stepped/aliased on the GF65 (2026-12-21
// photos) even though the AA band itself is 1.5px. highp keeps
// the distance smooth; mediump remains the fallback only where
// the GPU has no highp fragment support.
//
// Rounded-rect SDF coverage, shared by both fragment shaders:
// the rect fill's own corners, the image mask (borderRadius on an
// Image), and rounded clips (overflow:"hidden" on a rounded
// card) all cut with this one function — the identical math to
// the CPU painter's roundedRectCoverage, so both paths cut the
// same corners. Radii arrive clamped to half the smaller side
// (clampRadius in present()); the clip array holds the innermost
// rounded clips (square clips ride the scissor instead).
const char* kRoundedSdfGlsl =
    "uniform vec4 u_clipRect[8];\n"
    "uniform vec4 u_clipRadius[8];\n"
    "uniform float u_clipCount;\n"
    // Per-corner radii (TL,TR,BR,BL): quadrant picks the corner,
    // then the identical SDF the CPU painter runs.
    "float roundedCov(vec2 p, vec4 rect, vec4 radii) {\n"
    "  float radius = p.y < rect.y + rect.w * 0.5\n"
    "      ? (p.x < rect.x + rect.z * 0.5 ? radii.x : radii.y)\n"
    "      : (p.x < rect.x + rect.z * 0.5 ? radii.w : radii.z);\n"
    "  vec2 c = rect.xy + rect.zw * 0.5;\n"
    "  vec2 q = abs(p - c) - (rect.zw * 0.5 - vec2(radius));\n"
    "  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;\n"
    "  return 1.0 - smoothstep(-0.75, 0.75, d);\n"
    "}\n"
    "float clipCov(vec2 p) {\n"
    "  float cov = 1.0;\n"
    "  for (int i = 0; i < 8; i++) {\n"
    "    float active = step(float(i) + 0.5, u_clipCount);\n"
    "    cov *= mix(1.0, roundedCov(p, u_clipRect[i], u_clipRadius[i]),"
    " active);\n"
    "  }\n"
    "  return cov;\n"
    "}\n";

// Rect fill: solid color or linear gradient, rounded corners
// via a signed-distance function (radius 0 = plain quad, edge
// AA over ~1.5px), cut by any rounded clip on the stack. The
// gradient (u_grad_count > 0) samples the resolved stops along
// the CSS gradient line — axis direction + line length arrive
// as uniforms, computed exactly as the CPU painter computes
// them, and interpolation is premultiplied sRGB like
// sampleGradient() in common.cc, so both paths paint the same
// gradient. The stop arrays are sized to
// DrawOp::kMaxGradientStops; producers resample beyond that.
const char* kRectFragmentShader =
    "#ifdef GL_FRAGMENT_PRECISION_HIGH\n"
    "precision highp float;\n"
    "#else\n"
    "precision mediump float;\n"
    "#endif\n"
    "varying vec2 v_uv;\n"
    "varying vec2 v_pos;\n"
    "uniform vec4 u_color;\n"
    "uniform vec4 u_rect;\n"
    "uniform vec4 u_radius;\n"
    "uniform float u_strokeWidth;\n"
    "uniform vec4 u_strokeColor;\n"
    "uniform float u_linear;\n"
    "uniform int u_grad_count;\n"
    "uniform vec3 u_grad_axis;\n"
    "uniform vec4 u_grad_radial;\n"
    "uniform vec4 u_grad_stops[8];\n"
    "uniform float u_grad_pos[8];\n"
    "vec3 srgbToLin(vec3 c) {\n"
    "  vec3 lo = c / 12.92;\n"
    "  vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));\n"
    "  return mix(lo, hi, step(vec3(0.04045), c));\n"
    "}\n"
    "vec4 sampleGradient(float t) {\n"
    "  t = clamp(t, 0.0, 1.0);\n"
    "  if (u_grad_count <= 1 || t <= u_grad_pos[0])\n"
    "    return u_grad_stops[0];\n"
    "  for (int i = 1; i < 8; i++) {\n"
    "    if (i >= u_grad_count)\n"
    "      break;\n"
    "    if (t < u_grad_pos[i]) {\n"
    "      float span = u_grad_pos[i] - u_grad_pos[i - 1];\n"
    "      float f = span > 0.0 ? (t - u_grad_pos[i - 1]) / span : 1.0;\n"
    "      vec4 ca = u_grad_stops[i - 1];\n"
    "      vec4 cb = u_grad_stops[i];\n"
    "      float alpha = mix(ca.a, cb.a, f);\n"
    "      if (alpha <= 0.0)\n"
    "        return vec4(0.0);\n"
    "      vec3 rgb = mix(ca.rgb * ca.a, cb.rgb * cb.a, f) / alpha;\n"
    "      return vec4(rgb, alpha);\n"
    "    }\n"
    "  }\n"
    "  return u_grad_stops[u_grad_count - 1];\n"
    "}\n";
// (kRoundedSdfGlsl + main are concatenated at link time — see
// initGl: the SDF snippet is shared verbatim with the tex shader.)
const char* kRectFragmentMain =
    "void main() {\n"
    "  float a = roundedCov(v_pos, u_rect, u_radius) * clipCov(v_pos);\n"
    "  vec4 col = u_color;\n"
    "  if (u_grad_count > 0) {\n"
    "    float t;\n"
    "    if (u_grad_radial.z > 0.0) {\n"
    "      vec2 n = (v_pos - u_grad_radial.xy) / u_grad_radial.zw;\n"
    "      t = length(n);\n"
    "    } else {\n"
    "      vec2 c = u_rect.xy + u_rect.zw * 0.5;\n"
    "      t = 0.5 + dot(v_pos - c, u_grad_axis.xy) / u_grad_axis.z;\n"
    "    }\n"
    "    col = sampleGradient(t);\n"
    "  }\n"
    // Uniform border ring: inside the inner rounded rect the
    // fill/gradient wins, in the ring the stroke colour does.
    "  if (u_strokeWidth > 0.0) {\n"
    "    vec4 innerRect = vec4(u_rect.xy + u_strokeWidth,\n"
    "                          u_rect.zw - 2.0 * u_strokeWidth);\n"
    "    float inner = roundedCov(v_pos, innerRect,\n"
    "                             max(u_radius - u_strokeWidth, 0.0));\n"
    "    float outer = roundedCov(v_pos, u_rect, u_radius);\n"
    "    float f = clamp(inner / max(outer, 0.001), 0.0, 1.0);\n"
    "    col = mix(u_strokeColor, col, f);\n"
    "  }\n"
    "  vec3 rgb = u_linear > 0.5 ? srgbToLin(col.rgb) : col.rgb;\n"
    "  gl_FragColor = vec4(rgb, col.a * a);\n"
    "}\n";

// Textured quad: mode 0 = glyph coverage (GL_RGB atlas holding
// triplicated grayscale, tinted), mode 1 = RGBA image, mode 2/3 =
// LCD subpixel coverage (L3, two passes — see present()): mode 2
// cuts the destination by (1 - cov) per channel, mode 3 adds the
// tint times cov per channel. The two passes compose to the
// per-channel gamma-correct blend, in plain ES 2.0 with no
// extensions. Coverage is a linear quantity here (FreeType LCD
// coverage), so mode 3 decodes the tint to linear when u_linear is
// set and multiplies by the raw coverage — exactly like mode 0's
// single pass, but per channel.
const char* kTexFragmentShader =
    "#ifdef GL_FRAGMENT_PRECISION_HIGH\n"
    "precision highp float;\n"
    "#else\n"
    "precision mediump float;\n"
    "#endif\n"
    "varying vec2 v_uv;\n"
    "varying vec2 v_pos;\n"
    "varying vec2 v_screen;\n"
    "uniform sampler2D u_tex;\n"
    "uniform float u_opacity;\n"
    "uniform vec4 u_tint;\n"
    "uniform float u_mode;\n"
    "uniform float u_linear;\n"
    "uniform vec4 u_rect;\n"
    "uniform vec4 u_radius;\n"
    "uniform vec2 u_blur_step;\n"
    "uniform float u_blur_bias;\n"
    "uniform vec2 u_blur_tex_size;\n"
    "uniform vec4 u_blur_copy;\n"
    "uniform vec4 u_image_tint;\n"
    "uniform float u_image_tint_on;\n"
    "vec3 srgbToLin(vec3 c) {\n"
    "  vec3 lo = c / 12.92;\n"
    "  vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));\n"
    "  return mix(lo, hi, step(vec3(0.04045), c));\n"
    "}\n";
// (kRoundedSdfGlsl + main are concatenated at link time — see
// initGl.) Mode 1 (RGBA image / live frame / color glyph) is
// masked to the rounded rect when u_radius > 0 — borderRadius
// on an Image; glyph modes pass radius 0 and are cut only by
// rounded clips, like every other op.
const char* kTexFragmentMain =
    "void main() {\n"
    "  float clip = clipCov(v_pos);\n"
    "  if (u_mode < 0.5) {\n"
    "    vec3 cov = texture2D(u_tex, v_uv).rgb;\n"
    "    vec3 rgb = u_linear > 0.5 ? srgbToLin(u_tint.rgb) : u_tint.rgb;\n"
    "    gl_FragColor = vec4(rgb, u_tint.a * cov.r * clip);\n"
    "  } else if (u_mode < 1.5) {\n"
    "    vec4 tex = texture2D(u_tex, v_uv);\n"
    "    if (u_blur_step.x > 0.0 || u_blur_step.y > 0.0) { vec4 acc=vec4(0.0); float ws=0.0; for(int i=-2;i<=2;i++) for(int j=-2;j<=2;j++){ float gw=exp(-float(i*i+j*j)/2.0); vec4 t=texture2D(u_tex, v_uv+vec2(float(i),float(j))*u_blur_step, u_blur_bias); acc+=gw*vec4(t.rgb*t.a,t.a); ws+=gw; } acc/=ws; tex=vec4(acc.a>0.001?acc.rgb/acc.a:vec3(0.0),acc.a); }\n"
    "    vec3 srcRgb = u_image_tint_on > 0.5 ? u_image_tint.rgb : tex.rgb;\n"
    "    float srcA = tex.a * (u_image_tint_on > 0.5 ? u_image_tint.a : 1.0);\n"
    "    vec3 rgb = u_linear > 0.5 ? srgbToLin(srcRgb) : srcRgb;\n"
    "    float mask = roundedCov(v_pos, u_rect, u_radius);\n"
    "    gl_FragColor = vec4(rgb, srcA * mask * clip * u_opacity);\n"
    "  } else if (u_mode < 2.5) {\n"
    "    vec3 cov = texture2D(u_tex, v_uv).rgb;\n"
    "    gl_FragColor = vec4(cov * clip * u_opacity, 1.0);\n"
    "  } else if (u_mode < 3.5) {\n"
    "    vec3 cov = texture2D(u_tex, v_uv).rgb;\n"
    "    vec3 rgb = u_linear > 0.5 ? srgbToLin(u_tint.rgb) : u_tint.rgb;\n"
    "    gl_FragColor = vec4(rgb * cov * clip * u_opacity, 1.0);\n"
    "  } else {\n"
    // Mode 4: backdrop blur (expo-blur). u_tex holds a mipmapped
    // copy of the frame so far (u_blur_copy = copy origin x,
    // copy bottom y, copy w/h in screen px); 7x7 taps at
    // u_blur_step spacing, each tap mip-biased by u_blur_bias =
    // log2(step) so it area-averages a step-sized block instead
    // of point-sampling — plain LINEAR taps ~13px apart aliased
    // the Launcher wallpaper into visible squares (2027-01-01).
    // Tint mixed over. Alpha is the mask
    // alone — the blurred backdrop REPLACES what is under it
    // (Crew privacy).
    "    vec2 buv = vec2((v_screen.x - u_blur_copy.x) / u_blur_tex_size.x,"
    " (u_blur_copy.y - v_screen.y) / u_blur_tex_size.y);\n"
    "    vec2 blo = vec2(0.5) / u_blur_tex_size;\n"
    "    vec2 bhi = (u_blur_copy.zw - vec2(0.5)) / u_blur_tex_size;\n"
    "    vec3 acc = vec3(0.0);\n"
    "    float wsum = 0.0;\n"
    "    for (int i = -3; i <= 3; i++)\n"
    "      for (int j = -3; j <= 3; j++) {\n"
    "        float gw = exp(-float(i * i + j * j) / 4.5);\n"
    "        vec2 tuv = clamp(buv + vec2(float(i), float(j)) * u_blur_step, blo, bhi);\n"
    "        acc += gw * texture2D(u_tex, tuv, u_blur_bias).rgb;\n"
    "        wsum += gw;\n"
    "      }\n"
    "    acc /= wsum;\n"
    // Vibrancy: glass saturates what shows through it.
    "    float lum = dot(acc, vec3(0.299, 0.587, 0.114));\n"
    "    acc = clamp(mix(vec3(lum), acc, 1.25), 0.0, 1.0);\n"
    "    vec3 tint = u_linear > 0.5 ? srgbToLin(u_tint.rgb) : u_tint.rgb;\n"
    "    float mask = roundedCov(v_pos, u_rect, u_radius);\n"
    "    gl_FragColor = vec4(mix(acc, tint, u_tint.a), mask * clip * u_opacity);\n"
    "  }\n"
    "}\n";

// Blit: encode the linear-light offscreen target back to sRGB for
// the window surface. One fullscreen quad, 1:1 texels, NEAREST
// sampling — no filtering, no blur. (L2 gamma.)
const char* kBlitFragmentShader =
    "#ifdef GL_FRAGMENT_PRECISION_HIGH\n"
    "precision highp float;\n"
    "#else\n"
    "precision mediump float;\n"
    "#endif\n"
    "varying vec2 v_uv;\n"
    "uniform sampler2D u_tex;\n"
    "vec3 linToSrgb(vec3 c) {\n"
    "  vec3 lo = c * 12.92;\n"
    "  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;\n"
    "  return mix(lo, hi, step(vec3(0.0031308), c));\n"
    "}\n"
    "void main() {\n"
    "  vec4 tex = texture2D(u_tex, v_uv);\n"
    "  gl_FragColor = vec4(linToSrgb(tex.rgb), 1.0);\n"
    "}\n";

GLuint compileShader(GLenum type, const char* src, const char* what) {
  GLuint s = glCreateShader(type);
  glShaderSource(s, 1, &src, nullptr);
  glCompileShader(s);
  GLint ok = 0;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) {
    char log[512];
    glGetShaderInfoLog(s, sizeof(log), nullptr, log);
    logLine("GENESIS shader compile failed (%s): %s", what, log);
    glDeleteShader(s);
    return 0;
  }
  return s;
}

// Compile a shader from concatenated parts (the rect/tex fragment
// shaders share the rounded-SDF snippet verbatim).
GLuint compileShaderParts(GLenum type, const char* const* parts, int count,
                          const char* what) {
  GLuint s = glCreateShader(type);
  glShaderSource(s, count, parts, nullptr);
  glCompileShader(s);
  GLint ok = 0;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) {
    char log[512];
    glGetShaderInfoLog(s, sizeof(log), nullptr, log);
    logLine("GENESIS shader compile failed (%s): %s", what, log);
    glDeleteShader(s);
    return 0;
  }
  return s;
}

GLuint linkProgram(GLuint vs, GLuint fs, const char* what) {
  GLuint p = glCreateProgram();
  glAttachShader(p, vs);
  glAttachShader(p, fs);
  glLinkProgram(p);
  GLint ok = 0;
  glGetProgramiv(p, GL_LINK_STATUS, &ok);
  if (!ok) {
    char log[512];
    glGetProgramInfoLog(p, sizeof(log), nullptr, log);
    logLine("GENESIS program link failed (%s): %s", what, log);
    glDeleteProgram(p);
    return 0;
  }
  return p;
}

// Orthographic projection, pixel coords (y-down) to clip space,
// column-major for glUniformMatrix4fv (transpose = false).
void ortho(float w, float h, float* m) {
  m[0] = 2.0f / w;
  m[1] = 0;
  m[2] = 0;
  m[3] = 0;
  m[4] = 0;
  m[5] = -2.0f / h;
  m[6] = 0;
  m[7] = 0;
  m[8] = 0;
  m[9] = 0;
  m[10] = 1;
  m[11] = 0;
  m[12] = -1;
  m[13] = 1;
  m[14] = 0;
  m[15] = 1;
}

void rgba01(uint32_t c, float& r, float& g, float& b, float& a) {
  r = ((c >> 24) & 0xFF) / 255.0f;
  g = ((c >> 16) & 0xFF) / 255.0f;
  b = ((c >> 8) & 0xFF) / 255.0f;
  a = (c & 0xFF) / 255.0f;
}

// Exact sRGB decode of one 0..1 channel (same transfer function the
// CPU LUT and the shaders use). L2 gamma: the FBO clear color is the
// linearized background.
float srgbToLin01(float c) {
  return c <= 0.04045f ? c / 12.92f : powf((c + 0.055f) / 1.055f, 2.4f);
}

// Image fit/position geometry is shared with the CPU painter
// (resolveImageFit in common.h).

} // namespace

bool GenesisPresenter::init(wl_display* display, wl_surface* surface,
                            int width, int height) {
  if (ok_)
    return true;
  display_ = display;
  surface_ = surface;
  width_ = width;
  height_ = height;
  EGLDisplay dpy = eglGetDisplay((EGLNativeDisplayType)display);
  if (dpy == EGL_NO_DISPLAY) {
    logLine("GENESIS EGL unavailable: eglGetDisplay failed");
    return false;
  }
  EGLint major = 0, minor = 0;
  if (!eglInitialize(dpy, &major, &minor)) {
    logLine("GENESIS EGL unavailable: eglInitialize failed (0x%x)",
            eglGetError());
    return false;
  }
  static const EGLint kConfigAttribs[] = {
      EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
      EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
      EGL_RED_SIZE, 8,
      EGL_GREEN_SIZE, 8,
      EGL_BLUE_SIZE, 8,
      EGL_ALPHA_SIZE, 8,
      EGL_NONE,
  };
  EGLConfig config = nullptr;
  EGLint nconfigs = 0;
  if (!eglChooseConfig(dpy, kConfigAttribs, &config, 1, &nconfigs) ||
      nconfigs < 1) {
    logLine("GENESIS EGL unavailable: no suitable config (0x%x)",
            eglGetError());
    eglTerminate(dpy);
    return false;
  }
  wl_egl_window* win = wl_egl_window_create(surface, width, height);
  if (!win) {
    logLine("GENESIS EGL unavailable: wl_egl_window_create failed");
    eglTerminate(dpy);
    return false;
  }
  EGLSurface surf = eglCreateWindowSurface(dpy, config, (EGLNativeWindowType)win, nullptr);
  if (surf == EGL_NO_SURFACE) {
    logLine("GENESIS EGL unavailable: eglCreateWindowSurface failed (0x%x)",
            eglGetError());
    wl_egl_window_destroy(win);
    eglTerminate(dpy);
    return false;
  }
  if (!eglBindAPI(EGL_OPENGL_ES_API)) {
    logLine("GENESIS EGL unavailable: eglBindAPI failed (0x%x)",
            eglGetError());
    eglDestroySurface(dpy, surf);
    wl_egl_window_destroy(win);
    eglTerminate(dpy);
    return false;
  }
  static const EGLint kContextAttribs[] = {EGL_CONTEXT_CLIENT_VERSION, 2,
                                           EGL_NONE};
  EGLContext ctx = eglCreateContext(dpy, config, EGL_NO_CONTEXT, kContextAttribs);
  if (ctx == EGL_NO_CONTEXT) {
    logLine("GENESIS EGL unavailable: eglCreateContext failed (0x%x)",
            eglGetError());
    eglDestroySurface(dpy, surf);
    wl_egl_window_destroy(win);
    eglTerminate(dpy);
    return false;
  }
  if (!eglMakeCurrent(dpy, surf, surf, ctx)) {
    logLine("GENESIS EGL unavailable: eglMakeCurrent failed (0x%x)",
            eglGetError());
    eglDestroyContext(dpy, ctx);
    eglDestroySurface(dpy, surf);
    wl_egl_window_destroy(win);
    eglTerminate(dpy);
    return false;
  }
  eglSwapInterval(dpy, 1);
  // Damage-limited present: probe the partial-blit capabilities
  // (see the member notes in the header). Buffer-age is what arms
  // a partial blit (via the accumulated-damage ring);
  // swap-with-damage only reports the blitted region to the
  // driver. Absence of either is not an error — without
  // buffer-age the blit simply stays fullscreen from the
  // retained FBO.
  {
    const char* exts = eglQueryString(dpy, EGL_EXTENSIONS);
    std::string ext = exts ? exts : "";
    if (ext.find("EGL_KHR_swap_buffers_with_damage") != std::string::npos ||
        ext.find("EGL_EXT_swap_buffers_with_damage") != std::string::npos)
      swapWithDamageFn_ =
          (void*)eglGetProcAddress("eglSwapBuffersWithDamageKHR");
    if (!swapWithDamageFn_ &&
        ext.find("EGL_EXT_swap_buffers_with_damage") != std::string::npos)
      swapWithDamageFn_ =
          (void*)eglGetProcAddress("eglSwapBuffersWithDamageEXT");
    if (ext.find("EGL_EXT_buffer_age") != std::string::npos)
      // Marker only: the age is read through the core
      // eglQuerySurface entry point in present().
      bufferAgeFn_ = (void*)1;
    logLine("GENESIS damage present: swap-with-damage=%s buffer-age=%s",
            swapWithDamageFn_ ? "yes" : "no",
            bufferAgeFn_ ? "yes" : "no");
  }
  invalidateDamage();
  eglDisplay_ = (void*)dpy;
  eglSurface_ = (void*)surf;
  eglContext_ = (void*)ctx;
  eglWindow_ = (void*)win;
  const char* renderer = (const char*)glGetString(GL_RENDERER);
  const char* version = (const char*)glGetString(GL_VERSION);
  renderer_ = renderer ? renderer : "?";
  std::string eglVersion = eglQueryString(dpy, EGL_VERSION);
  logLine("GENESIS EGL renderer=%s version=%s egl=%s", renderer_.c_str(),
          version ? version : "?", eglVersion.c_str());
  if (!initGl()) {
    shutdown();
    return false;
  }
  ok_ = true;
  logLine("GENESIS present path=gpu %dx%d", width_, height_);
  return true;
}

bool GenesisPresenter::initGl() {
  GLuint vs = compileShader(GL_VERTEX_SHADER, kVertexShader, "vertex");
  if (!vs)
    return false;
  const char* rectParts[] = {kRectFragmentShader, kRoundedSdfGlsl,
                             kRectFragmentMain};
  GLuint fsRect = compileShaderParts(GL_FRAGMENT_SHADER, rectParts, 3,
                                     "rect");
  if (!fsRect) {
    glDeleteShader(vs);
    return false;
  }
  const char* texParts[] = {kTexFragmentShader, kRoundedSdfGlsl,
                            kTexFragmentMain};
  GLuint fsTex =
      compileShaderParts(GL_FRAGMENT_SHADER, texParts, 3, "tex");
  if (!fsTex) {
    glDeleteShader(vs);
    glDeleteShader(fsRect);
    return false;
  }
  GLuint fsBlit =
      compileShader(GL_FRAGMENT_SHADER, kBlitFragmentShader, "blit");
  progRect_ = linkProgram(vs, fsRect, "rect");
  progTex_ = linkProgram(vs, fsTex, "tex");
  // The blit program is L2-only: its failure must not lose the GPU
  // path — present() falls back to legacy direct blending instead.
  progBlit_ = fsBlit ? linkProgram(vs, fsBlit, "blit") : 0;
  glDeleteShader(vs);
  glDeleteShader(fsRect);
  glDeleteShader(fsTex);
  if (fsBlit)
    glDeleteShader(fsBlit);
  if (!progRect_ || !progTex_)
    return false;
  rectProj_ = glGetUniformLocation(progRect_, "u_proj");
  rectColor_ = glGetUniformLocation(progRect_, "u_color");
  rectRect_ = glGetUniformLocation(progRect_, "u_rect");
  rectRadius_ = glGetUniformLocation(progRect_, "u_radius");
  rectStrokeWidth_ = glGetUniformLocation(progRect_, "u_strokeWidth");
  rectStrokeColor_ = glGetUniformLocation(progRect_, "u_strokeColor");
  rectLinear_ = glGetUniformLocation(progRect_, "u_linear");
  rectGradCount_ = glGetUniformLocation(progRect_, "u_grad_count");
  rectGradAxis_ = glGetUniformLocation(progRect_, "u_grad_axis");
  rectGradRadial_ = glGetUniformLocation(progRect_, "u_grad_radial");
  rectGradStops_ = glGetUniformLocation(progRect_, "u_grad_stops[0]");
  rectGradPos_ = glGetUniformLocation(progRect_, "u_grad_pos[0]");
  rectPos_ = glGetAttribLocation(progRect_, "a_pos");
  texProj_ = glGetUniformLocation(progTex_, "u_proj");
  texTint_ = glGetUniformLocation(progTex_, "u_tint");
  texMode_ = glGetUniformLocation(progTex_, "u_mode");
  texLinear_ = glGetUniformLocation(progTex_, "u_linear");
  texRect_ = glGetUniformLocation(progTex_, "u_rect");
  texRadius_ = glGetUniformLocation(progTex_, "u_radius");
  texBlurStep_ = glGetUniformLocation(progTex_, "u_blur_step");
  texBlurBias_ = glGetUniformLocation(progTex_, "u_blur_bias");
  texBlurTexSize_ = glGetUniformLocation(progTex_, "u_blur_tex_size");
  texBlurCopy_ = glGetUniformLocation(progTex_, "u_blur_copy");
  {
    const char* ext = (const char*)glGetString(GL_EXTENSIONS);
    npotOk_ = ext && strstr(ext, "GL_OES_texture_npot");
  }
  texImageTint_ = glGetUniformLocation(progTex_, "u_image_tint");
  texImageTintOn_ = glGetUniformLocation(progTex_, "u_image_tint_on");
  rectClipRect_ = glGetUniformLocation(progRect_, "u_clipRect");
  rectClipRadius_ = glGetUniformLocation(progRect_, "u_clipRadius");
  rectClipCount_ = glGetUniformLocation(progRect_, "u_clipCount");
  texClipRect_ = glGetUniformLocation(progTex_, "u_clipRect");
  texClipRadius_ = glGetUniformLocation(progTex_, "u_clipRadius");
  texClipCount_ = glGetUniformLocation(progTex_, "u_clipCount");
  texPos_ = glGetAttribLocation(progTex_, "a_pos");
  texUv_ = glGetAttribLocation(progTex_, "a_uv");
  rectAffine_ = glGetUniformLocation(progRect_, "u_affine");
  rectAffineT_ = glGetUniformLocation(progRect_, "u_affine_t");
  texAffine_ = glGetUniformLocation(progTex_, "u_affine");
  texAffineT_ = glGetUniformLocation(progTex_, "u_affine_t");
  texOpacity_ = glGetUniformLocation(progTex_, "u_opacity");
  blitAffine_ = glGetUniformLocation(progBlit_, "u_affine");
  blitAffineT_ = glGetUniformLocation(progBlit_, "u_affine_t");
  blitProj_ = glGetUniformLocation(progBlit_, "u_proj");
  blitTex_ = glGetUniformLocation(progBlit_, "u_tex");
  blitPos_ = glGetAttribLocation(progBlit_, "a_pos");
  blitUv_ = glGetAttribLocation(progBlit_, "a_uv");
  glGenBuffers(1, &vbo_);
  // Glyph atlas: one GL_RGB texture (L3). An LCD glyph's texel is
  // one subpixel column (R,G,B = the three subpixel coverages of
  // one pixel); a grayscale glyph is uploaded with its bytes
  // triplicated, so mode 0 can read .r as the coverage.
  glGenTextures(1, &atlasTex_);
  glBindTexture(GL_TEXTURE_2D, atlasTex_);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGB, kAtlasSize, kAtlasSize, 0,
               GL_RGB, GL_UNSIGNED_BYTE, nullptr);
  glBindTexture(GL_TEXTURE_2D, 0);
  // Color-glyph atlas: one GL_RGBA texture. Color emoji bitmaps are
  // BGRA bytes; they are swizzled to RGBA on upload (atlasGlyph),
  // so this atlas draws through the existing mode-1 (untinted RGBA)
  // shader path, exactly like a static image — no shader change.
  glGenTextures(1, &atlasColorTex_);
  glBindTexture(GL_TEXTURE_2D, atlasColorTex_);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, kAtlasSize, kAtlasSize, 0,
               GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
  glBindTexture(GL_TEXTURE_2D, 0);
  glEnable(GL_BLEND);
  glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
  glDisable(GL_SCISSOR_TEST);
  glViewport(0, 0, width_, height_);
  // L2 gamma: linear offscreen target + encode blit. Failure here is
  // non-fatal — present() falls back to the legacy direct path.
  if (progBlit_ && !initGammaTarget())
    logLine("GENESIS gamma target unavailable, legacy blending");
  return glGetError() == GL_NO_ERROR;
}

// L2 gamma: linear-light offscreen target. The fragment shader
// cannot read the destination pixel (ES 2.0, no framebuffer fetch),
// and there is no sRGB framebuffer in ES 2.0 — so gamma-correct
// blending happens by rendering the whole frame into a linear-light
// FBO (shaders decode sRGB -> linear, fixed-function blending then
// operates in linear space, which is correct) and encoding the
// result back to sRGB in one fullscreen blit. Half-float storage
// when the extensions are present (exact in the dark tones), RGBA8
// otherwise (slight dark banding, still far closer than encoded
// blending).
bool GenesisPresenter::allocGammaTarget() {
  // A rebuilt target holds no retained frame.
  retainedValid_ = false;
  if (width_ <= 0 || height_ <= 0)
    return false;
  if (gammaTex_) {
    glDeleteTextures(1, &gammaTex_);
    gammaTex_ = 0;
  }
  if (gammaFbo_) {
    glDeleteFramebuffers(1, &gammaFbo_);
    gammaFbo_ = 0;
  }
  gammaFboOk_ = false;
  const char* ext = (const char*)glGetString(GL_EXTENSIONS);
  bool halfFloat = ext && strstr(ext, "GL_OES_texture_half_float") &&
                   strstr(ext, "GL_EXT_color_buffer_half_float");
  // Try half-float first, then RGBA8: an incomplete FBO (some
  // drivers refuse half-float color buffers) falls through to the
  // 8-bit target rather than losing gamma entirely.
  for (int attempt = 0; attempt < 2; attempt++) {
    bool useHalf = halfFloat && attempt == 0;
    GLenum type = useHalf ? 0x8D61 /* GL_HALF_FLOAT_OES */ : GL_UNSIGNED_BYTE;
    glGenTextures(1, &gammaTex_);
    glBindTexture(GL_TEXTURE_2D, gammaTex_);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, width_, height_, 0, GL_RGBA,
                 type, nullptr);
    glGenFramebuffers(1, &gammaFbo_);
    glBindFramebuffer(GL_FRAMEBUFFER, gammaFbo_);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           GL_TEXTURE_2D, gammaTex_, 0);
    bool ok = glCheckFramebufferStatus(GL_FRAMEBUFFER) ==
              GL_FRAMEBUFFER_COMPLETE;
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glBindTexture(GL_TEXTURE_2D, 0);
    if (ok) {
      gammaFboHalfFloat_ = useHalf;
      gammaFboOk_ = true;
      return true;
    }
    glDeleteTextures(1, &gammaTex_);
    gammaTex_ = 0;
    glDeleteFramebuffers(1, &gammaFbo_);
    gammaFbo_ = 0;
    if (!halfFloat)
      break;
  }
  logLine("GENESIS gamma FBO incomplete");
  return false;
}

bool GenesisPresenter::initGammaTarget() {
  if (!progBlit_)
    return false;
  return allocGammaTarget();
}

void GenesisPresenter::destroyGammaTarget() {
  if (gammaFbo_) {
    glDeleteFramebuffers(1, &gammaFbo_);
    gammaFbo_ = 0;
  }
  if (gammaTex_) {
    glDeleteTextures(1, &gammaTex_);
    gammaTex_ = 0;
  }
  if (progBlit_) {
    glDeleteProgram(progBlit_);
    progBlit_ = 0;
  }
  gammaFboOk_ = false;
  gammaFboHalfFloat_ = false;
}

void GenesisPresenter::shutdown() {
  if (!eglDisplay_ && !eglSurface_ && !eglContext_ && !eglWindow_ &&
      progRect_ == 0 && progTex_ == 0 && progBlit_ == 0 && gammaFbo_ == 0 &&
      gammaTex_ == 0)
    return;
  clearImageTextures();
  destroyGammaTarget();
  if (liveTex_) {
    glDeleteTextures(1, &liveTex_);
    liveTex_ = 0;
    liveTexW_ = 0;
    liveTexH_ = 0;
    liveTexSrc_ = nullptr;
    liveTexSeq_ = 0;
  }
  if (blurTex_) {
    glDeleteTextures(1, &blurTex_);
    blurTex_ = 0;
    // The next texture has no storage yet: forget the allocated
    // size or present() skips glTexImage2D and the sub-rect copy
    // lands in an incomplete texture (black pill).
    blurTexW_ = 0;
    blurTexH_ = 0;
  }
  if (atlasTex_) {
    glDeleteTextures(1, &atlasTex_);
    atlasTex_ = 0;
  }
  if (atlasColorTex_) {
    glDeleteTextures(1, &atlasColorTex_);
    atlasColorTex_ = 0;
  }
  atlas_.clear();
  if (vbo_) {
    glDeleteBuffers(1, &vbo_);
    vbo_ = 0;
  }
  if (progRect_) {
    glDeleteProgram(progRect_);
    progRect_ = 0;
  }
  if (progTex_) {
    glDeleteProgram(progTex_);
    progTex_ = 0;
  }
  EGLDisplay dpy = (EGLDisplay)eglDisplay_;
  if (dpy != EGL_NO_DISPLAY && dpy) {
    eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    if (eglSurface_) {
      eglDestroySurface(dpy, (EGLSurface)eglSurface_);
      eglSurface_ = nullptr;
    }
    if (eglContext_) {
      eglDestroyContext(dpy, (EGLContext)eglContext_);
      eglContext_ = nullptr;
    }
    eglTerminate(dpy);
    eglDisplay_ = nullptr;
  }
  if (eglWindow_) {
    wl_egl_window_destroy((wl_egl_window*)eglWindow_);
    eglWindow_ = nullptr;
  }
  display_ = nullptr;
  surface_ = nullptr;
  ok_ = false;
  invalidateDamage();
  swapWithDamageFn_ = nullptr;
  bufferAgeFn_ = nullptr;
}

void GenesisPresenter::invalidateDamage() {
  hasPrev_ = false;
  retainedValid_ = false;
  forceFullNext_ = true;
  damageClipActive_ = false;
  // Rects recorded against another size/surface/swapchain say
  // nothing about this back buffer — the accumulated-damage ring
  // restarts empty, so the next partial blit needs a known age
  // the ring can actually cover (else fullscreen).
  damageHistory_.clear();
}

void GenesisPresenter::resize(int width, int height) {
  if (!ok_ || (width == width_ && height == height_))
    return;
  // A new size is a new frame: the retained FBO is reallocated at
  // the new size and every op's damage math restarts from full.
  invalidateDamage();
  width_ = width;
  height_ = height;
  wl_egl_window_resize((wl_egl_window*)eglWindow_, width, height, 0, 0);
  glViewport(0, 0, width_, height_);
  // L2 gamma: the offscreen target is sized to the surface.
  if (gammaFboOk_ && !allocGammaTarget())
    logLine("GENESIS gamma target lost on resize, legacy blending");
}

void GenesisPresenter::clearAtlas() {
  // Both atlases share one entry list (the entry records which atlas
  // holds the glyph), so one clear resets both packers and both
  // textures.
  atlas_.clear();
  atlasX_ = 0;
  atlasY_ = 0;
  atlasRowH_ = 0;
  atlasColorX_ = 0;
  atlasColorY_ = 0;
  atlasColorRowH_ = 0;
  glBindTexture(GL_TEXTURE_2D, atlasTex_);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGB, kAtlasSize, kAtlasSize, 0,
               GL_RGB, GL_UNSIGNED_BYTE, nullptr);
  glBindTexture(GL_TEXTURE_2D, atlasColorTex_);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, kAtlasSize, kAtlasSize, 0,
               GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
  glBindTexture(GL_TEXTURE_2D, 0);
}

bool GenesisPresenter::atlasGlyph(uint32_t cp, float size, bool bold,
                                 bool mono, const std::string& family,
                                 int phase, bool italic,
                                 Painter& textSource,
                                 float& u0, float& v0, float& u1,
                                 float& v1, int& w, int& h,
                                 int& bitmapLeft, int& bitmapTop,
                                 int& advance26, bool& color, bool& lcd) {
  // Phase bits 58-61: low two are the LCD subpixel phase, bit 2/3
  // (phase values 4/8) are the VS16/VS15 face steering the text loop
  // peeks ahead for — ❤️ (colour) and ❤ (mono) must not share an
  // atlas entry.
  uint64_t key = ((uint64_t)(bold ? 1 : 0) << 56) |
      ((uint64_t)(mono ? 1 : 0) << 57) |
      ((uint64_t)(italic ? 1 : 0) << 62) |
      ((uint64_t)(phase & 0xF) << 58) |
      ((uint64_t)(uint32_t)ceilf(size) << 32) | cp;
  for (auto& e : atlas_) {
    if (e.first == key && e.second.family == family) {
      const AtlasEntry& a = e.second;
      u0 = a.u0;
      v0 = a.v0;
      u1 = a.u1;
      v1 = a.v1;
      w = a.w;
      h = a.h;
      bitmapLeft = a.bitmapLeft;
      bitmapTop = a.bitmapTop;
      advance26 = a.advance26;
      color = a.color;
      lcd = a.lcd;
      return true;
    }
  }
  const Painter::GlyphBitmap* g =
      textSource.glyphBitmap(cp, size, bold, mono, family, phase, italic);
  if (!g)
    return false;
  advance26 = g->advance26;
  bitmapLeft = g->bitmapLeft;
  bitmapTop = g->bitmapTop;
  // L3: the atlas texel width is the PIXEL width — an LCD glyph's
  // bitmap is 3 bytes per pixel column (one per subpixel channel),
  // so w is pixelWidth, not the byte width. A grayscale glyph
  // (isLcd false — defensive only; the painter renders LCD now)
  // uploads with its bytes triplicated to RGB.
  w = g->isLcd ? g->pixelWidth : g->width;
  h = g->height;
  color = g->isColor;
  lcd = g->isLcd && !color;
  if (w <= 0 || h <= 0) {
    // Space / empty glyph: no pixels, but the advance still applies.
    u0 = v0 = u1 = v1 = 0;
    return true;
  }
  if (w + 1 > kAtlasSize || h + 1 > kAtlasSize)
    return false; // Absurdly large glyph; skip it.
  // The two atlases pack independently: a color glyph never shares
  // the coverage atlas's cursor (and vice versa).
  int& packX = color ? atlasColorX_ : atlasX_;
  int& packY = color ? atlasColorY_ : atlasY_;
  int& packRowH = color ? atlasColorRowH_ : atlasRowH_;
  uint32_t packTex = color ? atlasColorTex_ : atlasTex_;
  if (packX + w + 1 > kAtlasSize) {
    packX = 0;
    packY += packRowH + 1;
    packRowH = 0;
  }
  if (packY + h + 1 > kAtlasSize) {
    // Atlas full: clear and retry once from the top.
    clearAtlas();
    if (packX + w + 1 > kAtlasSize || packY + h + 1 > kAtlasSize)
      return false;
  }
  glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
  glBindTexture(GL_TEXTURE_2D, packTex);
  if (color) {
    // BGRA bytes (FreeType CBDT) -> RGBA: swizzle once per glyph;
    // the atlas caches the result, so the cost is one pass per
    // distinct glyph/size, never per present. Uploading the BGRA
    // bytes as GL_ALPHA coverage (the old path) would render the
    // emoji as a tinted silhouette.
    std::vector<uint8_t> rgba((size_t)w * h * 4);
    for (size_t i = 0; i < (size_t)w * h; ++i) {
      rgba[i * 4 + 0] = g->bitmap[i * 4 + 2];
      rgba[i * 4 + 1] = g->bitmap[i * 4 + 1];
      rgba[i * 4 + 2] = g->bitmap[i * 4 + 0];
      rgba[i * 4 + 3] = g->bitmap[i * 4 + 3];
    }
    glTexSubImage2D(GL_TEXTURE_2D, 0, packX, packY, w, h, GL_RGBA,
                    GL_UNSIGNED_BYTE, rgba.data());
  } else if (lcd) {
    // LCD glyph: the bitmap is 3 bytes per pixel column (one per
    // subpixel channel, R,G,B) and the atlas is GL_RGB, so the
    // bytes upload directly — one texel per pixel column, no
    // expansion. Rows are contiguous (row stride = 3*w bytes).
    glTexSubImage2D(GL_TEXTURE_2D, 0, packX, packY, w, h, GL_RGB,
                    GL_UNSIGNED_BYTE, g->bitmap);
  } else {
    // Grayscale glyph (defensive path — the painter renders LCD
    // now): expand the single coverage byte per pixel to RGB by
    // triplicating, so mode 0 can read .r as the coverage.
    std::vector<uint8_t> rgb((size_t)w * h * 3);
    for (size_t i = 0; i < (size_t)w * h; ++i) {
      rgb[i * 3 + 0] = g->bitmap[i];
      rgb[i * 3 + 1] = g->bitmap[i];
      rgb[i * 3 + 2] = g->bitmap[i];
    }
    glTexSubImage2D(GL_TEXTURE_2D, 0, packX, packY, w, h, GL_RGB,
                    GL_UNSIGNED_BYTE, rgb.data());
  }
  glBindTexture(GL_TEXTURE_2D, 0);
  AtlasEntry a;
  a.u0 = (float)packX / kAtlasSize;
  a.v0 = (float)packY / kAtlasSize;
  a.u1 = (float)(packX + w) / kAtlasSize;
  a.v1 = (float)(packY + h) / kAtlasSize;
  a.w = w;
  a.h = h;
  a.bitmapLeft = bitmapLeft;
  a.bitmapTop = bitmapTop;
  a.advance26 = advance26;
  a.color = color;
  a.lcd = lcd;
  a.family = family;
  atlas_.push_back({key, a});
  u0 = a.u0;
  v0 = a.v0;
  u1 = a.u1;
  v1 = a.v1;
  packX += w + 1;
  packRowH = std::max(packRowH, h);
  return true;
}

void GenesisPresenter::clearImageTextures() {
  for (auto& it : images_)
    glDeleteTextures(1, &it.tex);
  images_.clear();
}

uint32_t GenesisPresenter::imageTexture(const std::string& path,
                                       Painter& textSource, int& w, int& h) {
  // Revalidate a cached entry against the file, mirroring
  // Painter::loadImage: a file rewritten under the same path
  // (the emulator's frame PNGs rotate 4 paths, a remote image
  // re-fetch reuses its cache path) must upload the new pixels.
  // Keyed by path alone, the first texture for a path was served
  // forever — the emulator cycled its first 4 frames until the
  // app restarted (GF65, 2026-12-25). A deleted file drops the
  // entry (draws nothing); a miss is never cached, so a file
  // that lands later is picked up on the next present.
  struct stat st {};
  bool haveStat = ::stat(path.c_str(), &st) == 0;
  for (auto it = images_.begin(); it != images_.end(); ++it) {
    if (it->path != path)
      continue;
    if (!haveStat ||
        it->mtimeSec != static_cast<long long>(st.st_mtim.tv_sec) ||
        it->mtimeNsec != static_cast<long long>(st.st_mtim.tv_nsec) ||
        it->size != static_cast<long long>(st.st_size)) {
      glDeleteTextures(1, &it->tex);
      images_.erase(it);
      break;
    }
    w = it->w;
    h = it->h;
    return it->tex;
  }
  const Painter::ImagePixels* img = textSource.imagePixels(path);
  if (!img || img->w <= 0 || img->h <= 0)
    return 0;
  if (images_.size() >= 64)
    clearImageTextures();
  GLuint tex = 0;
  glGenTextures(1, &tex);
  glBindTexture(GL_TEXTURE_2D, tex);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, img->w, img->h, 0, GL_RGBA,
               GL_UNSIGNED_BYTE, img->rgba);
  // Minification AA: static images (icons 256px drawn at ~56px in
  // the dock, photos in thumbnails) alias badly with plain
  // GL_LINEAR — detail crunches and shimmers during dock
  // magnification. Generate a mip chain and trilinear-filter it,
  // with anisotropy where the driver offers it. GLES2 only
  // mipmaps power-of-two textures (NPOT needs OES_texture_npot);
  // an NPOT texture with a mipmap filter is incomplete and draws
  // black, so those keep GL_LINEAR.
  const char* ext = (const char*)glGetString(GL_EXTENSIONS);
  bool pot = (img->w & (img->w - 1)) == 0 && (img->h & (img->h - 1)) == 0;
  bool npotOk = ext && strstr(ext, "GL_OES_texture_npot");
  if (pot || npotOk) {
    glGenerateMipmap(GL_TEXTURE_2D);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                    GL_LINEAR_MIPMAP_LINEAR);
    if (ext && strstr(ext, "GL_EXT_texture_filter_anisotropic")) {
      GLfloat maxAniso = 1.0f;
      glGetFloatv(0x84FF /* GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT */,
                  &maxAniso);
      glTexParameterf(GL_TEXTURE_2D,
                      0x84FE /* GL_TEXTURE_MAX_ANISOTROPY_EXT */,
                      std::min(maxAniso, 8.0f));
    }
  } else {
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  }
  glBindTexture(GL_TEXTURE_2D, 0);
  ImageTex entry;
  entry.path = path;
  entry.tex = tex;
  entry.w = img->w;
  entry.h = img->h;
  if (haveStat) {
    entry.mtimeSec = static_cast<long long>(st.st_mtim.tv_sec);
    entry.mtimeNsec = static_cast<long long>(st.st_mtim.tv_nsec);
    entry.size = static_cast<long long>(st.st_size);
  }
  images_.push_back(std::move(entry));
  w = img->w;
  h = img->h;
  return tex;
}

namespace {
// A radius never exceeds half the smaller side (pill / circle is
// the limit) and never goes negative — the shaders' SDF assumes
// it, exactly as the CPU painter clamps.
void setAffineUniforms(int affineLoc, int tLoc, const Affine& t) {
  glUniform4f(affineLoc, t.a, t.b, t.c, t.d);
  glUniform2f(tLoc, t.tx, t.ty);
}
// Mip bias for a blur tap spaced stepPx apart: sampling at mip
// level log2(step) makes each tap average a step x step block, so
// sparse gaussian taps compose into a real blur instead of a
// point-sampled ghost grid.
// Image blur passes 2*step here: its 5x5 kernel (sigma = step)
// needs the wider footprint for neighbouring taps to overlap.
float blurBias(float stepPx) {
  return stepPx > 1.0f ? log2f(stepPx) : 0.0f;
}
int nextPow2(int v) {
  int p = 1;
  while (p < v)
    p <<= 1;
  return p;
}
float clampRadius(float radius, float w, float h) {
  if (radius <= 0 || w <= 0 || h <= 0)
    return 0;
  return std::min(radius, std::min(w, h) * 0.5f);
}
void setRadiiUniform(int loc, const DrawOp& op) {
  glUniform4f(loc, clampRadius(op.cornerRadius(0), op.w, op.h),
              clampRadius(op.cornerRadius(1), op.w, op.h),
              clampRadius(op.cornerRadius(2), op.w, op.h),
              clampRadius(op.cornerRadius(3), op.w, op.h));
}
} // namespace

void GenesisPresenter::applyClip() {
  // Scissor: the intersection of every clip rect on the stack
  // (square and rounded alike — a rounded clip's rect still
  // bounds its content). Rounded entries additionally cut their
  // corners in the shaders via the clip uniforms below.
  if (clips_.empty() && !damageClipActive_) {
    glDisable(GL_SCISSOR_TEST);
  } else {
    // Intersection of the clip stack AND the active damage rect:
    // a damage-limited replay must never paint (or double-blend a
    // translucent fringe) outside the dirty region, or the
    // retained frame outside the damage would drift.
    float fx0 = 0, fy0 = 0;
    float fx1 = (float)width_, fy1 = (float)height_;
    if (damageClipActive_) {
      fx0 = std::max(fx0, (float)damageClip_.x);
      fy0 = std::max(fy0, (float)damageClip_.y);
      fx1 = std::min(fx1, (float)damageClip_.x1());
      fy1 = std::min(fy1, (float)damageClip_.y1());
    }
    for (size_t i = 0; i < clips_.size(); i++) {
      fx0 = std::max(fx0, clips_[i].sx);
      fy0 = std::max(fy0, clips_[i].sy);
      fx1 = std::min(fx1, clips_[i].sx + clips_[i].sw);
      fy1 = std::min(fy1, clips_[i].sy + clips_[i].sh);
    }
    int x0 = std::max(0, (int)floorf(fx0));
    int y0 = std::max(0, (int)floorf(fy0));
    int x1 = std::min(width_, (int)ceilf(fx1));
    int y1 = std::min(height_, (int)ceilf(fy1));
    glEnable(GL_SCISSOR_TEST);
    // GL's origin is bottom-left; the clip stack is y-down.
    glScissor(x0, height_ - y1, std::max(0, x1 - x0),
              std::max(0, y1 - y0));
  }
  // Rounded-clip uniforms on BOTH programs (uniforms are
  // per-program state; the next op may draw with either). The
  // innermost kMaxRoundedClips rounded clips are passed — deeper
  // nesting than that keeps the scissor bounds and the innermost
  // corners, which are the restrictive ones in practice. The
  // caller's program binding is restored.
  float rects[kMaxRoundedClips * 4] = {};
  float radii[kMaxRoundedClips * 4] = {};
  int count = 0;
  for (size_t i = clips_.size(); i-- > 0 && count < kMaxRoundedClips;) {
    const Clip& c = clips_[i];
    if (c.radius <= 0 && c.radii[0] <= 0 && c.radii[1] <= 0 &&
        c.radii[2] <= 0 && c.radii[3] <= 0)
      continue;
    // Fill from the end so the array stays outermost-first.
    int slot = kMaxRoundedClips - 1 - count;
    rects[slot * 4 + 0] = c.x;
    rects[slot * 4 + 1] = c.y;
    rects[slot * 4 + 2] = c.w;
    rects[slot * 4 + 3] = c.h;
    for (int k = 0; k < 4; k++)
      radii[slot * 4 + k] =
          clampRadius(c.radii[k] >= 0 ? c.radii[k] : c.radius, c.w, c.h);
    count++;
  }
  // Shift the filled tail to the front (shader reads [0, count)).
  if (count > 0 && count < kMaxRoundedClips) {
    int shift = kMaxRoundedClips - count;
    for (int i = 0; i < count; i++) {
      for (int k = 0; k < 4; k++) {
        rects[i * 4 + k] = rects[(i + shift) * 4 + k];
        radii[i * 4 + k] = radii[(i + shift) * 4 + k];
      }
    }
  }
  GLint current = 0;
  glGetIntegerv(GL_CURRENT_PROGRAM, &current);
  glUseProgram(progRect_);
  glUniform4fv(rectClipRect_, kMaxRoundedClips, rects);
  glUniform4fv(rectClipRadius_, kMaxRoundedClips, radii);
  glUniform1f(rectClipCount_, (float)count);
  glUseProgram(progTex_);
  glUniform4fv(texClipRect_, kMaxRoundedClips, rects);
  glUniform4fv(texClipRadius_, kMaxRoundedClips, radii);
  glUniform1f(texClipCount_, (float)count);
  glUseProgram((GLuint)current);
}

void GenesisPresenter::drawQuad(float x0, float y0, float x1, float y1,
                               float u0, float v0, float u1, float v1) {
  float verts[16] = {x0, y0, u0, v0, x1, y0, u1, v0,
                     x0, y1, u0, v1, x1, y1, u1, v1};
  glBindBuffer(GL_ARRAY_BUFFER, vbo_);
  glBufferData(GL_ARRAY_BUFFER, sizeof(verts), verts, GL_STREAM_DRAW);
  glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
}

void GenesisPresenter::drawLiveQuad(const DrawOp& op,
                                    const Painter::ImagePixels* img,
                                    const float* proj) {
  if (!img || img->w <= 0 || img->h <= 0 || img->rgba == nullptr)
    return;
  if (!liveTex_) {
    glGenTextures(1, &liveTex_);
    glBindTexture(GL_TEXTURE_2D, liveTex_);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  } else {
    glBindTexture(GL_TEXTURE_2D, liveTex_);
  }
  glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
  if (img->w != liveTexW_ || img->h != liveTexH_) {
    // Size changed (or first frame): (re)allocate storage.
    // glTexImage2D reallocates every call — doing it per present
    // was a full-frame GPU realloc even for a still page.
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, img->w, img->h, 0, GL_RGBA,
                 GL_UNSIGNED_BYTE, img->rgba);
    liveTexW_ = img->w;
    liveTexH_ = img->h;
    liveTexSrc_ = img->rgba;
    liveTexSeq_ = img->seq;
  } else if (img->rgba != liveTexSrc_ || img->seq != liveTexSeq_) {
    // New frame, same size: upload into existing storage.
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, img->w, img->h, GL_RGBA,
                    GL_UNSIGNED_BYTE, img->rgba);
    liveTexSrc_ = img->rgba;
    liveTexSeq_ = img->seq;
  }
  // Else: the identical cached frame is already in the texture
  // (still page, chrome-only repaint) — no upload at all.
  {
    bool pot = (img->w & (img->w - 1)) == 0 && (img->h & (img->h - 1)) == 0;
    if (op.imageBlurRadius > 0 && (pot || npotOk_)) {
      glGenerateMipmap(GL_TEXTURE_2D);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                      GL_LINEAR_MIPMAP_LINEAR);
    } else {
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    }
  }
  glUseProgram(progTex_);
  glUniformMatrix4fv(texProj_, 1, GL_FALSE, proj);
  setAffineUniforms(texAffine_, texAffineT_, op.transform);
  glUniform1f(texOpacity_, op.opacity);
  glUniform4f(texTint_, 1, 1, 1, 1);
  {
    float r = 1, g = 1, b = 1, a = 1;
    if (op.hasImageTint) rgba01(op.imageTint, r, g, b, a);
    glUniform4f(texImageTint_, r, g, b, a);
    glUniform1f(texImageTintOn_, op.hasImageTint ? 1 : 0);
    glUniform2f(texBlurStep_,
                op.imageBlurRadius > 0
                    ? op.imageBlurRadius * 0.5f / std::max(1.0f, op.w)
                    : 0,
                op.imageBlurRadius > 0
                    ? op.imageBlurRadius * 0.5f / std::max(1.0f, op.h)
                    : 0);
    float srcScale = std::max((float)img->w / std::max(1.0f, op.w),
                              (float)img->h / std::max(1.0f, op.h));
    glUniform1f(texBlurBias_,
                blurBias(op.imageBlurRadius * srcScale));
  }
  glUniform1f(texMode_, 1.0f);
  // borderRadius on the image: mask the quad to the rounded rect
  // in the tex shader (avatars / photos / live previews / map
  // frames round exactly like a View background).
  glUniform4f(texRect_, op.x, op.y, op.w, op.h);
  setRadiiUniform(texRadius_, op);
  glActiveTexture(GL_TEXTURE0);
  glBindTexture(GL_TEXTURE_2D, liveTex_);
  applyClip();
  glBindBuffer(GL_ARRAY_BUFFER, vbo_);
  glEnableVertexAttribArray((GLuint)texPos_);
  glVertexAttribPointer((GLuint)texPos_, 2, GL_FLOAT, GL_FALSE,
                        4 * sizeof(float), (void*)0);
  glEnableVertexAttribArray((GLuint)texUv_);
  glVertexAttribPointer((GLuint)texUv_, 2, GL_FLOAT, GL_FALSE,
                        4 * sizeof(float), (void*)(2 * sizeof(float)));
  int fit = op.imageFit != 0 ? op.imageFit : (op.cover ? 1 : 0);
  ImageFitRect fr = resolveImageFit(op.x, op.y, op.w, op.h, img->w,
                                    img->h, fit, op.imagePosX,
                                    op.imagePosY);
  drawQuad(fr.dstX, fr.dstY, fr.dstX + fr.dstW, fr.dstY + fr.dstH,
           fr.srcX / img->w, fr.srcY / img->h,
           (fr.srcX + fr.srcW) / img->w, (fr.srcY + fr.srcH) / img->h);
  glDisableVertexAttribArray((GLuint)texPos_);
  glDisableVertexAttribArray((GLuint)texUv_);
}

bool GenesisPresenter::present(const std::vector<DrawOp>& ops, uint32_t bg,
                              Painter& textSource) {
  if (!ok_)
    return false;
  long long presentStartMs = nowMs();
  lastPresentSkipped_ = false;
  // Bounded damage/frame-timing logging (at most one line per 5 s
  // while frames flow): partial vs full vs skipped counts, mean
  // damage area as a share of the surface, mean present wall time
  // (swap wait included — that is the number the drag feels), the
  // buffer-age histogram, and partial-vs-full gamma blit counts.
  // The histogram is the device proof of swapchain depth: age 1
  // (GF65 fast release) vs age 2-3 (Mac HD 4000 / second output
  // holding buffers) is exactly the split behind the trail bug.
  auto logDamageStats = [&](long long now) {
    if (damageLogLastMs_ == 0) {
      damageLogLastMs_ = now;
      return;
    }
    if (now - damageLogLastMs_ < 5000 || statFrames_ + statSkipped_ == 0)
      return;
    long long surface = (long long)width_ * height_;
    double areaPct =
        statFrames_ > 0 && surface > 0
            ? 100.0 * (double)statDamageArea_ /
                  ((double)statFrames_ * (double)surface)
            : 0;
    double avgMs =
        statFrames_ > 0 ? (double)statPresentMs_ / (double)statFrames_ : 0;
    logLine("GENESIS damage partial=%lld full=%lld skipped=%lld "
            "avg-area=%.1f%% avg-present=%.1fms "
            "age0=%lld age1=%lld age2=%lld age3=%lld age4+=%lld "
            "age-unknown=%lld blit-partial=%lld blit-full=%lld",
            statPartial_, statFull_, statSkipped_, areaPct, avgMs,
            statAge0_, statAge1_, statAge2_, statAge3_, statAge4Plus_,
            statAgeUnknown_, statBlitPartial_, statBlitFull_);
    statPartial_ = statFull_ = statSkipped_ = 0;
    statDamageArea_ = statPresentMs_ = statFrames_ = 0;
    statAge0_ = statAge1_ = statAge2_ = statAge3_ = 0;
    statAge4Plus_ = statAgeUnknown_ = 0;
    statBlitPartial_ = statBlitFull_ = 0;
    damageLogLastMs_ = now;
  };
  // Damage diff against the last swapped frame. Empty damage is a
  // pixel-identical frame: skip GL and the vsync-blocking swap
  // entirely (the committed buffer already shows this frame).
  damage::Result dmg = damage::compute(prevOps_, hasPrev_, prevBg_, ops,
                                       bg, width_, height_,
                                       forceFullNext_);
  lastDamage_ = dmg;
  if (dmg.empty()) {
    lastPresentSkipped_ = true;
    statSkipped_++;
    logDamageStats(presentStartMs);
    return true;
  }
  float r = 0, g = 0, b = 0, a = 0;
  rgba01(bg, r, g, b, a);
  // L2 gamma: render into the linear-light FBO when it is up (the
  // shaders decode sRGB -> linear, so fixed-function blending is
  // gamma-correct); otherwise the legacy direct path.
  bool linear = gammaFboOk_;
  // Partial redraw needs the retained FBO holding the previous
  // frame. The legacy direct path has no retained surface (the
  // window back buffer is undefined after a swap), so it redraws
  // whole; only its wl_surface damage below is limited. Any
  // full-damage verdict likewise redraws whole.
  bool partial = linear && retainedValid_ && !dmg.full;
  damageClip_ = dmg.rect;
  damageClipActive_ = partial;
  if (linear) {
    glBindFramebuffer(GL_FRAMEBUFFER, gammaFbo_);
    glViewport(0, 0, width_, height_);
    glClearColor(srgbToLin01(r), srgbToLin01(g), srgbToLin01(b), 1.0f);
  } else {
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glViewport(0, 0, width_, height_);
    glClearColor(r, g, b, 1.0f);
  }
  if (partial) {
    // Scissor-clear ONLY the dirty region of the retained frame;
    // everything outside it is already correct and stays.
    glEnable(GL_SCISSOR_TEST);
    glScissor(dmg.rect.x, height_ - dmg.rect.y1(), dmg.rect.w,
              dmg.rect.h);
  } else {
    glDisable(GL_SCISSOR_TEST);
  }
  glClear(GL_COLOR_BUFFER_BIT);
  float proj[16];
  ortho((float)width_, (float)height_, proj);
  clips_.clear();
  applyClip();
  // Tell both programs whether their outputs are linear (FBO) or
  // encoded (legacy direct). Uniforms are per-program state, so one
  // set here covers the whole op loop.
  glUseProgram(progRect_);
  glUniform1f(rectLinear_, linear ? 1.0f : 0.0f);
  setAffineUniforms(rectAffine_, rectAffineT_, Affine{});
  glUseProgram(progTex_);
  glUniform1f(texLinear_, linear ? 1.0f : 0.0f);
  setAffineUniforms(texAffine_, texAffineT_, Affine{});
  glUniform1f(texOpacity_, 1.0f);
  glUniform1f(texBlurBias_, 0.0f);
  for (const DrawOp& op : ops) {
    // Damage-limited replay: ops that cannot touch the dirty rect
    // are already correct in the retained frame. Clip ops always
    // replay so the clip stack is reconstructed exactly, and the
    // damage scissor in applyClip() bounds every replayed op.
    if (partial && !damage::opIntersectsDamage(op, dmg.rect))
      continue;
    switch (op.kind) {
      case DrawOp::Kind::Rect: {
        glUseProgram(progRect_);
        glUniformMatrix4fv(rectProj_, 1, GL_FALSE, proj);
        setAffineUniforms(rectAffine_, rectAffineT_, op.transform);
        float cr = 0, cg = 0, cb = 0, ca = 0;
        rgba01(op.color, cr, cg, cb, ca);
        ca *= op.opacity;
        glUniform4f(rectColor_, cr, cg, cb, ca);
        glUniform4f(rectRect_, op.x, op.y, op.w, op.h);
        setRadiiUniform(rectRadius_, op);
        glUniform1f(rectStrokeWidth_, op.strokeWidth);
        {
          float sr = 0, sg = 0, sb = 0, sa = 0;
          rgba01(op.strokeColor, sr, sg, sb, sa);
          glUniform4f(rectStrokeColor_, sr, sg, sb, sa * op.opacity);
        }
        // Linear gradient (backgroundImage / expo-linear-gradient):
        // axis + resolved stops, computed exactly as the CPU
        // painter's fillGradientRect computes them. Count 0 keeps
        // the solid u_color path.
        int gradCount = (int)op.gradientStops.size();
        if (gradCount > (int)DrawOp::kMaxGradientStops)
          gradCount = (int)DrawOp::kMaxGradientStops;
        glUniform1i(rectGradCount_, gradCount);
        if (gradCount > 0) {
          const float rad =
              op.gradientAngleDeg * 3.14159265358979f / 180.0f;
          const float dx = sinf(rad), dy = -cosf(rad);
          const float len = fabsf(op.w * dx) + fabsf(op.h * dy);
          glUniform3f(rectGradAxis_, dx, dy, len > 0 ? len : 1.0f);
          if (op.gradientRadial) {
            glUniform4f(rectGradRadial_, op.x + op.gradientCx * op.w,
                        op.y + op.gradientCy * op.h,
                        op.gradientRx * op.w, op.gradientRy * op.h);
          } else {
            glUniform4f(rectGradRadial_, 0, 0, 0, 0);
          }
          float stops[DrawOp::kMaxGradientStops * 4];
          float pos[DrawOp::kMaxGradientStops];
          for (int i = 0; i < gradCount; i++) {
            float sr = 0, sg = 0, sb = 0, sa = 0;
            rgba01(op.gradientStops[(size_t)i].color, sr, sg, sb, sa);
            stops[i * 4 + 0] = sr;
            stops[i * 4 + 1] = sg;
            stops[i * 4 + 2] = sb;
            stops[i * 4 + 3] = sa * op.opacity;
            pos[i] = op.gradientStops[(size_t)i].position;
          }
          glUniform4fv(rectGradStops_, gradCount, stops);
          glUniform1fv(rectGradPos_, gradCount, pos);
        }
        applyClip();
        glBindBuffer(GL_ARRAY_BUFFER, vbo_);
        glEnableVertexAttribArray((GLuint)rectPos_);
        glVertexAttribPointer((GLuint)rectPos_, 2, GL_FLOAT, GL_FALSE,
                              4 * sizeof(float), (void*)0);
        drawQuad(op.x, op.y, op.x + op.w, op.y + op.h, 0, 0, 1, 1);
        glDisableVertexAttribArray((GLuint)rectPos_);
        break;
      }
      case DrawOp::Kind::Text: {
        // Same layout math as Painter::drawText (split on \n, line
        // height from the op (0 = the 1.25em legacy factor), baseline
        // = y + line*lineH + fontSize, align within (x, w)) so GPU
        // text lands on the same pixels.
        float lineH =
            op.lineHeight > 0 ? op.lineHeight : op.fontSize * 1.25f;
        size_t start = 0;
        size_t li = 0;
        for (size_t i = 0; i <= op.text.size(); i++) {
          if (i != op.text.size() && op.text[i] != '\n')
            continue;
          std::string line = op.text.substr(start, i - start);
          start = i + 1;
          float lw = textSource.measureTextWidth(
              line, op.fontSize, op.fontBold, op.letterSpacing,
              op.fontMono, op.fontFamily);
          float lx = op.x;
          if (op.align == 1)
            lx = op.x + (op.w - lw) / 2;
          else if (op.align == 2)
            lx = op.x + op.w - lw;
          float baseline = op.y + (float)li * lineH + op.fontSize;
          // L3: the pen is 26.6 fixed point, seeded from the same
          // measured line origin as Painter::drawText, so the two
          // paths place glyphs identically (P8). The fractional
          // part selects the LCD subpixel phase (0..2, one third of
          // a pixel each); phase 3 wraps to phase 0 of the next
          // pixel. LCD glyphs draw in two passes, cut then add
          // (modes 2/3 — ES 2.0 has no dual-source blending): the
          // cut multiplies the destination by (1 - cov) per
          // channel, the add adds tint*cov per channel, which
          // composes to the per-channel gamma-correct blend.
          // The blend func is restored to the standard
          // SRC_ALPHA/ONE_MINUS_SRC_ALPHA after each LCD glyph so
          // the next op draws normally.
          int pen26 = (int)lroundf(lx * 64.0f);
          const int tracking26 = (int)lroundf(op.letterSpacing * 64.0f);
          float cr = 0, cg = 0, cb = 0, ca = 0;
          rgba01(op.color, cr, cg, cb, ca);
          size_t j = 0;
          while (j < line.size()) {
            uint32_t cp = 0;
            j += utf8DecodeLocal(line, j, cp);
            int penInt = pen26 >> 6;
            int phase = (int)(((pen26 & 63) * 3 + 32) >> 6);
            if (phase == 3) {
              phase = 0;
              penInt += 1;
            }
            // VS16/VS15 lookahead, matching Painter::drawText: a
            // following U+FE0F promotes the base to the colour emoji
            // face (❤️), U+FE0E demotes it to text. The steering
            // rides in phase bits 2/3, which glyphFor interprets;
            // the modifier itself renders as an empty zero-advance
            // glyph on the next iteration. Without this peek the
            // presenter drew ❤️ as the monochrome DejaVu heart while
            // the CPU painter drew it in colour.
            if (j < line.size()) {
              uint32_t next = 0;
              utf8DecodeLocal(line, j, next);
              if (next == 0xFE0F)
                phase |= 4;
              else if (next == 0xFE0E)
                phase |= 8;
            }
            float u0 = 0, v0 = 0, u1 = 0, v1 = 0;
            int gw = 0, gh = 0, bl = 0, bt = 0, adv26 = 0;
            bool colorGlyph = false;
            bool lcdGlyph = false;
            if (!atlasGlyph(cp, op.fontSize, op.fontBold, op.fontMono,
                            op.fontFamily, phase, op.fontItalic,
                            textSource, u0, v0, u1,
                            v1, gw, gh, bl, bt, adv26, colorGlyph,
                            lcdGlyph))
              continue;
            if (gw > 0 && gh > 0) {
              float gx = (float)penInt + (float)bl;
              float gy = floorf(baseline) - (float)bt;
              glUseProgram(progTex_);
              glUniformMatrix4fv(texProj_, 1, GL_FALSE, proj);
              setAffineUniforms(texAffine_, texAffineT_, op.transform);
              // Mode 0 reads tint.a (scaled here); modes 1/2/3 read
              // u_opacity (colour glyph: opacity; LCD: alpha*opacity).
              glUniform1f(texOpacity_,
                          lcdGlyph ? ca * op.opacity : op.opacity);
              glUniform4f(texTint_, cr, cg, cb, ca * op.opacity);
              glUniform1f(texImageTintOn_, 0);
              glUniform2f(texBlurStep_, 0, 0);
              glUniform1f(texBlurBias_, 0.0f);
              glUniform4f(texRect_, gx, gy, (float)gw, (float)gh);
              glUniform4f(texRadius_, 0.0f, 0.0f, 0.0f, 0.0f);
              // Color glyphs draw from the RGBA atlas through the
              // mode-1 (untinted RGBA) path — the glyph's own
              // colors, never the text tint — exactly like a static
              // image. Monochrome glyphs keep the coverage atlas:
              // LCD glyphs take the two-pass mode-2/3 path,
              // grayscale glyphs the tinted mode-0 path.
              glActiveTexture(GL_TEXTURE0);
              glBindTexture(GL_TEXTURE_2D,
                            colorGlyph ? atlasColorTex_ : atlasTex_);
              applyClip();
              glBindBuffer(GL_ARRAY_BUFFER, vbo_);
              glEnableVertexAttribArray((GLuint)texPos_);
              glVertexAttribPointer((GLuint)texPos_, 2, GL_FLOAT, GL_FALSE,
                                    4 * sizeof(float), (void*)0);
              glEnableVertexAttribArray((GLuint)texUv_);
              glVertexAttribPointer((GLuint)texUv_, 2, GL_FLOAT, GL_FALSE,
                                    4 * sizeof(float),
                                    (void*)(2 * sizeof(float)));
              if (lcdGlyph) {
                glUniform1f(texMode_, 2.0f);
                glBlendFuncSeparate(GL_ZERO, GL_ONE_MINUS_SRC_COLOR,
                                    GL_ZERO, GL_ONE);
                drawQuad(gx, gy, gx + (float)gw, gy + (float)gh, u0, v0,
                         u1, v1);
                glUniform1f(texMode_, 3.0f);
                glBlendFuncSeparate(GL_ONE, GL_ONE, GL_ZERO, GL_ONE);
                drawQuad(gx, gy, gx + (float)gw, gy + (float)gh, u0, v0,
                         u1, v1);
                glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
              } else {
                glUniform1f(texMode_, colorGlyph ? 1.0f : 0.0f);
                drawQuad(gx, gy, gx + (float)gw, gy + (float)gh, u0, v0,
                         u1, v1);
              }
              glDisableVertexAttribArray((GLuint)texPos_);
              glDisableVertexAttribArray((GLuint)texUv_);
            }
            pen26 += adv26 + tracking26;
          }
          li++;
        }
        break;
      }
      case DrawOp::Kind::Image: {
        int iw = 0, ih = 0;
        uint32_t tex = imageTexture(op.asset, textSource, iw, ih);
        if (!tex)
          break;
        glUseProgram(progTex_);
        glUniformMatrix4fv(texProj_, 1, GL_FALSE, proj);
        setAffineUniforms(texAffine_, texAffineT_, op.transform);
        glUniform1f(texOpacity_, op.opacity);
        glUniform4f(texTint_, 1, 1, 1, 1);
        {
          float r = 1, g = 1, b = 1, a = 1;
          if (op.hasImageTint) rgba01(op.imageTint, r, g, b, a);
          glUniform4f(texImageTint_, r, g, b, a);
          glUniform1f(texImageTintOn_, op.hasImageTint ? 1 : 0);
          glUniform2f(texBlurStep_,
                      op.imageBlurRadius > 0
                          ? op.imageBlurRadius * 0.5f / std::max(1.0f, op.w)
                          : 0,
                      op.imageBlurRadius > 0
                          ? op.imageBlurRadius * 0.5f / std::max(1.0f, op.h)
                          : 0);
          float srcScale = std::max((float)iw / std::max(1.0f, op.w),
                                    (float)ih / std::max(1.0f, op.h));
          glUniform1f(texBlurBias_,
                      blurBias(op.imageBlurRadius * srcScale));
        }
        glUniform1f(texMode_, 1.0f);
        // borderRadius on the image: mask the quad to the
        // rounded rect in the tex shader (avatars / photos /
        // live previews round exactly like a View background).
        glUniform4f(texRect_, op.x, op.y, op.w, op.h);
        setRadiiUniform(texRadius_, op);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, tex);
        applyClip();
        glBindBuffer(GL_ARRAY_BUFFER, vbo_);
        glEnableVertexAttribArray((GLuint)texPos_);
        glVertexAttribPointer((GLuint)texPos_, 2, GL_FLOAT, GL_FALSE,
                              4 * sizeof(float), (void*)0);
        glEnableVertexAttribArray((GLuint)texUv_);
        glVertexAttribPointer((GLuint)texUv_, 2, GL_FLOAT, GL_FALSE,
                              4 * sizeof(float), (void*)(2 * sizeof(float)));
        int fit = op.imageFit != 0 ? op.imageFit : (op.cover ? 1 : 0);
        ImageFitRect fr = resolveImageFit(op.x, op.y, op.w, op.h, iw,
                                          ih, fit, op.imagePosX,
                                          op.imagePosY);
        drawQuad(fr.dstX, fr.dstY, fr.dstX + fr.dstW,
                 fr.dstY + fr.dstH, fr.srcX / iw, fr.srcY / ih,
                 (fr.srcX + fr.srcW) / iw, (fr.srcY + fr.srcH) / ih);
        glDisableVertexAttribArray((GLuint)texPos_);
        glDisableVertexAttribArray((GLuint)texUv_);
        break;
      }
      case DrawOp::Kind::LiveImage: {
        // Live camera frame; no frame yet draws nothing, like the
        // CPU painter.
        drawLiveQuad(op, textSource.liveCameraPixels(), proj);
        break;
      }
      case DrawOp::Kind::LiveVideoImage: {
        // Video surface selected by the op's asset (videod SHM
        // segment, or the calls /sevyn-remote-video segment); an
        // illegal name or no frame yet draws nothing.
        drawLiveQuad(op, textSource.liveVideoPixels(op.asset), proj);
        break;
      }
      case DrawOp::Kind::MapFrame: {
        // Sevyn Maps S4: native map frame selected by the op's
        // asset (/sevyn-map-<id>, id 1..4 — the painter's
        // allow-list); an illegal name or no frame yet draws
        // nothing, like the CPU painter.
        drawLiveQuad(op, textSource.liveMapPixels(op.asset), proj);
        break;
      }
      case DrawOp::Kind::WebFrame: {
        // Sevyn Browser: native web page frame selected by the
        // op's asset (/sevyn-web-<id>, id 1..4 — the painter's
        // allow-list); an illegal name or no frame yet draws
        // nothing, like the CPU painter.
        drawLiveQuad(op, textSource.liveWebPixels(op.asset), proj);
        break;
      }
      case DrawOp::Kind::GameFrame: {
        // Engine slice 2: native wgpu game frame selected by the
        // op's asset (/sevyn-game-<id>, id 1..4 — the painter's
        // allow-list); an illegal name or no frame yet draws
        // nothing, like the CPU painter.
        drawLiveQuad(op, textSource.liveGamePixels(op.asset), proj);
        break;
      }
      case DrawOp::Kind::BackdropBlur: {
        // expo-blur BlurView: copy the frame so far and redraw
        // the rect sampling it blurred (tex mode 4). Only the
        // rect (transformed bounds) expanded by the kernel reach
        // plus the mip footprint is copied, into a mipmapped
        // texture sized to the copy (exact size with
        // OES_texture_npot, next power of two without — GLES2
        // only mipmaps POT textures otherwise). Each shader tap
        // is mip-biased by log2(step) so it area-averages a
        // step-sized block; the old plain-LINEAR taps ~13px
        // apart point-sampled the backdrop and aliased the
        // Launcher wallpaper into visible squares (2027-01-01).
        // Storage reallocates only when the copy size bucket
        // changes (glCopyTexImage2D reallocates every call; dock
        // hover replays this at frame rate and it spun the GF65
        // fans). If the copy cannot be made the tint rect still
        // paints — obscuring is the contract (Crew privacy),
        // transparency is never the fallback.
        float step = std::max(1.5f, op.blurRadius * 0.4667f);
        float bx, by, bw, bh;
        op.transform.bounds(op.x, op.y, op.w, op.h, bx, by, bw, bh);
        // Kernel reach 3*step + mip footprint ~2*step + margin:
        // a tap's averaged block must stay inside copied pixels.
        int pad = (int)ceilf(6.0f * step) + 2;
        int cx0 = std::max(0, (int)floorf(bx) - pad);
        int cy0 = std::max(0, (int)floorf(by) - pad);
        int cx1 = std::min(width_, (int)ceilf(bx + bw) + pad);
        int cy1 = std::min(height_, (int)ceilf(by + bh) + pad);
        int copyW = std::max(1, cx1 - cx0);
        int copyH = std::max(1, cy1 - cy0);
        int texW = npotOk_ ? copyW : nextPow2(copyW);
        int texH = npotOk_ ? copyH : nextPow2(copyH);
        if (!blurTex_) {
          glGenTextures(1, &blurTex_);
          glBindTexture(GL_TEXTURE_2D, blurTex_);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
          glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        } else {
          glBindTexture(GL_TEXTURE_2D, blurTex_);
        }
        if (blurTexW_ != texW || blurTexH_ != texH) {
          // Zero-filled so POT padding outside the copy is a
          // defined colour, never stale frame garbage.
          std::vector<uint8_t> zeros((size_t)texW * texH * 4, 0);
          glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
          glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, texW, texH, 0, GL_RGBA,
                       GL_UNSIGNED_BYTE, zeros.data());
          blurTexW_ = texW;
          blurTexH_ = texH;
        }
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                        GL_LINEAR_MIPMAP_LINEAR);
        if (cx1 > cx0 && cy1 > cy0) {
          glDisable(GL_SCISSOR_TEST);
          // Framebuffer y is bottom-up; the copy lands at the
          // texture origin in framebuffer orientation (v=0 is
          // the copy's bottom edge, screen y = cy1).
          glCopyTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, cx0, height_ - cy1,
                              copyW, copyH);
          // POT padding past the right/top surface edge: replicate
          // the edge column/row so mip generation there averages
          // edge pixels, not the zero fill (darkened border).
          if (texW > copyW && cx1 == width_) {
            int cols = std::min(pad, texW - copyW);
            for (int i = 0; i < cols; i++)
              glCopyTexSubImage2D(GL_TEXTURE_2D, 0, copyW + i, 0,
                                  width_ - 1, height_ - cy1, 1, copyH);
          }
          if (texH > copyH && cy0 == 0) {
            int rows = std::min(pad, texH - copyH);
            for (int i = 0; i < rows; i++)
              glCopyTexSubImage2D(GL_TEXTURE_2D, 0, 0, copyH + i, cx0,
                                  height_ - 1, copyW, 1);
          }
          glGenerateMipmap(GL_TEXTURE_2D);
        }
        glUseProgram(progTex_);
        glUniformMatrix4fv(texProj_, 1, GL_FALSE, proj);
        setAffineUniforms(texAffine_, texAffineT_, op.transform);
        glUniform1f(texOpacity_, op.opacity);
        float cr = 0, cg = 0, cb = 0, ca = 0;
        rgba01(op.color, cr, cg, cb, ca);
        glUniform4f(texTint_, cr, cg, cb, ca);
        glUniform1f(texImageTintOn_, 0);
        glUniform1f(texMode_, 4.0f);
        glUniform4f(texRect_, op.x, op.y, op.w, op.h);
        setRadiiUniform(texRadius_, op);
        glUniform2f(texBlurStep_, step / (float)texW, step / (float)texH);
        glUniform1f(texBlurBias_, blurBias(step));
        glUniform2f(texBlurTexSize_, (float)texW, (float)texH);
        glUniform4f(texBlurCopy_, (float)cx0, (float)cy1, (float)copyW,
                    (float)copyH);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, blurTex_);
        applyClip();
        glBindBuffer(GL_ARRAY_BUFFER, vbo_);
        glEnableVertexAttribArray((GLuint)texPos_);
        glVertexAttribPointer((GLuint)texPos_, 2, GL_FLOAT, GL_FALSE,
                              4 * sizeof(float), (void*)0);
        glEnableVertexAttribArray((GLuint)texUv_);
        glVertexAttribPointer((GLuint)texUv_, 2, GL_FLOAT, GL_FALSE,
                              4 * sizeof(float), (void*)(2 * sizeof(float)));
        // Mode 4 samples by v_screen, not v_uv; UVs are nominal.
        drawQuad(op.x, op.y, op.x + op.w, op.y + op.h, 0, 0, 1, 1);
        glDisableVertexAttribArray((GLuint)texPos_);
        glDisableVertexAttribArray((GLuint)texUv_);
        break;
      }
      case DrawOp::Kind::PushClip: {
        // Keep the whole stack (radius included): applyClip
        // intersects the rects for the scissor and passes the
        // rounded entries to the shaders, so nesting composes
        // instead of squaring the corners back off.
        float cbx, cby, cbw, cbh;
        op.transform.bounds(op.x, op.y, op.w, op.h, cbx, cby, cbw, cbh);
        clips_.push_back(
            Clip{op.x, op.y, op.w, op.h, op.radius,
                         {op.radii[0], op.radii[1], op.radii[2], op.radii[3]},
                         cbx, cby, cbw, cbh});
        applyClip();
        break;
      }
      case DrawOp::Kind::PopClip: {
        if (!clips_.empty())
          clips_.pop_back();
        applyClip();
        break;
      }
    }
  }
  glUseProgram(0);
  glBindTexture(GL_TEXTURE_2D, 0);
  glBindBuffer(GL_ARRAY_BUFFER, 0);
  // Buffer age of the back buffer we are about to swap into:
  // which presented frame it still holds (EGL_EXT_buffer_age).
  // Queried on every present (full frames too — the histogram
  // must show the machine's real swapchain depth, not only the
  // partial frames). -1 = unknown (no extension / query failed);
  // 0 = contents undefined. Both plan a fullscreen blit.
  int bufferAge = -1;
  if (bufferAgeFn_) {
    EGLint age = 0;
    // EGL_BUFFER_AGE_EXT.
    if (eglQuerySurface((EGLDisplay)eglDisplay_,
                        (EGLSurface)eglSurface_, 0x313D, &age) &&
        age >= 0)
      bufferAge = (int)age;
  }
  // L2 gamma: encode the linear frame back to sRGB for the window
  // surface. The blit is a 1:1 quad with NEAREST sampling (no
  // filtering) and flipped V (the FBO's row 0 is the bottom of the
  // frame; the quad's top edge samples v=1).
  //
  // Partial-blit rule (Mac trail/alternation fix, 2026-12-14):
  // the blit may cover less than the fullscreen ONLY by the
  // accumulated-damage plan for the back buffer's age — age 1
  // blits this frame's damage, age 2 the union of this and the
  // previous frame's damage, and so on (damage::History).
  // eglSwapBuffersWithDamage NEVER arms a partial blit: it is a
  // hint about the changed region and does not guarantee the
  // back buffer outside the rect holds the previous frame — at
  // age 2-3 (HD 4000 presenting slowly, a second output holding
  // buffers) the old `swapWithDamage || ageOne` rule committed
  // frame N-2/N-3 pixels everywhere outside the rect, which is
  // the alternating blank/content window and the accumulating
  // cursor trail Kevon filmed. The GF65 releases fast enough to
  // get age 1, so it was accidentally correct there. Unknown
  // age, age 0, an age older than the ring, a full-damage frame,
  // or an accumulated rect past the area threshold all blit
  // fullscreen from the retained FBO — the op replay into the
  // FBO stays damage-limited either way.
  bool partialBlit = false;
  damage::Rect blitRect{0, 0, width_, height_};
  if (linear) {
    if (partial) {
      damage::BlitPlan plan =
          damageHistory_.plan(dmg.rect, bufferAge, width_, height_);
      blitRect = plan.rect;
      partialBlit = plan.partial;
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glViewport(0, 0, width_, height_);
    glDisable(GL_SCISSOR_TEST);
    glUseProgram(progBlit_);
    glUniformMatrix4fv(blitProj_, 1, GL_FALSE, proj);
    setAffineUniforms(blitAffine_, blitAffineT_, Affine{});
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, gammaTex_);
    glUniform1i(blitTex_, 0);
    glBindBuffer(GL_ARRAY_BUFFER, vbo_);
    glEnableVertexAttribArray((GLuint)blitPos_);
    glVertexAttribPointer((GLuint)blitPos_, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(float), (void*)0);
    glEnableVertexAttribArray((GLuint)blitUv_);
    glVertexAttribPointer((GLuint)blitUv_, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(float), (void*)(2 * sizeof(float)));
    drawQuad((float)blitRect.x, (float)blitRect.y, (float)blitRect.x1(),
             (float)blitRect.y1(), (float)blitRect.x / (float)width_,
             1.0f - (float)blitRect.y / (float)height_,
             (float)blitRect.x1() / (float)width_,
             1.0f - (float)blitRect.y1() / (float)height_);
    glDisableVertexAttribArray((GLuint)blitPos_);
    glDisableVertexAttribArray((GLuint)blitUv_);
    glBindTexture(GL_TEXTURE_2D, 0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    glUseProgram(0);
  }
  EGLDisplay dpy = (EGLDisplay)eglDisplay_;
  EGLSurface surf = (EGLSurface)eglSurface_;
  // Partial wl_surface damage on commit is recorded by the caller
  // (Wayland::doPresent) before this present: the swap commits, so
  // the damage must already be pending state. It lives there, not
  // here, because the presenter tests drive init() with a fake
  // wl_surface on the surfaceless EGL platform — the presenter
  // must never dereference surface_ itself.
  bool swapped = false;
  if (partialBlit && swapWithDamageFn_) {
    using SwapWithDamageFn =
        EGLBoolean (*)(EGLDisplay, EGLSurface, const EGLint*, EGLint);
    // Tell the driver the region actually blitted — the
    // ACCUMULATED rect, not just this frame's damage: the pixels
    // between the two rects were rewritten too, and the driver
    // must not treat them as preserved-from-before. (The
    // wl_surface damage the caller recorded stays this frame's
    // damage — against the last committed frame, that is the
    // region that changed; the committed buffer itself is now
    // correct everywhere.) EGL damage rects use a bottom-left
    // origin (glScissor space).
    EGLint rects[4] = {blitRect.x, height_ - blitRect.y1(), blitRect.w,
                       blitRect.h};
    swapped = reinterpret_cast<SwapWithDamageFn>(swapWithDamageFn_)(
                  dpy, surf, rects, 1) == EGL_TRUE;
  } else {
    swapped = eglSwapBuffers(dpy, surf) == EGL_TRUE;
  }
  damageClipActive_ = false;
  if (!swapped) {
    logLine("GENESIS eglSwapBuffers failed (0x%x)", eglGetError());
    invalidateDamage();
    return false;
  }
  GLenum err = glGetError();
  if (err != GL_NO_ERROR) {
    logLine("GENESIS GL error after present: 0x%x", err);
    invalidateDamage();
    return false;
  }
  // The swapped frame is the new retained truth.
  prevOps_ = ops;
  prevBg_ = bg;
  hasPrev_ = true;
  forceFullNext_ = false;
  retainedValid_ = linear;
  // Record this frame's damage for future accumulated blits —
  // only now, after the swap actually committed it (a failed
  // swap invalidates and clears the ring instead). The legacy
  // direct path has no retained FBO to blit from, so its frames
  // clear the ring rather than seed plans they cannot serve.
  if (linear)
    damageHistory_.record(dmg.rect);
  else
    damageHistory_.clear();
  statFrames_++;
  statDamageArea_ += dmg.rect.area();
  statPresentMs_ += nowMs() - presentStartMs;
  if (dmg.full)
    statFull_++;
  else
    statPartial_++;
  if (bufferAge < 0)
    statAgeUnknown_++;
  else if (bufferAge == 0)
    statAge0_++;
  else if (bufferAge == 1)
    statAge1_++;
  else if (bufferAge == 2)
    statAge2_++;
  else if (bufferAge == 3)
    statAge3_++;
  else
    statAge4Plus_++;
  if (linear) {
    if (partialBlit)
      statBlitPartial_++;
    else
      statBlitFull_++;
  }
  logDamageStats(nowMs());
  presents_++;
  long long now = nowMs();
  if (fpsWindowStartMs_ == 0)
    fpsWindowStartMs_ = now;
  fpsWindowPresents_++;
  if (presents_ == 1)
    logLine("GENESIS first present %dx%d", width_, height_);
  // Log a frame-rate sample every 10 presents, or 30 s after the
  // first present in the window — whichever comes first. The shell
  // presents on state changes, not on a timer, so a count-only
  // window might never fill on an idle desktop; the time bound is
  // also evaluated on the host main-loop tick (maybeLogFps), so the
  // check sees a sample whenever frames flow at all. The number is
  // a liveness signal under TCG/llvmpipe, never a bar: only the
  // GF65 proves 60 fps.
  if (fpsWindowPresents_ >= 10 ||
      (fpsWindowPresents_ >= 1 && now - fpsWindowStartMs_ >= 30000))
    logFpsSample(now);
  return true;
}

void GenesisPresenter::logFpsSample(long long now) {
  long long dt = now - fpsWindowStartMs_;
  if (dt > 0)
    fps_ = (double)fpsWindowPresents_ * 1000.0 / (double)dt;
  logLine("GENESIS fps %.1f (presents=%lld)", fps_, presents_);
  fpsWindowStartMs_ = now;
  fpsWindowPresents_ = 0;
}

void GenesisPresenter::maybeLogFps() {
  if (fpsWindowStartMs_ == 0 || fpsWindowPresents_ == 0)
    return;
  long long now = nowMs();
  if (now - fpsWindowStartMs_ >= 30000)
    logFpsSample(now);
}

#else // !SEVYN_HAVE_EGL

// Stub build (no EGL headers on the build host): Genesis is never
// available, so every host keeps the CPU painter. The M12 builder
// defines SEVYN_HAVE_EGL; the other image builders do not, and must
// keep linking — which is why this stub exists instead of an #ifdef
// at the Wayland call site.
bool GenesisPresenter::init(wl_display*, wl_surface*, int, int) {
  return false;
}

void GenesisPresenter::resize(int, int) {}

void GenesisPresenter::shutdown() {}

void GenesisPresenter::invalidateDamage() {}

void GenesisPresenter::maybeLogFps() {}

bool GenesisPresenter::present(const std::vector<DrawOp>&, uint32_t,
                              Painter&) {
  return false;
}

#endif // SEVYN_HAVE_EGL

} // namespace sevyn
