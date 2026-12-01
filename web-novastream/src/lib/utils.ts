import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Reads localStorage without throwing when the browser blocks or lacks it. */
export function readStored(key: string): string {
  try {
    return window.localStorage?.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** Writes (or, with null, removes) a localStorage key, ignoring blocked storage. */
export function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage?.removeItem(key);
    else window.localStorage?.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}
