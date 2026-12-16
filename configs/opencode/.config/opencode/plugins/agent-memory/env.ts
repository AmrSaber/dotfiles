// A setting that is off, 0, no or false turns its feature off. Unset or any other value leaves it on.
export function isOff(name: string): boolean {
  return ["off", "0", "no", "false"].includes(process.env[name]?.trim().toLowerCase() ?? "");
}

// A positive number from the environment, or the fallback when the variable is unset, zero, negative or not a number.
export function positiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
