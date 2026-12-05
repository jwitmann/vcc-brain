export const WITH_VCC = "--with-vcc";
export const WITHOUT_VCC = "--without-vcc";

export const OPENCODE_VCC_ENGINE = "opencode-vcc-compaction";
export const DEEPSEEK_VCC_ENGINE = "dsh-compaction-vcc";
export const PI_VCC_ENGINE = "npm:pi-tuck";

export function vccSkippedHint(installCommand: string, engine: string): string {
  return (
    `Deterministic compaction engine not installed. Rerun \`${installCommand} --with-vcc\` `
    + `to install ${engine} alongside VCC Brain.`
  );
}

export function vccInstalledLine(output: string): string {
  return `✓ VCC engine: ${output || "installed"}`;
}

export function vccFailedLine(output: string, fallback: string): string {
  return `✗ VCC engine: ${output || fallback}`;
}

export function vccUnavailableLine(binary: string, error: string): string {
  return `✗ VCC engine: Could not run ${binary}: ${error}`;
}
