/**
 * H-89: how full the disk is.
 *
 * The janitor's schedule has two numbers: over 85% the disk is worth cleaning, and at
 * 90% the owner has to hear about it. Both come from one probe of the filesystem the
 * Hub's own data dir lives on, so a disk that is filling up is the one the janitor
 * cleans.
 *
 * The probe is injectable, so a test can say "91% full" without filling a disk.
 */
import { statfsSync } from "node:fs";

/** How full the disk is. */
export interface DiskUsage {
  /** The whole filesystem. */
  totalBytes: number;
  /** What an unprivileged process may still write. */
  freeBytes: number;
  /** What is used. */
  usedBytes: number;
  /** How full it is, 0 to 100. */
  usedPercent: number;
}

/** Over this, the hourly check runs the janitor. */
export const DISK_CLEAN_PERCENT = 85;
/** At or over this, the owner gets an alert. */
export const DISK_ALERT_PERCENT = 90;

/** The filesystem holding `path`. Never throws: a path that can't be read reads as empty. */
export function probeDisk(path: string): DiskUsage {
  try {
    const stat = statfsSync(path);
    const blockSize = Number(stat.bsize);
    const total = Number(stat.blocks) * blockSize;
    const free = Number(stat.bavail) * blockSize;
    const used = (Number(stat.blocks) - Number(stat.bfree)) * blockSize;
    const usedPercent = total > 0 ? (used / total) * 100 : 0;
    return {
      totalBytes: total,
      freeBytes: free,
      usedBytes: used,
      usedPercent: Math.min(100, Math.max(0, usedPercent)),
    };
  } catch {
    return {
      totalBytes: 0,
      freeBytes: 0,
      usedBytes: 0,
      usedPercent: 0,
    };
  }
}
