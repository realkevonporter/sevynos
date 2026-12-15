// SevynOS v2 installer v2 — the Installer system app.
//
// The fresh-install wizard: Detect -> Choose disk -> Choose how to
// install -> Review the plan -> [Erase confirmation for destructive
// modes] -> Installing -> Done. It drives `sevyn install`
// (probe/plan/install) and shows the user exactly what will change
// before anything writes: the target disk, the mode, the new
// partitions, what is protected, and what is destroyed (whole-disk
// and wipe-portable modes name every partition they erase, and
// need a second explicit confirmation on a dedicated screen).
// Nothing writes before the Confirm button — the install verb
// itself also needs --yes, and re-probes first, aborting if the
// disk changed since the plan was shown.
//
// The installer is no longer Windows-only: it installs beside any
// detected OS (Windows, Linux, macOS), onto a whole disk, or
// portably onto a USB stick (no NVRAM entry — it boots on any
// machine from the stick). When exactly one installable disk is
// present the wizard picks it and shows its plan directly; with
// several disks it shows the picker. If that single disk's
// automatic plan is impossible (the Mac case: APFS fills the
// disk, so there is no free space to install beside macOS), the
// wizard falls through to the mode picker — with Disk Utility
// shrink guidance and the erase option — instead of dead-ending
// on an error screen whose only button retries the same plan.
//
// Wipe-any-format (2026-12-15): the erase option is offered for
// every disk format — GPT, MBR, Apple partition map, a whole-
// disk filesystem (ext4/NTFS/LUKS with no table), a damaged or
// hybrid table, blank, or unrecognized data. The probe names
// the format and contents, installing beside is offered only
// on a fully-read GPT, and the erase confirmation identifies
// the exact disk (path, model, size, contents, and every
// destroyed partition) before anything writes.
//
// Wipe + verified source (2026-12-15): "Wipe / format this
// disk" is a first-class action beside erase-and-install — it
// erases without installing and leaves a blank GPT, so a fresh
// install starts from a known-empty disk. The confirm screen
// can always escape to the mode picker ("Choose how to install
// instead"); before, a single-disk auto-plan looped Cancel
// straight back to the same plan and erase was unreachable.
// The backend installs only the boot disk's kernel pair whose
// sevyn-version.txt marker matches the running system, and the
// done screen shows the installed version + source it reports.
//
// The app logs INSTALLER lines the harness asserts on: detected,
// plan shown, installed / failed.

import * as React from "react";
import { View, Text, Pressable, ScrollView } from "./host";
import { useWindowActive } from "./window-buttons";
import { tokens } from "../../rn/renderer/tokens";
import { runCliAsync, parseField } from "./cli";
import { resolveAccent, typeStyle, useTheme } from "./theme";

type DiskInfo = {
  path: string;
  sizeMb: number;
  model: string;
  transport: string;
  removable: boolean;
  windows: boolean;
  sevyn: boolean;
  linux: boolean;
  macos: boolean;
  osList: string;
  bootDisk: boolean;
  freeMb: number;
  gpt: boolean;
  format: string;
  contents: string;
  incomplete: boolean;
};

function parseProbe(out: string): DiskInfo[] {
  const disks: DiskInfo[] = [];
  let cur: DiskInfo | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("disk: ")) {
      if (cur) disks.push(cur);
      cur = {
        path: line.slice(6).trim(),
        sizeMb: 0,
        model: "",
        transport: "",
        removable: false,
        windows: false,
        sevyn: false,
        linux: false,
        macos: false,
        osList: "",
        bootDisk: false,
        freeMb: 0,
        gpt: true,
        format: "",
        contents: "",
        incomplete: false,
      };
    } else if (cur) {
      if (line.startsWith("disk-size-mb: "))
        cur.sizeMb = parseInt(line.slice(14).trim(), 10) || 0;
      else if (line.startsWith("disk-model: ")) cur.model = line.slice(12).trim();
      else if (line.startsWith("disk-transport: ")) cur.transport = line.slice(16).trim();
      else if (line.startsWith("disk-removable: "))
        cur.removable = line.slice(16).trim() === "yes";
      else if (line.startsWith("disk-windows: "))
        cur.windows = line.slice(14).trim() === "yes";
      else if (line.startsWith("disk-sevyn: "))
        cur.sevyn = line.slice(12).trim() === "yes";
      else if (line.startsWith("disk-linux: "))
        cur.linux = line.slice(12).trim() === "yes";
      else if (line.startsWith("disk-macos: "))
        cur.macos = line.slice(12).trim() === "yes";
      else if (line.startsWith("disk-os-list: ")) cur.osList = line.slice(14).trim();
      else if (line.startsWith("disk-boot-disk: "))
        cur.bootDisk = line.slice(16).trim() === "yes";
      else if (line.startsWith("disk-free-mb: "))
        cur.freeMb = parseInt(line.slice(14).trim(), 10) || 0;
      else if (line.startsWith("disk-gpt: ")) cur.gpt = line.slice(10).trim() === "yes";
      else if (line.startsWith("disk-format: ")) cur.format = line.slice(13).trim();
      else if (line.startsWith("disk-contents: ")) cur.contents = line.slice(15).trim();
      else if (line.startsWith("disk-incomplete: "))
        cur.incomplete = line.slice(17).trim() === "yes";
    }
  }
  if (cur) disks.push(cur);
  return disks;
}

