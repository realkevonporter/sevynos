// SevynOS v2 — onboarding Sevyn ID step (step "2").
//
// First-run Sevyn ID create-or-sign-in, between Hello ("0") and
// "You're ready" ("3"). The passcode step ("1") belongs to the lock
// program (PR #443) and is not on this branch yet — a stored "1"
// falls back to Hello (Onboarding.tsx), and the merge order is in
// the PR body. Placement rationale (also in the PR body): the scoped
// 9-step order puts Sevyn ID after Terms and after the passcode
// region, and iOS puts the device passcode before the Apple Account
// step — passcode-then-ID is the order in both.
//
// The hosted Zitadel pages render in the Genesis WebView; the OS
// never builds its own login form and never sees a password. The
// flow driver (sevyn-id-flow.ts, PR 2) owns begin / capture /
// exchange; this screen owns the states around it (DESIGN.md §4):
// intro (three paths + skip) -> WebView loading -> capturing ->
// done (handle confirmed, Continue) -> error. A state mismatch
// restarts the flow, never retries the same code (the driver's
// contract — the code is single-use).
//
// Offline (D2): never gated on `sevyn net wifi status` — the QEMU
// guest has no Wi-Fi radio yet reaches the mock over virtual
// ethernet, so a wifi check would break the check walk. The honest
// offline signal is the WebView failing to load the authorize URL
// (navState.error) or the flow erroring before capture: both show
// the offline copy with "Set up later" primary and "Try again".
// Never a dead end, never a retry loop.
//
// Secrets: this screen never logs or displays the code, the PKCE
// verifier, or any token. The authorize URL carries state +
// challenge by design (PKCE) and is passed to the WebView only —
// it is never rendered as text and never logged here. (Note: the
// host's own EXEC log line for `sevyn id exchange` still carries
// the single-use code as an argv, the way it does for other verbs
// — redacting it like `lock set-passcode` is owed, not this step's.)
//
// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.

import * as React from "react";
import { View, Text, Pressable } from "./host";
// The WebView COMPONENT (v2/rn/renderer/webview.js) — not the
// "./host" string, which is only the host element type the
// component renders internally. The Browser imports it the same
// way (v2/apps/src/Browser.tsx:146).
import { WebView } from "../../rn/renderer/webview";
import type {
  WebViewNavigationState,
  WebViewEmbedState,
} from "../../rn/renderer/webview";
import { SevynIdFlow } from "./sevyn-id-flow";
import type { SevynIdFlowState } from "./sevyn-id-flow";

const STRINGS = {
  title: "Sevyn ID",
  body: "One account for video calling, chat, and every SevynOS service. Create a Sevyn ID — with your own email, and Zitadel assigns your canonical @sevynid.com handle — or sign in with the one you have.",
  createTitle: "Create a Sevyn ID",
  ownEmailTitle: "Use your own email",
  signInTitle: "Sign in with an existing Sevyn ID",
  skip: "Set up later",
  back: "Back",
  loadingBody: "Loading Sevyn ID…",
  doneTitle: "You're signed in",
  doneBody: "Signed in as ",
  doneContinue: "Continue",
  signedInBody: "Signed in as ",
  signedInContinue: "Continue",
  offlineBody: "You're offline — a Sevyn ID needs the internet",
  offlineTryAgain: "Try again",
  embedFailedBody: "The sign-in page couldn't be shown. Try again, or set up later.",
  tryAgain: "Try again",
};

// Manifest tokens (layout-manifest/MANIFEST.md), as Onboarding.tsx:
// dialog radius 12, title 16 bold / body 14 / secondary 13, 4pt
// spacing scale, violet accent #5B5BD6, button radius 6. Card
// surface #1f2937; the 1px edge ring is the dock's nested-View ring.
const CARD_BACKGROUND = "#1f2937";
const ACCENT = "#5B5BD6";
const SECONDARY_BG = "#374151";
const QUIET_TEXT = "#9ca3af";
const ERROR_TEXT = "#f87171";

