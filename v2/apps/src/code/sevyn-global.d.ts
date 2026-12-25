// Ambient declaration for the Sevyn host global — the subset this
// app (and the copied theme/cli support files) touches. In the
// sevynos repo tree the full declaration lives in v2/apps/src/jsx.d.ts;
// this copy keeps the Sevyn Code source dir self-contained for
// build-user-app.mjs --src and for a standalone `tsc --noEmit`.
// Signatures match jsx.d.ts — do not invent new host functions here.

declare global {
  const Sevyn: {
    // One-shot run of /usr/local/bin/sevyn only; returns
    // "<exit-code>\n<output>". Gated by the cli.exec permission.
    exec(cmdline: string): string;
    // Same run off the JS thread; a Promise of the same shape.
    execAsync(cmdline: string): Promise<string>;
    // Status push subscription (settings.changed etc.).
    onStatus(fn: (ev: unknown) => void): void;
    log(msg: string): void;
  };
}

export {};
