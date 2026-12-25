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
// The hosted Zitadel pages render in a private tab of the
// SevynOS Browser (WPE/sevyn-webd — the old Chromium WebView
// popup is gone, no fallback); the OS never builds its own login
// form and never sees a password. The flow driver
// (sevyn-id-flow.ts) owns begin / private-tab open / capture /
// exchange; this screen presents the Browser window and owns the
// states around it: intro (three paths + skip) -> waiting (sign-in
// page in Browser) -> capturing -> done (handle confirmed,
// Continue) -> error. A state mismatch restarts the flow, never
// retries the same code (the driver's contract — single-use).
// Cancel/Back closes the private auth tab (driver stop()).
//
// Offline (D2): never gated on `sevyn net wifi status` — the QEMU
// guest has no Wi-Fi radio yet reaches the mock over virtual
// ethernet, so a wifi check would break the check walk. The honest
// failure signal is the flow erroring before capture (begin
// unreachable, or webd not answering): the offline copy with
// "Set up later" and "Try again". Never a dead end, never a
// retry loop.
//
// Secrets: this screen never logs or displays the code, the PKCE
// verifier, or any token. The authorize URL carries state +
// challenge by design (PKCE) and goes only into the private
// Browser tab — it is never rendered as text and never logged
// here. (Note: the host's own EXEC log line for `sevyn id exchange` still carries
// the single-use code as an argv, the way it does for other verbs
// — redacting it like `lock set-passcode` is owed, not this step's.)
//
// Strings are keyed (scope D3: English v1, i18n-ready) — no
// hardcoded literals scattered through the layout.

import * as React from "react";
import { View, Text, Pressable } from "./host";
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
  loadingBody:
    "Signing in with your Sevyn ID — the sign-in page opened in the Browser as a private tab. Use your Sevyn ID email and password there; the OS never sees them. When sign-in completes you will return here.",
  reopenBrowser: "Open the Browser again",
  doneTitle: "You're signed in",
  doneBody: "Signed in as ",
  doneContinue: "Continue",
  signedInBody: "Signed in as ",
  signedInContinue: "Continue",
  offlineBody: "You're offline — a Sevyn ID needs the internet",
  offlineTryAgain: "Try again",
  surfaceFailedBody: "The sign-in page couldn't be shown. Try again, or set up later.",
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
        if (next === "done" || next === "error") {
          // Sign-in happened in the Browser window: bring setup
          // back to the front (best-effort — the Browser window
          // itself stays open with its remaining tabs).
          try {
            Sevyn.focusApp("shell");
          } catch {
            /* focus is best-effort */
          }
        }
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
  // The Browser window could not be presented (launchApp
  // refused): show the failure + Try again + Set up later, never
  // a silent wait on a page the user cannot see. The private tab
  // stays open behind it; Try again restarts the whole flow.
  const [surfaceFailed, setSurfaceFailed] = React.useState(false);

  // Stop the flow on unmount (cancels the tabs poll; a flow that
  // already finished keeps its state — the caller already read
  // the result).
  React.useEffect(() => {
    return () => {
      if (flowRef.current) flowRef.current.stop();
    };
  }, []);

  // Present the Browser window once the flow is waiting: the
  // driver already opened the authorize page as the active
  // private tab, so this only raises/creates the window (no URL
  // is passed — passing one would navigate a normal tab).
  const presentedForRef = React.useRef("");
  React.useEffect(() => {
    if (flowState !== "loading") return;
    const tabId = flow.authTabId;
    if (!tabId || presentedForRef.current === tabId) return;
    presentedForRef.current = tabId;
    let ok = false;
    try {
      ok = Sevyn.launchApp("browser");
    } catch {
      ok = false;
    }
    if (!ok) setSurfaceFailed(true);
    // flow is the stable driver instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowState]);

  const flow = flowRef.current;

  const startFlow = (nextMode: IdMode): void => {
    setMode(nextMode);
    setSawCapturing(false);
    setSurfaceFailed(false);
    flow.start(nextMode === "create");
  };

  const retry = (): void => {
    // stop() first: start() is a no-op while loading/capturing,
    // and a stalled flow leaves a private tab behind — stop()
    // closes it and the retry runs a fresh begin (fresh PKCE),
    // never reusing the stalled one.
    setSurfaceFailed(false);
    flow.stop();
    flow.start((mode || "create") === "create");
  };

  const backToIntro = (): void => {
    flow.stop();
    setMode(null);
    setSawCapturing(false);
    setSurfaceFailed(false);
    setFlowState("idle");
  };

  const skip = (): void => {
    // D1: encourage, don't require — a local account, straight
    // to Ready. Writes only the step advance (via onAdvance);
    // never calls begin, never touches the ID record.
    flow.stop();
    props.onAdvance();
  };

  const isDone = flowState === "done";
  const isError = flowState === "error";
  // Offline is the pre-capture failure: begin unreachable or
  // the Browser engine not answering. A post-capture error
  // (exchange failed / state mismatch) shows the driver's
  // plain-language message instead.
  const isOffline = !sawCapturing && isError;
  const isWaiting = !isDone && !isError && mode !== null;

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
          ) : isWaiting ? (
            <React.Fragment>
              {surfaceFailed ? (
                <React.Fragment>
                  <Text
                    style={{
                      fontSize: 14,
                      color: ERROR_TEXT,
                      textAlign: "center",
                      marginTop: 12,
                    }}
                  >
                    {STRINGS.surfaceFailedBody}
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
                  <Pressable
                    testID="onboarding-sevyn-id-reopen-browser"
                    onPress={() => {
                      let ok = false;
                      try {
                        ok = Sevyn.launchApp("browser");
                      } catch {
                        ok = false;
                      }
                      if (!ok) setSurfaceFailed(true);
                    }}
                    style={{ ...buttonStyle(ACCENT), marginTop: 24 }}
                  >
                    <Text style={buttonTextStyle("#ffffff")}>
                      {STRINGS.reopenBrowser}
                    </Text>
                  </Pressable>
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