type Step =
  | "detect"
  | "pick"
  | "mode"
  | "confirm"
  | "wipe-confirm"
  | "wipe-format-confirm"
  | "wiping"
  | "wipe-done"
  | "installing"
  | "done"
  | "error";

type ModeChoice = {
  target: string;
  label: string;
  detail: string;
};

function modesFor(disk: DiskInfo): ModeChoice[] {
  const modes: ModeChoice[] = [];
  // 3584 = INST_MIN_FREE_MB in sevyn.c (2048 MiB ESP + 1536 MiB
  // data minimum, permanent update fix 2026-12-12). An existing
  // SevynOS install can always replace in place (legacy-size
  // fallback in the installer), hence the disk.sevyn arm.
  // Installing beside (or replacing) needs a fully-read GPT.
  // MBR/APM/whole-disk-filesystem/damaged/unknown disks are
  // erase-only — the backend refuses the other modes too.
  const besideOk = disk.gpt && !disk.incomplete;
  if (besideOk && (disk.freeMb >= 3584 || disk.sevyn)) {
    const beside =
      disk.osList && disk.osList !== "-"
        ? "Install SevynOS beside " + disk.osList
        : "Install SevynOS in the free space";
    modes.push({
      target: "auto",
      label: beside,
      detail:
        "Uses the free space on the disk" +
        (disk.sevyn ? " (or replaces the old SevynOS install)" : "") +
        ". Your other operating systems are never touched.",
    });
  }
  if (besideOk && disk.sevyn) {
    modes.push({
      target: "replace",
      label: "Replace the old SevynOS install",
      detail:
        "Removes the old SevynOS partitions and installs fresh in " +
        "their place. Your other operating systems are never touched.",
    });
  }
  modes.push({
    target: "whole",
    label: "Erase the disk and install SevynOS",
    detail:
      "Deletes EVERYTHING on this disk" +
      (disk.contents ? " (" + disk.contents + ")" : "") +
      " — all partitions, all operating systems on it, whatever " +
      "format it is in — and installs SevynOS on the whole " +
      "disk. Needs a second confirmation.",
  });
  modes.push({
    target: "wipe",
    label: "Wipe / format this disk",
    detail:
      "Deletes EVERYTHING on this disk" +
      (disk.contents ? " (" + disk.contents + ")" : "") +
      " and leaves it blank (an empty partition table), without " +
      "installing SevynOS. Afterwards you can install fresh on " +
      "the blank disk. Needs a second confirmation.",
  });
  if (disk.removable) {
    modes.push({
      target: "portable",
      label: "Portable install on this USB stick",
      detail:
        "Installs SevynOS on the stick so it boots on any machine. " +
        "No boot entry is written to this machine — the stick boots " +
        "from its own fallback bootloader." +
        (disk.gpt && !disk.incomplete && disk.freeMb >= 3584
          ? ""
          : " This stick will be erased first (" +
            (disk.contents || "no usable free space") +
            ")."),
    });
  }
  return modes;
}