// Intro button geometry — the m-onboarding-check ID walk locates
// the skip button from the violet Create button by these exact
// offsets, so keep them in sync (v2/image/m-onboarding-check.mjs,
// "id-skip" walk): every path button is 44 high; 12 between the
// path buttons, 16 before the skip button, 12 before Back. The
// title/body height above the buttons varies with wrapping, but
// the buttons' RELATIVE offsets never do.
const BUTTON_HEIGHT = 44;
const PATH_GAP = 12;
const SKIP_GAP = 16;
const BACK_GAP = 12;

// The hosted page's height inside the 480px card. The card grows
// around it; at 1080p the card still fits with room to spare.
const WEBVIEW_HEIGHT = 420;

export interface SevynIdStepProps {
  /** Advance past this step (writes onboardingStep "3" — owned by
   *  Onboarding.tsx, the way Hello's advance owns its write). */
  onAdvance: () => void;
  /** Back to Hello ("0") — local only, no settings write (the
   *  stored furthest step still says "2", so a power-off here
   *  re-opens the ID step, the skeleton's resume rule). */
  onBackToHello: () => void;
  /** Available width (phone onboarding); card caps at 480. */
  width?: number;
}

type IdMode = "create" | "signin";

// `sevyn id status` prints `signed_in=0/1 handle=… verified=0/1
// expires_in=…` (PR 1) — no secret material. The shell never reads
// /data/sevynid.json; this is the authoritative signed-in check.
function readIdStatus(): { handle: string } | null {
  const raw = Sevyn.exec("sevyn id status");
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  const m = raw.slice(nl + 1).match(/signed_in=([01])\s+handle=([^\s]*)/);
  if (!m || m[1] !== "1" || !m[2]) return null;
  return { handle: m[2] };
}

function buttonStyle(backgroundColor: string): Record<string, unknown> {
  return {
    width: "100%",
    height: BUTTON_HEIGHT,
    backgroundColor,
    borderRadius: 6,
    justifyContent: "center",
    alignItems: "center",
  };
}

function buttonTextStyle(color: string): Record<string, unknown> {
  return { fontSize: 15, fontWeight: "bold", color, textAlign: "center" };
}

