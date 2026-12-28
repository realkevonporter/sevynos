// SevynOS v2 B1b/B1c — SchedulerDelegate implementation (see the header
// for the pull discipline: only schedulerShouldRenderTransactions pulls).
#include "sevyn-scheduler-delegate.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

#include <react/renderer/mounting/MountingCoordinator.h>
#include <react/renderer/mounting/MountingTransaction.h>
#include <react/renderer/mounting/ShadowViewMutation.h>

#include "common.h"

namespace sevyn::fabric {

namespace {

// The Fabric-only log marker (DESIGN.md §8 open question, chosen by
// the build). The m9 Fabric check (B1c) asserts this marker — it is
// the proof the mount went through Fabric, not just that pixels
// appeared (the m9 false-green lesson: a green check only proves what
// it asserts, so the marker must be Fabric-only).
constexpr const char* kMarker = "SEVYN_FABRIC_MOUNT";

const char* mutationTypeName(facebook::react::ShadowViewMutation::Type type) {
  using Type = facebook::react::ShadowViewMutation::Type;
  switch (type) {
    case Type::Create:
      return "Create";
    case Type::Delete:
      return "Delete";
    case Type::Insert:
      return "Insert";
    case Type::Remove:
      return "Remove";
    case Type::Update:
      return "Update";
  }
  return "?";
}

// The view a mutation is about: the new child for Create/Insert/
// Update, the old child for Delete/Remove.
const facebook::react::ShadowView& mutationView(
    const facebook::react::ShadowViewMutation& mutation) {
  using Type = facebook::react::ShadowViewMutation::Type;
  if (mutation.type == Type::Delete || mutation.type == Type::Remove)
    return mutation.oldChildShadowView;
  return mutation.newChildShadowView;
}

// Packed animated value -> float. Numbers pass through; strings
// carry units ("50%" percent translate, "45deg"/"1rad" rotate from
// string interpolations). `percent` reports a % suffix.
bool packedFloat(const folly::dynamic& v, float& out, bool& percent) {
  percent = false;
  if (v.isNumber()) {
    out = (float)v.asDouble();
    return std::isfinite(out);
  }
  if (!v.isString())
    return false;
  const std::string str = v.asString();
  char* end = nullptr;
  double n = std::strtod(str.c_str(), &end);
  if (end == str.c_str() || !std::isfinite(n))
    return false;
  std::string suffix = end;
  if (suffix == "%") {
    percent = true;
  } else if (suffix == "deg") {
    n = n * 3.14159265358979 / 180.0; // to radians (packed form)
  } else if (!suffix.empty() && suffix != "rad" && suffix != "px") {
    return false;
  }
  out = (float)n;
  return true;
}

// Packed transform: [{translateX: n|"50%"}, {scale: n}, {scaleX: n},
// {rotateZ: radians|"45deg"}, {skewX: radians}, {matrix: [16]}]
// (TransformUtils::updateTransformProps). rotateX/rotateY/perspective
// have no 2D affine form and are skipped (named in the log via the
// caller's dropped flag). False only when the value is not an array.
bool parsePackedTransform(const folly::dynamic& v,
                          SevynMount::AnimatedOverride& override,
                          bool& dropped3d) {
  if (!v.isArray())
    return false;
  using Op = SevynMount::AnimatedTransformOp;
  for (const auto& entry : v) {
    if (!entry.isObject())
      continue;
    for (const auto& item : entry.items()) {
      const std::string key = item.first.asString();
      const folly::dynamic& val = item.second;
      float n = 0;
      bool pct = false;
      Op op;
      if (key == "translateX" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Translate; op.x = n; op.xPercent = pct;
      } else if (key == "translateY" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Translate; op.y = n; op.yPercent = pct;
      } else if (key == "scale" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Scale; op.x = n; op.y = n;
      } else if (key == "scaleX" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Scale; op.x = n; op.y = 1;
      } else if (key == "scaleY" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Scale; op.x = 1; op.y = n;
      } else if ((key == "rotate" || key == "rotateZ") &&
                 packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Rotate; op.angle = n;
      } else if (key == "skewX" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Skew; op.x = n;
      } else if (key == "skewY" && packedFloat(val, n, pct)) {
        op.kind = Op::Kind::Skew; op.y = n;
      } else if (key == "matrix" && val.isArray()) {
        // 16 = column-major 4x4 (Transform::operator dynamic);
        // 6 = [a b c d tx ty]. Anything else is dropped.
        std::vector<float> m;
        for (const auto& e : val) {
          float f = 0; bool p2 = false;
          if (!packedFloat(e, f, p2)) { m.clear(); break; }
          m.push_back(f);
        }
        if (m.size() == 16) {
          op.kind = Op::Kind::Matrix;
          op.matrix.a = m[0]; op.matrix.b = m[1];
          op.matrix.c = m[4]; op.matrix.d = m[5];
          op.matrix.tx = m[12]; op.matrix.ty = m[13];
        } else if (m.size() == 6) {
          op.kind = Op::Kind::Matrix;
          op.matrix.a = m[0]; op.matrix.b = m[1];
          op.matrix.c = m[2]; op.matrix.d = m[3];
          op.matrix.tx = m[4]; op.matrix.ty = m[5];
        } else {
          dropped3d = true;
          continue;
        }
      } else {
        // rotateX / rotateY / perspective / translateZ / scaleZ:
        // no 2D form — visible in the log, never silent.
        dropped3d = true;
        continue;
      }
      override.transformOps.push_back(op);
    }
  }
  override.hasTransform = true;
  return true;
}
} // namespace

SevynSchedulerDelegate::SevynSchedulerDelegate(
    std::shared_ptr<SevynTextLayoutManager> textLayoutManager,
    std::shared_ptr<SevynTextInputSessions> textInputSessions,
    std::shared_ptr<SevynMapSessions> mapSessions,
    std::shared_ptr<SevynWebSessions> webSessions)
    : mount_(std::make_unique<SevynMount>(
          std::move(textLayoutManager), std::move(textInputSessions),
          std::move(mapSessions), std::move(webSessions))) {}

void SevynSchedulerDelegate::setPresentCallback(PresentCallback callback) {
  present_ = std::move(callback);
}

void SevynSchedulerDelegate::setCommandHandler(
    std::function<void(
        facebook::react::Tag, const std::string&, const folly::dynamic&)>
        handler) {
  commandHandler_ = std::move(handler);
}

void SevynSchedulerDelegate::represent() {
  if (!present_)
    return;
  uint32_t bg = 0x0b0b0fff;
  auto ops = mount_->buildOps(bg);
  if (ops.empty())
    return; // teardown guard, same as the commit path below
  animatedPresentPending_ = false;
  present_(ops, bg);
  logLine("FABRIC mount represent ops=%zu", ops.size());
}

void SevynSchedulerDelegate::flushAnimatedPresent() {
  if (!animatedPresentPending_ || !mount_ || !present_)
    return;
  animatedPresentPending_ = false;
  uint32_t bg = 0x0b0b0fff;
  auto ops = mount_->buildOps(bg);
  if (ops.empty())
    return;
  present_(ops, bg);
}

bool SevynSchedulerDelegate::scrollAt(float x, float y, float dx, float dy) {
  if (!mount_ || !mount_->scrollAt(x, y, dx, dy))
    return false;
  represent();
  return true;
}

std::optional<size_t> SevynSchedulerDelegate::textInputLineMove(
    facebook::react::Tag tag, size_t cursorCp, int deltaLines) const {
  if (!mount_)
    return std::nullopt;
  return mount_->textInputLineMove(tag, cursorCp, deltaLines);
}

std::optional<size_t> SevynSchedulerDelegate::textInputOffsetAtPoint(
    facebook::react::Tag tag, float x, float y) const {
  if (!mount_)
    return std::nullopt;
  return mount_->textInputOffsetAtPoint(tag, x, y);
}

bool SevynSchedulerDelegate::scrollToTag(
    facebook::react::Tag tag, float x, float y, bool animated) {
  if (!mount_ || !mount_->scrollToTag(tag, x, y, animated))
    return false;
  represent();
  return true;
}

bool SevynSchedulerDelegate::scrollToEndTag(
    facebook::react::Tag tag, bool animated) {
  if (!mount_ || !mount_->scrollToEndTag(tag, animated))
    return false;
  represent();
  return true;
}

void SevynSchedulerDelegate::tickModals() {
  if (mount_ && mount_->tickModals())
    represent();
}
bool SevynSchedulerDelegate::requestCloseTopModal() {
  return mount_ && mount_->requestCloseTopModal();
}
void SevynSchedulerDelegate::tickScrollEvents() {
  if (mount_ && mount_->tickScrollEvents())
    represent();
}
bool SevynSchedulerDelegate::switchTap(facebook::react::Tag tag) {
  if (!mount_ || !mount_->switchTap(tag))
    return false;
  represent();
  return true;
}
bool SevynSchedulerDelegate::switchDrag(
    facebook::react::Tag tag, int phase, float x) {
  if (!mount_ || !mount_->switchDrag(tag, phase, x))
    return false;
  represent();
  return true;
}
bool SevynSchedulerDelegate::setSwitchNativeValue(
    facebook::react::Tag tag, bool value) {
  if (!mount_ || !mount_->setSwitchNativeValue(tag, value))
    return false;
  represent();
  return true;
}
bool SevynSchedulerDelegate::setNativeRefreshing(
    facebook::react::Tag tag, bool refreshing) {
  if (!mount_ || !mount_->setNativeRefreshing(tag, refreshing))
    return false;
  represent();
  return true;
}
void SevynSchedulerDelegate::tickControls() {
  if (!mount_)
    return;
  bool dirty = mount_->tickControls();
  // Paint-time colour: a scheme flip recolours dynamic colours
  // with no JS commit — re-present the retained tree.
  if (mount_->tickColorScheme())
    dirty = true;
  if (dirty)
    represent();
}
bool SevynSchedulerDelegate::setDrawerOpen(
    facebook::react::Tag tag, bool open) {
  if (!mount_ || !mount_->setDrawerOpen(tag, open))
    return false;
  represent();
  return true;
}
facebook::react::Tag SevynSchedulerDelegate::drawerGestureTagAt(
    float x, float y) const {
  return mount_ ? mount_->drawerGestureTagAt(x, y) : 0;
}
bool SevynSchedulerDelegate::drawerDrag(
    facebook::react::Tag tag, int phase, float x, float y) {
  if (!mount_ || !mount_->drawerDrag(tag, phase, x, y))
    return false;
  represent();
  return true;
}
bool SevynSchedulerDelegate::setOverlayHighlights(
    facebook::react::Tag tag, std::vector<SevynMount::OverlayRect> rects) {
  if (!mount_ || !mount_->setOverlayHighlights(tag, std::move(rects)))
    return false;
  represent();
  return true;
}
bool SevynSchedulerDelegate::clearOverlayHighlights(
    facebook::react::Tag tag) {
  if (!mount_ || !mount_->clearOverlayHighlights(tag))
    return false;
  represent();
  return true;
}
void SevynSchedulerDelegate::setSafeAreaInsets(
    float top, float right, float bottom, float left) {
  if (mount_)
    mount_->setSafeAreaInsets(top, right, bottom, left);
}

facebook::react::Tag SevynSchedulerDelegate::hitTest(float x, float y) const {
  if (!mount_)
    return 0;
  return mount_->hitTest(x, y);
}

bool SevynSchedulerDelegate::frameRectFor(
    facebook::react::Tag tag, float* x, float* y, float* width,
    float* height) const {
  if (!mount_)
    return false;
  return mount_->frameRectFor(tag, x, y, width, height);
}

void SevynSchedulerDelegate::schedulerDidFinishTransaction(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // Observation only — never pull here (see the header). The surface
  // id is the only stable fact at this point; the mutations are logged
  // by schedulerShouldRenderTransactions when the transaction is pulled.
  logLine("%s surface=%d txn-finished", kMarker, mountingCoordinator->getSurfaceId());
}

void SevynSchedulerDelegate::schedulerShouldRenderTransactions(
    const std::shared_ptr<const facebook::react::MountingCoordinator>& mountingCoordinator) {
  // The single pull point (see the header). B1b logged the mutations
  // and discarded them; B1c applies them to the retained mounted-view
  // tree and presents the resulting DrawOp list through the host's
  // present callback — the same pull, the same transaction, never
  // double-pulled or eaten.
  auto transaction = mountingCoordinator->pullTransaction();
  if (!transaction.has_value()) {
    logLine("%s surface=%d txn-empty", kMarker, mountingCoordinator->getSurfaceId());
    return;
  }
  const auto& mutations = transaction->getMutations();
  logLine("%s surface=%d txn=%lld mutations=%zu", kMarker, transaction->getSurfaceId(),
          (long long)transaction->getNumber(), mutations.size());
  for (const auto& mutation : mutations) {
    const auto& view = mutationView(mutation);
    const auto& frame = view.layoutMetrics.frame;
    logLine("%s %s %s tag=%d parent=%d frame=%.0f,%.0f %.0fx%.0f", kMarker,
            mutationTypeName(mutation.type), view.componentName, view.tag,
            mutation.parentTag, (double)frame.origin.x, (double)frame.origin.y,
            (double)frame.size.width, (double)frame.size.height);
  }
  // B1c: mount-apply + present. The mount marker below (not just the
  // per-mutation lines above) is what the m9 Fabric check asserts: it
  // is emitted only by this mount path, after the present — a green
  // check that can't distinguish Fabric from the reconciler proves
  // nothing (the #237 vacuous-pass lesson).
  mount_->apply(mutations);
  if (present_) {
    uint32_t bg = 0x0b0b0fff;
    auto ops = mount_->buildOps(bg);
    if (ops.empty()) {
      // The teardown: the unmount transaction empties the tree (the
      // root is deleted), so there is nothing to present — and
      // presenting it would log an empty ops line that overwrites the
      // real state. The host reads the LAST ops line, so the
      // teardown's empty line made the tap check read 0 texts even
      // though the mount (and the tap) had presented real ops. Skip
      // the present; the surface is being destroyed, so the screen
      // needs no re-present. The reconciler never presents a
      // teardown either, which is why its tap checks read the real
      // state.
      logLine("FABRIC mount teardown surface %d (no present)",
              transaction->getSurfaceId());
      return;
    }
    animatedPresentPending_ = false;
    present_(ops, bg);
    logLine("FABRIC mount committed surface %d ops=%zu", transaction->getSurfaceId(),
            ops.size());
  } else {
    logLine("FABRIC mount applied surface %d (no present callback)",
            transaction->getSurfaceId());
  }
}

void SevynSchedulerDelegate::schedulerShouldMergeReactRevision(
    facebook::react::SurfaceId /*surfaceId*/) {
  // W3 (per-component commands / event merge): the reconciler merges
  // revisions on its own path; Fabric's merge hook is not needed until
  // a component needs it. No-op.
}

void SevynSchedulerDelegate::schedulerDidRequestPreliminaryViewAllocation(
    const facebook::react::ShadowNode& /*shadowNode*/) {
  // W3 (per-component): preliminary view allocation (pre-creating a
  // native view before its props arrive). The mount keeps plain C++
  // structs, not native views, so there is nothing to pre-allocate.
  // No-op.
}

void SevynSchedulerDelegate::schedulerDidDispatchCommand(
    const facebook::react::ShadowView& shadowView,
    const std::string& commandName,
    const folly::dynamic& args) {
  // W6 (TextInput commands): a JS dispatchCommand (focus / blur /
  // setTextAndSelection) reaches the mounting layer here. The
  // delegate owns no input state — it forwards to the runtime's
  // command handler, which owns the editing sessions + the shadow
  // tree. Anything without a handler (or for a component the
  // runtime does not handle) is dropped, never queued.
  if (commandHandler_)
    commandHandler_(shadowView.tag, commandName, args);
}

void SevynSchedulerDelegate::schedulerDidSendAccessibilityEvent(
    const facebook::react::ShadowView& /*shadowView*/,
    const std::string& /*eventType*/) {
  // W3 (accessibility): the accessibility tree is a W3 workstream.
  // No-op.
}

void SevynSchedulerDelegate::schedulerDidSetIsJSResponder(
    const facebook::react::ShadowView& /*shadowView*/,
    bool /*isJSResponder*/,
    bool /*blockNativeResponder*/) {
  // W3 (events): the JS responder (the view that owns the gesture)
  // is tracked by the event system in B1c. No-op.
}

void SevynSchedulerDelegate::schedulerShouldSynchronouslyUpdateViewOnUIThread(
    facebook::react::Tag tag,
    const folly::dynamic& props) {
  // W5: the native Animated backend's sync-update path. The backend
  // packs non-layout animated props (packAnimatedProps) and the
  // UIManager forwards them here via the Scheduler — the shadow tree
  // never sees them, so they land as per-tag overrides in the mount
  // and the mount re-presents once per frame (batched — see
  // flushAnimatedPresent). Expressible in the current
  // DrawOp vocabulary: backgroundColor (packed int32 ARGB),
  // borderRadius (packed double; per-corner keys fall back to the
  // top-left corner, the only radius the mount's rect op carries),
  // opacity (packed double) and transform (packed operation array —
  // translate/scale/rotateZ/skew/matrix; the mount composes it
  // about the frame centre under ancestors and stamps the inherited
  // opacity+affine on every subtree op). Only 3D entries
  // (rotateX/Y, perspective) drop, named in the log.
  if (!mount_ || !present_)
    return;
  SevynMount::AnimatedOverride override;
  bool haveOverride = false;
  bool dropped = false;
  if (props.isObject()) {
    for (const auto& entry : props.items()) {
      const std::string key = entry.first.asString();
      const folly::dynamic& value = entry.second;
      if (key == "backgroundColor" && value.isInt()) {
        // Meta's Color is int32 ARGB (hostPlatformColorFromRGBA);
        // the mount stores DrawOp colours as 0xRRGGBBAA.
        uint32_t argb = static_cast<uint32_t>(value.asInt());
        uint32_t a = (argb >> 24) & 0xff;
        uint32_t r = (argb >> 16) & 0xff;
        uint32_t g = (argb >> 8) & 0xff;
        uint32_t b = argb & 0xff;
        override.hasBackgroundColor = true;
        override.backgroundColor = (r << 24) | (g << 16) | (b << 8) | a;
        haveOverride = true;
      } else if (
          (key == "borderRadius" || key == "borderTopLeftRadius") &&
          value.isNumber()) {
        // borderRadius wins when both are packed (it is the `all`
        // value); a lone corner key is the fallback.
        if (key == "borderRadius" || !override.hasBorderRadius) {
          override.hasBorderRadius = true;
          override.borderRadius = (float)value.asDouble();
          haveOverride = true;
        }
      } else if (key == "opacity") {
        float n = 0;
        bool pct = false;
        if (packedFloat(value, n, pct)) {
          override.hasOpacity = true;
          override.opacity = n;
          haveOverride = true;
        }
      } else if (key == "transform") {
        if (parsePackedTransform(value, override, dropped))
          haveOverride = true;
      } else if (key == "transformOrigin" && value.isArray()) {
        // [{value, unit}, {value, unit}, z] (packTransformOrigin).
        size_t axis = 0;
        for (const auto& entry : value) {
          if (axis > 1)
            break;
          float n = 0;
          bool pct = false;
          if (entry.isObject()) {
            for (const auto& item : entry.items()) {
              if (item.first.asString() == "value")
                packedFloat(item.second, n, pct);
              if (item.first.asString() == "unit" &&
                  item.second.isString())
                pct = item.second.asString() == "percent";
            }
          } else {
            packedFloat(entry, n, pct);
          }
          if (axis == 0) {
            override.originX = n;
            override.originXPercent = pct;
          } else {
            override.originY = n;
            override.originYPercent = pct;
          }
          axis++;
        }
        if (axis > 0) {
          override.hasTransformOrigin = true;
          haveOverride = true;
        }
      }
    }
  }
  if (!haveOverride)
    return;
  mount_->setAnimatedOverride(tag, override);
  // Batched present (header-lag fix): the backend calls this once
  // per animated node per frame; rebuilding the whole op list and
  // presenting per node made frame cost scale with the number of
  // simultaneous animations. Store + mark; flushAnimatedPresent()
  // presents once after the backend frame (drainAnimationFrames).
  animatedPresentPending_ = true;
  char colorBuf[16] = "";
  if (override.hasBackgroundColor) {
    snprintf(
        colorBuf, sizeof(colorBuf), "#%02x%02x%02x",
        (override.backgroundColor >> 24) & 0xff,
        (override.backgroundColor >> 16) & 0xff,
        (override.backgroundColor >> 8) & 0xff);
  }
  // Transform summary for the probe log: net translate + x-scale of
  // the packed ops (exact for the common translate/scale/rotate
  // lists; the mount's composition is the real value).
  double tx = 0, ty = 0, scale = 1, rotate = 0;
  for (const auto& op : override.transformOps) {
    using Kind = SevynMount::AnimatedTransformOp::Kind;
    if (op.kind == Kind::Translate && !op.xPercent && !op.yPercent) {
      tx += op.x;
      ty += op.y;
    } else if (op.kind == Kind::Scale) {
      scale *= op.x;
    } else if (op.kind == Kind::Rotate) {
      rotate += op.angle;
    }
  }
  logLine(
      "SEVYN_FABRIC_SYNC_UPDATE tag=%d color=%s radius=%.1f "
      "opacity=%.3f tx=%.1f ty=%.1f scale=%.3f rotate=%.3f%s",
      (int)tag, override.hasBackgroundColor ? colorBuf : "-",
      override.hasBorderRadius ? (double)override.borderRadius : -1.0,
      override.hasOpacity ? (double)override.opacity : -1.0, tx, ty,
      scale, rotate, dropped ? " dropped=3d-transform" : "");
}

void SevynSchedulerDelegate::schedulerDidUpdateShadowTree(
    const std::unordered_map<facebook::react::Tag, folly::dynamic>& /*tagToProps*/) {
  // B1c (mount): the shadow-tree update notification the mounting
  // layer uses to refresh its retained tree. The retained tree itself
  // is built from the pulled transactions in B1c. No-op.
}

void SevynSchedulerDelegate::schedulerDidCaptureViewSnapshot(
    facebook::react::Tag /*tag*/,
    facebook::react::SurfaceId /*surfaceId*/) {
  // Not in scope (view transitions / snapshots). No-op.
}

void SevynSchedulerDelegate::schedulerDidSetViewSnapshot(
    facebook::react::Tag /*sourceTag*/,
    facebook::react::Tag /*targetTag*/,
    facebook::react::SurfaceId /*surfaceId*/) {
  // Not in scope (view transitions / snapshots). No-op.
}

void SevynSchedulerDelegate::schedulerDidClearPendingSnapshots() {
  // Not in scope (view transitions / snapshots). No-op.
}

} // namespace sevyn::fabric
