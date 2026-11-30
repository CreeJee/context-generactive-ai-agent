export interface NativeIoAddon {
  /**
   * Copies the file `from` to `to`, replacing `to`. The copy shares the source's disk blocks where
   * the file system can clone (APFS, btrfs, XFS, ReFS) and keeps the file's permissions and times.
   */
  copyFile(from: string, to: string): Promise<void>;
}

/** Absolute path of the locally built addon. */
export declare const addonPath: string;

/** Loads the addon. Throws when `vp run build` has not produced the binary on this machine. */
export declare function loadNativeIo(): NativeIoAddon;
