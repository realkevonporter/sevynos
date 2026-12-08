// SevynOS v2 B1c — mount application (see sevyn-mount.h).
#include "sevyn-mount.h"

#include <algorithm>
#include <cmath>
#include <cstring>

#include <react/renderer/attributedstring/AttributedStringBox.h>
#include <react/renderer/components/image/ImageProps.h>
#include <react/renderer/components/image/ImageState.h>
#include <react/renderer/components/text/ParagraphState.h>
#include <react/renderer/components/view/BaseViewProps.h>
#include <react/renderer/components/view/primitives.h>
#include <react/renderer/core/ConcreteState.h>

#include "common.h"
#include "sevyn-image-manager.h"

namespace sevyn::fabric {

namespace {

// The host default present background (the reconciler's Sevyn.present
// default, sevyn-rn-host.cc) — used when the root View names none.
constexpr uint32_t kDefaultBg = 0x0b0b0fff;
// RN's default font size (points) when a fragment names none — the
// same default the TextLayoutManager uses.
constexpr float kDefaultFontSize = 14.0f;

// Meta's Color is an int32 ARGB value (hostPlatformColorFromRGBA:
// (a << 24) | (r << 16) | (g << 8) | b). DrawOp colors are 0xRRGGBBAA.
uint32_t colorToRgba(facebook::react::Color color) {
  uint32_t argb = static_cast<uint32_t>(color);
  uint32_t a = (argb >> 24) & 0xff;
  uint32_t r = (argb >> 16) & 0xff;
  uint32_t g = (argb >> 8) & 0xff;
  uint32_t b = argb & 0xff;
  return (r << 24) | (g << 16) | (b << 8) | a;
}

bool isBold(const facebook::react::TextAttributes& attrs) {
  return attrs.fontWeight.has_value() &&
      static_cast<int>(attrs.fontWeight.value()) >=
      static_cast<int>(facebook::react::FontWeight::Weight600);
}

float fontSizeOf(const facebook::react::TextAttributes& attrs) {
  float size = attrs.fontSize;
  if (std::isnan(size) || size <= 0)
    size = kDefaultFontSize;
  return size;
}

// ComponentName is `const char*` — never compare it with == (that
// compares pointers, not the name). All component-name checks go
// through here.
bool nameIs(facebook::react::ComponentName name, const char* expected) {
  return name != nullptr && std::strcmp(name, expected) == 0;
}

} // namespace

SevynMount::SevynMount(std::shared_ptr<SevynTextLayoutManager> textLayoutManager)
    : textLayoutManager_(std::move(textLayoutManager)) {}

void SevynMount::apply(const facebook::react::ShadowViewMutation::List& mutations) {
  using Type = facebook::react::ShadowViewMutation::Type;
  for (const auto& mutation : mutations) {
    switch (mutation.type) {
      case Type::Create: {
        const auto& view = mutation.newChildShadowView;
        views_[view.tag] = MountedView{view, {}};
        if (nameIs(view.componentName, "Root"))
          rootTag_ = view.tag;
        break;
      }
      case Type::Delete: {
        views_.erase(mutation.oldChildShadowView.tag);
        break;
      }
      case Type::Insert: {
        auto parent = views_.find(mutation.parentTag);
        if (parent == views_.end())
          parent = views_.emplace(mutation.parentTag, MountedView{}).first;
        auto& children = parent->second.children;
        int index = std::clamp(mutation.index, 0, (int)children.size());
        children.insert(children.begin() + index, mutation.newChildShadowView.tag);
        break;
      }
      case Type::Remove: {
        auto parent = views_.find(mutation.parentTag);
        if (parent != views_.end()) {
          auto& children = parent->second.children;
          children.erase(
              std::remove(children.begin(), children.end(), mutation.oldChildShadowView.tag),
              children.end());
        }
        break;
      }
      case Type::Update: {
        auto it = views_.find(mutation.newChildShadowView.tag);
        if (it != views_.end())
          it->second.view = mutation.newChildShadowView;
        else
          views_[mutation.newChildShadowView.tag] = MountedView{mutation.newChildShadowView, {}};
        break;
      }
    }
  }
}

bool SevynMount::isPressable(const facebook::react::ShadowView& view) {
  auto* props = dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
  if (props == nullptr)
    return false;
  using Offset = facebook::react::ViewEvents::Offset;
  const auto& events = props->events;
  return events[Offset::TouchStart] || events[Offset::TouchEnd] ||
      events[Offset::StartShouldSetResponder] || events[Offset::ResponderGrant] ||
      events[Offset::ResponderRelease] || events[Offset::PointerDown] ||
      events[Offset::Click];
}

std::vector<sevyn::DrawOp> SevynMount::buildOps(uint32_t& bg) const {
  std::vector<sevyn::DrawOp> ops;
  bg = kDefaultBg;
  auto root = views_.find(rootTag_);
  if (root == views_.end())
    return ops;
  // The present background is the app root View's backgroundColor
  // (the hello bundle's #f9fafb) — the surface's clear color, the
  // same role bg plays in the reconciler's Sevyn.present(ops, bg).
  if (!root->second.children.empty()) {
    auto first = views_.find(root->second.children[0]);
    if (first != views_.end()) {
      auto* props =
          dynamic_cast<const facebook::react::BaseViewProps*>(first->second.view.props.get());
      if (props != nullptr && props->backgroundColor) {
        uint32_t rgba = colorToRgba(*props->backgroundColor);
        if (((rgba >> 0) & 0xff) != 0)
          bg = rgba;
      }
    }
  }
  for (auto child : root->second.children)
    emitNode(child, ops, 0, 0);
  return ops;
}

void SevynMount::emitNode(
    facebook::react::Tag tag,
    std::vector<sevyn::DrawOp>& ops,
    float offsetX,
    float offsetY) const {
  auto it = views_.find(tag);
  if (it == views_.end())
    return;
  const auto& view = it->second.view;
  const auto& frame = view.layoutMetrics.frame;
  const std::string componentName =
      view.componentName == nullptr ? "" : view.componentName;
  // Absolute origin: the frame origin is relative to the mounted
  // parent (see the header), so add the accumulated offset. Every
  // op this node emits — and every child — is positioned from here.
  const float absX = offsetX + (float)frame.origin.x;
  const float absY = offsetY + (float)frame.origin.y;

  // Text / RawText carry no ops of their own — they never appear in
  // mutations at all (see the header): their content lives in the
  // Paragraph view's state, read below. Still recurse (a Text can
  // nest a Text). The Root node emits nothing itself — only its
  // children.
  if (componentName != "Text" && componentName != "RawText" &&
      componentName != "Root") {
    auto* props = dynamic_cast<const facebook::react::BaseViewProps*>(view.props.get());
    if (props != nullptr && frame.size.width > 0 && frame.size.height > 0) {
      // Background rect (a View is a rect; an Image is an image rect
      // whose pixels the Image branch below emits — the rect is the
      // background behind the image, as in CSS).
      if (props->backgroundColor) {
        uint32_t rgba = colorToRgba(*props->backgroundColor);
        if (((rgba >> 0) & 0xff) != 0) {
          sevyn::DrawOp op;
          op.kind = sevyn::DrawOp::Kind::Rect;
          op.x = absX;
          op.y = absY;
          op.w = (float)frame.size.width;
          op.h = (float)frame.size.height;
          op.color = rgba;
          op.radius = props->resolveBorderMetrics(view.layoutMetrics)
                           .borderRadii.topLeft.horizontal;
          op.nodeId = isPressable(view) ? (int)view.tag : -1;
          ops.push_back(op);
        }
      }
    }

    if (componentName == "Image" && frame.size.width > 0 &&
        frame.size.height > 0) {
      // B1d: an Image is an image rect — its pixels come from the
      // ImageManager (file sources, decoded at layout) or the live
      // SHM frames (live sources). The source lives in the node's
      // ImageState (set at layout by
      // ImageShadowNode::updateStateIfNeeded through the
      // SevynImageManager); a node that was never laid out has no
      // state, so fall back to the props' first source. A node with
      // no source at all emits nothing (B1c's rect-only behaviour
      // for a sourceless Image). The mapping mirrors the
      // reconciler's (sevyn-renderer.js): camera:live /
      // video:remote / video:live:N become the live ops, anything
      // else that resolves to a local file becomes an image op, and
      // a remote URI becomes an image op on its disk cache path
      // (B2: the manager fetches the bytes there; the painter draws
      // nothing until the file lands, then paints it on the next
      // present — no re-mount is needed).
      facebook::react::ImageSource imageSource{};
      bool haveSource = false;
      auto* concreteState = dynamic_cast<
          const facebook::react::ConcreteState<facebook::react::ImageState>*>(
          view.state.get());
      if (concreteState != nullptr) {
        imageSource = concreteState->getData().getImageSource();
        haveSource = true;
      } else {
        auto* imageProps =
            dynamic_cast<const facebook::react::ImageProps*>(view.props.get());
        if (imageProps != nullptr && !imageProps->sources.empty()) {
          imageSource = imageProps->sources.front();
          haveSource = true;
        }
      }
      if (haveSource) {
        auto* imageProps =
            dynamic_cast<const facebook::react::ImageProps*>(view.props.get());
        // Cover-fit (CSS object-fit: cover) — the painter crops the
        // source to the target aspect. Any other resizeMode keeps
        // the legacy stretch (contain/center/repeat are B2: the
        // painter implements cover vs stretch only).
        bool cover = imageProps != nullptr &&
            imageProps->resizeMode ==
                facebook::react::ImageResizeMode::Cover;
        sevyn::DrawOp op;
        op.x = absX;
        op.y = absY;
        op.w = (float)frame.size.width;
        op.h = (float)frame.size.height;
        op.cover = cover;
        op.nodeId = isPressable(view) ? (int)view.tag : -1;
        const std::string& uri = imageSource.uri;
        const char* kindName = nullptr;
        if (SevynImageManager::isLiveSource(uri)) {
          // Live camera / video preview (Camera.tsx): the painter
          // reads the current frame from the SHM segment at paint
          // time and the host re-presents on every new frame.
          bool camera = uri == "camera:live";
          op.kind = camera ? sevyn::DrawOp::Kind::LiveImage
                           : sevyn::DrawOp::Kind::LiveVideoImage;
          op.asset = SevynImageManager::liveSourceAsset(uri);
          kindName = camera ? "liveImage" : "liveVideoImage";
        } else {
          std::string path =
              SevynImageManager::resolveLocalPath(imageSource);
          if (!path.empty()) {
            op.kind = sevyn::DrawOp::Kind::Image;
            op.asset = std::move(path);
            kindName = "image";
          } else if (SevynImageManager::isRemoteSource(uri)) {
            // B2: the manager fetches the bytes to the disk cache
            // file; the op carries that path from the first mount
            // (the painter draws nothing until the file lands — its
            // loadImage never caches a miss — then paints it on the
            // next present). A failed fetch never lands a file, so
            // the op keeps drawing nothing.
            std::string cachePath =
                SevynImageManager::remoteCachePath(uri);
            if (!cachePath.empty()) {
              op.kind = sevyn::DrawOp::Kind::Image;
              op.asset = std::move(cachePath);
              kindName = "image";
            }
          }
        }
        if (kindName != nullptr) {
          logLine("FABRIC mount image tag=%d %s asset=%s %.0fx%.0f",
                  (int)view.tag, kindName, op.asset.c_str(), (double)op.w,
                  (double)op.h);
          ops.push_back(op);
        }
      }
    }

    if (componentName == "Paragraph" && textLayoutManager_ != nullptr) {
      // The Paragraph's text is NOT in its props and NOT in its
      // mounted children (Text/RawText never appear in mutations —
      // they are not views). It IS in the view's own state: the
      // ShadowView carries State::Shared, whose dynamic type is the
      // public ConcreteState<ParagraphState>; dynamic_cast to it and
      // read attributedString + paragraphAttributes — the same state
      // ParagraphShadowNode measured with. A null state (a Paragraph
      // that was created but never laid out) emits no text, it never
      // crashes.
      auto* concreteState = dynamic_cast<
          const facebook::react::ConcreteState<facebook::react::ParagraphState>*>(
          view.state.get());
      facebook::react::AttributedString attributedString;
      facebook::react::ParagraphAttributes paraAttrs;
      if (concreteState != nullptr) {
        const auto& paraState = concreteState->getData();
        attributedString = paraState.attributedString;
        paraAttrs = paraState.paragraphAttributes;
      }
      if (!attributedString.isEmpty()) {
        facebook::react::AttributedStringBox box(attributedString);
        auto lines = textLayoutManager_->measureLines(
            box, paraAttrs,
            facebook::react::Size{(float)frame.size.width, (float)frame.size.height});
        // Per-line font metrics come from the fragments, NOT from the
        // LineMeasurements: wrapLines() never assigns Line.fontSize
        // (a latent bug, separate PR), so the line's ascender /
        // descender / capHeight are zero — but its text + frame are
        // correct, and those are what the mount uses.
        float fontSize = kDefaultFontSize;
        bool bold = false;
        uint32_t color = 0x000000ff;
        for (const auto& fragment : attributedString.getFragments()) {
          fontSize = std::max(fontSize, fontSizeOf(fragment.textAttributes));
          bold = bold || isBold(fragment.textAttributes);
          if (fragment.textAttributes.foregroundColor) {
            color = colorToRgba(*fragment.textAttributes.foregroundColor);
            break;
          }
        }
        for (const auto& line : lines) {
          if (line.text.empty())
            continue;
          sevyn::DrawOp op;
          op.kind = sevyn::DrawOp::Kind::Text;
          op.x = absX + (float)line.frame.origin.x;
          op.y = absY + (float)line.frame.origin.y;
          op.w = (float)line.frame.size.width;
          op.h = (float)line.frame.size.height;
          op.text = line.text;
          op.fontSize = fontSize;
          op.fontBold = bold;
          op.color = color;
          op.align = 0;
          op.nodeId = -1;
          ops.push_back(op);
        }
      }
    }
  }

  for (auto child : it->second.children)
    emitNode(child, ops, absX, absY);
}

} // namespace sevyn::fabric