function installButtonLabel(mode: string, disk: DiskInfo): string {
  if (mode === "replace") return "Replace SevynOS";
  if (mode === "whole-disk") return "Erase disk and install SevynOS";
  if (mode === "portable") return "Install portable SevynOS on USB";
  if (disk.windows) return "Install SevynOS alongside Windows";
  if (disk.linux) return "Install SevynOS beside Linux";
  if (disk.macos) return "Install SevynOS beside macOS";
  return "Install SevynOS";
}

function formatSize(mb: number): string {
  if (mb >= 1024) return (mb / 1024).toFixed(1) + " GB";
  return mb + " MB";
}

export function Installer(): React.ReactElement {
  const [step, setStep] = React.useState<Step>("detect");
  const [disks, setDisks] = React.useState<DiskInfo[]>([]);
  const [target, setTarget] = React.useState<DiskInfo | null>(null);
  const [planText, setPlanText] = React.useState<string>("");
  const [planMode, setPlanMode] = React.useState<string>("");
  const [planTarget, setPlanTarget] = React.useState<string>("auto");
  const [planWipe, setPlanWipe] = React.useState<boolean>(false);
  const [message, setMessage] = React.useState<string>("");
  // Why the automatic plan failed, shown on the mode picker the
  // wizard falls through to (single-disk auto-plan failure).
  const [modeNotice, setModeNotice] = React.useState<string>("");
  // What the backend verified it installed, from its
  // installed-version / install-source lines.
  const [installedVersion, setInstalledVersion] = React.useState<string>("");
  const [installedSource, setInstalledSource] = React.useState<string>("");
  const [busy, setBusy] = React.useState<boolean>(false);
  // The header keeps the app's registry colour (its title bar —
  // the same rule as the Browser's #0ea5e9): the accent never
  // colours window chrome. The body + buttons come from the theme.
  const color = Sevyn.appColor;
  const { mode, colors, accent, accentFill } = useTheme();
  const dangerText = tokens.color.danger[mode === "light" ? "textLight" : "textDark"];
  // Polish surface (b): the title bar dims when the window loses
  // keyboard focus.
  const windowActive = useWindowActive();

  async function detect(): Promise<void> {
    setBusy(true);
    setMessage("");
    const { code, out } = await runCliAsync("sevyn install probe");
    setBusy(false);
    if (code !== 0) {
      setStep("error");
      setMessage("Could not list disks (" + out.trim() + ").");
      Sevyn.log("INSTALLER detect failed");
      return;
    }
    const found = parseProbe(out).filter((d) => d.path !== "none");
    setDisks(found);
    const installable = found.filter((d) => !d.bootDisk);
    if (installable.length === 0) {
      // No install target: show the picker with the (boot) disks
      // listed and the no-disk message, so the user sees why.
      setStep("pick");
      Sevyn.log("INSTALLER no target disk");
      return;
    }
    if (installable.length === 1) {
      const disk = installable[0];
      setTarget(disk);
      Sevyn.log(
        "INSTALLER detected disk=" +
          disk.path +
          " windows=" +
          (disk.windows ? "yes" : "no") +
          " sevyn=" +
          (disk.sevyn ? "yes" : "no") +
          " free-mb=" +
          disk.freeMb,
      );
      await showPlan(disk, "auto", true);
      return;
    }
    Sevyn.log("INSTALLER detected " + found.length + " disks, pick one");
    setStep("pick");
  }

  async function showPlan(
    disk: DiskInfo,
    planTargetArg: string,
    fallbackToMode = false,
  ): Promise<void> {
    setBusy(true);
    const { code, out } = await runCliAsync(
      "sevyn install plan --disk " + disk.path + " --target " + planTargetArg,
    );
    setBusy(false);
    if (code !== 0) {
      const why = out.trim() || "Could not compute the install plan.";
      Sevyn.log("INSTALLER plan failed disk=" + disk.path);
      if (fallbackToMode) {
        // Single-disk auto-plan failure (e.g. APFS fills the
        // disk): the erase option and the shrink guidance live
        // on the mode picker, so go there with the reason shown
        // instead of dead-ending on the error screen.
        setModeNotice(why);
        setStep("mode");
        Sevyn.log("INSTALLER auto plan impossible, mode picker disk=" + disk.path);
        return;
      }
      setStep("error");
      setMessage(why);
      return;
    }
    setModeNotice("");
    setPlanText(out);
    setPlanMode(parseField(out, "mode") ?? "");
    setPlanTarget(planTargetArg);
    setPlanWipe((parseField(out, "wipe") ?? "") === "yes");
    setStep("confirm");
    Sevyn.log(
      "INSTALLER plan disk=" + disk.path + " mode=" + (parseField(out, "mode") ?? "?"),
    );
  }

  async function install(): Promise<void> {
    if (!target) return;
    setStep("installing");
    setMessage("");
    setInstalledVersion("");
    setInstalledSource("");
    const { code, out } = await runCliAsync(
      "sevyn install install --disk " +
        target.path +
        " --target " +
        planTarget +
        " --yes",
    );
    if (code !== 0) {
      setStep("error");
      setMessage(out.trim() || "The install failed.");
      Sevyn.log("INSTALLER failed disk=" + target.path);
      return;
    }
    setInstalledVersion(parseField(out, "installed-version") ?? "");
    setInstalledSource(parseField(out, "install-source") ?? "");
    setStep("done");
    Sevyn.log(
      "INSTALLER installed disk=" +
        target.path +
        " version=" +
        (parseField(out, "installed-version") ?? "?") +
        " source=" +
        (parseField(out, "install-source") ?? "?"),
    );
  }

  // Wipe confirmation: fetch the whole-disk plan so the screen
  // names every destroyed partition. A disk too small for
  // SevynOS refuses that plan but may still be wiped — then the
  // confirmation names the disk from the probe instead, and the
  // backend re-probes and refuses anything unsafe.
  async function showWipeConfirm(disk: DiskInfo): Promise<void> {
    setBusy(true);
    const { code, out } = await runCliAsync(
      "sevyn install plan --disk " + disk.path + " --target whole",
    );
    setBusy(false);
    setPlanText(code === 0 ? out : "");
    setStep("wipe-format-confirm");
    Sevyn.log("INSTALLER wipe confirm disk=" + disk.path);
  }

  // Standalone wipe/format: erase without installing, leaving a
  // blank GPT. The confirmation screen named every destroyed
  // partition from the whole-disk plan before this runs.
  async function wipeDisk(): Promise<void> {
    if (!target) return;
    setStep("wiping");
    setMessage("");
    const { code, out } = await runCliAsync(
      "sevyn install wipe --disk " + target.path + " --yes",
    );
    if (code !== 0) {
      // The disk may be partly wiped: drop the stale target so
      // the error screen re-detects instead of offering modes
      // computed from pre-wipe data.
      setTarget(null);
      setStep("error");
      setMessage(out.trim() || "The wipe failed.");
      Sevyn.log("INSTALLER wipe failed disk=" + target.path);
      return;
    }
    setStep("wipe-done");
    Sevyn.log("INSTALLER wiped disk=" + target.path);
  }

  function startOver(): void {
    setStep("detect");
    setTarget(null);
    setDisks([]);
    setPlanText("");
    setPlanMode("");
    setPlanTarget("auto");
    setPlanWipe(false);
    setMessage("");
    setModeNotice("");
    setInstalledVersion("");
    setInstalledSource("");
    void detect();
  }

  React.useState(() => {
    void detect();
    return null;
  });

  const header = (
    <View
      style={{
        flexDirection: "row",
        height: tokens.window.titleBarHeight,
        backgroundColor: color,
        alignItems: "center",
        paddingLeft: 16,
        paddingRight: 12,
      }}
    >
      <Text
        style={{
          ...typeStyle("title2"),
          fontWeight: "bold",
          color: windowActive ? "#ffffff" : tokens.color.dark.textSecondary,
          flex: 1,
        }}
      >
        Installer
      </Text>
      <Text
        style={{
          ...typeStyle("body"),
          color: windowActive ? "#ffffff" : tokens.color.dark.textSecondary,
        }}
      >
        {step === "detect"
          ? "Detecting…"
          : step === "pick"
            ? "Choose a disk"
            : step === "mode"
              ? "How to install"
              : step === "confirm"
                ? "Review the plan"
                : step === "wipe-confirm"
                  ? "Erase the disk?"
                  : step === "wipe-format-confirm"
                    ? "Wipe the disk?"
                    : step === "wiping"
                      ? "Wiping…"
                      : step === "wipe-done"
                        ? "Disk wiped"
                        : step === "installing"
                          ? "Installing…"
                          : step === "done"
                            ? "Done"
                            : step === "error"
                              ? "Something went wrong"
                              : "Plan"}
      </Text>
    </View>
  );

  function diskRow(disk: DiskInfo): React.ReactElement {
    const osText =
      disk.contents && disk.contents !== "-"
        ? disk.contents
        : disk.osList && disk.osList !== "-"
          ? disk.osList
          : disk.gpt
            ? "No operating system detected"
            : "No partition table";
    return (
      <Pressable
        key={disk.path}
        onPress={() => {
          if (disk.bootDisk) return;
          setTarget(disk);
          setModeNotice("");
          setStep("mode");
        }}
        style={{
          marginBottom: 12,
          borderRadius: 8,
          backgroundColor: disk.bootDisk ? colors.sunken : colors.elevated,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Text
          style={{ ...typeStyle("body"), fontWeight: "bold", color: colors.textPrimary }}
        >
          {disk.path} · {formatSize(disk.sizeMb)}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 }}>
          {disk.model && disk.model !== "-" ? disk.model + " · " : ""}
          {disk.transport}
          {disk.removable ? " · USB, removable" : ""}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 }}>
          {osText} · {formatSize(disk.freeMb)} free
        </Text>
        {disk.incomplete && !disk.bootDisk && (
          <Text style={{ ...typeStyle("body"), color: dangerText, marginTop: 2 }}>
            Its partition table could not be fully read — it can only be erased, not
            installed beside.
          </Text>
        )}
        {disk.bootDisk && (
          <Text style={{ ...typeStyle("body"), color: dangerText, marginTop: 2 }}>
            This is the disk you booted from — it can&apos;t be an install target.
          </Text>
        )}
      </Pressable>
    );
  }

  function modeSummary(): string {
    if (!target) return "";
    if (planMode === "replace")
      return "An old SevynOS install was found — its partitions will be replaced. ";
    if (planMode === "whole-disk")
      return (
        "The ENTIRE disk " +
        target.path +
        " will be erased — every partition on it will be destroyed — " +
        "and SevynOS will be installed on the whole disk. "
      );
    if (planMode === "portable")
      return (
        "SevynOS will install on the USB stick " +
        target.path +
        " as a portable system. It will boot on any machine from the " +
        "stick. "
      );
    if (target.windows)
      return "SevynOS will install alongside Windows 11 on " + target.path + ". ";
    if (target.linux) return "SevynOS will install beside Linux on " + target.path + ". ";
    if (target.macos) return "SevynOS will install beside macOS on " + target.path + ". ";
    return "SevynOS will install in the free space on " + target.path + ". ";
  }

  function destroyedList(): string {
    for (const line of planText.split("\n")) {
      if (line.startsWith("destroyed: ")) return line.slice(11).trim();
    }
    return "";
  }

  function destroyedDetails(): string[] {
    const out: string[] = [];
    for (const line of planText.split("\n")) {
      if (line.startsWith("destroyed-detail: ")) out.push(line.slice(18).trim());
    }
    return out;
  }

  function modeCard(m: ModeChoice): React.ReactElement {
    return (
      <Pressable
        key={m.target}
        onPress={() => {
          if (!target) return;
          // Wipe/format never plans an install: fetch the
          // whole-disk plan only so the confirmation names
          // every destroyed partition, then confirm the wipe.
          if (m.target === "wipe") void showWipeConfirm(target);
          else void showPlan(target, m.target);
        }}
        style={{
          marginBottom: 12,
          borderRadius: 8,
          backgroundColor: colors.elevated,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          {m.label}
        </Text>
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 }}>
          {m.detail}
        </Text>
      </Pressable>
    );
  }

  // When macOS fills the disk, beside/replace are not offered
  // and the destructive cards go ABOVE the Disk Utility shrink
  // guidance — erase used to sit below it, off-screen in the
  // installer window with no scroll affordance.
  const showShrink = !!target && target.macos && target.freeMb < 3584 && !target.sevyn;
  const allModes = target ? modesFor(target) : [];
  const destructive = (m: ModeChoice): boolean =>
    m.target === "whole" || m.target === "wipe";
  const firstModes = showShrink ? allModes.filter(destructive) : allModes;
  const restModes = showShrink ? allModes.filter((m) => !destructive(m)) : [];

  const body = (
    <ScrollView style={{ flex: 1, paddingLeft: 16, paddingRight: 16, paddingTop: 16 }}>
      {step === "detect" && (
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
          {busy ? "Looking for disks and existing installs…" : "Detecting disks…"}
        </Text>
      )}
      {step === "pick" && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 12 }}
          >
            Choose the disk to install SevynOS on.
          </Text>
          {disks.map((d) => diskRow(d))}
          {disks.filter((d) => !d.bootDisk).length === 0 && (
            <Text style={{ ...typeStyle("body"), color: dangerText }}>
              No disk available to install onto.
            </Text>
          )}
          <Pressable
            onPress={() => void detect()}
            style={{
              marginTop: 4,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Refresh
            </Text>
          </Pressable>
        </View>
      )}
      {step === "mode" && target && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 12 }}
          >
            How should SevynOS install on {target.path}?
          </Text>
          {modeNotice !== "" && (
            <Text style={{ ...typeStyle("body"), color: dangerText, marginBottom: 12 }}>
              {modeNotice}
            </Text>
          )}
          {firstModes.map((m) => modeCard(m))}
          {showShrink && (
            <View
              style={{
                marginBottom: 12,
                borderRadius: 8,
                backgroundColor: colors.elevated,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 10,
                paddingBottom: 10,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                Install beside macOS: free space in Disk Utility first
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 }}
              >
                macOS is using this disk, and SevynOS cannot shrink APFS from here — only
                macOS can. Boot macOS, open Disk Utility, and shrink the APFS container to
                free 16–32 GB. Leave that space unallocated (do not create a partition in
                it), then boot the SevynOS installer again and it will offer to install
                beside macOS. The install itself uses about 10 GB (a 2 GB boot partition
                plus up to 8 GB for SevynOS).
              </Text>
              <Text
                style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 2 }}
              >
                Or erase the disk above — that deletes macOS and everything else on it, so
                back up first.
              </Text>
            </View>
          )}
          {restModes.map((m) => modeCard(m))}
          <Pressable
            onPress={() => setStep("pick")}
            style={{
              marginTop: 4,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Back to disks
            </Text>
          </Pressable>
        </View>
      )}
      {step === "confirm" && target && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 8 }}
          >
            {modeSummary()}
            {planMode === "whole-disk" || planMode === "portable"
              ? ""
              : target.osList && target.osList !== "-"
                ? target.osList + " is never touched."
                : ""}
          </Text>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textPrimary,
              backgroundColor: colors.elevated,
              borderRadius: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            {planText}
          </Text>
          <Pressable
            onPress={() => {
              if (planWipe) setStep("wipe-confirm");
              else void install();
            }}
            style={{
              marginTop: 16,
              height: 44,
              borderRadius: 8,
              backgroundColor: accentFill,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: resolveAccent(accent, mode).onFill,
              }}
            >
              {installButtonLabel(planMode, target)}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setModeNotice("");
              setStep("mode");
            }}
            style={{
              marginTop: 12,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Choose how to install instead
            </Text>
          </Pressable>
          <Pressable
            onPress={() => void detect()}
            style={{
              marginTop: 12,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Cancel
            </Text>
          </Pressable>
        </View>
      )}
      {(step === "wipe-confirm" || step === "wipe-format-confirm") && target && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: dangerText,
              marginBottom: 8,
            }}
          >
            {step === "wipe-format-confirm"
              ? "Wipe / format the entire disk?"
              : "Erase the entire disk?"}
          </Text>
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 8 }}
          >
            This deletes EVERYTHING on {target.path} · {formatSize(target.sizeMb)}
            {target.model && target.model !== "-" ? " · " + target.model : ""}
            {" · " + target.transport}
            {target.removable ? ", removable" : ", internal"}
            {target.contents ? " — " + target.contents : ""}
            {destroyedList() && !destroyedList().startsWith("none")
              ? " — partitions " + destroyedList() + " will be destroyed"
              : ""}
            , including every operating system on it. This cannot be undone.
          </Text>
          {step === "wipe-format-confirm" && (
            <Text
              style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 8 }}
            >
              This does not install SevynOS. The disk is left blank, and afterwards you
              can install fresh on it. It is not a secure erase.
            </Text>
          )}
          <Text style={{ ...typeStyle("body"), color: dangerText, marginBottom: 8 }}>
            Check this is the disk you mean
            {target.removable
              ? " — it is a removable disk."
              : " — it is an internal disk, not the USB stick you booted from."}
          </Text>
          {destroyedDetails().length > 0 && (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textPrimary,
                backgroundColor: colors.elevated,
                borderRadius: 8,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 10,
                paddingBottom: 10,
                marginBottom: 8,
              }}
            >
              {"Will be destroyed:\n" + destroyedDetails().join("\n")}
            </Text>
          )}
          <Text
            style={{ ...typeStyle("body"), color: colors.textPrimary, marginBottom: 8 }}
          >
            Make sure you have a backup of anything you need from this disk.
          </Text>
          <Pressable
            onPress={() =>
              step === "wipe-format-confirm" ? void wipeDisk() : void install()
            }
            style={{
              marginTop: 8,
              height: 44,
              borderRadius: 8,
              backgroundColor: tokens.color.danger[mode],
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: "#ffffff",
              }}
            >
              {step === "wipe-format-confirm"
                ? "Yes, wipe the entire disk"
                : "Yes, erase the entire disk"}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setStep(step === "wipe-format-confirm" ? "mode" : "confirm")}
            style={{
              marginTop: 12,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Go back
            </Text>
          </Pressable>
        </View>
      )}
      {step === "wiping" && (
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
          Wiping {target ? target.path : "…"} — erasing every partition and leaving a
          blank disk. Do not power off.
        </Text>
      )}
      {step === "wipe-done" && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Disk wiped.
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            {target ? target.path : "The disk"} is now blank — no remnants of the old
            system or its files. Install SevynOS fresh on it, or close the Installer.
          </Text>
          <Pressable
            onPress={() => startOver()}
            style={{
              marginTop: 16,
              height: 44,
              borderRadius: 8,
              backgroundColor: accentFill,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: resolveAccent(accent, mode).onFill,
              }}
            >
              Install SevynOS fresh
            </Text>
          </Pressable>
        </View>
      )}
      {step === "installing" && (
        <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
          Installing SevynOS on {target ? target.path : "…"} — creating partitions,
          staging the bootloader, and verifying your other operating systems are
          untouched. Do not power off.
        </Text>
      )}
      {step === "done" && (
        <View style={{ flexDirection: "column" }}>
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            SevynOS is installed.
          </Text>
          <Text style={{ ...typeStyle("body"), color: colors.textPrimary, marginTop: 8 }}>
            {planMode === "portable"
              ? "Reboot from the USB stick on any machine and pick SevynOS from " +
                "the boot menu. Nothing was written to this machine's disks."
              : planMode === "whole-disk"
                ? "Reboot and SevynOS will start. The disk was erased as confirmed."
                : "Reboot and pick SevynOS or your other operating system from the " +
                  "boot menu. Your other operating systems were not touched."}
          </Text>
          {(installedVersion !== "" || installedSource !== "") && (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textPrimary,
                backgroundColor: colors.elevated,
                borderRadius: 8,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 10,
                paddingBottom: 10,
                marginTop: 12,
              }}
            >
              {"Installed version: " +
                (installedVersion || "unknown") +
                "\nInstall source: " +
                (installedSource || "unknown")}
            </Text>
          )}
        </View>
      )}
      {step === "error" && (
        <View style={{ flexDirection: "column" }}>
          <Text style={{ ...typeStyle("body"), color: dangerText }}>{message}</Text>
          {target && (
            <Pressable
              onPress={() => {
                setModeNotice(message);
                setStep("mode");
              }}
              style={{
                marginTop: 16,
                height: 36,
                borderRadius: 8,
                backgroundColor: colors.hover,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                Choose how to install
              </Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => startOver()}
            style={{
              marginTop: 16,
              height: 36,
              borderRadius: 8,
              backgroundColor: colors.hover,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
              Try again
            </Text>
          </Pressable>
        </View>
      )}
    </ScrollView>
  );

  return (
    <View
      style={{
        flex: 1,
        flexDirection: "column",
        backgroundColor: colors.appBody,
      }}
    >
      {header}
      {body}
    </View>
  );
}