export function SevynIdStep(props: SevynIdStepProps): React.ReactElement {
  // Already signed in (a previous run, or Settings before setup
  // finished): the three paths are moot — show the handle and
  // Continue. Read once on mount, the way Onboarding reads its
  // step flag.
  const [signedIn] = React.useState<{ handle: string } | null>(() => readIdStatus());
  // The flow driver (instance in a ref; onState mirrored into
  // React state). Created once — the onState closure only ever
  // calls the stable setFlowState / setSawCapturing setters.
  const flowRef = React.useRef<SevynIdFlow | null>(null);
  if (flowRef.current === null) {
    flowRef.current = new SevynIdFlow({
      onState: (next: SevynIdFlowState) => {
        if (next === "capturing") setSawCapturing(true);
        setFlowState(next);
      },
    });
  }
  const [flowState, setFlowState] = React.useState<SevynIdFlowState>("idle");
  // True once the flow reached "capturing" (the redirect was seen
  // and the exchange started): an error after this point is a
  // post-capture error (the driver's message); an error before it
  // is the offline signal. Reset on every (re)start.
  const [sawCapturing, setSawCapturing] = React.useState(false);
  // Which path started the running flow (Try again restarts the
  // same one — the create flag is part of the authorize request).
  const [mode, setMode] = React.useState<IdMode | null>(null);
  // The WebView's own failure signal (navState.error — the
  // authorize URL did not load). Distinct from the flow error:
  // the flow keeps polling tabs while this is set, so the step
  // must show the offline panel rather than wait on a dead page.
  const [webViewError, setWebViewError] = React.useState("");
  // The embed failure signal (onEmbedStateChange embedded:no /
  // crashed): show the failure + Try again + Set up later, never
  // a blank area. Cleared on a successful embed or a restart.
  const [embedFailed, setEmbedFailed] = React.useState("");
  // Guards the WebView listeners against setState after unmount
  // (the WebView's releaseEmbed reports on its unmount cleanup).
  const mountedRef = React.useRef(true);

  // Stop the flow on unmount (cancels the tabs poll; a flow that
  // already finished keeps its state — the caller already read
  // the result).
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (flowRef.current) flowRef.current.stop();
    };
  }, []);

  const flow = flowRef.current;

  const startFlow = (nextMode: IdMode): void => {
    setMode(nextMode);
    setSawCapturing(false);
    setWebViewError("");
    setEmbedFailed("");
    flow.start(nextMode === "create");
  };

  const retry = (): void => {
    // stop() first: start() is a no-op while loading/capturing,
    // and a navigation failure leaves the flow loading with a
    // dead page — the retry must run a fresh begin (fresh PKCE),
    // never reuse the stalled one.
    setWebViewError("");
    setEmbedFailed("");
    flow.stop();
    flow.start((mode || "create") === "create");
  };

  const backToIntro = (): void => {
    flow.stop();
    setMode(null);
    setSawCapturing(false);
    setWebViewError("");
    setEmbedFailed("");
    setFlowState("idle");
  };

  const skip = (): void => {
    // D1: encourage, don't require — a local account, straight
    // to Ready. Writes only the step advance (via onAdvance);
    // never calls begin, never touches the ID record.
    flow.stop();
    props.onAdvance();
  };

  const handleNav = (nav: WebViewNavigationState): void => {
    if (!mountedRef.current) return;
    if (nav.error) {
      setWebViewError(nav.error);
      return;
    }
    flow.onNavigationStateChange({ url: nav.url, tabId: nav.tabId });
  };

  const handleEmbed = (embed: WebViewEmbedState): void => {
    if (!mountedRef.current) return;
    if (embed.embedded === "no" || embed.crashed) {
      setEmbedFailed(embed.error || STRINGS.embedFailedBody);
    } else if (
      embed.embedded !== null &&
      embed.embedded !== undefined &&
      embed.embedded.indexOf("yes") === 0
    ) {
      setEmbedFailed("");
    }
  };

  const isDone = flowState === "done";
  const isError = flowState === "error";
  // Offline is the pre-capture failure: begin failed, or the
  // WebView failed to load the authorize URL. A post-capture
  // error (exchange failed / state mismatch) shows the driver's
  // plain-language message instead.
  const isOffline = !sawCapturing && (isError || webViewError !== "");
  const isWebView = !isDone && !isError && webViewError === "" && mode !== null;

  const title = isDone ? STRINGS.doneTitle : STRINGS.title;

  return (
    <View
      testID="onboarding-sevyn-id"
      style={{
        flex: 1,
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        style={{
          backgroundColor: "#ffffff14",
          borderRadius: 13,
          padding: 1,
        }}
      >
        <View
          style={{
            width: props.width && props.width > 0 ? Math.min(480, props.width) : 480,
            backgroundColor: CARD_BACKGROUND,
            borderRadius: 12,
            padding: 32,
            flexDirection: "column",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 16,
              fontWeight: "bold",
              color: "#ffffff",
              textAlign: "center",
            }}
          >
            {title}
          </Text>

          {signedIn !== null ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 14,
                  color: QUIET_TEXT,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {STRINGS.signedInBody + signedIn.handle}
              </Text>
              <Pressable
                testID="onboarding-sevyn-id-continue-signed-in"
                onPress={props.onAdvance}
                style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.signedInContinue}</Text>
              </Pressable>
            </React.Fragment>
          ) : isDone ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 14,
                  color: QUIET_TEXT,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {STRINGS.doneBody + flow.handle}
              </Text>
              <Pressable
                testID="onboarding-sevyn-id-continue"
                onPress={props.onAdvance}
                style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.doneContinue}</Text>
              </Pressable>
            </React.Fragment>
          ) : isOffline ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 14,
                  color: QUIET_TEXT,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {STRINGS.offlineBody}
              </Text>
              <Pressable
                testID="onboarding-sevyn-id-try-again"
                onPress={retry}
                style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.offlineTryAgain}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-skip"
                onPress={skip}
                style={{ ...buttonStyle(SECONDARY_BG), marginTop: PATH_GAP }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.skip}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-back"
                onPress={backToIntro}
                style={{ ...buttonStyle("transparent"), marginTop: BACK_GAP }}
              >
                <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.back}</Text>
              </Pressable>
            </React.Fragment>
          ) : isError ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 14,
                  color: ERROR_TEXT,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {flow.errorMessage}
              </Text>
              <Pressable
                testID="onboarding-sevyn-id-try-again"
                onPress={retry}
                style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.tryAgain}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-skip"
                onPress={skip}
                style={{ ...buttonStyle(SECONDARY_BG), marginTop: PATH_GAP }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.skip}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-back"
                onPress={backToIntro}
                style={{ ...buttonStyle("transparent"), marginTop: BACK_GAP }}
              >
                <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.back}</Text>
              </Pressable>
            </React.Fragment>
          ) : isWebView ? (
            <React.Fragment>
              {embedFailed !== "" ? (
                <React.Fragment>
                  <Text
                    style={{
                      fontSize: 14,
                      color: ERROR_TEXT,
                      textAlign: "center",
                      marginTop: 12,
                    }}
                  >
                    {STRINGS.embedFailedBody}
                  </Text>
                  <Pressable
                    testID="onboarding-sevyn-id-try-again"
                    onPress={retry}
                    style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
                  >
                    <Text style={buttonTextStyle("#ffffff")}>{STRINGS.tryAgain}</Text>
                  </Pressable>
                  <Pressable
                    testID="onboarding-sevyn-id-skip"
                    onPress={skip}
                    style={{ ...buttonStyle(SECONDARY_BG), marginTop: PATH_GAP }}
                  >
                    <Text style={buttonTextStyle("#ffffff")}>{STRINGS.skip}</Text>
                  </Pressable>
                  <Pressable
                    testID="onboarding-sevyn-id-back"
                    onPress={backToIntro}
                    style={{ ...buttonStyle("transparent"), marginTop: BACK_GAP }}
                  >
                    <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.back}</Text>
                  </Pressable>
                </React.Fragment>
              ) : (
                <React.Fragment>
                  <Text
                    style={{
                      fontSize: 14,
                      color: QUIET_TEXT,
                      textAlign: "center",
                      marginTop: 12,
                    }}
                  >
                    {STRINGS.loadingBody}
                  </Text>
                  <View style={{ width: "100%", marginTop: 24 }}>
                    <WebView
                      source={{ uri: flow.authorizeUrl }}
                      style={{ width: "100%", height: WEBVIEW_HEIGHT }}
                      onNavigationStateChange={handleNav}
                      onEmbedStateChange={handleEmbed}
                    />
                  </View>
                  <Pressable
                    testID="onboarding-sevyn-id-back"
                    onPress={backToIntro}
                    style={{ ...buttonStyle("transparent"), marginTop: BACK_GAP }}
                  >
                    <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.back}</Text>
                  </Pressable>
                </React.Fragment>
              )}
            </React.Fragment>
          ) : (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 14,
                  color: QUIET_TEXT,
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {STRINGS.body}
              </Text>
              <Pressable
                testID="onboarding-sevyn-id-create"
                onPress={() => startFlow("create")}
                style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.createTitle}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-own-email"
                onPress={() => startFlow("create")}
                style={{ ...buttonStyle(SECONDARY_BG), marginTop: PATH_GAP }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.ownEmailTitle}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-sign-in"
                onPress={() => startFlow("signin")}
                style={{ ...buttonStyle(SECONDARY_BG), marginTop: PATH_GAP }}
              >
                <Text style={buttonTextStyle("#ffffff")}>{STRINGS.signInTitle}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-skip"
                onPress={skip}
                style={{ ...buttonStyle("transparent"), marginTop: SKIP_GAP }}
              >
                <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.skip}</Text>
              </Pressable>
              <Pressable
                testID="onboarding-sevyn-id-back"
                onPress={props.onBackToHello}
                style={{ ...buttonStyle("transparent"), marginTop: BACK_GAP }}
              >
                <Text style={buttonTextStyle(QUIET_TEXT)}>{STRINGS.back}</Text>
              </Pressable>
            </React.Fragment>
          )}
        </View>
      </View>
    </View>
  );
}
